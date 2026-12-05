import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

import { refreshCodebaseMap } from "../src/core/codebase-map.ts";
import { currentCodebaseMapIdentity } from "../src/core/context-compiler.ts";
import { openExperienceStore } from "../src/core/experience.ts";
import {
  acceptSkillEvolutionCandidate,
  ensureProceduralSkillStorage,
  evolveProceduralSkill,
  recordSkillExecutionOutcome,
  rejectSkillEvolutionCandidate,
  rollbackProceduralSkillVersion,
  searchProceduralSkills,
  validateSkillEvolutionCandidate,
} from "../src/core/procedural-skills.ts";

function fixture(label: string) {
  const base = mkdtempSync(join(tmpdir(), `bbdb-skill-evolution-${label}-`));
  const root = join(base, "project");
  const map = join(base, "map");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(map, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "skill-evolution-fixture", type: "module" }), "utf8");
  writeFileSync(join(root, "src", "resolver.ts"), "export function parse(value: string): string { return value.trim(); }\n", "utf8");
  const previous = process.env.BBDB_CODEBASE_MAP_DIR;
  process.env.BBDB_CODEBASE_MAP_DIR = map;
  assert.equal(refreshCodebaseMap(root, { cacheDir: map, rebuild: true }).status, "PASS");
  const store = openExperienceStore({ path: join(base, "experience.sqlite"), root });
  ensureProceduralSkillStorage(store);
  const identity = currentCodebaseMapIdentity(root);
  const skillId = `pskill_${"e".repeat(24)}`;
  const payload = {
    format: "blackbird-procedural-skill-v1",
    format_version: 1,
    identity: { skill_id: skillId, name: "Resolver recovery", description: "Recover parser state", category: "resolver" },
    applicability: {
      task_type: ["resolver"], signals: ["resolver", "parser"], related_errors: ["missing-parser-state"], files: ["src/resolver.ts"], symbols: ["parse"], tests: [],
      preconditions: ["Project scope must match exactly."], forbidden: ["Do not bypass verification."], required_tools: ["read", "test"], project: basename(root), root_key: identity.root_key, map_revision: identity.revision,
    },
    inputs: { required: ["parser state"], state: ["current task"], configuration: [], checks_before_start: ["Verify project scope"] },
    procedure: {
      steps: [{ id: "step-1", position: 1, goal: "Inspect parser state", action: "Inspect parser state", tool_hints: ["read"], inputs: [], expected_observation: "parser state is available", success_criteria: ["state observed"], failure_signals: ["missing-parser-state"], failure_branch: "Pause and investigate.", evidence_refs: ["ev-base"] }],
      expected_results: ["parser state is available"], completion_criteria: ["resolver check passes"], verification_checks: ["resolver check passes"],
    },
    recovery: { known_failures: [], alternatives: [], stop_conditions: ["Stop when scope is stale."], rollback: [], refuse_when: ["Required tools are unavailable"] },
    evidence: { investigation_id: "investigation-base", observation_ids: [], probe_ids: [], causal_link_ids: [], memory_refs: [], source_refs: ["ev-base"], revision: identity.revision, counterevidence: [] },
    unresolved_questions: [],
  };
  store.db.prepare(`INSERT INTO experience_skill_procedures(
    skill_id,version,project,root_key,procedure_kind,task_class,status,trigger_tokens_json,preconditions_json,steps_json,
    expected_results_json,stop_signals_json,expected_checks_json,constraints_json,source_refs_json,build_task_ids_json,
    build_fingerprints_json,map_revision,confidence_json,evaluation_json,status_reason,supersedes_version,verified_at,created_at,updated_at,
    procedural_format,procedural_root,procedural_name,procedural_category,procedural_status,procedural_payload_json,
    procedural_source_investigation_id,procedural_source_memory_refs_json
  ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    skillId, 1, basename(root), identity.root_key, "ATOMIC", "resolver", "VERIFIED", JSON.stringify(["resolver", "parser"]), JSON.stringify(payload.applicability.preconditions), JSON.stringify(payload.procedure.steps),
    JSON.stringify(payload.procedure.expected_results), JSON.stringify(payload.recovery.stop_conditions), JSON.stringify(payload.procedure.verification_checks), JSON.stringify(payload.recovery.refuse_when), JSON.stringify(["ev-base"]), JSON.stringify(["task-base"]), JSON.stringify(["fingerprint-base"]), identity.revision,
    JSON.stringify({ independent_sources: 2 }), JSON.stringify({ status: "PASS", promotion_eligible: true }), "fixture verified", null, new Date("2026-10-28T00:00:00.000Z").toISOString(), new Date("2026-10-28T00:00:00.000Z").toISOString(), new Date("2026-10-28T00:00:00.000Z").toISOString(),
    "blackbird-procedural-skill-v1", root, "Resolver recovery", "resolver", "VERIFIED", JSON.stringify(payload), "investigation-base", JSON.stringify([]),
  );
  return {
    base, root, map, project: basename(root), store, skillId, version: 1,
    identity: { project: basename(root), root, session_id: "evolution-session", investigation_id: "investigation-run", revision: identity.revision },
    close() { store.close(); if (previous === undefined) delete process.env.BBDB_CODEBASE_MAP_DIR; else process.env.BBDB_CODEBASE_MAP_DIR = previous; rmSync(base, { recursive: true, force: true }); },
  };
}

function registerEvidence(
  f: { store: ReturnType<typeof fixture>["store"]; root: string; project: string; skillId: string },
  sourceRef: string,
  role: "BUILD" | "HELD_OUT" | "COUNTEREXAMPLE" = "BUILD",
  outcome = "PASS",
  evidenceLevel = "independently_observed",
  binding: Partial<{ taskId: string; runId: string; sessionId: string; investigationId: string; revision: string; stepId: string; stepPosition: number }> = {},
) {
  const identity = currentCodebaseMapIdentity(f.root);
  const taskId = binding.taskId ?? `task-${sourceRef}`;
  const runId = binding.runId ?? `run-${sourceRef}`;
  const sessionId = binding.sessionId ?? "evolution-session";
  const investigationId = binding.investigationId ?? "investigation-run";
  const revision = binding.revision ?? identity.revision;
  const stepId = binding.stepId ?? "step-1";
  const stepPosition = binding.stepPosition ?? 1;
  f.store.db.prepare(`INSERT OR IGNORE INTO experience_skill_evidence(
    skill_id,version,evidence_id,evidence_role,project,root_key,plan_id,task_id,run_id,task_fingerprint,outcome,provenance_json,created_at
  ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    f.skillId, 1, sourceRef, role, f.project, identity.root_key, null, taskId, runId, `fingerprint-${sourceRef}`, outcome,
    JSON.stringify({ source: "registered-test-evidence", source_ref: sourceRef, evidence_level: evidenceLevel, skill_id: f.skillId, version: 1, session_id: sessionId, investigation_id: investigationId, task_id: taskId, run_id: runId, revision, step_id: stepId, step_position: stepPosition }), new Date("2026-10-28T00:30:00.000Z").toISOString(),
  );
}

