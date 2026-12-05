import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { portableBase } from "./support/portable.ts";

import { openAiPanicStore, analyzePrompt, compilePlanContext, createPlan, readLedgerRecord, saveAnalysis } from "../src/core/ai-panic.ts";
import { refreshCodebaseMap } from "../src/core/codebase-map.ts";
import { currentCodebaseMapIdentity } from "../src/core/context-compiler.ts";
import { createExecutionBridge } from "../src/core/execution-bridge.ts";
import { appendExecutionEvent, invalidateEvidence } from "../src/core/evidence-ledger.ts";
import { evaluateExperienceSkills, experienceSplitForFingerprint, type ExperienceSkillCase } from "../src/core/evaluation.ts";
import { openExperienceStore, type ExperienceStore } from "../src/core/experience.ts";
import { sha256Hex } from "../src/core/text.ts";
import { callTool, type ToolContext } from "../src/mcp/tools.ts";
import {
  composeExperienceSkills,
  correctExperienceSkillFeedback,
  evaluateExperienceSkill,
  experienceTaskFingerprint,
  experienceSkillStats,
  getExperienceSkill,
  extractExperienceSkillCandidates,
  recordExperienceSkillFeedback,
  searchVerifiedExperienceSkills,
} from "../src/core/experience-skills.ts";
import {
  ingestRegisteredExperienceEvent,
  listExperienceIngestEvents,
  supersedeExperienceLedgerProjection,
  type ExperienceIngestInput,
} from "../src/core/experience-ingest.ts";

interface Fixture {
  base: string;
  root: string;
  cache: string;
  project: string;
  experience: ExperienceStore;
  panic: ReturnType<typeof openAiPanicStore>;
  previousMapDir: string | undefined;
  close(): void;
}

function fixture(name: string): Fixture {
  const isolatedRoot = join(portableBase(), "verified-experience-loop-v1", "test-databases");
  mkdirSync(isolatedRoot, { recursive: true });
  const base = mkdtempSync(join(isolatedRoot, `${name}-`));
  const root = join(base, "project");
  const cache = join(base, "map-cache");
  const project = `vel-${name}`;
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: project, type: "module" }), "utf8");
  writeFileSync(join(root, "src", "auth.ts"), "export function verifyToken(value: string): boolean { return value.length > 0; }\n", "utf8");
  writeFileSync(join(root, "src", "auth.test.ts"), "import { test } from 'node:test';\ntest('fixture', () => {});\n", "utf8");
  const previousMapDir = process.env.BBDB_CODEBASE_MAP_DIR;
  process.env.BBDB_CODEBASE_MAP_DIR = cache;
  assert.equal(refreshCodebaseMap(root, { cacheDir: cache, rebuild: true }).status, "PASS");
  const experience = openExperienceStore({ path: join(base, "experience.sqlite"), root });
  const panic = openAiPanicStore({ path: join(base, "ai-panic.sqlite"), env: { BLACKBIRD_DB: join(base, "primary.sqlite") }, cwd: root });
  return {
    base, root, cache, project, experience, panic, previousMapDir,
    close(): void {
      try { experience.close(); } catch { /* keep fixture cleanup deterministic */ }
      try { panic.close(); } catch { /* keep fixture cleanup deterministic */ }
      if (previousMapDir === undefined) delete process.env.BBDB_CODEBASE_MAP_DIR;
      else process.env.BBDB_CODEBASE_MAP_DIR = previousMapDir;
      rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    },
  };
}

function taskFor(f: Fixture): { planId: string; taskId: string } {
  const analysis = analyzePrompt({ project: f.project, prompt: "Implement and verify a bounded TypeScript auth token change." });
  saveAnalysis(f.panic, analysis);
  const plan = createPlan(f.panic, { project: f.project, analysis_id: analysis.analysis_id });
  const task = (plan.tasks as Array<Record<string, unknown>>).find((item) => item.status === "READY");
  assert.ok(task, "plan fixture must have a ready task");
  return { planId: String(plan.plan_id), taskId: String(task.task_id) };
}

function inputFor(f: Fixture, identity: { planId: string; taskId: string }, eventId: string, runId: string): ExperienceIngestInput {
  const evidence = readLedgerRecord(f.panic, { evidence_id: eventId, project: f.project });
  return {
    project: f.project,
    root: f.root,
    planId: identity.planId,
    taskId: identity.taskId,
    runId,
    revision: Number(evidence.revision),
    attempt: evidence.attempt === null ? undefined : Number(evidence.attempt),
    sourceType: "tool",
    sourceRef: eventId,
    eventType: `ai_panic.${String(evidence.event_type)}`,
    observedAt: String(evidence.occurred_at),
    evidenceLevel: "independently_observed",
    payload: { forged_claim: true },
    correlationId: typeof evidence.correlation_id === "string" ? evidence.correlation_id : undefined,
    dedupeKey: `caller:${eventId}`,
  };
}

