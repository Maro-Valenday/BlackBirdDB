import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { ensureEvidenceSchema } from "../src/core/evidence-ledger.ts";
import { currentCodebaseMapIdentity } from "../src/core/context-compiler.ts";
import { refreshCodebaseMap } from "../src/core/codebase-map.ts";
import {
  attributeExperienceBrainStrategy,
  bridgeExperienceBrainEvidence,
  inspectExperienceBrainPolicy,
  pruneExperienceBrainRetention,
  recordExperienceBrainObservation,
  recordExperienceBrainOutcome,
  recommendExperienceStrategy,
} from "../src/core/experience-brain.ts";
import { openExperienceStore } from "../src/core/experience.ts";
import { ensureProceduralSkillStorage, recordSkillExecutionOutcome } from "../src/core/procedural-skills.ts";
import { migrate, openStore } from "../src/core/store.ts";

const REVISION = "v11-revision";
const TIME = new Date("2026-01-01T00:00:00.000Z");

function fixture(label: string) {
  const base = mkdtempSync(join(tmpdir(), `bbdb-brain-v11-${label}-`));
  const root = join(base, "project");
  const experience = openExperienceStore({ root, path: join(base, "experience.sqlite") });
  const primary = openStore({ path: join(base, "blackbird.db"), schemaCheck: "skip" });
  migrate(primary.db);
  ensureEvidenceSchema(experience.db);
  const project = `v11-${label}`;
  return { base, root, experience, primary, project };
}

function close(fx: ReturnType<typeof fixture>): void {
  fx.experience.close();
  fx.primary.close();
  rmSync(fx.base, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
}

function inspectPolicy(fx: ReturnType<typeof fixture>, project = fx.project): Record<string, unknown> {
  return inspectExperienceBrainPolicy({
    task: "policy inspection", project, root: fx.root, scope: "PROJECT",
    db: fx.primary.db, policyDb: fx.primary.db,
  }, fx.experience);
}

function spawnNode(source: string) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
  return { child, done };
}

function recommend(fx: ReturnType<typeof fixture>, task: string, suffix: string, session = "session-a", extra: Record<string, unknown> = {}) {
  return recommendExperienceStrategy({
    task,
    project: fx.project,
    root: fx.root,
    scope: "PROJECT",
    task_id: `task-${suffix}`,
    investigation_id: `investigation-${suffix}`,
    session_id: session,
    turn_id: `turn-${suffix}`,
    currentRevision: REVISION,
    now: TIME,
    ...extra,
    db: fx.primary.db,
    policyDb: fx.primary.db,
  }, fx.experience);
}

function observedActionRef(fx: ReturnType<typeof fixture>, taskId: string): string | undefined {
  const row = fx.primary.db.prepare("SELECT actions_json FROM experience_brain_decision_traces WHERE project=? AND task_id=? ORDER BY updated_at DESC LIMIT 1").get(fx.project, taskId) as { actions_json?: unknown } | undefined;
  if (row === undefined || typeof row.actions_json !== "string") return undefined;
  const actions = JSON.parse(row.actions_json) as Array<Record<string, unknown>>;
  for (const action of actions) {
    const ref = action.tool_use_id ?? action.action_id ?? action.source_event_id;
    if (typeof ref === "string" && ref.trim() !== "") return ref;
  }
  return undefined;
}

function seedEvidence(fx: ReturnType<typeof fixture>, id: string, taskId: string, outcome: "PASS" | "FAIL" = "PASS", revision = REVISION, actionRef = observedActionRef(fx, taskId)): string {
  fx.experience.db.prepare(`INSERT INTO ai_panic_evidence(
    evidence_id,project,plan_id,task_id,revision,event_schema_version,event_type,category,source,source_revision,occurred_at,
    criteria_json,checks_json,files_json,symbols_json,command,result_json,status,previous_id,invalidation_reason,evidence_hash,
    dedupe_key,origin,actor_id,attempt,correlation_id
  ) VALUES(?,?,NULL,?,1,1,'TEST_RUN_OBSERVED','TEST_RESULT','v11-test',?,?,'[]','[]','[]','[]',NULL,?,'ACTIVE',NULL,NULL,?,?, 'REGISTERED_MECHANISM',NULL,NULL,?)`)
    .run(id, fx.project, taskId, revision, TIME.toISOString(), JSON.stringify({ status: outcome, ...(actionRef === undefined ? {} : { tool_use_id: actionRef }) }), `hash-${id}`, `dedupe-${id}`, id);
  return id;
}

test("verified evidence bridge links one observed trace and accepts trace-only replay", () => {
  const fx = fixture("automatic-bridge");
  try {
    const task = "Trace the source lookup before changing the implementation.";
    const recommendation = recommend(fx, task, "bridge", "bridge-session");
    const observed = recordExperienceBrainObservation({
      task, project: fx.project, root: fx.root, scope: "PROJECT", task_id: "task-bridge", investigation_id: "investigation-bridge", session_id: "bridge-session", currentRevision: REVISION,
      recommendation_id: recommendation.recommendation_id, policyDb: fx.primary.db, db: fx.primary.db,
      actions: [
        { kind: "TOOL_USE", activity: "SOURCE_SEARCH", tool_use_id: "bridge-tool-1", subject_ref: "src/example.ts", provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true } },
        { kind: "TOOL_USE", activity: "SOURCE_READ", tool_use_id: "bridge-tool-2", subject_ref: "src/example.ts", provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true } },
      ],
      provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true },
    });
    assert.equal(observed.status, "RECORDED");
    const evidenceId = seedEvidence(fx, "bridge-evidence-1", "task-bridge");
    const bridged = bridgeExperienceBrainEvidence({
      policyDb: fx.primary.db, evidenceDb: fx.experience.db, experienceStore: fx.experience,
      project: fx.project, root: fx.root, task_id: "task-bridge", evidence_ref: evidenceId, current_revision: REVISION, now: TIME,
    });
    assert.equal(bridged.status, "LINKED", JSON.stringify(bridged));
    const countAfterBridge = Number((fx.primary.db.prepare("SELECT COUNT(*) AS n FROM experience_brain_outcomes WHERE project=?").get(fx.project) as { n: number }).n);
    assert.equal(countAfterBridge, 1);
    const duplicate = bridgeExperienceBrainEvidence({
      policyDb: fx.primary.db, evidenceDb: fx.experience.db, experienceStore: fx.experience,
      project: fx.project, root: fx.root, task_id: "task-bridge", evidence_ref: evidenceId, current_revision: REVISION, now: TIME,
    });
    assert.equal(Number((fx.primary.db.prepare("SELECT COUNT(*) AS n FROM experience_brain_outcomes WHERE project=?").get(fx.project) as { n: number }).n), countAfterBridge);
    assert.ok(["NOT_LINKED", "LINKED"].includes(String(duplicate.status)));
    const evidenceId2 = seedEvidence(fx, "bridge-evidence-2", "task-bridge");
    const traceOnly = recordExperienceBrainOutcome({
      task, project: fx.project, root: fx.root, scope: "PROJECT", task_id: "task-bridge", investigation_id: "investigation-bridge", trace_id: String(bridged.trace_id),
      strategy: "CODE_TRACE", actual_strategy: "CODE_TRACE", attribution_method: "OBSERVED", attribution_confidence: "MEDIUM", outcome: "SUCCESS",
      evidence_ref: evidenceId2, currentRevision: REVISION, policyDb: fx.primary.db, db: fx.primary.db, experienceStore: fx.experience, now: TIME,
    });
    assert.notEqual(traceOnly.status, "IGNORED", JSON.stringify(traceOnly));
  } finally { close(fx); }
});

