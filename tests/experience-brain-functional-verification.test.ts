import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

import {
  EXPERIENCE_BRAIN_MAX_UPDATE_DELTA,
  formatExperienceBrainContext,
  inspectExperienceBrainPolicy,
  recordExperienceBrainObservation,
  recordExperienceBrainOutcome,
  recommendExperienceStrategy,
} from "../src/core/experience-brain.ts";
import { openExperienceStore } from "../src/core/experience.ts";
import { migrate, openStore } from "../src/core/store.ts";

const REVISION = "functional-verification-revision";
const START = new Date("2026-01-01T00:00:00.000Z");

function fixture(label: string) {
  const base = mkdtempSync(join(tmpdir(), `bbdb-eb-functional-${label}-`));
  const root = join(base, "project");
  const primary = openStore({ path: join(base, "primary.sqlite"), schemaCheck: "skip" });
  migrate(primary.db);
  const experience = openExperienceStore({ root, path: join(base, "experience.sqlite") });
  return { base, root, project: `functional-${label}`, primary, experience };
}

function close(fx: ReturnType<typeof fixture>): void {
  fx.experience.close();
  fx.primary.close();
  rmSync(fx.base, { recursive: true, force: true, maxRetries: 8, retryDelay: 20 });
}

function recommend(fx: ReturnType<typeof fixture>, suffix: string, task: string, session = "session-functional") {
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
    now: START,
    db: fx.primary.db,
    policyDb: fx.primary.db,
  }, fx.experience);
}

function observe(fx: ReturnType<typeof fixture>, suffix: string, task: string, recommendationId: string, strategy: string) {
  return recordExperienceBrainObservation({
    task,
    project: fx.project,
    root: fx.root,
    scope: "PROJECT",
    task_id: `task-${suffix}`,
    investigation_id: `investigation-${suffix}`,
    session_id: "session-functional",
    turn_id: `turn-${suffix}`,
    recommendation_id: recommendationId,
    currentRevision: REVISION,
    actions: [
      { kind: "STRUCTURED_EXECUTION", activity: "STRUCTURED_EXECUTION", event_kind: "SOURCE_SEARCH", tool_use_id: `tool-${suffix}-search`, strategy },
      { kind: "STRUCTURED_EXECUTION", activity: "STRUCTURED_EXECUTION", event_kind: "ERROR_OBSERVED", tool_use_id: `tool-${suffix}-error`, strategy },
      { kind: "STRUCTURED_EXECUTION", activity: "STRUCTURED_EXECUTION", event_kind: "RECOVERY_DECISION", tool_use_id: `tool-${suffix}-decision`, strategy },
    ],
    provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true },
    db: fx.primary.db,
    policyDb: fx.primary.db,
  });
}

function seedEvidence(fx: ReturnType<typeof fixture>, suffix: string, taskId: string, actionRef: string): string {
  const evidenceId = `functional-evidence-${suffix}`;
  fx.primary.db.prepare(`INSERT INTO ai_panic_evidence(
    evidence_id,project,plan_id,task_id,revision,event_schema_version,event_type,category,source,source_revision,occurred_at,
    criteria_json,checks_json,files_json,symbols_json,command,result_json,status,previous_id,invalidation_reason,evidence_hash,
    dedupe_key,origin,actor_id,attempt,correlation_id
  ) VALUES(?,?,?,?,?,1,'TEST_RUN_OBSERVED','TEST_RESULT','functional-test',?,?, '[]','[]','[]','[]',NULL,?,'ACTIVE',NULL,NULL,?,?, 'REGISTERED_MECHANISM',NULL,NULL,?)`)
    .run(evidenceId, fx.project, null, taskId, REVISION, REVISION, new Date(START.getTime() + 1_000).toISOString(), JSON.stringify({ status: "PASS", tool_use_id: actionRef }), `hash-${evidenceId}`, `dedupe-${evidenceId}`, actionRef);
  return evidenceId;
}

