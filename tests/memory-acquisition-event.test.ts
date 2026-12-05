import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { AcquisitionResult } from "../src/memory-brain/contracts.ts";
import { openMigratedStore } from "./support/migrated-store.ts";
import { openStore } from "../src/core/store.ts";
import {
  MemoryAcquisitionLedger,
  ingestMemoryAcquisitionEvent,
  memoryEventFromAcquisitionEvent,
  normalizeMemoryAcquisitionEvent,
} from "../src/memory-brain/acquisition-event.ts";

const identity = { project: "project-a", root: "C:/lab/project-a", session: "session-a" } as const;
const context = {
  identity,
  adapter: "codex-hook",
  source: "codex" as const,
  source_version: "0.169.0",
  consumer: "memory-brain",
};

function event(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    api_version: "memory-brain.v1",
    event_id: "codex-event-1",
    event_type: "user_prompt",
    source: "codex",
    source_version: "0.169.0",
    timestamp: "2026-11-15T00:00:00.000Z",
    payload_type: "user_prompt",
    payload: { text: "Remember that X-ALPHA-731 is the test protocol.", explicit_remember: true },
    evidence_metadata: { kind: "user_statement", references: ["codex:prompt:1"] },
    correlation_id: "corr-1",
    idempotency_key: "prompt-1",
    ...overrides,
  };
}

function accepted(): AcquisitionResult {
  return {
    candidate: null,
    candidateStored: true,
    canonical: null,
    disposition: "KEEP",
    reason: "candidate_created",
  };
}

function rejected(): AcquisitionResult {
  return {
    candidate: null,
    candidateStored: false,
    canonical: null,
    disposition: "REJECT",
    reason: "short_or_social_message",
  };
}

test("normalizes one trusted acquisition event into the existing MemoryEvent contract", () => {
  const normalized = normalizeMemoryAcquisitionEvent(event(), context);
  assert.equal(normalized.api_version, "memory-brain.v1");
  assert.deepEqual(normalized.trusted, { project: identity.project, root: identity.root, session: identity.session, adapter: "codex-hook" });
  assert.equal(normalized.payload.text, "Remember that X-ALPHA-731 is the test protocol.");
  const memoryEvent = memoryEventFromAcquisitionEvent(normalized);
  assert.equal(memoryEvent.source, "codex");
  assert.equal(memoryEvent.project, identity.project);
  assert.equal(memoryEvent.root, identity.root);
  assert.equal(memoryEvent.session, identity.session);
  assert.equal(memoryEvent.explicitRemember, true);
  assert.equal(memoryEvent.evidence?.reference, "codex:prompt:1");
  assert.equal(memoryEvent.evidence?.kind, "user_statement");
});

test("same-scope idempotency suppresses duplicate acquisition and preserves the first payload", () => {
  const db = new DatabaseSync(":memory:");
  const ledger = new MemoryAcquisitionLedger(db);
  let calls = 0;
  const acquire = () => { calls += 1; return accepted(); };
  const first = ledger.ingest(event(), context, acquire);
  const duplicate = ledger.ingest(event({ payload: { text: "changed only after the key was reused" } }), context, acquire);
  assert.equal(first.status, "ACQUIRED");
  assert.equal(duplicate.status, "QUARANTINED");
  assert.equal(duplicate.reason, "changed_payload_replay");
  assert.equal(calls, 1);
  assert.equal(ledger.counts().ACQUIRED, 1);
  assert.equal(ledger.counts().QUARANTINED, 1);
  assert.equal(ledger.get(first.event_id)?.payload.text, "Remember that X-ALPHA-731 is the test protocol.");
});

test("idempotency is project/root scoped across sessions", () => {
  const db = new DatabaseSync(":memory:");
  const ledger = new MemoryAcquisitionLedger(db);
  const sessionB = { ...context, identity: { ...identity, session: "session-b" } };
  let calls = 0;
  const acquire = () => { calls += 1; return accepted(); };
  const first = ledger.ingest(event({ event_id: "cross-session-1", idempotency_key: "cross-session-key" }), context, acquire);
  const duplicate = ledger.ingest(event({ event_id: "cross-session-1", idempotency_key: "cross-session-key" }), sessionB, acquire);
  assert.equal(first.status, "ACQUIRED");
  assert.equal(duplicate.status, "ACQUIRED");
  assert.equal(duplicate.duplicate, true);
  assert.equal(calls, 1);
  assert.equal(duplicate.ledger?.session, identity.session);
  assert.equal(ledger.list().length, 1);
  db.close();
});

