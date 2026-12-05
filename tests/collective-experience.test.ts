import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  collectiveExperienceContext,
  collectiveExperienceLearningSignals,
  ensureCollectiveExperienceSchema,
  fuseCollectiveEvidence,
  ingestCollectiveCoordinationEvent,
  inspectCollectiveExperience,
  retractCollectiveExperience,
} from "../src/core/collective-experience.ts";
import { appendEvidence, ensureEvidenceSchema } from "../src/core/evidence-ledger.ts";
import {
  acceptHandoff,
  deriveWorkspaceIdentity,
  offerHandoff,
  publishCoordinationEvent,
  registerPresence,
  type WorkspaceIdentity,
} from "../src/core/workspace-coordination.ts";
import { migrate, openStore } from "../src/core/store.ts";

function fixture(label: string) {
  const base = mkdtempSync(join(tmpdir(), `bbdb-collective-${label}-`));
  const root = join(base, "project");
  mkdirSync(root, { recursive: true });
  const store = openStore({ path: join(base, "blackbird.db"), schemaCheck: "skip" });
  migrate(store.db);
  ensureEvidenceSchema(store.db);
  ensureCollectiveExperienceSchema(store.db);
  const identity = deriveWorkspaceIdentity(root, `collective-${label}`);
  const close = () => { store.close(); rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }); };
  return { base, root, store, identity, close };
}

function registeredEvidence(fx: ReturnType<typeof fixture>, taskId: string, dedupe: string): string {
  const row = appendEvidence(fx.store.db, {
    project: fx.identity.project_id,
    task_id: taskId,
    revision: 1,
    event_type: "TEST_RUN_OBSERVED",
    category: "TEST_RESULT",
    source: "collective-test",
    source_revision: "rev-a",
    checks: ["target behavior"],
    result: { passed: true },
    origin: "REGISTERED_MECHANISM",
    dedupe_key: dedupe,
  });
  return String(row.evidence_id);
}

function presence(db: DatabaseSync, identity: WorkspaceIdentity, session: string, agent = session): void {
  registerPresence(db, identity, { session_id: session, agent_id: agent, status: "ACTIVE", ttl_ms: 60 * 60 * 1000, visibility: "PROJECT_SHARED" });
}

function event(db: DatabaseSync, identity: WorkspaceIdentity, session: string, dedup: string, payload: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return publishCoordinationEvent(db, identity, {
    session_id: session,
    agent_id: `${session}-agent`,
    event_type: String(extra.event_type ?? "DISCOVERY"),
    dedup_key: dedup,
    task_ids: [String(payload.task_id ?? "task-1")],
    visibility: "PROJECT_SHARED",
    confidence: (extra.confidence as "CONFIRMED" | "HYPOTHESIS" | "INTENT" | "UNMEASURED" | undefined) ?? "CONFIRMED",
    evidence_refs: Array.isArray(payload.evidence_refs) ? payload.evidence_refs.filter((value): value is string => typeof value === "string") : ["ev-1"],
    payload,
    provenance: "collective-test",
    source: "test",
  });
}

function ingest(db: DatabaseSync, identity: WorkspaceIdentity, sourceEventId: string) {
  return ingestCollectiveCoordinationEvent(db, { identity, source_event_id: sourceEventId, now: new Date("2026-01-01T00:00:00.000Z") });
}