function verifiedOutcome(fx: ReturnType<typeof fixture>, suffix: string, task: string) {
  const recommendation = recommend(fx, suffix, task);
  assert.equal(recommendation.status, "OK");
  const strategy = recommendation.recommended_strategy;
  const observation = observe(fx, suffix, task, recommendation.recommendation_id, strategy);
  assert.equal(observation.status, "RECORDED", JSON.stringify(observation));
  const actionRef = `tool-${suffix}-search`;
  const evidenceRef = seedEvidence(fx, suffix, `task-${suffix}`, actionRef);
  return recordExperienceBrainOutcome({
    task,
    project: fx.project,
    root: fx.root,
    scope: "PROJECT",
    task_id: `task-${suffix}`,
    investigation_id: `investigation-${suffix}`,
    session_id: "session-functional",
    turn_id: `turn-${suffix}`,
    recommendation_id: recommendation.recommendation_id,
    trace_id: String(observation.trace_id),
    strategy,
    actual_strategy: strategy,
    attribution_method: "OBSERVED",
    attribution_confidence: "HIGH",
    outcome: "SUCCESS",
    source_event_id: actionRef,
    source_ref: `post-tool-${suffix}`,
    evidence_ref: evidenceRef,
    currentRevision: REVISION,
    now: new Date(START.getTime() + 2_000),
    occurred_at: new Date(START.getTime() + 2_000),
    db: fx.primary.db,
    policyDb: fx.primary.db,
  }, fx.experience);
}

