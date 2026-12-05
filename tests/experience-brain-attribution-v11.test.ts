import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ensureEvidenceSchema } from "../src/core/evidence-ledger.ts";
import {
  inspectExperienceBrainPolicy,
  recordExperienceBrainObservation,
  recordExperienceBrainOutcome,
  recommendExperienceStrategy,
} from "../src/core/experience-brain.ts";
import { openExperienceStore } from "../src/core/experience.ts";
import { migrate, openStore } from "../src/core/store.ts";

const REVISION = "attribution-v11-revision";
const NEXT_REVISION = "attribution-v11-revision-next";
const TIME = new Date("2026-11-10T00:00:00.000Z");

function fixture(label: string) {
  const base = mkdtempSync(join(tmpdir(), `bbdb-brain-attribution-v11-${label}-`));
  const root = join(base, "project");
  const experience = openExperienceStore({ root, path: join(base, "experience.sqlite") });
  const primary = openStore({ path: join(base, "blackbird.db"), schemaCheck: "skip" });
  migrate(primary.db);
  ensureEvidenceSchema(experience.db);
  return { base, root, experience, primary, project: `attribution-v11-${label}` };
}

function close(fx: ReturnType<typeof fixture>): void {
  fx.experience.close();
  fx.primary.close();
  rmSync(fx.base, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
}

function inspect(fx: ReturnType<typeof fixture>, scope: "PROJECT" | "GLOBAL" = "PROJECT", project = fx.project, root = fx.root) {
  return inspectExperienceBrainPolicy({
    task: "inspect policy",
    project,
    root,
    scope,
    db: fx.primary.db,
    policyDb: fx.primary.db,
    now: TIME,
  }, fx.experience);
}

function recommendAndObserve(
  fx: ReturnType<typeof fixture>,
  input: {
    suffix: string;
    session: string;
    actor: string;
    task?: string;
    taskId?: string;
    investigationId?: string;
    scope?: "PROJECT" | "GLOBAL";
    project?: string;
    root?: string;
    trusted?: boolean;
    actualStrategy?: string;
    provenanceMarker?: string;
    evidenceRefs?: string[];
  },
) {
  const task = input.task ?? "run focused tests while reproducing the regression";
  const project = input.project ?? fx.project;
  const root = input.root ?? fx.root;
  const taskId = input.taskId ?? `task-${input.suffix}`;
  const investigationId = input.investigationId ?? `investigation-${input.suffix}`;
  const scope = input.scope ?? "PROJECT";
  const provenance = input.trusted === false
    ? undefined
    : {
        source: "codex-hook",
        event: "PostToolUse",
        trusted_interface: true,
        ...(input.provenanceMarker === undefined ? {} : { marker: input.provenanceMarker }),
      };
  const recommendation = recommendExperienceStrategy({
    task,
    project,
    root,
    scope,
    category: "testing",
    availableTools: ["test_runner", "read_file"],
    task_id: taskId,
    investigation_id: investigationId,
    session_id: input.session,
    turn_id: `turn-${input.suffix}`,
    agent_id: input.actor,
    currentRevision: REVISION,
    now: TIME,
    db: fx.primary.db,
    policyDb: fx.primary.db,
  }, fx.experience);
  assert.equal(recommendation.status, "OK", JSON.stringify(recommendation));
  assert.equal(recommendation.recommended_strategy, "TEST_FIRST", "fixture must exercise the intended Brain recommendation");

  const actionProvenance = provenance === undefined ? undefined : { ...provenance, executor_id: input.actor };
  const observation = recordExperienceBrainObservation({
    task,
    project,
    root,
    scope,
    recommendation_id: recommendation.recommendation_id,
    session_id: input.session,
    turn_id: `turn-${input.suffix}`,
    task_id: taskId,
    investigation_id: investigationId,
    agent_id: input.actor,
    currentRevision: REVISION,
    actions: [
      {
        kind: "STRUCTURED_EXECUTION",
        strategy: input.actualStrategy ?? "TEST_FIRST",
        tool_name: "test_runner",
        tool_use_id: `tool-${input.suffix}-test`,
        ...(actionProvenance === undefined ? {} : { provenance: actionProvenance }),
      },
      {
        kind: "STRUCTURED_EXECUTION",
        strategy: input.actualStrategy ?? "TEST_FIRST",
        tool_name: "test_runner",
        tool_use_id: `tool-${input.suffix}-assert`,
        ...(actionProvenance === undefined ? {} : { provenance: actionProvenance }),
      },
    ],
    ...(provenance === undefined ? {} : { provenance }),
    ...(input.evidenceRefs === undefined ? {} : { evidence_refs: input.evidenceRefs }),
    db: fx.primary.db,
    policyDb: fx.primary.db,
  });
  assert.equal(observation.status, "RECORDED", JSON.stringify(observation));
  return { task, project, root, taskId, investigationId, recommendation, observation, actor: input.actor };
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

function seedVerifiedTestEvidence(
  fx: ReturnType<typeof fixture>,
  input: { id: string; project: string; taskId: string; actor: string; source: string; revision?: string },
): string {
  const at = TIME.toISOString();
  const actionRef = observedActionRef(fx, input.taskId);
  fx.experience.db.prepare(`INSERT INTO ai_panic_evidence(
    evidence_id,project,plan_id,task_id,revision,event_schema_version,event_type,category,source,source_revision,occurred_at,
    criteria_json,checks_json,files_json,symbols_json,command,result_json,status,previous_id,invalidation_reason,evidence_hash,
    dedupe_key,origin,actor_id,attempt,correlation_id
  ) VALUES(?,?,NULL,?,1,1,'TEST_RUN_OBSERVED','TEST_RESULT',?,?,?,'[]',?,'[]','[]',NULL,?,'ACTIVE',NULL,NULL,?,?, 'REGISTERED_MECHANISM',?,NULL,?)`)
    .run(
      input.id,
      input.project,
      input.taskId,
      input.source,
      input.revision ?? REVISION,
      at,
      JSON.stringify(["assertion: expected behavior observed"]),
      JSON.stringify({
        status: "PASS",
        expected_result: "the requested behavior is present",
        observed_result: "the registered focused check confirmed the requested behavior",
        checks: ["behavior assertion passed"],
        ...(actionRef === undefined ? {} : { tool_use_id: actionRef }),
      }),
      `hash-${input.id}`,
      `dedupe-${input.id}`,
      input.actor,
      input.id,
    );
  return input.id;
}

function submitVerifiedOutcome(
  fx: ReturnType<typeof fixture>,
  trace: ReturnType<typeof recommendAndObserve>,
  input: { evidenceId: string; source: string; session?: string; currentRevision?: string },
): Record<string, unknown> {
  return recordExperienceBrainOutcome({
    task: trace.task,
    project: trace.project,
    root: trace.root,
    scope: "PROJECT",
    task_id: trace.taskId,
    investigation_id: trace.investigationId,
    recommendation_id: trace.recommendation.recommendation_id,
    trace_id: String(trace.observation.trace_id),
    session_id: input.session ?? trace.recommendation.recommended_strategy + "-verification-session",
    turn_id: `verification-${trace.taskId}`,
    agent_id: trace.actor,
    strategy: "TEST_FIRST",
    outcome: "PASS",
    evidence_ref: input.evidenceId,
    source_event_id: input.evidenceId,
    source_ref: input.source,
    currentRevision: input.currentRevision ?? REVISION,
    now: TIME,
    occurred_at: TIME,
    db: fx.primary.db,
    policyDb: fx.primary.db,
  }, fx.experience);
}

test("matched verified TEST_FIRST traces update only the TEST_FIRST policy", (t) => {
  const fx = fixture("matched-batch");
  t.after(() => close(fx));
  const before = inspect(fx);
  const traces = [1, 2, 3].map((index) => recommendAndObserve(fx, {
    suffix: `matched-${index}`,
    session: `session-matched-${index}`,
    actor: `executor-matched-${index}`,
  }));

  const outcomes = traces.map((trace, index) => {
    const evidenceId = seedVerifiedTestEvidence(fx, {
      id: `evidence-matched-${index + 1}`,
      project: fx.project,
      taskId: trace.taskId,
      actor: trace.actor,
      source: `registered-focused-test-${index + 1}`,
    });
    return submitVerifiedOutcome(fx, trace, {
      evidenceId,
      source: `outcome-source-matched-${index + 1}`,
      session: `session-verify-matched-${index + 1}`,
    });
  });

  assert.ok(outcomes.every((outcome) => outcome.accepted === true), JSON.stringify(outcomes));
  assert.ok(outcomes.some((outcome) => outcome.updated === true), "the third independent verified outcome should apply the normal batch");
  const after = inspect(fx);
  assert.equal(Number(after.policy_version), Number(before.policy_version) + 1);
  const stats = after.stats as Record<string, { observations: number }>;
  assert.equal(stats.TEST_FIRST?.observations, 3);
  assert.equal(Number(stats.CODE_TRACE?.observations ?? 0), 0);
  const beforeWeights = before.weights as Record<string, Record<string, number>>;
  const afterWeights = after.weights as Record<string, Record<string, number>>;
  assert.notDeepEqual(afterWeights.TEST_FIRST, beforeWeights.TEST_FIRST, "the credited strategy parameters must change");
  assert.deepEqual(afterWeights.CODE_TRACE, beforeWeights.CODE_TRACE, "an uncredited strategy must remain unchanged");
  const appliedRows = fx.primary.db.prepare("SELECT delta_json FROM experience_brain_outcomes WHERE project=? AND applied=1 ORDER BY outcome_id").all(fx.project) as Array<{ delta_json?: string }>;
  assert.equal(appliedRows.length, 3);
  for (const feature of Object.keys(afterWeights.TEST_FIRST ?? {})) {
    const creditedDelta = appliedRows.reduce((sum, row) => sum + Number((JSON.parse(String(row.delta_json ?? "{}")) as Record<string, number>)[feature] ?? 0), 0);
    assert.ok(Math.abs(creditedDelta - (Number(afterWeights.TEST_FIRST?.[feature]) - Number(beforeWeights.TEST_FIRST?.[feature]))) <= 2e-6,
      `per-outcome ${feature} credit should sum to the bounded policy change`);
  }
});

test("a recommendation with no observed actions cannot create an accepted learning signal", (t) => {
  const fx = fixture("actionless");
  t.after(() => close(fx));
  const task = "run focused tests without recording any execution";
  const taskId = "task-actionless";
  const investigationId = "investigation-actionless";
  const actor = "executor-actionless";
  const recommendation = recommendExperienceStrategy({
    task,
    project: fx.project,
    root: fx.root,
    scope: "PROJECT",
    category: "testing",
    availableTools: ["test_runner", "read_file"],
    task_id: taskId,
    investigation_id: investigationId,
    session_id: "session-actionless-recommendation",
    turn_id: "turn-actionless",
    agent_id: actor,
    currentRevision: REVISION,
    now: TIME,
    db: fx.primary.db,
    policyDb: fx.primary.db,
  }, fx.experience);
  const traceId = fx.primary.db.prepare("SELECT trace_id FROM experience_brain_decision_traces WHERE recommendation_id=?")
    .get(recommendation.recommendation_id)?.trace_id;
  const evidenceId = seedVerifiedTestEvidence(fx, {
    id: "evidence-actionless",
    project: fx.project,
    taskId,
    actor,
    source: "registered-actionless-test",
  });

  const result = recordExperienceBrainOutcome({
    task,
    project: fx.project,
    root: fx.root,
    scope: "PROJECT",
    task_id: taskId,
    investigation_id: investigationId,
    recommendation_id: recommendation.recommendation_id,
    trace_id: String(traceId),
    session_id: "session-actionless-verification",
    agent_id: actor,
    strategy: recommendation.recommended_strategy,
    outcome: "PASS",
    evidence_ref: evidenceId,
    source_event_id: evidenceId,
    source_ref: "actionless-outcome-source",
    currentRevision: REVISION,
    now: TIME,
    occurred_at: TIME,
    db: fx.primary.db,
    policyDb: fx.primary.db,
  }, fx.experience);
  assert.equal(result.accepted, false);
  assert.equal(result.updated, false);
  assert.equal(result.actual_strategy, null);
  assert.equal(Number(inspect(fx).policy_version), 0);
});

test("untrusted structured claims stay UNKNOWN while outcome-time attribution uses the stored trusted hook trace", (t) => {
  const fx = fixture("trust-boundary");
  t.after(() => close(fx));

  const untrusted = recommendAndObserve(fx, {
    suffix: "untrusted-claim",
    session: "session-untrusted-claim",
    actor: "executor-untrusted",
    trusted: false,
    actualStrategy: "CODE_TRACE",
  });
  const untrustedEvidence = seedVerifiedTestEvidence(fx, {
    id: "evidence-untrusted-claim",
    project: fx.project,
    taskId: untrusted.taskId,
    actor: untrusted.actor,
    source: "registered-untrusted-claim-test",
  });
  const rejected = recordExperienceBrainOutcome({
    task: untrusted.task,
    project: fx.project,
    root: fx.root,
    scope: "PROJECT",
    task_id: untrusted.taskId,
    investigation_id: untrusted.investigationId,
    recommendation_id: untrusted.recommendation.recommendation_id,
    trace_id: String(untrusted.observation.trace_id),
    session_id: "session-untrusted-verification",
    agent_id: untrusted.actor,
    strategy: "CODE_TRACE",
    outcome: "PASS",
    evidence_ref: untrustedEvidence,
    source_event_id: untrustedEvidence,
    source_ref: "untrusted-outcome-source",
    currentRevision: REVISION,
    now: TIME,
    occurred_at: TIME,
    db: fx.primary.db,
    policyDb: fx.primary.db,
  }, fx.experience);
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.updated, false);
  assert.equal(rejected.actual_strategy, null);
  assert.equal(Number(inspect(fx).policy_version), 0);

  const trusted = recommendAndObserve(fx, {
    suffix: "trusted-hook",
    session: "session-trusted-hook",
    actor: "executor-trusted",
  });
  const trustedEvidence = seedVerifiedTestEvidence(fx, {
    id: "evidence-trusted-hook",
    project: fx.project,
    taskId: trusted.taskId,
    actor: trusted.actor,
    source: "registered-trusted-hook-test",
  });
  const accepted = submitVerifiedOutcome(fx, trusted, {
    evidenceId: trustedEvidence,
    source: "trusted-outcome-source",
    session: "session-final-verification",
  });
  assert.equal(accepted.accepted, true, JSON.stringify(accepted));
  assert.equal(accepted.actual_strategy, "TEST_FIRST");
  assert.ok(["EXPLICIT", "OBSERVED"].includes(String(accepted.attribution_method)));
  assert.equal(accepted.executor_agent_id, trusted.actor);
  assert.equal(accepted.evidence_actor_id, trusted.actor);
});

test("registered verification from an actor other than the traced executor cannot train", (t) => {
  const fx = fixture("actor-mismatch");
  t.after(() => close(fx));
  const trace = recommendAndObserve(fx, {
    suffix: "actor-mismatch",
    session: "session-actor-mismatch",
    actor: "trace-executor-id",
  });
  const evidenceId = seedVerifiedTestEvidence(fx, {
    id: "evidence-actor-mismatch",
    project: fx.project,
    taskId: trace.taskId,
    actor: "different-evidence-actor-id",
    source: "registered-verifier-source",
  });

  const result = submitVerifiedOutcome(fx, trace, { evidenceId, source: "actor-mismatch-source" });
  assert.equal(result.accepted, false);
  assert.equal(result.updated, false);
  assert.match(String(result.reason), /actor.*match|match.*actor/iu);
  assert.equal(Number(inspect(fx).policy_version), 0);
});

test("action sequences from multiple identified executors are mixed and sensitive opaque references are hashed", (t) => {
  const fx = fixture("actor-mixed-redaction");
  t.after(() => close(fx));
  const recommendation = recommendExperienceStrategy({
    task: "inspect configuration and reproduce a regression",
    project: fx.project,
    root: fx.root,
    scope: "PROJECT",
    category: "testing",
    availableTools: ["read_file", "test_runner"],
    task_id: "task-api_key=opaque-secret",
    investigation_id: "investigation-api_key=opaque-secret",
    session_id: "session-api_key=opaque-secret",
    turn_id: "turn-api_key=opaque-secret",
    agent_id: "executor-api_key=opaque-secret",
    currentRevision: REVISION,
    now: TIME,
    db: fx.primary.db,
    policyDb: fx.primary.db,
  }, fx.experience);
  assert.equal(recommendation.status, "OK");
  const result = recordExperienceBrainObservation({
    task: "inspect configuration and reproduce a regression",
    project: fx.project,
    root: fx.root,
    scope: "PROJECT",
    recommendation_id: recommendation.recommendation_id,
    session_id: "session-api_key=opaque-secret",
    turn_id: "turn-api_key=opaque-secret",
    task_id: "task-api_key=opaque-secret",
    investigation_id: "investigation-api_key=opaque-secret",
    currentRevision: REVISION,
    actions: [
      { kind: "read_config", tool_use_id: "tool-api_key=opaque-secret-1", agent_id: "executor-one" },
      { kind: "symbol_trace", tool_use_id: "tool-api_key=opaque-secret-2", agent_id: "executor-two" },
    ],
    provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true },
    db: fx.primary.db,
    policyDb: fx.primary.db,
  });
  assert.equal(result.status, "RECORDED");
  const trace = fx.primary.db.prepare("SELECT actual_strategy,attribution_method,actions_json,session_id,task_id,investigation_id FROM experience_brain_decision_traces WHERE trace_id=?")
    .get(result.trace_id) as Record<string, unknown>;
  assert.equal(trace.attribution_method, "MIXED");
  assert.equal(trace.actual_strategy, null);
  const serialized = JSON.stringify(trace);
  assert.doesNotMatch(serialized, /api_key=opaque-secret/u);
  assert.ok(serialized.includes("executor-one") && serialized.includes("executor-two"), "action executor identities should remain attributed individually");
  assert.equal(Number(inspect(fx).policy_version), 0, "mixed executor behavior must not train either strategy");
});