function failure(store: ReturnType<typeof fixture>["store"], identity: ReturnType<typeof fixture>["identity"], skillId: string, run: string, evidence: string) {
  registerEvidence({ store, root: identity.root, project: identity.project, skillId }, evidence, "BUILD", "FAIL", "independently_observed", { taskId: `task-${run}`, runId: run });
  return recordSkillExecutionOutcome(store, {
    ...identity, skill_id: skillId, version: 1, outcome: "FAIL", source_kind: "execution_bridge", source_ref: run, investigation_id: identity.investigation_id, revision: identity.revision,
    run_id: run, task_id: `task-${run}`, step_id: "step-1", step_position: 1, error_signature: "missing-parser-state", workaround: "refresh parser state",
    evidence_refs: [evidence], expected_result_confirmed: false, verification_passed: false, step_effect: "BLOCKED", now: new Date("2026-10-28T01:00:00.000Z"),
  });
}

function propose(f: ReturnType<typeof fixture>) {
  failure(f.store, f.identity, f.skillId, "run-a", "ev-a");
  failure(f.store, f.identity, f.skillId, "run-b", "ev-b");
  failure(f.store, f.identity, f.skillId, "run-c", "ev-c");
  return evolveProceduralSkill(f.store, { ...f.identity, skill_id: f.skillId, version: 1, now: new Date("2026-10-28T02:00:00.000Z") });
}