test("changed cross-session replay is quarantined without mutating the original ledger row", () => {
  const db = new DatabaseSync(":memory:");
  const ledger = new MemoryAcquisitionLedger(db);
  const sessionB = { ...context, identity: { ...identity, session: "session-b" } };
  let calls = 0;
  const acquire = () => { calls += 1; return accepted(); };
  const first = ledger.ingest(event({ event_id: "cross-session-2", idempotency_key: "cross-session-key-2" }), context, acquire);
  const replay = ledger.ingest(event({ event_id: "cross-session-2", idempotency_key: "cross-session-key-2", payload: { text: "Remember a different protocol.", explicit_remember: true } }), sessionB, acquire);
  assert.equal(first.status, "ACQUIRED");
  assert.equal(replay.status, "QUARANTINED");
  assert.equal(replay.reason, "changed_payload_replay");
  assert.equal(replay.duplicate, true);
  assert.equal(calls, 1);
  assert.equal(ledger.get(first.event_id)?.session, identity.session);
  assert.equal(ledger.get(first.event_id)?.payload.text, "Remember that X-ALPHA-731 is the test protocol.");
  assert.equal(ledger.counts().QUARANTINED, 1);
  db.close();
});

test("a failed event may retry only from its original session", () => {
  const db = new DatabaseSync(":memory:");
  const ledger = new MemoryAcquisitionLedger(db);
  const sessionB = { ...context, identity: { ...identity, session: "session-b" } };
  let calls = 0;
  const acquire = () => { calls += 1; throw new Error("temporary memory outage"); };
  const first = ledger.ingest(event({ event_id: "cross-session-failed", idempotency_key: "cross-session-failed-key" }), context, acquire);
  const replay = ledger.ingest(event({ event_id: "cross-session-failed", idempotency_key: "cross-session-failed-key" }), sessionB, acquire);
  assert.equal(first.status, "FAILED");
  assert.equal(replay.status, "FAILED");
  assert.equal(replay.duplicate, true);
  assert.equal(calls, 1);
  assert.equal(replay.reason, "duplicate_idempotency_suppressed");
  db.close();
});

test("concurrent handles claim one idempotency stream without an unhandled lock", () => {
  const directory = mkdtempSync(join(tmpdir(), "bbdb-acquisition-"));
  const path = join(directory, "ledger.sqlite");
  const dbA = new DatabaseSync(path);
  const dbB = new DatabaseSync(path);
  let callsA = 0;
  let callsB = 0;
  let competing: ReturnType<typeof ingestMemoryAcquisitionEvent> | null = null;
  const result = ingestMemoryAcquisitionEvent(dbA, event({ event_id: "concurrent-1", idempotency_key: "concurrent-key" }), context, () => {
    callsA += 1;
    competing = ingestMemoryAcquisitionEvent(dbB, event({ event_id: "concurrent-1", idempotency_key: "concurrent-key" }), context, () => {
      callsB += 1;
      return accepted();
    });
    return accepted();
  });
  assert.equal(result.status, "ACQUIRED");
  assert.equal(competing?.duplicate, true);
  assert.equal(competing?.reason, "acquisition_in_progress");
  assert.equal(callsA, 1);
  assert.equal(callsB, 0);
  assert.equal(dbA.prepare("SELECT COUNT(*) AS count FROM memory_acquisition_ledger").get()?.count, 1);
  dbA.close();
  dbB.close();
  rmSync(directory, { recursive: true, force: true });
});

test("a stale in-progress claim is recoverable by a trusted new session", () => {
  const db = new DatabaseSync(":memory:");
  const ledger = new MemoryAcquisitionLedger(db);
  const sessionB = { ...context, identity: { ...identity, session: "session-b" } };
  const first = ledger.ingest(event({ event_id: "stale-claim-1", idempotency_key: "stale-claim-key" }), context, () => accepted());
  const staleAt = new Date(Date.now() - 60_000).toISOString();
  db.prepare("UPDATE memory_acquisition_ledger SET status='FAILED', reason='acquisition_in_progress', updated_at=? WHERE event_id=?").run(staleAt, first.event_id);
  let calls = 0;
  const recovered = ledger.ingest(event({ event_id: "stale-claim-1", idempotency_key: "stale-claim-key" }), sessionB, () => { calls += 1; return accepted(); });
  assert.equal(recovered.status, "ACQUIRED");
  assert.equal(recovered.duplicate, false);
  assert.equal(calls, 1);
  assert.equal(recovered.ledger?.session, "session-b");
  assert.equal(recovered.ledger?.attempts, 2);
  db.close();
});