test("registered ingest reads active ledger provenance, overwrites caller payload, and revokes stale projections", async () => {
  const f = fixture("ledger-provenance");
  try {
    const identity = taskFor(f);
    const runId = "synthetic-run-1";
    const bridge = createExecutionBridge(f.panic, { project: f.project, ...identity, revision: 1, runId });
    const handle = bridge.startTool({ toolName: "fixture.inspect", command: "inspect auth fixture", correlationId: "fixture-call-1" });
    const completed = bridge.completeTool(handle, { status: "completed", checkCount: 1 });
    const first = ingestRegisteredExperienceEvent(f.experience, f.panic, inputFor(f, identity, completed.evidence_id, runId));
    const duplicate = ingestRegisteredExperienceEvent(f.experience, f.panic, inputFor(f, identity, completed.evidence_id, runId));
    assert.equal(first.status, "CONFIRMED");
    assert.equal(duplicate.event_id, first.event_id);
    assert.equal(listExperienceIngestEvents(f.experience, { project: f.project, root: f.root, status: "CONFIRMED" }).length, 1);
    assert.equal(first.payload.forged_claim, undefined);
    assert.equal(first.payload.event_status, "TOOL_EXECUTION_COMPLETED");
    assert.throws(
      () => ingestRegisteredExperienceEvent(f.experience, f.panic, { ...inputFor(f, identity, completed.evidence_id, runId), taskId: "other-task" }),
      /does not match the referenced evidence-ledger record/u,
    );

    const claim = appendExecutionEvent(f.panic.db, {
      project: f.project, plan_id: identity.planId, task_id: identity.taskId, revision: 1,
      event_type: "TEST_RUN_REPORTED", category: "CLAIMED", origin: "CALLER_REPORT", source: "synthetic-agent-claim",
      result: { status: "PASS", run_id: runId }, dedupe_key: "synthetic-claim",
    }, false);
    assert.throws(
      () => ingestRegisteredExperienceEvent(f.experience, f.panic, inputFor(f, identity, String(claim.evidence_id), runId)),
      /not active registered execution or verification evidence/u,
    );

    invalidateEvidence(f.panic.db, { project: f.project, evidence_id: completed.evidence_id, reason: "synthetic invalidation fixture" });
    assert.throws(
      () => ingestRegisteredExperienceEvent(f.experience, f.panic, inputFor(f, identity, completed.evidence_id, runId)),
      /not active registered execution or verification evidence/u,
    );
    assert.equal(supersedeExperienceLedgerProjection(f.experience, f.project, completed.evidence_id, "synthetic ledger invalidation", true)?.status, "SUPERSEDED");
    assert.equal(supersedeExperienceLedgerProjection(f.experience, f.project, completed.evidence_id, "repeat invalidation", true), null);
  } finally { f.close(); }
});