test("execution outcomes are version scoped, provenance linked, deduplicated, and do not infer PASS", () => {
  const f = fixture("outcome");
  try {
    registerEvidence(f, "ev-pass");
    const first = recordSkillExecutionOutcome(f.store, { ...f.identity, skill_id: f.skillId, version: 1, outcome: "PASS", source_kind: "execution_bridge", source_ref: "run-pass", run_id: "run-pass", task_id: "task-run-pass", step_id: "step-1", step_position: 1, evidence_refs: ["ev-pass"], expected_result_confirmed: false, verification_passed: false, now: new Date("2026-10-28T01:00:00.000Z") });
    assert.equal(first.status, "RECORDED");
    assert.equal(first.verification_passed, false);
    assert.equal(first.learning_eligible, false);
    const duplicate = recordSkillExecutionOutcome(f.store, { ...f.identity, skill_id: f.skillId, version: 1, outcome: "PASS", source_kind: "execution_bridge", source_ref: "run-pass", run_id: "run-pass", task_id: "task-run-pass", step_id: "step-1", step_position: 1, evidence_refs: ["ev-pass"], expected_result_confirmed: false, verification_passed: false, now: new Date("2026-10-28T02:00:00.000Z") });
    assert.equal(duplicate.status, "DUPLICATE");
  } finally { f.close(); }
});

test("repeating one source reference across runs does not create independent learning signal", () => {
  const f = fixture("same-source");
  try {
    for (const [index, run] of ["run-a", "run-b", "run-c"].entries()) {
      registerEvidence(f, `ev-same-${index}`, "BUILD", "FAIL");
      const outcome = recordSkillExecutionOutcome(f.store, {
        ...f.identity, skill_id: f.skillId, version: 1, outcome: "FAIL", source_kind: "execution_bridge", source_ref: "same-source-ref", investigation_id: f.identity.investigation_id, revision: f.identity.revision,
        run_id: run, task_id: `task-${run}`, step_id: "step-1", error_signature: "missing-parser-state", workaround: "refresh parser state",
        evidence_refs: [`ev-same-${index}`], expected_result_confirmed: false, verification_passed: false, step_effect: "BLOCKED",
      });
      assert.equal(outcome.status, "RECORDED");
    }
    const evolution = evolveProceduralSkill(f.store, { ...f.identity, skill_id: f.skillId, version: 1, now: new Date("2026-10-28T02:00:00.000Z") });
    assert.equal(evolution.status, "ABORTED");
    assert.match(String((evolution.candidate as Record<string, unknown>)?.reason ?? evolution.reason), /INSUFFICIENT|INDEPENDENT/u);
  } finally { f.close(); }
});

test("registered evidence must bind to the exact execution identity", () => {
  const f = fixture("evidence-binding");
  try {
    for (const [index, run] of ["run-a", "run-b", "run-c"].entries()) {
      const evidence = `ev-mismatch-${index}`;
      registerEvidence(f, evidence, "BUILD", "FAIL");
      const recorded = recordSkillExecutionOutcome(f.store, {
        ...f.identity, skill_id: f.skillId, version: 1, outcome: "FAIL", source_kind: "execution_bridge", source_ref: run,
        investigation_id: f.identity.investigation_id, task_id: `task-${run}`, run_id: run, revision: f.identity.revision, step_id: "step-1", step_position: 1,
        error_signature: "missing-parser-state", workaround: "refresh parser state", evidence_refs: [evidence], step_effect: "BLOCKED",
      });
      assert.equal(recorded.learning_eligible, false);
    }
    const evolution = evolveProceduralSkill(f.store, { ...f.identity, skill_id: f.skillId, version: 1, now: new Date("2026-10-28T02:00:00.000Z") });
    assert.equal(evolution.status, "ABORTED");
  } finally { f.close(); }
});

test("a bound independently observed FAIL reports a learning-eligible outcome", () => {
  const f = fixture("fail-eligibility");
  try {
    const first = failure(f.store, f.identity, f.skillId, "run-fail", "ev-fail");
    assert.equal(first.learning_eligible, true);
    const duplicate = failure(f.store, f.identity, f.skillId, "run-fail", "ev-fail");
    assert.equal(duplicate.status, "DUPLICATE");
    assert.equal(duplicate.learning_eligible, true);
  } finally { f.close(); }
});