test("Experience Brain functional path persists, applies and isolates trusted Codex observations", () => {
  const fx = fixture("path");
  const task = "Recover the service configuration after an observed tool error";
  try {
    const firstRecommendation = recommend(fx, "first", task);
    assert.equal(firstRecommendation.status, "OK");
    assert.match(formatExperienceBrainContext(firstRecommendation), /BBDB EXPERIENCE BRAIN/u);

    const firstObservation = observe(fx, "first", task, firstRecommendation.recommendation_id, firstRecommendation.recommended_strategy);
    assert.equal(firstObservation.status, "RECORDED", JSON.stringify(firstObservation));
    const replay = observe(fx, "first", task, firstRecommendation.recommendation_id, firstRecommendation.recommended_strategy);
    assert.equal(replay.status, "DUPLICATE", JSON.stringify(replay));

    const actionRow = fx.primary.db.prepare("SELECT actions_json,session_id,turn_id FROM experience_brain_decision_traces WHERE trace_id=?").get(firstObservation.trace_id) as Record<string, unknown>;
    assert.equal(actionRow.session_id, "session-functional");
    assert.equal(actionRow.turn_id, "turn-first");
    assert.match(String(actionRow.actions_json), /ERROR_OBSERVED/u);
    assert.match(String(actionRow.actions_json), /RECOVERY_DECISION/u);

    const before = inspectExperienceBrainPolicy({ task, project: fx.project, root: fx.root, scope: "PROJECT", db: fx.primary.db, policyDb: fx.primary.db }, fx.experience);
    const strategy = firstRecommendation.recommended_strategy;
    const beforeWeight = Number((before.weights as Record<string, Record<string, unknown>>)[strategy]?.configuration ?? 0);

    const outcomes = ["one", "two", "three"].map((suffix) => verifiedOutcome(fx, suffix, task));
    assert.deepEqual(outcomes.slice(0, 2).map((item) => item.status), ["QUEUED", "QUEUED"]);
    assert.equal(outcomes[2]?.status, "UPDATED", JSON.stringify(outcomes));
    assert.ok(outcomes.every((item) => item.accepted === true));
    assert.equal(outcomes[2]?.applied, true);

    const after = inspectExperienceBrainPolicy({ task, project: fx.project, root: fx.root, scope: "PROJECT", db: fx.primary.db, policyDb: fx.primary.db }, fx.experience);
    const afterWeight = Number((after.weights as Record<string, Record<string, unknown>>)[strategy]?.configuration ?? 0);
    assert.ok(afterWeight > beforeWeight, `policy weight did not change: ${beforeWeight} -> ${afterWeight}`);
    assert.ok(afterWeight - beforeWeight <= EXPERIENCE_BRAIN_MAX_UPDATE_DELTA + 1e-9);
    assert.equal(Number((after.stats as Record<string, { observations?: number }>)[strategy]?.observations), 3);

    const foreign = fixture("foreign");
    try {
      const foreignRecommendation = recommend(foreign, "foreign", task, "foreign-session");
      assert.equal(foreignRecommendation.status, "OK");
      assert.notEqual(foreignRecommendation.root_key, firstRecommendation.root_key);
      assert.equal(Number(inspectExperienceBrainPolicy({ task, project: fx.project, root: fx.root, scope: "PROJECT", db: fx.primary.db, policyDb: fx.primary.db }, fx.experience).policy_version), 1);
      assert.equal(Number(inspectExperienceBrainPolicy({ task, project: foreign.project, root: foreign.root, scope: "PROJECT", db: foreign.primary.db, policyDb: foreign.primary.db }, foreign.experience).policy_version), 0);
    } finally { close(foreign); }

    fx.experience.close();
    fx.primary.close();
    const reopenedPrimary = openStore({ path: join(fx.base, "primary.sqlite"), schemaCheck: "skip" });
    const reopenedExperience = openExperienceStore({ root: fx.root, path: join(fx.base, "experience.sqlite") });
    try {
      const recovered = recommendExperienceStrategy({ task, project: fx.project, root: fx.root, scope: "PROJECT", task_id: "recovered-task", investigation_id: "recovered-investigation", session_id: "recovered-session", currentRevision: REVISION, db: reopenedPrimary.db, policyDb: reopenedPrimary.db }, reopenedExperience);
      assert.equal(recovered.status, "OK");
      assert.equal(Number(inspectExperienceBrainPolicy({ task, project: fx.project, root: fx.root, scope: "PROJECT", db: reopenedPrimary.db, policyDb: reopenedPrimary.db }, reopenedExperience).policy_version), 1);
      assert.equal(reopenedPrimary.db.prepare("SELECT COUNT(*) AS n FROM experience_brain_decision_traces WHERE project=?").get(fx.project)?.n, 5);
    } finally {
      reopenedExperience.close();
      reopenedPrimary.close();
    }
  } finally {
    try { fx.experience.close(); } catch { /* already closed for reopen check */ }
    try { fx.primary.close(); } catch { /* already closed for reopen check */ }
    rmSync(fx.base, { recursive: true, force: true, maxRetries: 8, retryDelay: 20 });
  }
});

test("unverified duplicate Experience Brain outcomes do not train policy", () => {
  const fx = fixture("unverified");
  try {
    const task = "Investigate a missing runtime dependency";
    const recommendation = recommend(fx, "unverified", task);
    const observation = observe(fx, "unverified", task, recommendation.recommendation_id, recommendation.recommended_strategy);
    const result = recordExperienceBrainOutcome({
      task, project: fx.project, root: fx.root, scope: "PROJECT", task_id: "task-unverified", investigation_id: "investigation-unverified",
      session_id: "session-functional", recommendation_id: recommendation.recommendation_id, trace_id: String(observation.trace_id), strategy: recommendation.recommended_strategy,
      outcome: "UNVERIFIED", source_event_id: "missing-evidence", evidence_ref: "missing-evidence", currentRevision: REVISION, db: fx.primary.db, policyDb: fx.primary.db,
    }, fx.experience);
    assert.equal(result.status, "IGNORED");
    assert.equal(result.accepted, false);
    assert.match(String(result.reason), /verified|train/u);
    assert.equal(Number(inspectExperienceBrainPolicy({ task, project: fx.project, root: fx.root, scope: "PROJECT", db: fx.primary.db, policyDb: fx.primary.db }, fx.experience).policy_version), 0);
  } finally { close(fx); }
});