test("A: independent discovery and verification fuse and become bounded context", () => {
  const fx = fixture("a");
  try {
    presence(fx.store.db, fx.identity, "session-a");
    presence(fx.store.db, fx.identity, "session-b");
    const evidenceA = registeredEvidence(fx, "task-a", "a-evidence");
    const evidenceB = registeredEvidence(fx, "task-a", "b-evidence");
    const evidenceExecution = registeredEvidence(fx, "task-a", "execution-evidence");
    const first = event(fx.store.db, { ...fx.identity, revision: "rev-a" }, "session-a", "a-discovery", { task_id: "task-a", revision: "rev-a", strategy: "CODE_TRACE", evidence_refs: [evidenceA] });
    const second = event(fx.store.db, { ...fx.identity, revision: "rev-a" }, "session-b", "a-verify", { task_id: "task-a", revision: "rev-a", strategy: "CODE_TRACE", outcome: "SUCCESS", attribution_method: "OBSERVED", attribution_confidence: "HIGH", evidence_refs: [evidenceB] }, { event_type: "TEST_RESULT" });
    const execution = event(fx.store.db, { ...fx.identity, revision: "rev-a" }, "session-a", "a-execution", { category: "EXECUTION", task_id: "task-a", revision: "rev-a", strategy: "CODE_TRACE", evidence_refs: [evidenceExecution] }, { event_type: "TASK_COMPLETED" });
    const one = ingest(fx.store.db, fx.identity, String(first.event_id));
    const two = ingest(fx.store.db, fx.identity, String(second.event_id));
    const three = ingest(fx.store.db, fx.identity, String(execution.event_id));
    assert.equal(one.status, "RECORDED");
    assert.equal(two.status, "RECORDED");
    assert.equal(three.status, "RECORDED");
    const fused = fuseCollectiveEvidence(fx.store.db, { identity: fx.identity, collective_ids: [String(one.collective_id), String(two.collective_id), String(three.collective_id)] });
    assert.equal(fused.status, "FUSED");
    const context = collectiveExperienceContext(fx.store.db, { identity: fx.identity, task_id: "task-a", revision: "rev-a" });
    assert.equal(context.status, "OK");
    assert.match(String(context.context), /CODE_TRACE/u);
    assert.equal(collectiveExperienceLearningSignals(fx.store.db, { identity: fx.identity, revision: "rev-a" }).length, 1);
  } finally { fx.close(); }
});

test("B and D: handoff preserves executor and verifier roles without crediting the source", () => {
  const fx = fixture("handoff");
  try {
    presence(fx.store.db, fx.identity, "source");
    presence(fx.store.db, fx.identity, "recipient");
    const handoff = offerHandoff(fx.store.db, fx.identity, {
      from_session: "source",
      to_session: "recipient",
      task_id: "task-handoff",
      summary: "continue the verification",
      next_step: "run the focused test",
      dedup_key: "collective-handoff",
    });
    assert.equal(handoff.status, "OFFERED");
    assert.equal(acceptHandoff(fx.store.db, fx.identity, String(handoff.handoff_id), "recipient"), true);
    const published = event(fx.store.db, fx.identity, "source", "handoff-result", {
      category: "HANDOFF_RESULT", task_id: "task-handoff", revision: "rev-1", strategy: "TEST_FIRST", outcome: "SUCCESS",
      executor_session_id: "recipient", executor_agent_id: "recipient-agent", verifier_session_id: "source", verifier_agent_id: "source-agent",
      participant_roles: [{ session_id: "source", role: "HANDOFF_SOURCE" }, { session_id: "recipient", role: "EXECUTOR" }, { session_id: "source", role: "VERIFIER" }], evidence_refs: ["ev-handoff"],
    }, { event_type: "TASK_COMPLETED" });
    const row = ingest(fx.store.db, fx.identity, String(published.event_id));
    const records = inspectCollectiveExperience(fx.store.db, { identity: fx.identity, collective_id: String(row.collective_id) });
    assert.equal(records.length, 1);
    assert.equal(records[0]?.executor_session_id, "recipient");
    assert.equal(records[0]?.verifier_session_id, "source");
    const roles = JSON.parse(String(records[0]?.participant_roles_json)) as Array<Record<string, unknown>>;
    assert.ok(roles.some((item) => item.session_id === "recipient" && item.role === "EXECUTOR"));
    assert.deepEqual(collectiveExperienceLearningSignals(fx.store.db, { identity: fx.identity }), [], "intent-only handoff data must not train");
  } finally { fx.close(); }
});

test("C and H: copied messages and duplicate source events do not add independent signals", () => {
  const fx = fixture("dedupe");
  try {
    presence(fx.store.db, fx.identity, "session-a");
    const published = event(fx.store.db, fx.identity, "session-a", "same-source", { task_id: "task-c", revision: "rev-c", strategy: "TEST_FIRST", outcome: "SUCCESS", evidence_refs: ["ev-c"], attribution_method: "OBSERVED", attribution_confidence: "HIGH" }, { event_type: "TEST_RESULT" });
    const first = ingest(fx.store.db, fx.identity, String(published.event_id));
    const duplicate = ingest(fx.store.db, fx.identity, String(published.event_id));
    assert.equal(first.status, "RECORDED");
    assert.equal(duplicate.status, "DUPLICATE");
    assert.deepEqual(collectiveExperienceLearningSignals(fx.store.db, { identity: fx.identity }), [], "one copied PASS is not an independent fused outcome");
  } finally { fx.close(); }
});