test("model-assisted evolution is explicit and unavailable mode preserves signal without a procedure candidate", () => {
  const f = fixture("model-unavailable");
  try {
    const signal = propose(f);
    assert.equal(signal.status, "PROPOSED");
    const procedureCount = (f.store.db.prepare("SELECT COUNT(*) AS n FROM experience_skill_procedures WHERE skill_id=?").get(f.skillId) as { n: number }).n;
    const modelAttempt = evolveProceduralSkill(f.store, { ...f.identity, skill_id: f.skillId, version: 1, mode: "model-assisted", now: new Date("2026-10-28T02:00:00.000Z") });
    assert.equal(modelAttempt.status, "ABORTED");
    const candidate = modelAttempt.candidate as Record<string, unknown>;
    assert.equal(candidate.candidate_version, null);
    assert.match(String(candidate.reason), /MODEL_ASSISTED|provider/u);
    assert.equal((f.store.db.prepare("SELECT COUNT(*) AS n FROM experience_skill_procedures WHERE skill_id=?").get(f.skillId) as { n: number }).n, procedureCount);
  } finally { f.close(); }
});

test("repeated failure proposes a bounded candidate, rejects critical regression, and retains preferred source", () => {
  const f = fixture("reject");
  try {
    const proposed = propose(f);
    assert.equal(proposed.status, "PROPOSED");
    const candidate = proposed.candidate as Record<string, unknown>;
    const candidateId = String(candidate.candidate_id);
    const beforeValidation = searchProceduralSkills(f.store, { task: "resolver parser", project: f.project, root: f.root });
    assert.equal((beforeValidation.results as Array<Record<string, unknown>>)[0]?.version, 1);
    assert.equal((beforeValidation.results as Array<Record<string, unknown>>).some((item) => item.version === candidate.candidate_version), false);
    const inconclusive = validateSkillEvolutionCandidate(f.store, { ...f.identity, candidate_id: candidateId, now: new Date("2026-10-28T03:00:00.000Z") });
    assert.equal(inconclusive.status, "INCONCLUSIVE");
    registerEvidence(f, "held-a", "COUNTEREXAMPLE", "FAIL");
    registerEvidence(f, "held-b", "HELD_OUT", "PASS");
    const failed = validateSkillEvolutionCandidate(f.store, {
      ...f.identity, candidate_id: candidateId, scenarios: [
        { id: "held-a", source_ref: "held-a", outcome: "FAIL", independent: true, held_out: true, critical_regression: true },
        { id: "held-b", source_ref: "held-b", outcome: "PASS", independent: true, held_out: true },
      ], now: new Date("2026-10-28T04:00:00.000Z"),
    });
    assert.equal(failed.status, "FAIL");
    assert.equal((failed.candidate as Record<string, unknown>).status, "REJECTED");
    const search = searchProceduralSkills(f.store, { task: "resolver parser", project: f.project, root: f.root });
    assert.equal(search.status, "OK");
    assert.equal((search.results as Array<Record<string, unknown>>)[0]?.version, 1);
    const repeat = evolveProceduralSkill(f.store, { ...f.identity, skill_id: f.skillId, version: 1, now: new Date("2026-10-28T05:00:00.000Z") });
    assert.equal(repeat.status, "REJECTED_DUPLICATE");
  } finally { f.close(); }
});

test("independent held-out validation accepts a candidate atomically and rollback preserves history", () => {
  const f = fixture("accept");
  try {
    const proposed = propose(f);
    const candidateId = String((proposed.candidate as Record<string, unknown>).candidate_id);
    registerEvidence(f, "held-a", "HELD_OUT", "PASS");
    registerEvidence(f, "held-b", "HELD_OUT", "PASS");
    const validation = validateSkillEvolutionCandidate(f.store, {
      ...f.identity, candidate_id: candidateId, scenarios: [
        { id: "held-a", source_ref: "held-a", outcome: "PASS", independent: true, held_out: true },
        { id: "held-b", source_ref: "held-b", outcome: "PASS", independent: true, held_out: true },
      ], now: new Date("2026-10-28T03:00:00.000Z"),
    });
    assert.equal(validation.status, "PASS");
    const accepted = acceptSkillEvolutionCandidate(f.store, { ...f.identity, candidate_id: candidateId, now: new Date("2026-10-28T04:00:00.000Z") });
    assert.equal(accepted.status, "ACCEPTED");
    assert.equal((accepted.skill as Record<string, unknown>).version, 2);
    const search = searchProceduralSkills(f.store, { task: "resolver parser", project: f.project, root: f.root });
    assert.equal((search.results as Array<Record<string, unknown>>)[0]?.version, 2);
    assert.equal((f.store.db.prepare("SELECT status FROM experience_skill_procedures WHERE skill_id=? AND version=1").get(f.skillId) as { status: string }).status, "SUPERSEDED");
    const rollback = rollbackProceduralSkillVersion(f.store, { ...f.identity, skill_id: f.skillId, target_version: 1, reason: "regression observed after acceptance", now: new Date("2026-10-28T05:00:00.000Z") });
    assert.equal(rollback.status, "PROPOSED");
    assert.equal((rollback.candidate as Record<string, unknown>).source_version, 2);
    assert.equal((rollback.candidate as Record<string, unknown>).candidate_version, 3);
  } finally { f.close(); }
});