test("candidate extraction requires independent evidence and held-out verification before retrieval", () => {
  const f = fixture("candidate-extraction");
  try {
    const toolContext: ToolContext = {
      db: () => { throw new Error("primary memory unavailable in this isolated skill test"); },
      sessionId: null,
      defaultProject: f.project,
      aiPanicStore: f.panic,
      experienceStore: f.experience,
    };
    const taskInput = (index: number) => {
      const marker = `zzfixture${String(index).padStart(3, "0")}`;
      return {
        project: f.project,
        prompt: `Implement and verify TypeScript auth bearer middleware token validation ${marker}.`,
        deliverables: [`Implement TypeScript auth bearer middleware token validation for ${marker}.`],
        acceptance_criteria: ["Auth bearer middleware token validation test passes.", `Synthetic task marker ${marker} is unique.`],
      };
    };
    const taskFingerprint = (index: number): string => {
      const analysis = analyzePrompt(taskInput(index));
      const identity = currentCodebaseMapIdentity(f.root);
      return experienceTaskFingerprint({
        rootKey: identity.root_key,
        promptHash: analysis.prompt_hash,
        deliverables: analysis.deliverables,
        acceptanceCriteria: analysis.acceptance_criteria,
        constraints: analysis.constraints,
      });
    };
    const createObservedEpisode = (index: number, evaluationSkillId?: string): void => {
      let analysisId: string;
      if (evaluationSkillId === undefined) {
        const analysis = analyzePrompt(taskInput(index));
        saveAnalysis(f.panic, analysis);
        analysisId = analysis.analysis_id;
      } else {
        const recommendation = callTool("ai_panic", {
          operation: "analyze_prompt", ...taskInput(index), root: f.root, evaluation_skill_id: evaluationSkillId,
        }, toolContext);
        assert.equal(recommendation.isError, undefined);
        const saved = recommendation.structuredContent as Record<string, unknown>;
        const analysis = saved.analysis as Record<string, unknown>;
        const sources = analysis.context_sources as Record<string, unknown>;
        const experience = sources.experience as Record<string, unknown>;
        assert.equal((experience.evaluation_skill as Record<string, unknown>).status, "OK");
        analysisId = String(saved.analysis_id);
      }
      const plan = createPlan(f.panic, { project: f.project, analysis_id: analysisId });
      const task = (plan.tasks as Array<Record<string, unknown>>).find((item) => item.title === "Implement deliverables");
      assert.ok(task);
      const taskId = String(task.task_id);
      const planId = String(plan.plan_id);
      const context = compilePlanContext(f.panic, { plan_id: planId, task_id: taskId, project: f.project, root: f.root });
      assert.equal(context.freshness, "CURRENT");
      const runId = `synthetic-run-${index}`;
      const bridge = createExecutionBridge(f.panic, { project: f.project, planId, taskId, revision: 1, runId });
      for (const [position, toolName] of ["fixture.auth.inspect", "fixture.auth.test"].entries()) {
        const handle = bridge.startTool({ toolName, command: toolName, correlationId: `${runId}-call-${position}` });
        bridge.completeTool(handle, { status: "completed", checkCount: 1 });
      }
      appendExecutionEvent(f.panic.db, {
        project: f.project, plan_id: planId, task_id: taskId, revision: 1,
        event_type: "TEST_RUN_OBSERVED", category: "TEST_RESULT", origin: "REGISTERED_MECHANISM",
        source: "synthetic-fixture-verifier", result: { status: "PASS", passed: 1, failed: 0, run_id: runId },
        dedupe_key: `synthetic-verified:${runId}`,
      }, true);
    };

    createObservedEpisode(0);
    const oneTask = extractExperienceSkillCandidates(f.experience, f.panic, { project: f.project, root: f.root });
    assert.equal(oneTask.eligible_episodes, 1);
    assert.equal((oneTask.candidates as Array<Record<string, unknown>>).some((item) => item.status === "CANDIDATE" || item.status === "VERIFIED"), false);

    for (let index = 1; index < 32; index += 1) createObservedEpisode(index);
    const extracted = extractExperienceSkillCandidates(f.experience, f.panic, { project: f.project, root: f.root });
    const candidates = extracted.candidates as Array<Record<string, unknown>>;
    const candidate = candidates.find((item) => item.status === "CANDIDATE");
    assert.ok(candidate, "two independent build tasks should create a candidate");
    assert.equal(candidate.status, "CANDIDATE");
    assert.ok(((candidate.evidence as Record<string, unknown>).build_task_ids as string[]).length >= 2);
    assert.equal(candidate.evaluation, null);
    assert.equal(candidates.some((item) => item.status === "VERIFIED"), false);

    const feedbackInput = {
      skillId: String(candidate.skill_id), version: Number(candidate.version), project: f.project, root: f.root,
      taskId: "synthetic-feedback-task", runId: "synthetic-feedback-run", application: "APPLIED", outcome: "PASS",
      sourceType: "model", sourceRef: "synthetic-feedback-event", evidence: "synthetic caller-reported claim",
    };
    const feedback = recordExperienceSkillFeedback(f.experience, feedbackInput);
    assert.equal(feedback.evidence_level, "caller_reported");
    assert.equal(feedback.affects_verification, false);
    assert.equal(recordExperienceSkillFeedback(f.experience, feedbackInput).status, "DUPLICATE");
    const correction = correctExperienceSkillFeedback(f.experience, {
      ...feedbackInput, feedbackId: String(feedback.feedback_id), application: "PARTIAL", outcome: "UNVERIFIED",
      sourceRef: "synthetic-feedback-correction", reason: "fixture correction",
    });
    assert.equal(correction.status, "CORRECTED");
    assert.equal((f.experience.db.prepare("SELECT status FROM experience_skill_procedures WHERE skill_id=? AND version=?").get(candidate.skill_id, candidate.version) as { status: string }).status, "CANDIDATE");

    const incompatible = callTool("ai_panic", {
      operation: "analyze_prompt", project: f.project, root: f.root,
      prompt: "Change the mobile layout spacing and CSS palette.",
      deliverables: ["Change responsive layout spacing."],
      acceptance_criteria: ["Mobile layout checks pass."],
      evaluation_skill_id: String(candidate.skill_id),
    }, toolContext);
    const incompatibleAnalysis = (incompatible.structuredContent as Record<string, unknown>).analysis as Record<string, unknown>;
    const incompatibleSources = incompatibleAnalysis.context_sources as Record<string, unknown>;
    const incompatibleExperience = incompatibleSources.experience as Record<string, unknown>;
    assert.equal((incompatibleExperience.evaluation_skill as Record<string, unknown>).status, "BLOCKED");

    const buildFingerprints = new Set((candidate.evidence as Record<string, unknown>).build_fingerprints as string[]);
    const evaluationIndexes: number[] = [];
    for (let index = 1000; index < 2000 && evaluationIndexes.length < 3; index += 1) {
      const fingerprint = taskFingerprint(index);
       if (experienceSplitForFingerprint(fingerprint) === "held_out" && !buildFingerprints.has(fingerprint)) evaluationIndexes.push(index);
    }
    assert.equal(evaluationIndexes.length, 3, "fixture should provide three deterministic held-out cases");
    for (const index of evaluationIndexes) createObservedEpisode(index, String(candidate.skill_id));

    const evaluationNow = new Date();
    const evaluated = evaluateExperienceSkill(f.experience, f.panic, {
      skillId: String(candidate.skill_id), project: f.project, root: f.root, now: evaluationNow,
    });
    assert.equal(evaluated.status, "VERIFIED");
    assert.equal(evaluated.promotion_eligible, true);
    assert.equal(((evaluated.report as Record<string, unknown>).metrics as Record<string, unknown>).held_out_cases >= 3, true);
    assert.equal(((evaluated.report as Record<string, unknown>).metrics as Record<string, unknown>).recommended_held_out_cases >= 3, true);
    assert.equal((f.experience.db.prepare("SELECT status FROM experience_skill_procedures WHERE skill_id=? AND version=?").get(candidate.skill_id, candidate.version) as { status: string }).status, "VERIFIED");
    const repeatedEvaluation = evaluateExperienceSkill(f.experience, f.panic, {
      skillId: String(candidate.skill_id), project: f.project, root: f.root, now: evaluationNow,
    });
    assert.equal(repeatedEvaluation.status, "VERIFIED");
    assert.deepEqual(
      (repeatedEvaluation.report as Record<string, unknown>).metrics,
      (evaluated.report as Record<string, unknown>).metrics,
    );
    assert.equal((f.experience.db.prepare("SELECT COUNT(*) AS n FROM experience_skill_evaluations WHERE skill_id=? AND version=?").get(candidate.skill_id, candidate.version) as { n: number }).n, 1);
    const reextracted = extractExperienceSkillCandidates(f.experience, f.panic, { project: f.project, root: f.root });
    const sameVersion = (reextracted.candidates as Array<Record<string, unknown>>).find((item) => item.skill_id === candidate.skill_id);
    assert.ok(sameVersion, "re-extraction should retain the existing procedure version when its body is unchanged");
    assert.equal(sameVersion!.version, candidate.version);
    assert.equal(sameVersion!.status, "VERIFIED");
    const versionRows = f.experience.db.prepare("SELECT version,status FROM experience_skill_procedures WHERE skill_id=? ORDER BY version").all(candidate.skill_id) as Array<{ version: number; status: string }>;
    assert.equal(versionRows.length, candidate.version);
    assert.equal(versionRows[versionRows.length - 1]?.version, candidate.version);
    assert.equal(versionRows[versionRows.length - 1]?.status, "VERIFIED");
    const retrieved = searchVerifiedExperienceSkills(f.experience, {
      task: taskInput(2001).prompt,
      project: f.project, root: f.root,
    });
    assert.equal(retrieved.status, "OK");
    const recommendation = (retrieved.results as Array<Record<string, unknown>>).find((item) => item.skill_id === candidate.skill_id);
    assert.ok(recommendation);
    assert.equal(recommendation.advisory_only, true);
    assert.equal(((recommendation.evidence as Record<string, unknown>).independent_evaluation as Record<string, unknown>).status, "PASS");
    assert.equal(Number((recommendation.relevance as Record<string, unknown>).retrieval_score) > 0, true);

    const lowerQualitySkillId = `skill_${"q".repeat(24)}`;
    const insertLowerQuality = f.experience.db.prepare(`INSERT INTO experience_skill_procedures(
      skill_id,version,project,root_key,procedure_kind,task_class,status,trigger_tokens_json,preconditions_json,steps_json,
      expected_results_json,stop_signals_json,expected_checks_json,constraints_json,source_refs_json,build_task_ids_json,
      build_fingerprints_json,map_revision,confidence_json,evaluation_json,status_reason,supersedes_version,verified_at,created_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const evaluationAt = evaluationNow.toISOString();
    insertLowerQuality.run(
      lowerQualitySkillId, 1, f.project, currentCodebaseMapIdentity(f.root).root_key, "ATOMIC", String(candidate.task_class), "VERIFIED",
      JSON.stringify(candidate.applicability && (candidate.applicability as Record<string, unknown>).trigger_tokens),
      JSON.stringify(candidate.applicability && (candidate.applicability as Record<string, unknown>).preconditions),
      JSON.stringify([{ action: "tool_execution", tool: "fixture.low-quality", command_hash: "low-quality", position: 0 }]),
      JSON.stringify(["registered verification passes"]), JSON.stringify(["stop on mismatch"]), JSON.stringify(["registered check"]), JSON.stringify([]),
      JSON.stringify(["low-quality-source"]), JSON.stringify(["low-quality-build"]), JSON.stringify(["low-quality-fingerprint"]), currentCodebaseMapIdentity(f.root).revision,
      JSON.stringify({ independent_build_tasks: 2 }), JSON.stringify({ status: "PASS", promotion_eligible: true, corpus_kind: "real_world", held_out: true, corpus_id: "low-quality-corpus", corpus_sha256: "a".repeat(64), evaluation_algorithm_version: "verified-experience-loop-v1-hardening-1", split_algorithm: "sha256(fingerprint)%10-v1", split_seed: "verified-experience-loop-v1-split-seed-1", metrics: { held_out_cases: 0, recommended_held_out_cases: 0, held_out_precision: 1, inapplicable_recommendation_rate: 0, stale_recommendation_rate: 0, wrong_scope_rate: 0, failed_verified_cases: 0, unverified_success_claims: 0, incomplete_held_out_cases: 0, unproven_recommendations: 0 }, thresholds: { minimum_held_out_cases: 0, minimum_recommended_held_out_cases: 0, minimum_held_out_precision: 0, maximum_inapplicable_rate: 1, maximum_stale_rate: 1, maximum_wrong_scope_rate: 1 }, splits: { build: 0, tuning: 0, held_out: 0, leakage: [] }, cases: [] }),
      "fixture low quality verified procedure", null, evaluationAt, evaluationAt, evaluationAt,
    );
    f.experience.db.prepare(`INSERT INTO experience_skill_evidence(skill_id,version,evidence_id,evidence_role,project,root_key,plan_id,task_id,run_id,task_fingerprint,outcome,provenance_json,created_at)
      VALUES(?,1,?,'COUNTEREXAMPLE',?,?,?,?,?,?,?, ?,?)`).run(
      lowerQualitySkillId, "low-counterexample", f.project, currentCodebaseMapIdentity(f.root).root_key, "low-plan", "low-task", "low-run", "low-fingerprint", "FAIL", JSON.stringify({ source: "fixture" }), evaluationAt,
    );
    const ordered = searchVerifiedExperienceSkills(f.experience, { task: taskInput(2001).prompt, project: f.project, root: f.root, now: evaluationNow });
    const orderedIds = (ordered.results as Array<Record<string, unknown>>).map((item) => item.skill_id);
    assert.equal(orderedIds[0], candidate.skill_id);
    const lowerQuality = (ordered.results as Array<Record<string, unknown>>).find((item) => item.skill_id === lowerQualitySkillId);
    assert.equal(lowerQuality, undefined);
    assert.ok((ordered.suppressed as Array<Record<string, unknown>>).some((item) => item.skill_id === lowerQualitySkillId && item.reason === "evaluation_metrics_missing"));
    const invalidDiagnostic = getExperienceSkill(f.experience, { skillId: lowerQualitySkillId, project: f.project, root: f.root });
    assert.equal((invalidDiagnostic.skill as Record<string, unknown>).status, "BLOCKED");
    assert.equal(invalidDiagnostic.persisted_status, "VERIFIED");
    assert.equal(invalidDiagnostic.effective_status, "BLOCKED");
    const unrelatedTask = searchVerifiedExperienceSkills(f.experience, {
      task: "Change the mobile layout spacing and CSS palette.", project: f.project, root: f.root,
    });
    assert.equal(unrelatedTask.status, "NO_VERIFIED_MATCH");
    const wrongProject = searchVerifiedExperienceSkills(f.experience, {
      task: taskInput(2001).prompt,
      project: `${f.project}-other`, root: f.root,
    });
    assert.equal(wrongProject.status, "NO_VERIFIED_MATCH");
    const staleVerification = searchVerifiedExperienceSkills(f.experience, {
      task: taskInput(2001).prompt,
      project: f.project, root: f.root,
      now: new Date(Date.now() + 91 * 24 * 60 * 60 * 1000),
    });
    assert.equal(staleVerification.status, "NO_VERIFIED_MATCH");
    assert.ok((staleVerification.suppressed as Array<Record<string, unknown>>).some((item) => item.reason === "stale_verification"));

    assert.equal((f.experience.db.prepare("SELECT status FROM experience_skill_procedures WHERE skill_id=? AND version=?").get(candidate.skill_id, candidate.version) as { status: string }).status, "VERIFIED");
    f.experience.db.exec("CREATE TRIGGER fixture_evaluation_write_failure BEFORE INSERT ON experience_skill_evaluations BEGIN SELECT RAISE(ABORT, 'fixture evaluation write failure'); END;");
    const downstreamFailure = evaluateExperienceSkill(f.experience, f.panic, { skillId: String(candidate.skill_id), project: f.project, root: f.root, now: evaluationNow });
    assert.equal(downstreamFailure.status, "BLOCKED");
    assert.match(String(downstreamFailure.reason), /evaluation failed before a verdict was recorded/u);
    assert.equal((f.experience.db.prepare("SELECT status FROM experience_skill_procedures WHERE skill_id=? AND version=?").get(candidate.skill_id, candidate.version) as { status: string }).status, "BLOCKED");
  } finally { f.close(); }
});

test("composite evaluation records source lineage, excludes source evidence, and remains blocked without held-out observations", () => {
  const f = fixture("composite-heldout");
  try {
    experienceSkillStats(f.experience, f.project);
    const identity = currentCodebaseMapIdentity(f.root);
    assert.equal(identity.freshness, "CURRENT");
    const now = new Date().toISOString();
    const global = ["Project and root scope must match exactly.", "The Codebase Map must be current and match the recorded map revision.", "The task must match every trigger token."];
    const insert = f.experience.db.prepare(`INSERT INTO experience_skill_procedures(
      skill_id,version,project,root_key,procedure_kind,task_class,status,trigger_tokens_json,preconditions_json,steps_json,
      expected_results_json,stop_signals_json,expected_checks_json,constraints_json,source_refs_json,build_task_ids_json,
      build_fingerprints_json,map_revision,confidence_json,evaluation_json,status_reason,supersedes_version,verified_at,created_at,updated_at
    ) VALUES(?,1,?,?,'ATOMIC',?,'CANDIDATE',?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,NULL,NULL,?,?)`);
    const evidence = f.experience.db.prepare(`INSERT INTO experience_skill_evidence(
      skill_id,version,evidence_id,evidence_role,project,root_key,plan_id,task_id,run_id,task_fingerprint,outcome,provenance_json,created_at
    ) VALUES(?,1,?,'BUILD',?,?,?, ?,?,?, 'PASS',?,?)`);
    const sources = [
      { id: `skill_${"a".repeat(24)}`, trigger: "auth", prerequisite: global, result: "auth inspected", task: "task-auth", run: "run-auth", fingerprint: sha256Hex("fingerprint-auth"), tool: "fixture.reader" },
      { id: `skill_${"b".repeat(24)}`, trigger: "token", prerequisite: ["auth inspected", ...global], result: "token checked", task: "task-token", run: "run-token", fingerprint: sha256Hex("fingerprint-token"), tool: "fixture.checker" },
    ];
    for (let index = 0; index < sources.length; index += 1) {
      const source = sources[index]!;
      const triggers = ["auth", "token"];
      const steps = [{ action: "tool_execution", tool: source.tool, command_hash: "synthetic-hash", position: 0 }];
      insert.run(
        source.id, f.project, identity.root_key, `${source.trigger} token task`, JSON.stringify(triggers), JSON.stringify(source.prerequisite), JSON.stringify(steps),
        JSON.stringify([source.result]), JSON.stringify([]), JSON.stringify([]), JSON.stringify([]), JSON.stringify([]), JSON.stringify([source.task]),
        JSON.stringify([source.fingerprint]), identity.revision, "{}", now, now,
      );
      const stored = f.experience.db.prepare("SELECT map_revision FROM experience_skill_procedures WHERE skill_id=? AND version=1").get(source.id) as { map_revision: unknown };
      assert.equal(stored.map_revision, identity.revision);
      evidence.run(source.id, `sref_${index}${"c".repeat(20)}`, f.project, identity.root_key, `plan-${index}`, source.task, source.run, source.fingerprint, JSON.stringify({ source: "synthetic-fixture", source_ref: `evidence_composite_${index}`, evidence_level: "independently_observed", analysis_id: `analysis-composite-${index}`, logical_task_key: `logical-composite-${index}` }), now);
    }
    const composed = composeExperienceSkills(f.experience, { skillIds: sources.map((item) => item.id), project: f.project, root: f.root });
    assert.equal(composed.status, "CANDIDATE");
    const skill = composed.skill as Record<string, unknown>;
    assert.equal(skill.procedure_kind, "COMPOSITE");
    assert.equal(((skill.evidence as Record<string, unknown>).references as unknown[]).length, 2);
    assert.ok((composed.checked_invariants as string[]).includes("BBDB-EXPERIENCE-002"));

    f.experience.db.prepare("UPDATE experience_skill_procedures SET constraints_json=? WHERE skill_id=? AND version=1")
      .run(JSON.stringify(["violates BBDB-EXPERIENCE-002"]), sources[0]!.id);
    const invariantConflict = composeExperienceSkills(f.experience, { skillIds: sources.map((item) => item.id), project: f.project, root: f.root });
    assert.equal(invariantConflict.status, "BLOCKED");
    assert.ok((invariantConflict.conflicts as string[]).some((item) => item.includes("BBDB-EXPERIENCE-002")));

    const evaluated = evaluateExperienceSkill(f.experience, f.panic, { skillId: String(skill.skill_id), project: f.project, root: f.root, minimumHeldOutCases: 3 });
    assert.equal(evaluated.status, "BLOCKED");
    assert.equal(evaluated.promotion_eligible, false);
    assert.equal((evaluated.composition_exclusions as Record<string, unknown>).source_task_fingerprints, 2);
    assert.equal(((evaluated.report as Record<string, unknown>).metrics as Record<string, unknown>).held_out_cases, 0);

    const forgedManifest = JSON.stringify({
      status: "PASS", promotion_eligible: true, corpus_kind: "real_world", held_out: true,
      corpus_id: "composite-lineage-fixture", corpus_sha256: "a".repeat(64),
      evaluation_algorithm_version: "verified-experience-loop-v1-hardening-1",
      split_algorithm: "sha256(fingerprint)%10-v1", split_seed: "verified-experience-loop-v1-split-seed-1",
      metrics: {
        eligible_episodes: 3, independent_task_ids: 3, independent_task_bundles: 3,
        held_out_cases: 3, recommended_held_out_cases: 3, held_out_precision: 1,
        inapplicable_recommendation_rate: 0, stale_recommendation_rate: 0, wrong_scope_rate: 0,
        failed_verified_cases: 0, unverified_success_claims: 0, incomplete_held_out_cases: 0, unproven_recommendations: 0,
      },
      thresholds: { minimum_held_out_cases: 3, minimum_recommended_held_out_cases: 3, minimum_held_out_precision: 1, maximum_inapplicable_rate: 0, maximum_stale_rate: 0, maximum_wrong_scope_rate: 0 },
      splits: { build: 0, tuning: 0, held_out: 3, leakage: [] }, cases: [{ split: "held_out" }],
    });
    f.experience.db.prepare("UPDATE experience_skill_procedures SET status='VERIFIED',evaluation_json=? WHERE skill_id=? AND version=1").run(forgedManifest, skill.skill_id);
    f.experience.db.prepare("UPDATE experience_skill_procedures SET status='DEPRECATED' WHERE skill_id=? AND version=1").run(sources[0]!.id);
    const lineageSuppressed = getExperienceSkill(f.experience, { skillId: String(skill.skill_id), project: f.project, root: f.root });
    assert.deepEqual(lineageSuppressed.verification_eligibility, { eligible: false, reason: "composition_source_lifecycle_invalid" });
  } finally { f.close(); }
});

test("offline skill evaluation requires exact applied steps, objective success, and distinct held-out tasks", () => {
  const makeCase = (id: string, fingerprint: string, overrides: Partial<ExperienceSkillCase> = {}): ExperienceSkillCase => ({
    id, taskId: id, taskFingerprint: fingerprint, split: "held_out", project: "fixture-project", rootKey: "fixture-root",
    applicable: true, recommended: true, scopeMatched: true, fresh: true, preconditionsMet: true,
    expectedSteps: ["inspect", "test"], observedSteps: ["inspect", "test"], outcome: "PASS", objectiveEvidence: true,
    applied: true, independent: true, source: "synthetic", attempts: 0, ...overrides,
  });
  const heldOutCases = [
    makeCase("task-a", "fingerprint-a"), makeCase("task-b", "fingerprint-b"), makeCase("task-c", "fingerprint-c"),
  ];
  const passing = evaluateExperienceSkills(heldOutCases, { corpusId: "vel-synthetic-pass", corpusKind: "synthetic", candidateCount: 1, verifiedCandidateCount: 1 });
  assert.equal(passing.status, "PASS");
  assert.equal(passing.promotion_eligible, false);
  assert.equal(passing.real_provider_e2e, "BLOCKED");
  const baseline = evaluateExperienceSkills([
    ...heldOutCases.map((item, index) => ({
      ...item,
      recommended: false,
      expectedSteps: ["baseline", "steps"],
    })),
  ], { corpusId: "vel-synthetic-pass", corpusKind: "synthetic", candidateCount: 0 });
  assert.equal(baseline.corpus_sha256, passing.corpus_sha256);
  const changedGroundTruth = evaluateExperienceSkills([
    { ...heldOutCases[0]!, successCriteria: ["different criterion"] }, ...heldOutCases.slice(1),
  ], { corpusId: "vel-synthetic-pass", corpusKind: "synthetic", candidateCount: 1, verifiedCandidateCount: 1 });
  assert.notEqual(changedGroundTruth.corpus_sha256, passing.corpus_sha256);
  const noRecommendation = evaluateExperienceSkills(heldOutCases.map((item) => ({ ...item, recommended: false })), {
    corpusId: "vel-synthetic-no-recommendation", corpusKind: "synthetic", candidateCount: 1,
  });
  assert.equal(noRecommendation.status, "INCONCLUSIVE");
  assert.equal(noRecommendation.metrics.held_out_precision, null);

  const sparseRecommendations = evaluateExperienceSkills([
    makeCase("task-a", "fingerprint-a"),
    makeCase("task-b", "fingerprint-b", { recommended: false }),
    makeCase("task-c", "fingerprint-c", { recommended: false }),
  ], { corpusId: "vel-synthetic-sparse-recommendations", corpusKind: "synthetic", candidateCount: 1 });
  assert.equal(sparseRecommendations.status, "INCONCLUSIVE");
  assert.equal(sparseRecommendations.metrics.held_out_cases, 3);
  assert.equal(sparseRecommendations.metrics.recommended_held_out_cases, 1);
  assert.equal(sparseRecommendations.promotion_eligible, false);

  const mismatch = evaluateExperienceSkills([
    makeCase("task-a", "fingerprint-a"), makeCase("task-b", "fingerprint-b"),
    makeCase("task-c", "fingerprint-c", { observedSteps: ["inspect", "skip-test"], applied: false }),
  ], { corpusId: "vel-synthetic-mismatch", corpusKind: "synthetic", candidateCount: 1 });
  assert.equal(mismatch.status, "FAIL");
  assert.equal((mismatch.metrics.held_out_precision ?? 1) < 1, true);

  const duplicate = evaluateExperienceSkills([
    makeCase("task-a", "same-fingerprint"), makeCase("task-b", "same-fingerprint"), makeCase("task-c", "third-fingerprint"),
  ], { corpusId: "vel-synthetic-duplicate", corpusKind: "synthetic", candidateCount: 1 });
  assert.equal(duplicate.status, "INCONCLUSIVE");
  assert.ok(duplicate.splits.leakage.some((item) => item.startsWith("duplicate_task_fingerprint:")));

  const failedTest = evaluateExperienceSkills([
    makeCase("task-a", "fingerprint-a"), makeCase("task-b", "fingerprint-b"),
    makeCase("task-c", "fingerprint-c", { outcome: "FAIL" }),
  ], { corpusId: "vel-synthetic-failure", corpusKind: "synthetic", candidateCount: 1 });
  assert.equal(failedTest.status, "FAIL");
  assert.equal(failedTest.promotion_eligible, false);
  assert.equal(failedTest.metrics.failed_verified_cases, 1);

  const forgedApplied = evaluateExperienceSkills([
    makeCase("task-a", "fingerprint-a"), makeCase("task-b", "fingerprint-b"),
    makeCase("task-c", "fingerprint-c", { observedSteps: ["inspect", "skip-test"], applied: true }),
  ], { corpusId: "vel-synthetic-forged-applied", corpusKind: "synthetic", candidateCount: 1 });
  assert.equal(forgedApplied.status, "FAIL");
  assert.equal(forgedApplied.metrics.held_out_precision, 2 / 3);
  assert.equal(forgedApplied.promotion_eligible, false);

  const unrelatedFailure = evaluateExperienceSkills([
    makeCase("task-a", "fingerprint-a"), makeCase("task-b", "fingerprint-b"),
    makeCase("task-c", "fingerprint-c", { observedSteps: ["different", "procedure"], applied: true, outcome: "FAIL" }),
  ], { corpusId: "vel-synthetic-unrelated-failure", corpusKind: "synthetic", candidateCount: 1 });
  assert.equal(unrelatedFailure.metrics.failed_verified_cases, 0);
  assert.equal(unrelatedFailure.promotion_eligible, false);

  const heldOutFingerprint = (seed: string): string => {
    for (let index = 0; index < 10000; index += 1) {
      const candidate = sha256Hex(index === 0 ? seed : `${seed}-held-out-${index}`);
      if (experienceSplitForFingerprint(candidate) === "held_out") return candidate;
    }
    throw new Error(`could not derive a held-out fixture fingerprint for ${seed}`);
  };
  const makeRegisteredCase = (id: string, fingerprint: string, logicalTaskKey = id, overrides: Partial<ExperienceSkillCase> = {}): ExperienceSkillCase => makeCase(id, heldOutFingerprint(fingerprint), {
    project: "registered-project", rootKey: "registered-root", source: "registered", planId: `plan-${id}`, runId: `run-${id}`, analysisId: `analysis-${id}`,
    logicalTaskKey, evidenceRefs: [`evidence_${id}`], provenanceComplete: true, recommendationSource: "evaluation_only", ...overrides,
  });
  const registeredPassing = evaluateExperienceSkills([
    makeRegisteredCase("r1", "registered-fingerprint-a"), makeRegisteredCase("r2", "registered-fingerprint-b"), makeRegisteredCase("r3", "registered-fingerprint-c"),
  ], { corpusId: "vel-real-provenance", corpusKind: "real_world", candidateCount: 1 });
  assert.equal(registeredPassing.status, "PASS");
  assert.equal(registeredPassing.promotion_eligible, true);
  assert.equal(registeredPassing.evaluation_algorithm_version.length > 0, true);
  assert.equal(registeredPassing.split_seed.length > 0, true);
  const registeredReplay = evaluateExperienceSkills([
    makeRegisteredCase("r1", "registered-fingerprint-a"), makeRegisteredCase("r2", "registered-fingerprint-b"), makeRegisteredCase("r3", "registered-fingerprint-c"),
  ], { corpusId: "vel-real-provenance", corpusKind: "real_world", candidateCount: 1 });
  assert.equal(registeredReplay.corpus_sha256, registeredPassing.corpus_sha256);
  assert.deepEqual(registeredReplay.metrics, registeredPassing.metrics);

  const splitMismatch = evaluateExperienceSkills([
    makeRegisteredCase("split-mismatch-a", "split-mismatch-a", "split-mismatch-a", { split: "build" }),
    makeRegisteredCase("split-mismatch-b", "split-mismatch-b"),
    makeRegisteredCase("split-mismatch-c", "split-mismatch-c"),
  ], { corpusId: "vel-real-split-mismatch", corpusKind: "real_world", candidateCount: 1 });
  assert.equal(splitMismatch.status, "INCONCLUSIVE");
  assert.ok(splitMismatch.splits.leakage.some((item) => item.startsWith("split_assignment_mismatch:")));

  const missingProvenance = evaluateExperienceSkills([
    makeRegisteredCase("missing", "missing-fingerprint", "missing", { evidenceRefs: [], provenanceComplete: false }),
    makeRegisteredCase("r2", "registered-fingerprint-b"), makeRegisteredCase("r3", "registered-fingerprint-c"),
  ], { corpusId: "vel-real-missing-provenance", corpusKind: "real_world", candidateCount: 1 });
  assert.equal(missingProvenance.status, "INCONCLUSIVE");
  assert.equal(missingProvenance.promotion_eligible, false);
  assert.ok(missingProvenance.splits.leakage.some((item) => item.startsWith("missing_provenance:")));

  const invalidFingerprint = evaluateExperienceSkills([
    makeRegisteredCase("invalid-fingerprint", "invalid-fingerprint", "invalid-fingerprint", { taskFingerprint: "", split: "held_out" }),
    makeRegisteredCase("r2", "registered-fingerprint-b"), makeRegisteredCase("r3", "registered-fingerprint-c"),
  ], { corpusId: "vel-real-invalid-fingerprint", corpusKind: "real_world", candidateCount: 1 });
  assert.equal(invalidFingerprint.status, "INCONCLUSIVE");
  assert.ok(invalidFingerprint.splits.leakage.some((item) => item.startsWith("invalid_task_fingerprint:")));
  assert.equal(invalidFingerprint.promotion_eligible, false);

  const incompleteHeldOut = evaluateExperienceSkills([
    makeRegisteredCase("r1", "registered-fingerprint-a"), makeRegisteredCase("r2", "registered-fingerprint-b"),
    makeRegisteredCase("incomplete", "registered-fingerprint-incomplete", "incomplete", { objectiveEvidence: false, preconditionsMet: false, outcome: "UNVERIFIED" }),
  ], { corpusId: "vel-real-incomplete", corpusKind: "real_world", candidateCount: 1 });
  assert.equal(incompleteHeldOut.status, "INCONCLUSIVE");
  assert.equal(incompleteHeldOut.metrics.incomplete_held_out_cases, 1);
  assert.equal(incompleteHeldOut.promotion_eligible, false);

  const logicalLeakage = evaluateExperienceSkills([
    makeRegisteredCase("same-content-a", "logical-fingerprint-a", "same-logical-task"),
    makeRegisteredCase("same-content-b", "logical-fingerprint-b", "same-logical-task"),
    makeRegisteredCase("independent", "logical-fingerprint-c", "independent-logical-task"),
  ], { corpusId: "vel-real-logical-leakage", corpusKind: "real_world", candidateCount: 1 });
  assert.equal(logicalLeakage.status, "INCONCLUSIVE");
  assert.ok(logicalLeakage.splits.leakage.some((item) => item.startsWith("duplicate_logical_task:")));

  const duplicateRunAndEvidence = evaluateExperienceSkills([
    makeRegisteredCase("run-a", "run-fingerprint-a", "run-a", { runId: "same-run", evidenceRefs: ["evidence_shared"] }),
    makeRegisteredCase("run-b", "run-fingerprint-b", "run-b", { runId: "same-run", evidenceRefs: ["evidence_shared"] }),
    makeRegisteredCase("run-c", "run-fingerprint-c", "run-c"),
  ], { corpusId: "vel-real-run-duplicate", corpusKind: "real_world", candidateCount: 1 });
  assert.equal(duplicateRunAndEvidence.status, "INCONCLUSIVE");
  assert.ok(duplicateRunAndEvidence.splits.leakage.some((item) => item.startsWith("duplicate_run:")));
  assert.ok(duplicateRunAndEvidence.splits.leakage.some((item) => item.startsWith("duplicate_evidence_ref:")));
  assert.throws(
    () => evaluateExperienceSkills(heldOutCases, { corpusId: "vel-threshold-bypass", corpusKind: "synthetic", thresholds: { minimumHeldOutPrecision: 0.95 } }),
    /minimumHeldOutPrecision must be from 1 through 1/u,
  );
});