test("GLOBAL policy inspection hides project trace details while exact PROJECT inspection retains them", (t) => {
  const fx = fixture("policy-privacy");
  t.after(() => close(fx));
  const projectTrace = recommendAndObserve(fx, {
    suffix: "project-private",
    session: "private-project-session-marker",
    actor: "private-project-executor-marker",
    evidenceRefs: ["private-project-evidence-marker"],
    provenanceMarker: "private-project-provenance-marker",
  });
  const projectDetails = JSON.stringify(inspect(fx, "PROJECT", fx.project, fx.root));
  for (const marker of [
    projectTrace.taskId,
    projectTrace.investigationId,
    "private-project-session-marker",
    "private-project-provenance-marker",
    "private-project-evidence-marker",
    "tool-project-private-test",
  ]) assert.ok(projectDetails.includes(marker), `PROJECT inspection should retain ${marker}`);

  const globalTrace = recommendAndObserve(fx, {
    suffix: "global-origin-private",
    session: "other-project-session-marker",
    actor: "other-project-executor-marker",
    scope: "GLOBAL",
    project: fx.project,
    root: fx.root,
    evidenceRefs: ["other-project-evidence-marker"],
    provenanceMarker: "other-project-provenance-marker",
  });
  const otherProject = "attribution-v11-another-project";
  const globalDetails = JSON.stringify(inspect(fx, "GLOBAL", otherProject, join(fx.base, "another-project")));
  for (const marker of [
    globalTrace.taskId,
    globalTrace.investigationId,
    "other-project-session-marker",
    "other-project-provenance-marker",
    "other-project-evidence-marker",
    "tool-global-origin-private-test",
    String(globalTrace.observation.trace_id),
  ]) assert.ok(!globalDetails.includes(marker), `GLOBAL inspection must not expose ${marker}`);
});

