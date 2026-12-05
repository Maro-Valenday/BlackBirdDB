import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  collectiveExperienceContext,
  collectiveExperienceLearningSignals,
  fuseCollectiveEvidence,
  ingestCollectiveCoordinationEvent,
  inspectCollectiveExperience,
  retractCollectiveExperience,
} from "../src/core/collective-experience.ts";
import { appendEvidence, ensureEvidenceSchema } from "../src/core/evidence-ledger.ts";
import { migrate, openStore, SCHEMA_VERSION } from "../src/core/store.ts";
import {
  acceptHandoff,
  completeHandoff,
  deriveWorkspaceIdentity,
  listHandoffs,
  offerHandoff,
  publishCoordinationEvent,
  registerPresence,
  type WorkspaceIdentity,
} from "../src/core/workspace-coordination.ts";

function fixture(label: string) {
  const base = mkdtempSync(join(tmpdir(), `bbdb-collective-v1-${label}-`));
  const root = join(base, "project");
  mkdirSync(root, { recursive: true });
  const store = openStore({ path: join(base, "blackbird.db"), schemaCheck: "skip" });
  migrate(store.db);
  ensureEvidenceSchema(store.db);
  const identity = deriveWorkspaceIdentity(root, `collective-v1-${label}`);
  return {
    base,
    root,
    store,
    identity,
    close: () => { store.close(); rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }); },
  };
}

function presence(fx: ReturnType<typeof fixture>, session: string): void {
  registerPresence(fx.store.db, fx.identity, {
    session_id: session,
    agent_id: `${session}-agent`,
    status: "ACTIVE",
    ttl_ms: 60 * 60 * 1000,
    visibility: "PROJECT_SHARED",
  });
}

function evidence(fx: ReturnType<typeof fixture>, taskId: string, revision: string, dedupe: string): string {
  const row = appendEvidence(fx.store.db, {
    project: fx.identity.project_id,
    task_id: taskId,
    revision: 1,
    event_type: "TEST_RUN_OBSERVED",
    category: "TEST_RESULT",
    source: "collective-v1-test",
    source_revision: revision,
    checks: ["target behavior"],
    result: { passed: true, revision },
    origin: "REGISTERED_MECHANISM",
    dedupe_key: dedupe,
  });
  return String(row.evidence_id);
}

function event(
  fx: ReturnType<typeof fixture>,
  session: string,
  dedupe: string,
  revision: string,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  return publishCoordinationEvent(fx.store.db, { ...fx.identity, revision }, {
    session_id: session,
    agent_id: `${session}-agent`,
    event_type: "TEST_RESULT",
    dedup_key: dedupe,
    task_ids: [String(payload.task_id ?? "task")],
    visibility: "PROJECT_SHARED",
    confidence: "CONFIRMED",
    evidence_refs: Array.isArray(payload.evidence_refs) ? payload.evidence_refs.filter((value): value is string => typeof value === "string") : [],
    payload,
    provenance: "collective-v1-test",
    source: "test",
  });
}

function ingest(fx: ReturnType<typeof fixture>, sourceEventId: string) {
  return ingestCollectiveCoordinationEvent(fx.store.db, {
    identity: fx.identity,
    source_event_id: sourceEventId,
    evidence_db: fx.store.db,
    now: new Date("2026-01-01T00:00:00.000Z"),
  });
}

test("mixed revisions are not fused even when callers provide explicit ids", () => {
  const fx = fixture("mixed-revision");
  try {
    presence(fx, "agent-a");
    presence(fx, "agent-b");
    const first = ingest(fx, String(event(fx, "agent-a", "rev-a", "rev-a", {
      task_id: "task-revision", revision: "rev-a", strategy: "TEST_FIRST", outcome: "SUCCESS",
      attribution_method: "OBSERVED", attribution_confidence: "HIGH", evidence_refs: [evidence(fx, "task-revision", "rev-a", "evidence-a")],
    }).event_id));
    const second = ingest(fx, String(event(fx, "agent-b", "rev-b", "rev-b", {
      task_id: "task-revision", revision: "rev-b", strategy: "TEST_FIRST", outcome: "SUCCESS",
      attribution_method: "OBSERVED", attribution_confidence: "HIGH", evidence_refs: [evidence(fx, "task-revision", "rev-b", "evidence-b")],
    }).event_id));
    const fused = fuseCollectiveEvidence(fx.store.db, {
      identity: fx.identity,
      collective_ids: [String(first.collective_id), String(second.collective_id)],
    });
    assert.notEqual(fused.status, "FUSED", JSON.stringify(fused));
    assert.equal(collectiveExperienceLearningSignals(fx.store.db, { identity: fx.identity }).length, 0);
  } finally { fx.close(); }
});