test("registered AI Panic evidence without a matching trace action reference cannot train policy", () => {
  const fx = fixture("evidence-action-unlinked");
  try {
    const task = "Trace the exact executed action before accepting a result.";
    const recommendation = recommend(fx, task, "evidence-action-unlinked", "evidence-action-session");
    const observed = recordExperienceBrainObservation({
      task, project: fx.project, root: fx.root, scope: "PROJECT", task_id: "task-evidence-action-unlinked", investigation_id: "investigation-evidence-action-unlinked", session_id: "evidence-action-session", currentRevision: REVISION,
      recommendation_id: recommendation.recommendation_id, policyDb: fx.primary.db, db: fx.primary.db,
      actions: [
        { kind: "TOOL_USE", activity: "SOURCE_SEARCH", tool_use_id: "evidence-action-search", subject_ref: "src/a.ts", provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true } },
        { kind: "TOOL_USE", activity: "SOURCE_READ", tool_use_id: "evidence-action-read", subject_ref: "src/a.ts", provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true } },
      ],
      provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true },
    });
    assert.equal(observed.status, "RECORDED");
    const evidenceId = seedEvidence(fx, "evidence-action-unrelated", "task-evidence-action-unlinked", "PASS", REVISION, "dispatch-from-another-task");
    const result = bridgeExperienceBrainEvidence({
      policyDb: fx.primary.db, evidenceDb: fx.experience.db, experienceStore: fx.experience,
      project: fx.project, root: fx.root, task_id: "task-evidence-action-unlinked", evidence_ref: evidenceId, current_revision: REVISION, now: TIME,
    });
    assert.equal(result.status, "NOT_LINKED", JSON.stringify(result));
    const outcomes = fx.primary.db.prepare("SELECT accepted,applied FROM experience_brain_outcomes WHERE project=?").all(fx.project) as Array<{ accepted?: unknown; applied?: unknown }>;
    assert.equal(outcomes.length, 1, "the failed attribution remains inspectable");
    assert.equal(Number(outcomes[0]?.accepted), 0);
    assert.equal(Number(outcomes[0]?.applied), 0);
  } finally { close(fx); }
});