test("E: conflicting strategies remain contested instead of selecting a winner", () => {
  const fx = fixture("conflict");
  try {
    presence(fx.store.db, fx.identity, "session-a");
    presence(fx.store.db, fx.identity, "session-b");
    const a = ingest(fx.store.db, fx.identity, String(event(fx.store.db, fx.identity, "session-a", "conflict-a", { task_id: "task-e", revision: "rev-e", strategy: "CODE_TRACE", evidence_refs: ["ev-e1"] }).event_id));
    const b = ingest(fx.store.db, fx.identity, String(event(fx.store.db, fx.identity, "session-b", "conflict-b", { task_id: "task-e", revision: "rev-e", strategy: "DEPENDENCY_ANALYSIS", evidence_refs: ["ev-e2"] }).event_id));
    const result = fuseCollectiveEvidence(fx.store.db, { identity: fx.identity, collective_ids: [String(a.collective_id), String(b.collective_id)] });
    assert.equal(result.status, "CONFLICT");
    assert.equal(inspectCollectiveExperience(fx.store.db, { identity: fx.identity, status: "CONTESTED" }).length, 3);
    assert.deepEqual(collectiveExperienceLearningSignals(fx.store.db, { identity: fx.identity }), []);
  } finally { fx.close(); }
});

test("F and G: revision and project identity isolate collective context", () => {
  const fx = fixture("isolation");
  const otherRoot = join(fx.base, "other");
  mkdirSync(otherRoot, { recursive: true });
  try {
    presence(fx.store.db, fx.identity, "session-a");
    const row = ingest(fx.store.db, { ...fx.identity, revision: "rev-f" }, String(event(fx.store.db, { ...fx.identity, revision: "rev-f" }, "session-a", "isolation", { task_id: "task-f", revision: "rev-f", strategy: "CONFIGURATION_ANALYSIS", evidence_refs: ["ev-f"] }).event_id));
    assert.equal(collectiveExperienceContext(fx.store.db, { identity: { ...deriveWorkspaceIdentity(otherRoot, "other-project"), revision: "rev-f" }, task_id: "task-f", revision: "rev-f" }).status, "NO_MATCH");
    assert.equal(collectiveExperienceContext(fx.store.db, { identity: fx.identity, task_id: "task-f", revision: "different-revision" }).status, "NO_MATCH");
    assert.equal(row.status, "RECORDED");
  } finally { fx.close(); }
});

test("I: retraction removes activation but preserves provenance history", () => {
  const fx = fixture("retract");
  try {
    presence(fx.store.db, fx.identity, "session-a");
    const published = event(fx.store.db, fx.identity, "session-a", "retract", { task_id: "task-i", revision: "rev-i", strategy: "TEST_FIRST", evidence_refs: ["ev-i"] });
    const row = ingest(fx.store.db, fx.identity, String(published.event_id));
    const revoked = retractCollectiveExperience(fx.store.db, { identity: fx.identity, collective_id: String(row.collective_id), reason: "verification was later disproved" });
    assert.equal(revoked.status, "REVOKED");
    assert.equal(collectiveExperienceContext(fx.store.db, { identity: fx.identity, task_id: "task-i" }).status, "NO_MATCH");
    const history = inspectCollectiveExperience(fx.store.db, { identity: fx.identity, collective_id: String(row.collective_id), status: "REVOKED" });
    assert.equal(history.length, 1);
    assert.match(String(history[0]?.revocation_reason), /disproved/u);
  } finally { fx.close(); }
});

test("J: two SQLite handles race duplicate ingestion without double projection", async () => {
  const fx = fixture("concurrent");
  const second = new DatabaseSync(join(fx.base, "blackbird.db"));
  try {
    presence(fx.store.db, fx.identity, "session-a");
    ensureCollectiveExperienceSchema(second);
    const published = event(fx.store.db, fx.identity, "session-a", "concurrent", { task_id: "task-j", revision: "rev-j", evidence_refs: ["ev-j"] });
    const run = (db: DatabaseSync) => new Promise<Record<string, unknown>>((resolve) => {
      setImmediate(() => resolve(ingest(db, fx.identity, String(published.event_id))));
    });
    const [first, duplicate] = await Promise.all([run(fx.store.db), run(second)]);
    assert.deepEqual([String(first.status), String(duplicate.status)].sort(), ["DUPLICATE", "RECORDED"]);
    assert.equal(inspectCollectiveExperience(fx.store.db, { identity: fx.identity }).length, 1);
  } finally { second.close(); fx.close(); }
});

