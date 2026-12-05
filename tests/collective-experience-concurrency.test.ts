import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  bridgeCollectiveExperienceLearning,
  fuseCollectiveEvidence,
  ingestCollectiveCoordinationEvent,
} from "../src/core/collective-experience.ts";
import { appendEvidence, ensureEvidenceSchema } from "../src/core/evidence-ledger.ts";
import { openExperienceStore } from "../src/core/experience.ts";
import { recordExperienceBrainObservation, recommendExperienceStrategy } from "../src/core/experience-brain.ts";
import { deriveWorkspaceIdentity, publishCoordinationEvent, registerPresence } from "../src/core/workspace-coordination.ts";
import { migrate, openStore } from "../src/core/store.ts";

test("concurrent collective fusion and bridge do not duplicate aggregates or policy training", async () => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-collective-concurrency-"));
  const root = join(base, "project");
  mkdirSync(root, { recursive: true });
  const dbPath = join(base, "blackbird.db");
  const store = openStore({ path: dbPath, schemaCheck: "skip" });
  migrate(store.db);
  ensureEvidenceSchema(store.db);
  const experience = openExperienceStore({ root, path: join(base, "experience.sqlite") });
  const identity = deriveWorkspaceIdentity(root, "concurrency");
  const sessionA = "executor-concurrent";
  const sessionB = "verifier-concurrent";
  const task = "Use the verified strategy for concurrent collective learning.";
  const revision = "rev-concurrent";
  const now = new Date("2026-11-12T00:00:00.000Z");
  const dbA = new DatabaseSync(dbPath);
  const dbB = new DatabaseSync(dbPath);
  try {
    registerPresence(store.db, identity, { session_id: sessionA, status: "ACTIVE", ttl_ms: 60 * 60 * 1000, visibility: "PROJECT_SHARED" });
    registerPresence(store.db, identity, { session_id: sessionB, status: "ACTIVE", ttl_ms: 60 * 60 * 1000, visibility: "PROJECT_SHARED" });
    const recommendation = recommendExperienceStrategy({ task, project: identity.project_id, root, scope: "PROJECT", task_id: "task-concurrent", investigation_id: "investigation-concurrent", session_id: sessionA, turn_id: "turn-concurrent", currentRevision: revision, db: store.db, policyDb: store.db }, experience);
    const observed = recordExperienceBrainObservation({ task, project: identity.project_id, root, scope: "PROJECT", task_id: "task-concurrent", investigation_id: "investigation-concurrent", session_id: sessionA, turn_id: "turn-concurrent", currentRevision: revision, recommendation_id: recommendation.recommendation_id, actions: [{ kind: "STRUCTURED_EXECUTION", strategy: "TEST_FIRST", tool_use_id: "concurrent-action", provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true } }], provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true }, db: store.db, policyDb: store.db });
    const refs = [sessionA, sessionB].map((session) => String(appendEvidence(store.db, { project: identity.project_id, task_id: "task-concurrent", revision: 1, event_type: "TEST_RUN_OBSERVED", category: "TEST_RESULT", source: "concurrency-test", source_revision: revision, checks: ["target"], result: { passed: true, status: "PASS", tool_use_id: "concurrent-action" }, origin: "REGISTERED_MECHANISM", dedupe_key: `concurrent-${session}`, correlation_id: `concurrent-${session}` }).evidence_id));
    const eventIds = [
      publishCoordinationEvent(store.db, identity, { session_id: sessionA, event_type: "TEST_RESULT", dedup_key: "concurrent-source-a", task_ids: ["task-concurrent"], visibility: "PROJECT_SHARED", confidence: "CONFIRMED", evidence_refs: [refs[0]], payload: { category: "EXECUTION", task_id: "task-concurrent", revision, strategy: "TEST_FIRST", actual_strategy: "TEST_FIRST", recommendation_id: recommendation.recommendation_id, trace_id: observed.trace_id }, provenance: "concurrency-test", source: "concurrency-test" }).event_id,
      publishCoordinationEvent(store.db, identity, { session_id: sessionB, event_type: "TEST_RESULT", dedup_key: "concurrent-source-b", task_ids: ["task-concurrent"], visibility: "PROJECT_SHARED", confidence: "CONFIRMED", evidence_refs: [refs[1]], payload: { category: "VERIFICATION", task_id: "task-concurrent", revision, strategy: "TEST_FIRST", actual_strategy: "TEST_FIRST", outcome: "SUCCESS", recommendation_id: recommendation.recommendation_id, trace_id: observed.trace_id }, provenance: "concurrency-test", source: "concurrency-test" }).event_id,
    ];
    const ingested = eventIds.map((eventId, index) => ingestCollectiveCoordinationEvent(store.db, { identity, source_event_id: String(eventId), evidence_db: store.db, now: new Date(now.getTime() + index) }));
    const ids = ingested.map((row) => String(row.collective_id));
    assert.equal(ids.every(Boolean), true);
    const fusionResults = await Promise.all([
      Promise.resolve().then(() => fuseCollectiveEvidence(dbA, { identity, collective_ids: ids, evidence_db: dbA, now })),
      Promise.resolve().then(() => fuseCollectiveEvidence(dbB, { identity, collective_ids: ids, evidence_db: dbB, now })),
    ]);
    assert.equal(fusionResults.filter((row) => row.status === "FUSED").length, 1, JSON.stringify(fusionResults));
    assert.equal(fusionResults.filter((row) => row.status !== "FUSED").length, 1, JSON.stringify(fusionResults));
    const bridgeResults = await Promise.all([
      new Promise((resolve) => setImmediate(() => resolve(bridgeCollectiveExperienceLearning(dbA, { identity, task, revision, policyDb: dbA, experienceStore: experience, now })))),
      new Promise((resolve) => setImmediate(() => resolve(bridgeCollectiveExperienceLearning(dbB, { identity, task, revision, policyDb: dbB, experienceStore: experience, now })))),
    ]);
    const linked = bridgeResults.filter((row) => row.status === "LINKED");
    assert.equal(linked.length, 1, JSON.stringify(bridgeResults));
    const outcomes = Number((store.db.prepare("SELECT COUNT(*) AS n FROM experience_brain_outcomes WHERE source_ref LIKE 'cex_%'").get() as { n: number }).n);
    const histories = Number((store.db.prepare("SELECT COUNT(*) AS n FROM experience_brain_policy_history WHERE reason LIKE '%collective%' OR training_refs_json LIKE '%cex_%'").get() as { n: number }).n);
    assert.equal(outcomes, 1);
    assert.ok(histories <= 1, `policy history duplicated: ${histories}`);
    const versions = store.db.prepare("SELECT policy_version FROM experience_brain_policies WHERE scope='PROJECT' AND project=?").get(identity.project_id) as { policy_version?: number } | undefined;
    assert.ok(Number(versions?.policy_version ?? 0) <= 1, `policy version advanced more than once: ${versions?.policy_version}`);
  } finally {
    dbA.close();
    dbB.close();
    experience.close();
    store.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});