test("concurrent FAILED retries are leased so only one retry invokes acquire", () => {
  const directory = mkdtempSync(join(tmpdir(), "bbdb-acquisition-retry-"));
  const path = join(directory, "ledger.sqlite");
  const dbA = new DatabaseSync(path);
  const dbB = new DatabaseSync(path);
  const failed = ingestMemoryAcquisitionEvent(dbA, event({ event_id: "retry-race-1", idempotency_key: "retry-race-key" }), context, () => { throw new Error("temporary outage"); });
  assert.equal(failed.status, "FAILED");
  let callsA = 0;
  let callsB = 0;
  let competing: ReturnType<typeof ingestMemoryAcquisitionEvent> | null = null;
  const retry = ingestMemoryAcquisitionEvent(dbA, event({ event_id: "retry-race-1", idempotency_key: "retry-race-key" }), context, () => {
    callsA += 1;
    competing = ingestMemoryAcquisitionEvent(dbB, event({ event_id: "retry-race-1", idempotency_key: "retry-race-key" }), context, () => {
      callsB += 1;
      return accepted();
    });
    return accepted();
  });
  assert.equal(retry.status, "ACQUIRED");
  assert.equal(competing?.duplicate, true);
  assert.equal(competing?.reason, "acquisition_in_progress");
  assert.equal(callsA, 1);
  assert.equal(callsB, 0);
  assert.equal(retry.ledger?.attempts, 2);
  dbA.close();
  dbB.close();
  rmSync(directory, { recursive: true, force: true });
});

test("a locked claim returns an explicit bounded failure and recovers after release", () => {
  const directory = mkdtempSync(join(tmpdir(), "bbdb-acquisition-lock-"));
  const path = join(directory, "ledger.sqlite");
  const dbA = new DatabaseSync(path);
  const dbB = new DatabaseSync(path);
  new MemoryAcquisitionLedger(dbA);
  new MemoryAcquisitionLedger(dbB);
  dbB.exec("PRAGMA busy_timeout = 0");
  dbA.exec("BEGIN IMMEDIATE");
  const blocked = ingestMemoryAcquisitionEvent(dbB, event({ event_id: "locked-claim-1", idempotency_key: "locked-claim-key" }), context, () => accepted());
  assert.equal(blocked.status, "FAILED");
  assert.equal(blocked.ledger, null);
  assert.match(blocked.reason, /^acquisition_claim_failed:/u);
  dbA.exec("COMMIT");
  const recovered = ingestMemoryAcquisitionEvent(dbB, event({ event_id: "locked-claim-1", idempotency_key: "locked-claim-key" }), context, () => accepted());
  assert.equal(recovered.status, "ACQUIRED");
  assert.equal(recovered.duplicate, false);
  dbA.close();
  dbB.close();
  rmSync(directory, { recursive: true, force: true });
});

test("a lock diagnostic is persisted on the next writable acquisition", () => {
  const directory = mkdtempSync(join(tmpdir(), "bbdb-acquisition-lock-trace-"));
  const path = join(directory, "ledger.sqlite");
  const first = openMigratedStore({ path });
  const second = openStore({ path, schemaCheck: "enforce", busyTimeoutMs: 250 });
  new MemoryAcquisitionLedger(second.db);
  second.db.exec("PRAGMA busy_timeout = 0");
  first.db.exec("BEGIN IMMEDIATE");
  const blocked = ingestMemoryAcquisitionEvent(second.db, event({ event_id: "locked-trace-1", idempotency_key: "locked-trace-key" }), context, () => accepted());
  assert.equal(blocked.status, "FAILED");
  assert.match(blocked.reason, /^acquisition_claim_failed:/u);
  first.db.exec("COMMIT");
  const recovered = ingestMemoryAcquisitionEvent(second.db, event({ event_id: "locked-trace-1", idempotency_key: "locked-trace-key" }), context, () => accepted());
  assert.equal(recovered.status, "ACQUIRED");
  const trace = second.db.prepare("SELECT operation,status,reason FROM runtime_trace_events WHERE component_id='memory.acquisition' AND operation='ledger_failed' ORDER BY id DESC LIMIT 1").get() as Record<string, unknown> | undefined;
  assert.equal(trace?.operation, "ledger_failed");
  assert.equal(trace?.status, "FAILED");
  assert.equal(trace?.reason, "acquisition_claim_failed");
  first.close();
  second.close();
  rmSync(directory, { recursive: true, force: true });
});