test("revoking a source invalidates a derived aggregate and its activation", () => {
  const fx = fixture("derived-revoke");
  try {
    presence(fx, "agent-a");
    presence(fx, "agent-b");
    const evA = evidence(fx, "task-revoke", "rev-r", "evidence-a");
    const evB = evidence(fx, "task-revoke", "rev-r", "evidence-b");
    const first = ingest(fx, String(event(fx, "agent-a", "revoke-a", "rev-r", {
      task_id: "task-revoke", revision: "rev-r", strategy: "TEST_FIRST", outcome: "SUCCESS",
      attribution_method: "OBSERVED", attribution_confidence: "HIGH", evidence_refs: [evA],
    }).event_id));
    const second = ingest(fx, String(event(fx, "agent-b", "revoke-b", "rev-r", {
      task_id: "task-revoke", revision: "rev-r", strategy: "TEST_FIRST", outcome: "SUCCESS",
      attribution_method: "OBSERVED", attribution_confidence: "HIGH", evidence_refs: [evB],
    }).event_id));
    const fused = fuseCollectiveEvidence(fx.store.db, {
      identity: fx.identity,
      collective_ids: [String(first.collective_id), String(second.collective_id)],
    });
    assert.equal(fused.status, "FUSED", JSON.stringify(fused));
    const aggregateId = String(fused.collective_id);
    assert.equal(collectiveExperienceContext(fx.store.db, { identity: fx.identity, task_id: "task-revoke" }).status, "OK");
    const revoked = retractCollectiveExperience(fx.store.db, {
      identity: fx.identity,
      collective_id: String(first.collective_id),
      reason: "independent test was later invalidated",
    });
    assert.equal(revoked.status, "REVOKED");
    assert.equal(collectiveExperienceLearningSignals(fx.store.db, { identity: fx.identity }).length, 0);
    assert.equal(collectiveExperienceContext(fx.store.db, { identity: fx.identity, task_id: "task-revoke" }).status, "NO_MATCH");
    const aggregate = inspectCollectiveExperience(fx.store.db, { identity: fx.identity, collective_id: aggregateId });
    assert.equal(aggregate.length, 1);
    assert.equal(aggregate[0]?.status, "REVOKED");
  } finally { fx.close(); }
});

test("real HANDOFF lifecycle keeps source and recipient sessions distinct", () => {
  const fx = fixture("handoff-lifecycle");
  try {
    presence(fx, "source");
    presence(fx, "recipient");
    const offered = offerHandoff(fx.store.db, fx.identity, {
      from_session: "source",
      to_session: "recipient",
      task_id: "task-handoff-lifecycle",
      summary: "continue the verification",
      next_step: "run the focused test",
      dedup_key: "handoff-lifecycle",
    });
    assert.equal(offered.status, "OFFERED");
    const handoffId = String(offered.handoff_id);
    assert.equal(acceptHandoff(fx.store.db, fx.identity, handoffId, "recipient"), true);
    assert.equal(completeHandoff(fx.store.db, fx.identity, handoffId, "recipient"), true);
    const rows = listHandoffs(fx.store.db, fx.identity, "recipient");
    assert.equal(rows.find((row) => row.handoff_id === handoffId)?.status, "COMPLETED");
    const events = fx.store.db.prepare("SELECT session_id,payload_json FROM coordination_events WHERE event_type='HANDOFF' ORDER BY cursor").all() as Array<{ session_id?: string; payload_json?: string }>;
    assert.ok(events.some((row) => row.session_id === "source" && String(row.payload_json).includes("OFFERED")));
    assert.ok(events.some((row) => row.session_id === "recipient" && String(row.payload_json).includes("ACCEPTED")));
    assert.ok(events.some((row) => row.session_id === "recipient" && String(row.payload_json).includes("COMPLETED")));
  } finally { fx.close(); }
});

test("project and linked-root identities do not leak collective context", () => {
  const fx = fixture("scope");
  const otherRoot = join(fx.base, "other-worktree");
  mkdirSync(otherRoot, { recursive: true });
  try {
    presence(fx, "agent-a");
    const ev = evidence(fx, "task-scope", "rev-s", "scope-evidence");
    const row = ingest(fx, String(event(fx, "agent-a", "scope-event", "rev-s", {
      task_id: "task-scope", revision: "rev-s", strategy: "CODE_TRACE", evidence_refs: [ev],
    }).event_id));
    assert.equal(row.status, "RECORDED");
    const otherIdentity: WorkspaceIdentity = deriveWorkspaceIdentity(otherRoot, fx.identity.project_id);
    assert.equal(collectiveExperienceContext(fx.store.db, { identity: otherIdentity, task_id: "task-scope", revision: "rev-s" }).status, "NO_MATCH");
    const otherProject: WorkspaceIdentity = { ...fx.identity, project_id: "different-project-id" };
    assert.equal(collectiveExperienceContext(fx.store.db, { identity: otherProject, task_id: "task-scope", revision: "rev-s" }).status, "NO_MATCH");
  } finally { fx.close(); }
});

test("migration V15 creates the collective table in a temporary store", () => {
  const fx = fixture("schema");
  try {
    const row = fx.store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='experience_brain_collective_events'").get() as { name?: string } | undefined;
    assert.equal(row?.name, "experience_brain_collective_events");
    const version = fx.store.db.prepare("SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1").get() as { version?: number } | undefined;
    assert.equal(Number(version?.version), SCHEMA_VERSION);
  } finally { fx.close(); }
});