test("rejected edits require explicit reconsideration with genuinely new registered evidence", () => {
  const f = fixture("reconsideration");
  try {
    const proposed = propose(f);
    const candidateId = String((proposed.candidate as Record<string, unknown>).candidate_id);
    registerEvidence(f, "held-reject", "COUNTEREXAMPLE", "FAIL");
    const failed = validateSkillEvolutionCandidate(f.store, {
      ...f.identity, candidate_id: candidateId, scenarios: [{ id: "held-reject", source_ref: "held-reject", outcome: "FAIL", independent: true, held_out: true, critical_regression: true }],
      now: new Date("2026-10-28T03:00:00.000Z"),
    });
    assert.equal(failed.status, "FAIL");
    failure(f.store, f.identity, f.skillId, "run-d", "ev-d");
    const blocked = evolveProceduralSkill(f.store, { ...f.identity, skill_id: f.skillId, version: 1, now: new Date("2026-10-28T04:00:00.000Z") });
    assert.equal(blocked.status, "REJECTED_DUPLICATE");
    const unregistered = recordSkillExecutionOutcome(f.store, {
      ...f.identity, skill_id: f.skillId, version: 1, outcome: "FAIL", source_kind: "system", source_ref: "run-unregistered",
      task_id: "task-run-unregistered", run_id: "run-unregistered", step_id: "step-1", step_position: 1, error_signature: "missing-parser-state", workaround: "refresh parser state",
      evidence_refs: ["ev-unregistered"], step_effect: "BLOCKED",
    });
    assert.equal(unregistered.learning_eligible, false);
    const unregisteredRetry = evolveProceduralSkill(f.store, { ...f.identity, skill_id: f.skillId, version: 1, allow_reconsideration: true, new_evidence_refs: ["ev-unregistered"], now: new Date("2026-10-28T04:30:00.000Z") });
    assert.equal(unregisteredRetry.status, "ABORTED");
    assert.equal(unregisteredRetry.reason, "NEW_EVIDENCE_NOT_REGISTERED");
    const reconsidered = evolveProceduralSkill(f.store, { ...f.identity, skill_id: f.skillId, version: 1, allow_reconsideration: true, new_evidence_refs: ["ev-d"], now: new Date("2026-10-28T05:00:00.000Z") });
    assert.equal(reconsidered.status, "PROPOSED");
    const reopened = validateSkillEvolutionCandidate(f.store, {
      ...f.identity, candidate_id: candidateId, scenarios: [{ id: "held-recover", source_ref: "held-recover", outcome: "PASS", independent: true, held_out: true }],
      now: new Date("2026-10-28T06:00:00.000Z"),
    });
    assert.equal(reopened.status, "REJECTED");
  } finally { f.close(); }
});

test("unlinked and non-independent observations cannot drive evolution", () => {
  const f = fixture("linkage");
  try {
    registerEvidence(f, "ev-unlinked", "BUILD", "PASS");
    assert.throws(() => recordSkillExecutionOutcome(f.store, {
      ...f.identity, skill_id: f.skillId, version: 1, outcome: "PASS", source_kind: "execution_bridge", source_ref: "run-unlinked",
      evidence_refs: ["ev-unlinked"], expected_result_confirmed: true, verification_passed: true,
    }), /SKILL_EXECUTION_(?:LINKAGE|STEP_LINKAGE)_REQUIRED/u);
    assert.throws(() => recordSkillExecutionOutcome(f.store, {
      ...f.identity, skill_id: f.skillId, version: 1, outcome: "FAIL", source_kind: "execution_bridge", source_ref: "run-unknown-step",
      investigation_id: f.identity.investigation_id, task_id: "task-unknown-step", run_id: "run-unknown-step", revision: f.identity.revision, step_id: "step-does-not-exist", step_position: 1,
      evidence_refs: ["ev-unlinked"], step_effect: "BLOCKED",
    }), /SKILL_EXECUTION_STEP_LINKAGE_REQUIRED/u);
    for (const [index, run] of ["system-a", "system-b", "system-c"].entries()) {
      registerEvidence(f, `ev-system-${index}`, "BUILD", "FAIL");
      const recorded = recordSkillExecutionOutcome(f.store, {
        ...f.identity, skill_id: f.skillId, version: 1, outcome: "FAIL", source_kind: "system", source_ref: run,
        investigation_id: f.identity.investigation_id, task_id: `task-${run}`, run_id: run, revision: f.identity.revision, step_id: "step-1", step_position: 1,
        error_signature: "missing-parser-state", workaround: "refresh parser state", evidence_refs: [`ev-system-${index}`], step_effect: "BLOCKED",
      });
      assert.equal(recorded.learning_eligible, false);
    }
    const evolution = evolveProceduralSkill(f.store, { ...f.identity, skill_id: f.skillId, version: 1, now: new Date("2026-10-28T02:00:00.000Z") });
    assert.equal(evolution.status, "ABORTED");
  } finally { f.close(); }
});