test("delayed registered verification in later sessions updates only after the exact trace batch closes", (t) => {
  const fx = fixture("delayed-batch");
  t.after(() => close(fx));
  const initialPolicy = inspect(fx);
  const traces = [1, 2, 3].map((index) => recommendAndObserve(fx, {
    suffix: `delayed-${index}`,
    session: `session-investigate-${index}`,
    actor: `executor-delayed-${index}`,
    task: `run focused tests for delayed verified task ${index}`,
  }));

  const outcomes: Array<Record<string, unknown>> = [];
  for (const [index, trace] of traces.entries()) {
    const evidenceId = seedVerifiedTestEvidence(fx, {
      id: `evidence-delayed-${index + 1}`,
      project: fx.project,
      taskId: trace.taskId,
      actor: trace.actor,
      source: `third-session-registered-verification-${index + 1}`,
    });
    const outcome = submitVerifiedOutcome(fx, trace, {
      evidenceId,
      source: `delayed-outcome-source-${index + 1}`,
      session: `session-verify-${index + 1}`,
      currentRevision: NEXT_REVISION,
    });
    assert.equal(outcome.accepted, true, JSON.stringify(outcome));
    assert.equal(outcome.actual_strategy, "TEST_FIRST");
    assert.equal(outcome.executor_agent_id, trace.actor);
    outcomes.push(outcome);
    if (index < traces.length - 1) {
      assert.equal(outcome.updated, false, "partial delayed batch must remain queued");
      assert.equal(Number(inspect(fx).policy_version), Number(initialPolicy.policy_version));
    }
  }

  assert.equal(outcomes.at(-1)?.updated, true, "the final registered verification should apply the full batch");
  const finalPolicy = inspect(fx);
  assert.equal(Number(finalPolicy.policy_version), Number(initialPolicy.policy_version) + 1);
  const stats = finalPolicy.stats as Record<string, { observations: number }>;
  assert.equal(stats.TEST_FIRST?.observations, 3);
  assert.equal(Number(stats.CODE_TRACE?.observations ?? 0), 0);
  for (const outcome of outcomes) {
    const row = fx.primary.db.prepare("SELECT credit_json,source_evidence_id,source_ref FROM experience_brain_outcomes WHERE outcome_id=?")
      .get(outcome.outcome_id) as { credit_json?: string; source_evidence_id?: string; source_ref?: string } | undefined;
    assert.ok(row);
    const credit = JSON.parse(String(row?.credit_json ?? "{}")) as Record<string, unknown>;
    assert.equal(credit.source_evidence_id, row?.source_evidence_id);
    assert.equal(credit.evidence_source, `third-session-registered-verification-${outcomes.indexOf(outcome) + 1}`);
    assert.equal(credit.source_ref, row?.source_ref);
    assert.equal(credit.executor_agent_id, outcome.executor_agent_id);
    assert.equal(credit.evidence_actor_id, outcome.evidence_actor_id);
    assert.ok(Array.isArray(credit.supporting_action_refs) && credit.supporting_action_refs.length > 0);
  }
});