test("a prior FAILED acquisition is retried while ACQUIRED remains suppressed", () => {
  const db = new DatabaseSync(":memory:");
  const ledger = new MemoryAcquisitionLedger(db);
  let calls = 0;
  const acquire = () => {
    calls += 1;
    if (calls === 1) throw new Error("temporary memory outage");
    return accepted();
  };
  const first = ledger.ingest(event({ event_id: "retry-event", idempotency_key: "retry-key" }), context, acquire);
  assert.equal(first.status, "FAILED");
  const retry = ledger.ingest(event({ event_id: "retry-event", idempotency_key: "retry-key" }), context, acquire);
  assert.equal(retry.status, "ACQUIRED");
  assert.equal(retry.duplicate, false);
  assert.equal(calls, 2);
  assert.equal(retry.ledger?.attempts, 2);
  const suppressed = ledger.ingest(event({ event_id: "retry-event", idempotency_key: "retry-key" }), context, acquire);
  assert.equal(suppressed.duplicate, true);
  assert.equal(calls, 2);
  db.close();
});

test("an identical replay is suppressed while a changed replay is quarantined", () => {
  const db = new DatabaseSync(":memory:");
  let calls = 0;
  const acquire = () => { calls += 1; return accepted(); };
  const first = ingestMemoryAcquisitionEvent(db, event(), context, acquire);
  const same = ingestMemoryAcquisitionEvent(db, event(), context, acquire);
  const changed = ingestMemoryAcquisitionEvent(db, event({ payload: { text: "Remember a different protocol." } }), context, acquire);
  assert.equal(first.status, "ACQUIRED");
  assert.equal(same.status, "ACQUIRED");
  assert.equal(same.duplicate, true);
  assert.equal(changed.status, "QUARANTINED");
  assert.equal(changed.duplicate, true);
  assert.equal(calls, 1);
});

test("the same idempotency key remains independent across trusted project scopes", () => {
  const db = new DatabaseSync(":memory:");
  const ledger = new MemoryAcquisitionLedger(db);
  const otherContext = { ...context, identity: { project: "project-b", root: "C:/lab/project-b", session: "session-b" } };
  let calls = 0;
  const acquire = () => { calls += 1; return accepted(); };
  const first = ledger.ingest(event({ event_id: "event-a", idempotency_key: "same-key" }), context, acquire);
  const second = ledger.ingest(event({ event_id: "event-a", idempotency_key: "same-key" }), otherContext, acquire);
  assert.equal(first.status, "ACQUIRED");
  assert.equal(second.status, "ACQUIRED");
  assert.equal(second.duplicate, false);
  assert.equal(calls, 2);
  assert.equal(ledger.list().length, 2);
});

test("identity overrides, unknown versions, and malformed events are quarantined before acquire", () => {
  const db = new DatabaseSync(":memory:");
  let calls = 0;
  const acquire = () => { calls += 1; return accepted(); };
  const identityOverride = ingestMemoryAcquisitionEvent(db, event({ project: "foreign-project" }), context, acquire);
  const unknownVersion = ingestMemoryAcquisitionEvent(db, event({ event_id: "version-1", idempotency_key: "version-1", api_version: "memory-brain.v2" }), context, acquire);
  const malformed = ingestMemoryAcquisitionEvent(db, { event_id: "malformed-1", idempotency_key: "malformed-1", api_version: "memory-brain.v1", payload: [] }, context, acquire);
  const oversizedId = ingestMemoryAcquisitionEvent(db, event({ event_id: "x".repeat(201), idempotency_key: "oversized-id" }), context, acquire);
  assert.equal(identityOverride.status, "QUARANTINED");
  assert.match(identityOverride.reason, /identity override/u);
  assert.equal(unknownVersion.status, "QUARANTINED");
  assert.match(unknownVersion.reason, /unsupported acquisition contract/u);
  assert.equal(malformed.status, "QUARANTINED");
  assert.equal(oversizedId.status, "QUARANTINED");
  assert.equal(calls, 0);
  assert.equal(ledgerCounts(db).QUARANTINED, 4);
});

test("ordinary noise reaches policy once and is recorded as FILTERED", () => {
  const db = new DatabaseSync(":memory:");
  const ledger = new MemoryAcquisitionLedger(db);
  let calls = 0;
  const result = ledger.ingest(event({ event_id: "noise-1", idempotency_key: "noise-1", payload: { text: "Hello" }, evidence_metadata: undefined }), context, () => {
    calls += 1;
    return rejected();
  });
  assert.equal(result.status, "FILTERED");
  assert.equal(result.reason, "short_or_social_message");
  assert.equal(calls, 1);
  assert.equal(ledger.counts().FILTERED, 1);
});

function ledgerCounts(db: DatabaseSync): Record<string, number> {
  const rows = db.prepare("SELECT status,COUNT(*) AS count FROM memory_acquisition_ledger GROUP BY status").all() as Array<{ status: string; count: number }>;
  return Object.fromEntries(rows.map((row) => [row.status, Number(row.count)]));
}