test("unconfirmed PASS observations cannot masquerade as a redundant-step signal", () => {
  const f = fixture("unconfirmed-pass");
  try {
    for (const [index, run] of ["pass-a", "pass-b", "pass-c"].entries()) {
      const evidence = `ev-pass-no-verification-${index}`;
      registerEvidence(f, evidence, "BUILD", "PASS");
      const recorded = recordSkillExecutionOutcome(f.store, {
        ...f.identity, skill_id: f.skillId, version: 1, outcome: "PASS", source_kind: "execution_bridge", source_ref: run,
        task_id: `task-${run}`, run_id: run, step_id: "step-1", step_position: 1, step_effect: "NO_EFFECT",
        evidence_refs: [evidence], expected_result_confirmed: false, verification_passed: false,
      });
      assert.equal(recorded.learning_eligible, false);
    }
    const evolution = evolveProceduralSkill(f.store, { ...f.identity, skill_id: f.skillId, version: 1, now: new Date("2026-10-28T02:00:00.000Z") });
    assert.equal(evolution.status, "ABORTED");
    assert.match(String(evolution.reason ?? (evolution.candidate as Record<string, unknown>)?.reason), /INSUFFICIENT|INDEPENDENT/u);
    const unknown = fixture("unverified");
    try {
      for (const [index, run] of ["unknown-a", "unknown-b", "unknown-c"].entries()) {
        const evidence = `ev-unknown-${index}`;
        registerEvidence(unknown, evidence, "BUILD", "UNVERIFIED");
        const recorded = recordSkillExecutionOutcome(unknown.store, {
          ...unknown.identity, skill_id: unknown.skillId, version: 1, outcome: "UNVERIFIED", source_kind: "execution_bridge", source_ref: run,
          task_id: `task-${run}`, run_id: run, step_id: "step-1", step_position: 1, step_effect: "NO_EFFECT", evidence_refs: [evidence],
        });
        assert.equal(recorded.learning_eligible, false);
      }
      const unknownEvolution = evolveProceduralSkill(unknown.store, { ...unknown.identity, skill_id: unknown.skillId, version: 1, now: new Date("2026-10-28T02:00:00.000Z") });
      assert.equal(unknownEvolution.status, "ABORTED");
    } finally { unknown.close(); }
  } finally { f.close(); }
});

test("validation requires registered explicitly independent held-out evidence", () => {
  const f = fixture("verifier-gate");
  try {
    const proposed = propose(f);
    const candidateId = String((proposed.candidate as Record<string, unknown>).candidate_id);
    registerEvidence(f, "wrong-role", "COUNTEREXAMPLE", "FAIL");
    registerEvidence(f, "caller-row", "HELD_OUT", "PASS", "caller_reported");
    const validation = validateSkillEvolutionCandidate(f.store, {
      ...f.identity, candidate_id: candidateId, scenarios: [
        { id: "wrong-role", source_ref: "wrong-role", outcome: "PASS", independent: true, held_out: true },
        { id: "caller-row", source_ref: "caller-row", outcome: "PASS", independent: true, held_out: true },
        { id: "unregistered-a", source_ref: "unregistered-a", outcome: "PASS", held_out: true },
        { id: "unregistered-b", source_ref: "unregistered-b", outcome: "PASS", held_out: true },
      ], now: new Date("2026-10-28T03:00:00.000Z"),
    });
    assert.equal(validation.status, "INCONCLUSIVE");
    assert.equal((validation.candidate as Record<string, unknown>).status, "VALIDATING");
  } finally { f.close(); }
});