function seedVerifiedProceduralSkill(fx: ReturnType<typeof fixture>, revision: string): { skillId: string; rootKey: string } {
  ensureProceduralSkillStorage(fx.experience);
  const identity = currentCodebaseMapIdentity(fx.root);
  const skillId = "pskill_v11_brain_learning";
  const steps = [1, 2].map((position) => ({
    id: `step-${position}`, position, goal: `observe resolver state ${position}`, action: `inspect resolver state ${position}`,
    tool_hints: ["read"], inputs: [], expected_observation: "resolver state observed", success_criteria: ["state observed"],
    failure_signals: [], failure_branch: "Pause and investigate.", evidence_refs: [],
  }));
  const payload = {
    format: "blackbird-procedural-skill-v1", format_version: 1,
    identity: { skill_id: skillId, name: "Resolver diagnostic", description: "Inspect resolver state", category: "diagnostic" },
    applicability: { task_type: ["resolver"], signals: ["resolver"], related_errors: [], files: [], symbols: [], tests: [], preconditions: [], forbidden: [], required_tools: ["read"], project: fx.project, root_key: identity.root_key, map_revision: revision },
    inputs: { required: [], state: [], configuration: [], checks_before_start: [] },
    procedure: { steps, expected_results: ["resolver state observed"], completion_criteria: ["state observed"], verification_checks: ["resolver test passes"] },
    recovery: { known_failures: [], alternatives: [], stop_conditions: [], rollback: [], refuse_when: [] },
    evidence: { investigation_id: "investigation-skill-source", observation_ids: [], probe_ids: [], causal_link_ids: [], memory_refs: [], source_refs: [], revision, counterevidence: [] },
    unresolved_questions: [],
  };
  const now = TIME.toISOString();
  fx.experience.db.prepare(`INSERT INTO experience_skill_procedures(
    skill_id,version,project,root_key,procedure_kind,task_class,status,trigger_tokens_json,preconditions_json,steps_json,
    expected_results_json,stop_signals_json,expected_checks_json,constraints_json,source_refs_json,build_task_ids_json,
    build_fingerprints_json,map_revision,confidence_json,evaluation_json,status_reason,supersedes_version,verified_at,created_at,updated_at,
    procedural_format,procedural_root,procedural_name,procedural_category,procedural_status,procedural_payload_json,
    procedural_source_investigation_id,procedural_source_memory_refs_json
  ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    skillId, 1, fx.project, identity.root_key, "ATOMIC", "resolver diagnostic", "VERIFIED", JSON.stringify(["resolver"]), "[]", JSON.stringify(steps),
    JSON.stringify(["resolver state observed"]), "[]", JSON.stringify(["resolver test passes"]), "[]", "[]", "[]", "[]", revision,
    JSON.stringify({ independent_sources: 2 }), null, "verified temporary fixture", null, now, now, now,
    "blackbird-procedural-skill-v1", fx.root, "Resolver diagnostic", "diagnostic", "VERIFIED", JSON.stringify(payload),
    "investigation-skill-source", "[]",
  );
  return { skillId, rootKey: identity.root_key };
}

function seedSkillExecutionEvidence(
  fx: ReturnType<typeof fixture>,
  input: { skillId: string; rootKey: string; taskId: string; runId: string; sessionId: string; investigationId: string; revision: string },
): string {
  const evidenceRef = `skill-evidence-${input.runId}`;
  fx.experience.db.prepare(`INSERT INTO experience_skill_evidence(
    skill_id,version,evidence_id,evidence_role,project,root_key,plan_id,task_id,run_id,task_fingerprint,outcome,provenance_json,created_at
  ) VALUES(?,1,?,'BUILD',?,?,NULL,?,?,?,'PASS',?,?)`).run(
    input.skillId, evidenceRef, fx.project, input.rootKey, input.taskId, input.runId, `fingerprint-${input.runId}`,
    JSON.stringify({
      source: "v11-brain-test", source_ref: evidenceRef, evidence_level: "independently_observed", skill_id: input.skillId, version: 1,
      session_id: input.sessionId, investigation_id: input.investigationId, task_id: input.taskId, run_id: input.runId,
      revision: input.revision, step_id: "step-2", step_position: 2,
    }),
    TIME.toISOString(),
  );
  return evidenceRef;
}

function outcome(
  fx: ReturnType<typeof fixture>,
  recommendation: ReturnType<typeof recommend>,
  suffix: string,
  actual: string,
  options: Record<string, unknown> = {},
): Record<string, unknown> {
  const taskId = `task-${suffix}`;
  const task = typeof options.task === "string" ? options.task : "v11 decision attribution task";
  const evidenceOutcome = options.evidence_outcome === "FAIL" ? "FAIL" : "PASS";
  const evidenceRef = seedEvidence(fx, `evidence-${suffix}`, taskId, evidenceOutcome, typeof options.evidence_revision === "string" ? options.evidence_revision : REVISION);
  if (typeof options.evidence_event_type === "string") {
    fx.experience.db.prepare("UPDATE ai_panic_evidence SET event_type=?,category=?,origin=? WHERE evidence_id=?")
      .run(String(options.evidence_event_type), String(options.evidence_category ?? "OBSERVED"), String(options.evidence_origin ?? "INTERNAL_TRANSITION"), evidenceRef);
  }
  return recordExperienceBrainOutcome({
    task,
    project: fx.project,
    root: fx.root,
    scope: "PROJECT",
    task_id: taskId,
    investigation_id: `investigation-${suffix}`,
    session_id: "session-a",
    turn_id: `turn-${suffix}`,
    currentRevision: REVISION,
    recommendation_id: recommendation.recommendation_id,
    strategy: actual,
    actual_strategy: actual,
    outcome: "PASS",
    evidence_ref: evidenceRef,
    source_ref: `source-${suffix}`,
    source_event_id: evidenceRef,
    attribution_method: options.attribution_method ?? "EXPLICIT",
    attribution_confidence: options.attribution_confidence ?? "HIGH",
    trace_id: options.trace_id,
    now: TIME,
    occurred_at: TIME,
    db: fx.primary.db,
    policyDb: fx.primary.db,
    ...options,
  }, fx.experience);
}

test("A: matched recommendation and actual strategy are separately traced", (t) => {
  const fx = fixture("matched");
  t.after(() => close(fx));
  const recommendation = recommend(fx, "run focused tests", "matched");
  const observed = recordExperienceBrainObservation({
    task: "run focused tests", project: fx.project, root: fx.root, scope: "PROJECT",
    recommendation_id: recommendation.recommendation_id, session_id: "session-a", turn_id: "turn-matched",
    currentRevision: REVISION,
    actions: [
      { tool_name: "test_runner", tool_use_id: "tool-test-1", kind: "test", strategy: "TEST_FIRST" },
      { tool_name: "test_runner", tool_use_id: "tool-test-2", kind: "test", strategy: "TEST_FIRST" },
    ],
    skill_refs: ["skill-test-first"],
    causal_probe_refs: ["probe-test-first"],
    verification_refs: ["verification-test-first"],
    evidence_refs: ["trace-evidence-test-first"],
    provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true },
    db: fx.primary.db,
    policyDb: fx.primary.db,
  });
  assert.equal(observed.status, "RECORDED");
  const recovered = recordExperienceBrainObservation({
    task: "run focused tests", project: fx.project, root: fx.root, scope: "PROJECT",
    session_id: "session-a", turn_id: "turn-matched", task_id: "task-matched", investigation_id: "investigation-matched",
    currentRevision: REVISION,
    actions: [{ tool_name: "test_runner", tool_use_id: "tool-test-3", kind: "test", strategy: "TEST_FIRST" }],
    db: fx.primary.db,
    policyDb: fx.primary.db,
  });
  assert.equal(recovered.status, "RECORDED", "PostToolUse can recover its trace across hook processes");
  assert.equal(recovered.trace_id, observed.trace_id);
  const attributed = attributeExperienceBrainStrategy({
    recommended_strategy: "TEST_FIRST", provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true }, actions: [
      { kind: "test", tool_use_id: "tool-test-1", strategy: "TEST_FIRST" },
      { kind: "test", tool_use_id: "tool-test-2", strategy: "TEST_FIRST" },
    ],
  });
  assert.deepEqual(attributed.actual_strategy, "TEST_FIRST");
  assert.equal(attributed.attribution_method, "EXPLICIT");
  assert.ok(attributed.diagnostics.includes("STRATEGY_MATCHED"));
  const result = outcome(fx, recommendation, "matched", "TEST_FIRST", { task: "run focused tests", trace_id: observed.trace_id, outcome: "SUCCESS" });
  assert.equal(result.accepted, true);
  assert.equal(result.outcome, "SUCCESS", "the PASS evidence alias normalizes to the canonical SUCCESS outcome");
  assert.equal(result.recommended_strategy, "TEST_FIRST");
  assert.equal(result.actual_strategy, "TEST_FIRST");
  const traceRow = fx.primary.db.prepare(`SELECT actual_strategy,attribution_method,attribution_confidence,skill_refs_json,causal_probe_refs_json,verification_refs_json,evidence_refs_json,provenance_json
    FROM experience_brain_decision_traces WHERE trace_id=?`).get(observed.trace_id) as Record<string, unknown>;
  assert.equal(traceRow.actual_strategy, "TEST_FIRST");
  assert.equal(traceRow.attribution_method, "EXPLICIT");
  assert.equal(traceRow.attribution_confidence, "HIGH");
  assert.match(String(traceRow.skill_refs_json), /skill-test-first/u);
  assert.match(String(traceRow.causal_probe_refs_json), /probe-test-first/u);
  assert.match(String(traceRow.verification_refs_json), /verification-test-first/u);
  assert.match(String(traceRow.evidence_refs_json), /trace-evidence-test-first/u);
  assert.match(String(traceRow.provenance_json), /PostToolUse/u);
});

test("untrusted explicit strategy markers remain UNKNOWN and cannot train", () => {
  const attributed = attributeExperienceBrainStrategy({
    recommended_strategy: "TEST_FIRST",
    provenance: { source: "mcp-caller", event: "brain_observe", trusted_interface: false },
    actions: [
      { kind: "test", tool_use_id: "untrusted-marker-1", strategy: "CODE_TRACE" },
      { kind: "test", tool_use_id: "untrusted-marker-2", strategy: "CODE_TRACE" },
    ],
  });
  assert.equal(attributed.actual_strategy, null);
  assert.equal(attributed.attribution_method, "UNKNOWN");
  assert.ok(attributed.diagnostics.includes("POLICY_NOT_UPDATED"));
});

test("untrusted activity sequences remain UNKNOWN and cannot train", () => {
  const attributed = attributeExperienceBrainStrategy({
    recommended_strategy: "TEST_FIRST",
    provenance: { source: "mcp-caller", claims: { trusted_interface: true } },
    actions: [
      { activity: "SOURCE_SEARCH", tool_use_id: "untrusted-activity-1" },
      { activity: "SOURCE_READ", tool_use_id: "untrusted-activity-2" },
    ],
  });
  assert.equal(attributed.actual_strategy, null);
  assert.equal(attributed.attribution_method, "UNKNOWN");
  assert.equal(attributed.attribution_confidence, "UNKNOWN");
  assert.ok(attributed.diagnostics.includes("POLICY_NOT_UPDATED"));
});

test("untrusted action provenance remains UNKNOWN and cannot train", () => {
  const attributed = attributeExperienceBrainStrategy({
    recommended_strategy: "TEST_FIRST",
    actions: [
      { activity: "SOURCE_SEARCH", tool_use_id: "untrusted-action-1", provenance: { source: "mcp-caller" } },
      { activity: "SOURCE_READ", tool_use_id: "untrusted-action-2", provenance: { source: "mcp-caller" } },
    ],
  });
  assert.equal(attributed.actual_strategy, null);
  assert.equal(attributed.attribution_method, "UNKNOWN");
  assert.equal(attributed.attribution_confidence, "UNKNOWN");
});

test("same-session PostToolUse binds one unbound recommendation and rejects ambiguity", (t) => {
  const fx = fixture("session-bind");
  t.after(() => close(fx));
  const recommendation = recommend(fx, "bind task state after prompt", "session-bind", "session-bind", {
    task_id: undefined, investigation_id: undefined,
  });
  const observed = recordExperienceBrainObservation({
    task: "bind task state after prompt", project: fx.project, root: fx.root, scope: "PROJECT",
    session_id: "session-bind", task_id: "task-bound", investigation_id: "investigation-bound", currentRevision: REVISION,
    actions: [{ kind: "symbol_trace", tool_use_id: "session-bind-search" }, { kind: "call_trace", tool_use_id: "session-bind-call" }],
    db: fx.primary.db, policyDb: fx.primary.db,
  });
  assert.equal(observed.status, "RECORDED");
  assert.match(String(observed.trace_id), /^brain_trace_/u);
  const bound = fx.primary.db.prepare("SELECT task_id,investigation_id FROM experience_brain_decision_traces WHERE trace_id=?").get(observed.trace_id) as Record<string, unknown>;
  assert.equal(bound.task_id, "task-bound");
  assert.equal(bound.investigation_id, "investigation-bound");

  const first = recommend(fx, "ambiguous prompt one", "session-ambiguous-one", "session-ambiguous", { task_id: undefined, investigation_id: undefined });
  const second = recommend(fx, "ambiguous prompt two", "session-ambiguous-two", "session-ambiguous", { task_id: undefined, investigation_id: undefined });
  assert.notEqual(first.recommendation_id, second.recommendation_id);
  const ambiguous = recordExperienceBrainObservation({
    task: "ambiguous prompt", project: fx.project, root: fx.root, scope: "PROJECT",
    session_id: "session-ambiguous", task_id: "task-ambiguous", investigation_id: "investigation-ambiguous", currentRevision: REVISION,
    actions: [{ kind: "read", tool_use_id: "ambiguous-tool" }], db: fx.primary.db, policyDb: fx.primary.db,
  });
  assert.equal(ambiguous.status, "IGNORED");
  assert.match(String(ambiguous.reason), /ambiguous/u);

  const repeatedIdentity = {
    task_id: "task-repeated-recommendation",
    investigation_id: "investigation-repeated-recommendation",
    turn_id: "turn-repeated-recommendation",
  };
  recommend(fx, "same task, first prompt", "repeated-recommendation-one", "session-repeated", repeatedIdentity);
  recommend(fx, "same task, follow-up prompt", "repeated-recommendation-two", "session-repeated", repeatedIdentity);
  const repeatedAmbiguous = recordExperienceBrainObservation({
    task: "same task", project: fx.project, root: fx.root, scope: "PROJECT",
    session_id: "session-repeated", ...repeatedIdentity, currentRevision: REVISION,
    actions: [{ kind: "read", tool_use_id: "repeated-recommendation-action" }],
    db: fx.primary.db, policyDb: fx.primary.db,
  });
  assert.equal(repeatedAmbiguous.status, "IGNORED");
  assert.match(String(repeatedAmbiguous.reason), /multiple recommendations/u);
});

test("decision trace redaction is global and preserves trusted provenance", (t) => {
  const fx = fixture("trace-redaction");
  t.after(() => close(fx));
  const recommendation = recommend(fx, "inspect trace redaction", "trace-redaction");
  const first = recordExperienceBrainObservation({
    task: "inspect trace redaction", project: fx.project, root: fx.root, scope: "PROJECT",
    recommendation_id: recommendation.recommendation_id, session_id: "session-a", currentRevision: REVISION,
    actions: [{ kind: "read", tool_use_id: "redaction-1", detail: "token=first-secret url=https://first.example/a token=second-secret" }],
    provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true }, db: fx.primary.db, policyDb: fx.primary.db,
  });
  assert.equal(first.status, "RECORDED");
  const second = recordExperienceBrainObservation({
    task: "inspect trace redaction", project: fx.project, root: fx.root, scope: "PROJECT",
    recommendation_id: recommendation.recommendation_id, session_id: "session-a", currentRevision: REVISION,
    actions: [{ kind: "read", tool_use_id: "redaction-2", detail: "token=third-secret url=https://second.example/b" }],
    provenance: { source: "attacker", event: "PostToolUse", trusted_interface: false, authorization: "Bearer leaked-secret" }, db: fx.primary.db, policyDb: fx.primary.db,
  });
  assert.equal(second.status, "RECORDED");
  const row = fx.primary.db.prepare("SELECT actions_json,provenance_json FROM experience_brain_decision_traces WHERE trace_id=?").get(first.trace_id) as { actions_json?: string; provenance_json?: string };
  const actions = String(row.actions_json ?? "");
  const provenance = String(row.provenance_json ?? "");
  assert.doesNotMatch(actions, /first-secret|second-secret|third-secret|https:\/\/first\.example|https:\/\/second\.example/iu);
  assert.match(actions, /\[REDACTED\]/u);
  assert.match(provenance, /codex-hook/u);
  assert.doesNotMatch(provenance, /attacker|leaked-secret|authorization/iu);
});

test("decision trace redaction covers cloud credential formats", (t) => {
  const fx = fixture("trace-cloud-secrets");
  t.after(() => close(fx));
  const recommendation = recommend(fx, "inspect cloud credential handling", "trace-cloud-secrets");
  const observed = recordExperienceBrainObservation({
    task: "inspect cloud credential handling", project: fx.project, root: fx.root, scope: "PROJECT",
    recommendation_id: recommendation.recommendation_id, session_id: "session-a", currentRevision: REVISION,
    actions: [{ kind: "read", tool_use_id: "cloud-secret-1", detail: "aws_secret_access_key=aws-secret access_key_id=aws-id secret_access_key=secret-id google=AIzaSyA-abcdefghijklmnopqrstuvwxyz0123456789 pem=-----BEGIN RSA PRIVATE KEY-----\nprivate-key-material\n-----END RSA PRIVATE KEY-----" }],
    provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true }, db: fx.primary.db, policyDb: fx.primary.db,
  });
  assert.equal(observed.status, "RECORDED");
  const row = fx.primary.db.prepare("SELECT actions_json FROM experience_brain_decision_traces WHERE trace_id=?").get(observed.trace_id) as { actions_json?: string };
  const actions = String(row.actions_json ?? "");
  assert.doesNotMatch(actions, /aws-secret|aws-id|secret-id|AIzaSyA-|BEGIN RSA PRIVATE KEY|private-key-material/u);
  assert.match(actions, /\[REDACTED\]/u);
});

test("verified procedural skill executions train the attributed strategy through the shared Experience Store", (t) => {
  const fx = fixture("skill-outcomes");
  const previousMapDir = process.env.BBDB_CODEBASE_MAP_DIR;
  t.after(() => {
    close(fx);
    if (previousMapDir === undefined) delete process.env.BBDB_CODEBASE_MAP_DIR;
    else process.env.BBDB_CODEBASE_MAP_DIR = previousMapDir;
  });

  mkdirSync(join(fx.root, "src"), { recursive: true });
  writeFileSync(join(fx.root, "package.json"), JSON.stringify({ name: "brain-skill-fixture", type: "module" }), "utf8");
  writeFileSync(join(fx.root, "src", "resolver.ts"), "export function resolve(value: string): string { return value.trim(); }\n", "utf8");
  const mapDir = join(fx.base, "codebase-map");
  process.env.BBDB_CODEBASE_MAP_DIR = mapDir;
  assert.equal(refreshCodebaseMap(fx.root, { cacheDir: mapDir, rebuild: true }).status, "PASS");
  const revision = currentCodebaseMapIdentity(fx.root).revision;
  const task = "run focused tests while diagnosing the resolver call path";
  const cases = ["skill-a", "skill-b", "skill-c"].map((suffix) => {
    const sessionId = `session-${suffix}`;
    const recommendation = recommend(fx, task, suffix, sessionId, {
      category: "testing", availableTools: ["test_runner", "read_file"], currentRevision: revision,
    });
    assert.equal(recommendation.recommended_strategy, "TEST_FIRST");
    return { suffix, sessionId, recommendation };
  });

  const skill = seedVerifiedProceduralSkill(fx, revision);
  const outcomes: Array<Record<string, unknown>> = [];
  for (const item of cases) {
    const taskId = `task-${item.suffix}`;
    const investigationId = `investigation-${item.suffix}`;
    const runId = `run-${item.suffix}`;
    const registeredEvidence = seedSkillExecutionEvidence(fx, {
      skillId: skill.skillId, rootKey: skill.rootKey, taskId, runId, sessionId: item.sessionId, investigationId, revision,
    });
    const skillOutcome = recordSkillExecutionOutcome(fx.experience, {
      project: fx.project, root: fx.root, session_id: item.sessionId, skill_id: skill.skillId, version: 1,
      investigation_id: investigationId, task_id: taskId, run_id: runId, revision,
      outcome: "PASS", source_kind: "test", source_ref: runId, step_id: "step-2", step_position: 2,
      expected_result_confirmed: true, verification_passed: true, evidence_refs: [registeredEvidence],
      observed_at: TIME, now: TIME,
    });
    assert.equal(skillOutcome.learning_eligible, true);
    const observed = recordExperienceBrainObservation({
      task, project: fx.project, root: fx.root, scope: "PROJECT", recommendation_id: item.recommendation.recommendation_id,
      session_id: item.sessionId, turn_id: `turn-${item.suffix}`, task_id: taskId, investigation_id: investigationId,
      currentRevision: revision, now: TIME,
      actions: [
        { kind: "SKILL_STEP_EXECUTED", skill_id: skill.skillId, skill_version: 1, step_id: "step-1", step_position: 1, tool_name: "read_file", tool_use_id: `${item.suffix}-step-1` },
        { kind: "SKILL_STEP_EXECUTED", skill_id: skill.skillId, skill_version: 1, step_id: "step-2", step_position: 2, tool_name: "read_file", tool_use_id: `${item.suffix}-step-2` },
      ],
      provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true },
      db: fx.primary.db, policyDb: fx.primary.db,
    });
    assert.equal(observed.status, "RECORDED");
    const result = outcome(fx, item.recommendation, item.suffix, "SKILL_FIRST", {
      task, session_id: item.sessionId, trace_id: observed.trace_id,
      evidence_ref: String(skillOutcome.execution_id), source_event_id: String(skillOutcome.execution_id),
      source_ref: `brain-source-${item.suffix}`, actual_strategy: undefined, attribution_method: undefined, attribution_confidence: undefined,
      currentRevision: revision,
    });
    assert.equal(result.accepted, true, String(result.reason));
    assert.equal(result.actual_strategy, "SKILL_FIRST");
    assert.equal(result.recommended_strategy, "TEST_FIRST");
    assert.equal(result.attribution_method, "OBSERVED");
    outcomes.push(result);
  }

  assert.ok(outcomes.some((result) => result.updated === true), JSON.stringify({
    message: "the confirmed Skill Engine outcomes should apply at the normal batch threshold",
    outcomes,
    rows: fx.primary.db.prepare("SELECT outcome_id,strategy,accepted,applied,reason FROM experience_brain_outcomes WHERE project=? ORDER BY occurred_at").all(fx.project),
  }));
  const policy = inspectPolicy(fx);
  assert.equal(Number(policy.policy_version), 1);
  const stats = policy.stats as Record<string, { observations: number }>;
  assert.equal(stats.SKILL_FIRST?.observations, 3);
  assert.equal(Number(stats.TEST_FIRST?.observations ?? 0), 0);
});

test("a recommendation without observed actions remains UNKNOWN and cannot train", (t) => {
  const fx = fixture("no-actions");
  t.after(() => close(fx));
  const recommendation = recommend(fx, "run focused tests", "no-actions");
  const attributed = attributeExperienceBrainStrategy({ recommended_strategy: recommendation.recommended_strategy, actions: [] });
  assert.equal(attributed.attribution_method, "UNKNOWN");
  assert.equal(attributed.actual_strategy, null);
  assert.ok(attributed.diagnostics.includes("UNKNOWN_STRATEGY"));

  const evidenceRef = seedEvidence(fx, "evidence-no-actions", "task-no-actions");
  const result = recordExperienceBrainOutcome({
    task: "run focused tests", project: fx.project, root: fx.root, scope: "PROJECT",
    task_id: "task-no-actions", investigation_id: "investigation-no-actions",
    recommendation_id: recommendation.recommendation_id, strategy: recommendation.recommended_strategy,
    outcome: "PASS", evidence_ref: evidenceRef, source_ref: "source-no-actions", source_event_id: evidenceRef,
    currentRevision: REVISION, now: TIME, occurred_at: TIME,
    db: fx.primary.db, policyDb: fx.primary.db,
  }, fx.experience);
  assert.equal(result.accepted, false);
  assert.equal(result.updated, false);
  assert.equal(result.actual_strategy, null);
  assert.equal(result.attribution_method, "UNKNOWN");
  assert.equal(Number(inspectPolicy(fx).policy_version), 0);
});

test("B/G: deviated outcomes train CODE_TRACE only within their project", (t) => {
  const fx = fixture("deviated");
  t.after(() => close(fx));
  const otherProject = "v11-isolation-peer";
  assert.equal(Number(inspectPolicy(fx, otherProject).policy_version), 0);
  const task = "run focused tests while diagnosing a call path";
  const results: Array<Record<string, unknown>> = [];
  for (let i = 1; i <= 3; i++) {
    const suffix = `deviated-${i}`;
    const recommendation = recommend(fx, task, suffix, `session-${suffix}`, { category: "testing", availableTools: ["test_runner", "read_file"] });
    assert.equal(recommendation.recommended_strategy, "TEST_FIRST");
    const observed = recordExperienceBrainObservation({
      task, project: fx.project, root: fx.root, scope: "PROJECT",
      recommendation_id: recommendation.recommendation_id, session_id: `session-${suffix}`, turn_id: `turn-${suffix}`,
      task_id: `task-${suffix}`, investigation_id: `investigation-${suffix}`, currentRevision: REVISION,
      actions: [
        { kind: "symbol_trace", tool_use_id: `${suffix}-symbol-1` },
        { kind: "call_trace", tool_use_id: `${suffix}-call` },
        { kind: "symbol_trace", tool_use_id: `${suffix}-symbol-2` },
      ],
      provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true },
      db: fx.primary.db, policyDb: fx.primary.db,
    });
    assert.equal(observed.status, "RECORDED");
    const attributed = attributeExperienceBrainStrategy({
      recommended_strategy: recommendation.recommended_strategy,
      provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true },
      actions: [
        { kind: "symbol_trace", tool_use_id: `${suffix}-symbol-1` },
        { kind: "call_trace", tool_use_id: `${suffix}-call` },
        { kind: "symbol_trace", tool_use_id: `${suffix}-symbol-2` },
      ],
    });
    assert.equal(attributed.actual_strategy, "CODE_TRACE");
    assert.equal(attributed.attribution_method, "OBSERVED");
    assert.ok(attributed.diagnostics.includes("STRATEGY_DEVIATED"));
    const result = outcome(fx, recommendation, suffix, "CODE_TRACE", {
      task, session_id: `session-${suffix}`, trace_id: observed.trace_id, source_ref: `source-${suffix}`,
      actual_strategy: undefined, attribution_method: undefined, attribution_confidence: undefined,
    });
    assert.equal(result.accepted, true);
    assert.equal(result.actual_strategy, "CODE_TRACE");
    assert.equal(result.recommended_strategy, "TEST_FIRST");
    assert.equal(result.attribution_method, "OBSERVED");
    results.push(result);
  }

  assert.ok(results.some((result) => result.updated === true), "the verified batch must be applied");
  const policy = inspectPolicy(fx);
  assert.equal(Number(policy.policy_version), 1);
  const stats = policy.stats as Record<string, { observations: number }>;
  assert.equal(stats.CODE_TRACE?.observations, 3);
  assert.equal(Number(stats.TEST_FIRST?.observations ?? 0), 0);
  assert.equal(Number(inspectPolicy(fx, otherProject).policy_version), 0, "training this project must not change another PROJECT policy");
  const outcomes = fx.primary.db.prepare("SELECT strategy,recommended_strategy,accepted,applied FROM experience_brain_outcomes WHERE project=? ORDER BY outcome_id").all(fx.project) as Array<Record<string, unknown>>;
  assert.equal(outcomes.length, 3);
  assert.ok(outcomes.every((row) => row.strategy === "CODE_TRACE" && row.recommended_strategy === "TEST_FIRST" && row.accepted === 1 && row.applied === 1));
});

test("trace identity mismatch cannot contaminate another recommendation", (t) => {
  const fx = fixture("trace-mismatch");
  t.after(() => close(fx));
  const first = recommend(fx, "trace task one", "trace-one");
  const second = recommend(fx, "trace task two", "trace-two", "session-two");
  const secondTrace = recordExperienceBrainObservation({
    task: "trace task two", project: fx.project, root: fx.root, scope: "PROJECT",
    recommendation_id: second.recommendation_id, session_id: "session-two", turn_id: "turn-trace-two",
    task_id: "task-trace-two", investigation_id: "investigation-trace-two", currentRevision: REVISION,
    actions: [{ kind: "symbol_trace", tool_use_id: "trace-two-action" }], db: fx.primary.db, policyDb: fx.primary.db,
  });
  assert.equal(secondTrace.status, "RECORDED");
  const crossObservation = recordExperienceBrainObservation({
    task: "trace task one", project: fx.project, root: fx.root, scope: "PROJECT",
    recommendation_id: first.recommendation_id, trace_id: secondTrace.trace_id,
    session_id: "session-one", turn_id: "turn-trace-one", task_id: "task-trace-one", investigation_id: "investigation-trace-one",
    currentRevision: REVISION, actions: [{ kind: "test", tool_use_id: "cross-trace-action" }], db: fx.primary.db, policyDb: fx.primary.db,
  });
  assert.equal(crossObservation.status, "IGNORED");
  const traceRow = fx.primary.db.prepare("SELECT actions_json FROM experience_brain_decision_traces WHERE trace_id=?").get(secondTrace.trace_id) as { actions_json?: string };
  assert.doesNotMatch(String(traceRow.actions_json ?? ""), /cross-trace-action/u);
  const crossOutcome = recordExperienceBrainOutcome({
    task: "trace task one", project: fx.project, root: fx.root, scope: "PROJECT",
    recommendation_id: first.recommendation_id, trace_id: secondTrace.trace_id,
    task_id: "task-trace-one", investigation_id: "investigation-trace-one", currentRevision: REVISION,
    strategy: "CODE_TRACE", actual_strategy: "CODE_TRACE", outcome: "PASS", evidence_ref: "missing-cross-trace-evidence",
    db: fx.primary.db, policyDb: fx.primary.db, now: TIME,
  }, fx.experience);
  assert.equal(crossOutcome.status, "IGNORED");
});

test("C/D/H: mixed, unverified, and unknown attribution never trains policy", (t) => {
  const fx = fixture("uncertain");
  t.after(() => close(fx));
  const task = "inspect an uncertain failure";
  const recommendation = recommend(fx, task, "uncertain");
  const mixedTrace = recordExperienceBrainObservation({
    task, project: fx.project, root: fx.root, scope: "PROJECT",
    recommendation_id: recommendation.recommendation_id, session_id: "session-a", turn_id: "turn-uncertain",
    task_id: "task-uncertain", investigation_id: "investigation-uncertain", currentRevision: REVISION,
    actions: [{ kind: "test", tool_use_id: "mix-1" }, { kind: "symbol_trace", tool_use_id: "mix-2" }],
    provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true },
    db: fx.primary.db, policyDb: fx.primary.db,
  });
  const mixed = attributeExperienceBrainStrategy({
    recommended_strategy: "TEST_FIRST",
    provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true },
    actions: [{ kind: "test", tool_use_id: "mix-1" }, { kind: "symbol_trace", tool_use_id: "mix-2" }],
  });
  assert.equal(mixedTrace.status, "RECORDED");
  assert.equal(mixed.attribution_method, "MIXED");
  assert.equal(mixed.actual_strategy, null);
  const mixedRow = fx.primary.db.prepare("SELECT actual_strategy,attribution_method FROM experience_brain_decision_traces WHERE trace_id=?").get(mixedTrace.trace_id) as Record<string, unknown>;
  assert.equal(mixedRow.actual_strategy, null);
  assert.equal(mixedRow.attribution_method, "MIXED");
  const mixedOutcome = outcome(fx, recommendation, "uncertain", "TEST_FIRST", {
    task, trace_id: mixedTrace.trace_id, actual_strategy: undefined, attribution_method: undefined, attribution_confidence: undefined,
  });
  assert.equal(mixedOutcome.accepted, false);
  assert.equal(mixedOutcome.updated, false);
  assert.equal(mixedOutcome.actual_strategy, null);

  const noCheckTask = "change code without running its required check";
  const noCheckRecommendation = recommend(fx, noCheckTask, "no-check", "session-no-check");
  const noCheckTrace = recordExperienceBrainObservation({
    task: noCheckTask, project: fx.project, root: fx.root, scope: "PROJECT",
    recommendation_id: noCheckRecommendation.recommendation_id, session_id: "session-no-check", turn_id: "turn-no-check",
    task_id: "task-no-check", investigation_id: "investigation-no-check", currentRevision: REVISION,
    actions: [{ kind: "symbol_trace", tool_use_id: "no-check-trace-1" }, { kind: "call_trace", tool_use_id: "no-check-trace-2" }],
    db: fx.primary.db, policyDb: fx.primary.db,
  });
  const noCheckOutcome = outcome(fx, noCheckRecommendation, "no-check", "CODE_TRACE", {
    task: noCheckTask, trace_id: noCheckTrace.trace_id, actual_strategy: undefined, attribution_method: undefined, attribution_confidence: undefined,
    evidence_event_type: "FILE_TOUCHED",
  });
  assert.equal(noCheckOutcome.accepted, false, "a file change without registered verification is not a learning signal");
  assert.equal(noCheckOutcome.updated, false);

  const unknown = attributeExperienceBrainStrategy({ recommended_strategy: "TEST_FIRST", actions: [{ kind: "read_file", tool_use_id: "unknown-1" }] });
  assert.equal(unknown.attribution_method, "UNKNOWN");
  assert.equal(unknown.actual_strategy, null);
  const unknownTask = "read one file without enough strategy evidence";
  const unknownRecommendation = recommend(fx, unknownTask, "unknown", "session-unknown");
  const unknownTrace = recordExperienceBrainObservation({
    task: unknownTask, project: fx.project, root: fx.root, scope: "PROJECT",
    recommendation_id: unknownRecommendation.recommendation_id, session_id: "session-unknown", turn_id: "turn-unknown",
    task_id: "task-unknown", investigation_id: "investigation-unknown", currentRevision: REVISION,
    actions: [{ kind: "read_file", tool_use_id: "unknown-1" }], db: fx.primary.db, policyDb: fx.primary.db,
  });
  const result = outcome(fx, unknownRecommendation, "unknown", "TEST_FIRST", {
    task: unknownTask, trace_id: unknownTrace.trace_id, actual_strategy: undefined, attribution_method: undefined, attribution_confidence: undefined,
  });
  assert.equal(result.updated, false);
  assert.equal(result.accepted, false);
  assert.equal(result.actual_strategy, null);
  assert.equal(result.attribution_method, "UNKNOWN");
  const blocked = recordExperienceBrainOutcome({
    task: unknownTask, project: fx.project, root: fx.root, scope: "PROJECT",
    task_id: "task-unknown", investigation_id: "investigation-unknown", recommendation_id: unknownRecommendation.recommendation_id,
    trace_id: unknownTrace.trace_id, strategy: "TEST_FIRST", outcome: "BLOCKED", source_ref: "source-unknown-blocked",
    currentRevision: REVISION, now: TIME, occurred_at: TIME, db: fx.primary.db, policyDb: fx.primary.db,
  }, fx.experience);
  assert.equal(blocked.outcome, "BLOCKED", "BLOCKED is a supported non-learning outcome");
  assert.equal(blocked.accepted, false);
  assert.equal(Number(inspectPolicy(fx).policy_version), 0);
});

test("E/F: delayed linkage requires stable trace identity and duplicate sources are idempotent", (t) => {
  const fx = fixture("delayed");
  t.after(() => close(fx));
  const recommendation = recommend(fx, "complete delayed task", "delayed", "session-one");
  const trace = recordExperienceBrainObservation({
    task: "complete delayed task", project: fx.project, root: fx.root, recommendation_id: recommendation.recommendation_id,
    session_id: "session-one", task_id: "task-delayed", investigation_id: "investigation-delayed",
    actions: [{ kind: "test", tool_use_id: "delayed-tool-1", strategy: "TEST_FIRST" }],
    provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true }, db: fx.primary.db, policyDb: fx.primary.db,
  });
  const delayed = outcome(fx, recommendation, "delayed", "TEST_FIRST", {
    task: "complete delayed task", session_id: "session-two", trace_id: trace.trace_id, source_ref: "delayed-source",
    evidence_revision: REVISION, currentRevision: "v11-revision-next",
  });
  assert.ok(delayed.outcome_id);
  assert.equal(delayed.accepted, true);
  assert.equal(delayed.updated, false, "one delayed result remains queued until the normal batch threshold");
  const wrongTaskEvidence = seedEvidence(fx, "evidence-delayed-wrong-task", "task-someone-else");
  const wrongTaskLink = recordExperienceBrainOutcome({
    task: "complete delayed task", project: fx.project, root: fx.root, scope: "PROJECT",
    task_id: "task-someone-else", investigation_id: "investigation-delayed",
    recommendation_id: recommendation.recommendation_id, trace_id: trace.trace_id,
    strategy: "TEST_FIRST", actual_strategy: "TEST_FIRST", outcome: "PASS", evidence_ref: wrongTaskEvidence,
    source_ref: "delayed-wrong-task", currentRevision: "v11-revision-next", now: TIME, occurred_at: TIME,
    db: fx.primary.db, policyDb: fx.primary.db,
  }, fx.experience);
  assert.equal(wrongTaskLink.status, "IGNORED", "a trace cannot be reused for a different task identity");
  const missingTraceEvidence = seedEvidence(fx, "evidence-delayed-missing-trace", "task-delayed");
  const missingTrace = recordExperienceBrainOutcome({
    task: "complete delayed task", project: fx.project, root: fx.root, scope: "PROJECT",
    task_id: "task-delayed", recommendation_id: recommendation.recommendation_id,
    strategy: "TEST_FIRST", actual_strategy: "TEST_FIRST", outcome: "PASS", evidence_ref: missingTraceEvidence,
    source_ref: "delayed-missing-trace", currentRevision: "v11-revision-next", now: TIME, occurred_at: TIME,
    db: fx.primary.db, policyDb: fx.primary.db,
  }, fx.experience);
  assert.equal(missingTrace.accepted, false, "a revision mismatch cannot be bridged by task text and recommendation alone");
  const outcomeCountBeforeDuplicate = Number(fx.primary.db.prepare("SELECT COUNT(*) AS n FROM experience_brain_outcomes WHERE project=?").get(fx.project)?.n);
  const duplicate = recordExperienceBrainOutcome({
    task: "complete delayed task", project: fx.project, root: fx.root, scope: "PROJECT", task_id: "task-delayed", investigation_id: "investigation-delayed",
    recommendation_id: recommendation.recommendation_id, strategy: "TEST_FIRST", actual_strategy: "TEST_FIRST", outcome: "PASS", evidence_ref: "evidence-delayed",
    source_ref: "delayed-source", currentRevision: REVISION, now: TIME, occurred_at: TIME, db: fx.primary.db, policyDb: fx.primary.db,
  }, fx.experience);
  assert.equal(duplicate.status, "DUPLICATE");
  assert.ok((duplicate.diagnostics as string[]).includes("DUPLICATE_SOURCE"));
  assert.equal(Number(fx.primary.db.prepare("SELECT COUNT(*) AS n FROM experience_brain_outcomes WHERE project=?").get(fx.project)?.n), outcomeCountBeforeDuplicate, "duplicate source refs cannot create a second outcome row");
  assert.equal(Number(inspectPolicy(fx).policy_version), 0, "a single delayed outcome remains below the batch threshold");
});

test("delayed outcome cannot use same task text without trace task/investigation identity", (t) => {
  const fx = fixture("delayed-unbound");
  t.after(() => close(fx));
  const task = "complete an unbound delayed task";
  const recommendation = recommend(fx, task, "delayed-unbound", "session-one", { task_id: undefined, investigation_id: undefined });
  const observed = recordExperienceBrainObservation({
    task, project: fx.project, root: fx.root, scope: "PROJECT", recommendation_id: recommendation.recommendation_id,
    session_id: "session-one", currentRevision: REVISION,
    actions: [
      { kind: "test", tool_use_id: "delayed-unbound-test", strategy: "TEST_FIRST" },
      { kind: "test", tool_use_id: "delayed-unbound-test-2", strategy: "TEST_FIRST" },
    ], provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true }, db: fx.primary.db, policyDb: fx.primary.db,
  });
  assert.equal(observed.status, "RECORDED");
  const evidenceRef = seedEvidence(fx, "evidence-delayed-unbound", "task-from-another-session");
  const result = recordExperienceBrainOutcome({
    task, project: fx.project, root: fx.root, scope: "PROJECT", recommendation_id: recommendation.recommendation_id,
    session_id: "session-two", task_id: "task-from-another-session", investigation_id: "investigation-from-another-session",
    strategy: "TEST_FIRST", outcome: "PASS", evidence_ref: evidenceRef, source_ref: "delayed-unbound-source",
    currentRevision: REVISION, now: TIME, occurred_at: TIME, db: fx.primary.db, policyDb: fx.primary.db,
  }, fx.experience);
  assert.equal(result.accepted, false);
  assert.match(String(result.reason), /delayed outcome requires/u);
});

test("retention preserves outcome-linked delayed traces and prunes only unreferenced closed rows", (t) => {
  const fx = fixture("retention");
  t.after(() => close(fx));
  const task = "retain delayed attribution history";
  const recommendation = recommend(fx, task, "retention-protected");
  const observed = recordExperienceBrainObservation({
    task, project: fx.project, root: fx.root, scope: "PROJECT", recommendation_id: recommendation.recommendation_id,
    session_id: "session-a", task_id: "task-retention-protected", investigation_id: "investigation-retention-protected", currentRevision: REVISION,
    actions: [
      { kind: "STRUCTURED_EXECUTION", tool_use_id: "retention-test-1", strategy: recommendation.recommended_strategy },
      { kind: "STRUCTURED_EXECUTION", tool_use_id: "retention-test-2", strategy: recommendation.recommended_strategy },
    ], provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true }, db: fx.primary.db, policyDb: fx.primary.db,
  });
  assert.equal(observed.status, "RECORDED");
  const protectedOutcome = outcome(fx, recommendation, "retention-protected", recommendation.recommended_strategy, { task, trace_id: observed.trace_id });
  assert.equal(protectedOutcome.accepted, true, JSON.stringify(protectedOutcome));
  const protectedTraceId = String(fx.primary.db.prepare("SELECT trace_id FROM experience_brain_decision_traces WHERE recommendation_id=?").get(recommendation.recommendation_id)?.trace_id);

  const rootKey = String(recommendation.root_key);
  const featureJson = JSON.stringify({ task_hash: "retention", category: "general", dimensions: {} });
  fx.primary.db.exec("BEGIN");
  try {
    const insertRecommendation = fx.primary.db.prepare(`INSERT INTO experience_brain_recommendations(
      recommendation_id,scope,project,root_key,strategy,feature_json,created_at
    ) VALUES(?,?,?,?,?,?,?)`);
    const insertTrace = fx.primary.db.prepare(`INSERT INTO experience_brain_decision_traces(
      trace_id,recommendation_id,scope,project,root_key,recommended_strategy,feature_json,status,created_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?)`);
    for (let index = 0; index < 4_097; index += 1) {
      const suffix = String(index).padStart(5, "0");
      const recommendationId = `retention-rec-${suffix}`;
      const traceId = `retention-trace-${suffix}`;
      const timestamp = new Date(Date.UTC(2020, 0, 1, 0, 0, index)).toISOString();
      insertRecommendation.run(recommendationId, "PROJECT", fx.project, rootKey, "TEST_FIRST", featureJson, timestamp);
      insertTrace.run(traceId, recommendationId, "PROJECT", fx.project, rootKey, "TEST_FIRST", featureJson, "CLOSED", timestamp, timestamp);
    }
    fx.primary.db.exec("COMMIT");
  } catch (error) {
    try { fx.primary.db.exec("ROLLBACK"); } catch { /* preserve fixture error */ }
    throw error;
  }
  const retention = pruneExperienceBrainRetention(fx.primary.db, { scope: "PROJECT", project: fx.project, root_key: rootKey });
  assert.equal(retention.traces_pruned, 1);
  assert.equal(retention.recommendations_pruned, 1);
  assert.ok(retention.protected_references >= 1);
  assert.equal(fx.primary.db.prepare("SELECT COUNT(*) AS count FROM experience_brain_decision_traces WHERE trace_id=?").get(protectedTraceId)?.count, 1);
  assert.equal(fx.primary.db.prepare("SELECT COUNT(*) AS count FROM experience_brain_recommendations WHERE recommendation_id=?").get(recommendation.recommendation_id)?.count, 1);
  assert.equal(fx.primary.db.prepare("SELECT COUNT(*) AS count FROM experience_brain_decision_traces WHERE project=? AND root_key=? AND status='CLOSED'").get(fx.project, rootKey)?.count, 4_097);
});

test("the supported FAIL outcome stays distinct and requires matching registered failure evidence", (t) => {
  const fx = fixture("failure");
  t.after(() => close(fx));
  const task = "reproduce a failing focused test";
  const recommendation = recommend(fx, task, "failure");
  const observed = recordExperienceBrainObservation({
    task, project: fx.project, root: fx.root, scope: "PROJECT",
    recommendation_id: recommendation.recommendation_id, session_id: "session-a", turn_id: "turn-failure",
    task_id: "task-failure", investigation_id: "investigation-failure", currentRevision: REVISION,
    actions: [
      { kind: "test", tool_use_id: "failure-test-1", strategy: "TEST_FIRST" },
      { kind: "test", tool_use_id: "failure-test-2", strategy: "TEST_FIRST" },
    ], provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true }, db: fx.primary.db, policyDb: fx.primary.db,
  });
  assert.equal(observed.status, "RECORDED");
  const result = outcome(fx, recommendation, "failure", "TEST_FIRST", {
    task, trace_id: observed.trace_id, outcome: "FAIL", evidence_outcome: "FAIL",
  });
  assert.equal(result.accepted, true);
  assert.equal(result.outcome, "FAILURE");
  assert.equal(result.updated, false, "a single verified failure remains below the batch threshold");
  assert.equal(Number(inspectPolicy(fx).policy_version), 0);
});

test("I: independent processes deduplicate racing sources and apply every unique outcome once", async (t) => {
  const fx = fixture("concurrent");
  const workers: Array<ReturnType<typeof spawnNode>> = [];
  try {
    const task = "run focused tests while tracing the concurrent call path";
    const goPath = join(fx.base, "concurrent.go");
    const submissions: Array<Record<string, unknown>> = [];
    for (let i = 1; i <= 3; i++) {
      const suffix = `concurrent-${i}`;
      const session = `session-${suffix}`;
      const recommendation = recommend(fx, task, suffix, session, { category: "testing", availableTools: ["test_runner", "read_file"] });
      assert.equal(recommendation.recommended_strategy, "TEST_FIRST");
      const observed = recordExperienceBrainObservation({
        task, project: fx.project, root: fx.root, scope: "PROJECT",
        recommendation_id: recommendation.recommendation_id, session_id: session, turn_id: `turn-${suffix}`,
        task_id: `task-${suffix}`, investigation_id: `investigation-${suffix}`, currentRevision: REVISION,
        actions: [
          { kind: "symbol_trace", tool_use_id: `${suffix}-symbol-1` },
          { kind: "call_trace", tool_use_id: `${suffix}-call` },
          { kind: "symbol_trace", tool_use_id: `${suffix}-symbol-2` },
        ],
        provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true },
        db: fx.primary.db, policyDb: fx.primary.db,
      });
      assert.equal(observed.status, "RECORDED");
      const evidenceRef = seedEvidence(fx, `evidence-${suffix}`, `task-${suffix}`);
      submissions.push({
        task, project: fx.project, root: fx.root,
        dbPath: join(fx.base, "experience.sqlite"), policyDbPath: join(fx.base, "blackbird.db"),
        readyPath: join(fx.base, `${suffix}.ready`), goPath,
        recommendation_id: recommendation.recommendation_id, trace_id: observed.trace_id,
        task_id: `task-${suffix}`, investigation_id: `investigation-${suffix}`, session_id: session, turn_id: `turn-${suffix}`,
        currentRevision: REVISION, strategy: "CODE_TRACE", outcome: "PASS", evidence_ref: evidenceRef,
        source_event_id: evidenceRef, source_ref: `source-${suffix}`, occurred_at: TIME.toISOString(),
      });
    }
    submissions.splice(1, 0, { ...submissions[0]!, readyPath: join(fx.base, "concurrent-duplicate.ready") });

    for (const submission of submissions) {
      const source = `
        import { openExperienceStore } from "./src/core/experience.ts";
        import { openStore } from "./src/core/store.ts";
        import { recordExperienceBrainOutcome } from "./src/core/experience-brain.ts";
        import { existsSync, writeFileSync } from "node:fs";
        const input = ${JSON.stringify(submission)};
        const experience = openExperienceStore({ root: input.root, path: input.dbPath });
        const primary = openStore({ path: input.policyDbPath });
        try {
          writeFileSync(input.readyPath, "READY", "utf8");
          const deadline = Date.now() + 15000;
          while (!existsSync(input.goPath)) {
            if (Date.now() >= deadline) throw new Error("concurrent outcome gate timed out");
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          const result = recordExperienceBrainOutcome({
            ...input, db: primary.db, policyDb: primary.db,
            occurred_at: new Date(input.occurred_at), now: new Date(input.occurred_at),
          }, experience);
          process.stdout.write(JSON.stringify(result));
          if (!["QUEUED", "UPDATED", "DUPLICATE"].includes(String(result.status))) process.exitCode = 1;
        } finally { primary.close(); experience.close(); }
      `;
      workers.push(spawnNode(source));
    }

    const deadline = Date.now() + 15000;
    while (!submissions.every((submission) => existsSync(String(submission.readyPath)))) {
      if (workers.some((worker) => worker.child.exitCode !== null) || Date.now() >= deadline) {
        throw new Error("concurrent writers did not all open the temporary stores before release");
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    writeFileSync(goPath, "GO", "utf8");
    const results = await Promise.all(workers.map((worker) => worker.done));
    for (const result of results) assert.equal(result.code, 0, result.stderr || result.stdout);
    const payloads = results.map((result) => JSON.parse(result.stdout) as Record<string, unknown>);
    assert.equal(payloads.filter((item) => item.status === "DUPLICATE").length, 1, "exactly one racing duplicate source is rejected");
    assert.equal(payloads.filter((item) => item.accepted === true).length, 3, "all three unique sources are accepted");

    const rows = fx.primary.db.prepare("SELECT outcome_id,strategy,recommended_strategy,accepted,applied FROM experience_brain_outcomes WHERE project=? ORDER BY outcome_id").all(fx.project) as Array<Record<string, unknown>>;
    assert.equal(rows.length, 3, "the duplicate race must not persist a second outcome");
    assert.ok(rows.every((row) => row.strategy === "CODE_TRACE" && row.recommended_strategy === "TEST_FIRST" && row.accepted === 1 && row.applied === 1));
    assert.equal(Number(inspectPolicy(fx).policy_version), 1, "one atomic batch advances policy exactly once");
    const stats = inspectPolicy(fx).stats as Record<string, { observations: number }>;
    assert.equal(stats.CODE_TRACE?.observations, 3);
    assert.equal(Number(stats.TEST_FIRST?.observations ?? 0), 0);
    const history = fx.primary.db.prepare("SELECT history_id FROM experience_brain_policy_history WHERE project=?").all(fx.project) as Array<Record<string, unknown>>;
    const training = fx.primary.db.prepare("SELECT outcome_id FROM experience_brain_policy_training WHERE history_id=?").all(history[0]?.history_id) as Array<Record<string, unknown>>;
    assert.equal(history.length, 1);
    assert.equal(training.length, 3, "policy history references every unique accepted source");
  } finally {
    for (const worker of workers) if (worker.child.exitCode === null) worker.child.kill();
    await Promise.all(workers.map((worker) => worker.done.catch(() => undefined)));
    close(fx);
  }
});
