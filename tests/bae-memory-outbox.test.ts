import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { BaeMemoryOutbox } from "../src/core/bae-memory-outbox.ts";
import { MemoryAcquisitionLedger } from "../src/memory-brain/acquisition-event.ts";
import { BaeMemoryBridge } from "../src/core/bae-memory-outbox.ts";

function input(overrides: Record<string, unknown> = {}) {
  return {
    project: "outbox-project", root: "C:/lab/outbox", session: "session-a",
    eventType: "execution_result" as const, text: "verified bounded retry behavior", outcome: "success" as const,
    sourceRef: "bae-task-1", evidenceRefs: ["evidence-1"], ...overrides,
  };
}

test("BAE memory outbox deduplicates stable idempotency keys", () => {
  const db = new DatabaseSync(":memory:");
  const outbox = new BaeMemoryOutbox(db);
  const first = outbox.enqueue(input({ idempotencyKey: "task-1-result" }));
  const second = outbox.enqueue(input({ idempotencyKey: "task-1-result" }));
  assert.equal(first.eventId, second.eventId);
  assert.equal(second.text, first.text);
  assert.deepEqual(outbox.stats(), { pending: 1, processing: 0, delivered: 0, quarantined: 0 });
});

test("technical fact outbox events preserve explicit source and stable idempotency", () => {
  const db = new DatabaseSync(":memory:");
  const outbox = new BaeMemoryOutbox(db);
  const fact = {
    ...input(),
    eventType: "technical_fact" as const,
    text: "Historical production migration completed from schema 21 to 22.",
    outcome: "unknown" as const,
    sourceRef: "docs/129_PRODUCTION_V22_MIGRATION_EXECUTION_REPORT.md#Production Migration",
    evidenceRefs: ["file_read:docs/129_PRODUCTION_V22_MIGRATION_EXECUTION_REPORT.md#sha256=test-digest"],
    originBrain: "memory" as const,
    sourceVersion: "memory-brain.v1" as const,
    idempotencyKey: "memory-fact:v22-migration",
  };

  const first = outbox.enqueue(fact);
  const replay = outbox.enqueue(fact);
  const row = db.prepare("SELECT event_type,outcome,source_ref,evidence_refs_json,origin_brain,source_version FROM bae_memory_outbox WHERE event_id=?").get(first.eventId) as Record<string, string>;

  assert.equal(replay.eventId, first.eventId);
  assert.equal(row.event_type, "technical_fact");
  assert.equal(row.outcome, "unknown");
  assert.equal(row.origin_brain, "memory");
  assert.equal(row.source_version, "memory-brain.v1");
  assert.equal(row.source_ref, fact.sourceRef);
  assert.deepEqual(JSON.parse(row.evidence_refs_json), fact.evidenceRefs);
  assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM bae_memory_outbox").get() as { n: number }).n), 1);
  assert.deepEqual(outbox.stats(), { pending: 1, processing: 0, delivered: 0, quarantined: 0 });
  db.close();
});

test("technical fact outbox quarantines malformed evidence reference JSON", () => {
  const db = new DatabaseSync(":memory:");
  const outbox = new BaeMemoryOutbox(db);
  const event = outbox.enqueue({
    ...input(),
    eventType: "technical_fact" as const,
    text: "A source-backed technical fact with durable evidence references.",
    outcome: "unknown" as const,
    originBrain: "memory" as const,
    sourceVersion: "memory-brain.v1" as const,
    idempotencyKey: "memory-fact:malformed-evidence",
  });
  db.prepare("UPDATE bae_memory_outbox SET evidence_refs_json='{}' WHERE event_id=?").run(event.eventId);

  const result = outbox.drain({} as never, { project: "outbox-project", root: "C:/lab/outbox", session: "session-a" }, { maxAttempts: 1 });
  const stored = db.prepare("SELECT status,last_error FROM bae_memory_outbox WHERE event_id=?").get(event.eventId) as { status: string; last_error: string };

  assert.deepEqual(result, { delivered: 0, retried: 0, quarantined: 1 });
  assert.equal(stored.status, "QUARANTINED");
  assert.equal(stored.last_error, "BAE_MEMORY_OUTBOX_ROW_INVALID");
  db.close();
});

test("stable task outcome deduplicates across a restarted session", () => {
  const db = new DatabaseSync(":memory:");
  const outbox = new BaeMemoryOutbox(db);
  const first = new BaeMemoryBridge({
    outbox,
    identity: { project: "outbox-project", root: "C:/lab/outbox", session: "session-a" },
    core: { acquire: () => ({ candidate: null, candidateStored: false, canonical: null, disposition: "REJECT", reason: "restart-test" }) } as never,
  });
  const second = new BaeMemoryBridge({
    outbox,
    identity: { project: "outbox-project", root: "C:/lab/outbox", session: "session-b" },
    core: { acquire: () => ({ candidate: null, candidateStored: false, canonical: null, disposition: "REJECT", reason: "restart-test" }) } as never,
    coreForEvent: () => ({ acquire: () => ({ candidate: null, candidateStored: false, canonical: null, disposition: "REJECT", reason: "restart-test" }), stop: () => undefined } as never),
  });
  const firstEvent = first.publishRunSummary({ taskId: "restart-task", outcome: "success", text: "stable terminal result" });
  const replay = second.publishRunSummary({ taskId: "restart-task", outcome: "success", text: "stable terminal result" });
  assert.equal(replay.eventId, firstEvent.eventId);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM bae_memory_outbox").get() as { n: number }).n, 1);
  assert.deepEqual(second.drain({ maxAttempts: 1 }), { delivered: 1, retried: 0, quarantined: 0 });
  assert.equal(outbox.acquisitionLedger().list().length, 1);
});

test("BAE memory outbox quarantines changed payload replays", () => {
  const db = new DatabaseSync(":memory:");
  const outbox = new BaeMemoryOutbox(db);
  const original = outbox.enqueue(input({ idempotencyKey: "changed-replay" }));
  const replay = outbox.enqueue(input({ idempotencyKey: "changed-replay", text: "tampered result" }));
  assert.equal(replay.status, "QUARANTINED");
  assert.equal(replay.lastError, "BAE_MEMORY_REPLAY_PAYLOAD_MISMATCH");
  assert.deepEqual(outbox.stats(), { pending: 1, processing: 0, delivered: 0, quarantined: 0 });
  const row = db.prepare("SELECT status,text FROM bae_memory_outbox WHERE event_id=?").get(original.eventId) as { status: string; text: string };
  assert.equal(row.status, "PENDING");
  assert.equal(row.text, original.text);
  const delivered = outbox.drain({ acquire: () => ({ candidate: null, candidateStored: false, canonical: null, disposition: "REJECT", reason: "replay-test" }) } as never, { project: "outbox-project", root: "C:/lab/outbox", session: "session-a" }, { maxAttempts: 1 });
  assert.deepEqual(delivered, { delivered: 1, retried: 0, quarantined: 0 });
});

test("BAE memory outbox detects session tampering on stable-key rows", () => {
  const db = new DatabaseSync(":memory:");
  const outbox = new BaeMemoryOutbox(db);
  const event = outbox.enqueue(input({ idempotencyKey: "session-tamper" }));
  db.prepare("UPDATE bae_memory_outbox SET session=? WHERE event_id=?").run("forged-session", event.eventId);
  let acquireCalls = 0;
  const result = outbox.drain({ acquire: () => { acquireCalls++; return { candidate: null, candidateStored: false, canonical: null, disposition: "REJECT", reason: "tamper-test" }; } } as never, { project: "outbox-project", root: "C:/lab/outbox", session: "session-a" }, { maxAttempts: 1 });
  assert.deepEqual(result, { delivered: 0, retried: 0, quarantined: 1 });
  assert.equal(acquireCalls, 0);
});

test("BAE memory outbox scopes caller keys and quarantines row tampering", () => {
  const db = new DatabaseSync(":memory:");
  const outbox = new BaeMemoryOutbox(db);
  const first = outbox.enqueue(input({ idempotencyKey: "same-key" }));
  const other = outbox.enqueue(input({ idempotencyKey: "same-key", project: "other-project" }));
  assert.notEqual(first.eventId, other.eventId);
  db.prepare("UPDATE bae_memory_outbox SET text='tampered' WHERE event_id=?").run(first.eventId);
  const result = outbox.drain({} as never, { project: "outbox-project", root: "C:/lab/outbox", session: "session-a" }, { maxAttempts: 1, limit: 1 });
  assert.equal(result.quarantined, 1);
});

test("BAE memory outbox quarantines tampered acquisition metadata", () => {
  const fields = [
    ["correlation_id", "tampered-correlation"],
    ["causation_id", "tampered-causation"],
    ["origin_brain", "experience"],
    ["source_version", "bae.v99"],
  ] as const;
  for (const [column, value] of fields) {
    const db = new DatabaseSync(":memory:");
    try {
      const outbox = new BaeMemoryOutbox(db);
      const event = outbox.enqueue(input({ idempotencyKey: `metadata-${column}` }));
      db.prepare(`UPDATE bae_memory_outbox SET ${column}=? WHERE event_id=?`).run(value, event.eventId);
      const result = outbox.drain({} as never, { project: "outbox-project", root: "C:/lab/outbox", session: "session-a" }, { maxAttempts: 1, limit: 1 });
      assert.deepEqual(result, { delivered: 0, retried: 0, quarantined: 1 }, column);
    } finally {
      db.close();
    }
  }
});

test("BAE memory outbox quarantines corrupt JSON and unknown source versions", () => {
  const db = new DatabaseSync(":memory:");
  const outbox = new BaeMemoryOutbox(db);
  const corrupt = outbox.enqueue(input({ idempotencyKey: "corrupt-json" }));
  db.prepare("UPDATE bae_memory_outbox SET evidence_refs_json='not-json' WHERE event_id=?").run(corrupt.eventId);
  const first = outbox.drain({} as never, { project: "outbox-project", root: "C:/lab/outbox", session: "session-a" }, { maxAttempts: 1, limit: 1 });
  assert.equal(first.quarantined, 1);

  const unknown = outbox.enqueue(input({ idempotencyKey: "unknown-version" }));
  db.prepare("UPDATE bae_memory_outbox SET source_version='bae.v99' WHERE event_id=?").run(unknown.eventId);
  const second = outbox.drain({} as never, { project: "outbox-project", root: "C:/lab/outbox", session: "session-a" }, { maxAttempts: 1, limit: 1 });
  assert.equal(second.quarantined, 1);
});

test("BAE bridge routes delivery through canonical acquisition ledger", () => {
  const db = new DatabaseSync(":memory:");
  const outbox = new BaeMemoryOutbox(db);
  const ledger = new MemoryAcquisitionLedger(db);
  const identity = { project: "outbox-project", root: "C:/lab/outbox", session: "session-a" };
  const bridge = new BaeMemoryBridge({
    outbox, ledger, identity,
    core: { acquire: () => ({ candidate: null, candidateStored: false, canonical: null, disposition: "REJECT", reason: "test" }) } as never,
  });
  bridge.publishRunSummary({ taskId: "task-ledger", outcome: "success", text: "ledger route" });
  assert.equal(bridge.drain({ maxAttempts: 1 }).delivered, 1);
  assert.equal(ledger.list().length, 1);
  assert.equal(bridge.drain({ maxAttempts: 1 }).delivered, 0);
  assert.equal(ledger.list().length, 1);
});

test("BAE outbox survives file-backed restart and suppresses duplicate delivery", () => {
  const directory = mkdtempSync(join(tmpdir(), "bbdb-bae-outbox-"));
  const path = join(directory, "outbox.sqlite");
  try {
    const firstDb = new DatabaseSync(path);
    const first = new BaeMemoryOutbox(firstDb);
    first.enqueue(input({ idempotencyKey: "restart-event", text: "survives restart" }));
    firstDb.close();

    const secondDb = new DatabaseSync(path);
    const second = new BaeMemoryOutbox(secondDb);
    const ledger = second.acquisitionLedger();
    let acquireCalls = 0;
    const core = { acquire: () => { acquireCalls++; return { candidate: null, candidateStored: false, canonical: null, disposition: "REJECT", reason: "restart-test" }; } } as never;
    const identity = { project: "outbox-project", root: "C:/lab/outbox", session: "session-a" };
    assert.deepEqual(second.drain(core, identity, { maxAttempts: 1 }), { delivered: 1, retried: 0, quarantined: 0 });
    assert.equal(acquireCalls, 1);
    assert.equal(ledger.list().length, 1);
    assert.equal((secondDb.prepare("SELECT status FROM bae_memory_outbox WHERE idempotency_key LIKE 'scope:%'").get() as { status: string }).status, "DELIVERED");
    assert.deepEqual(second.drain(core, identity, { maxAttempts: 1 }), { delivered: 0, retried: 0, quarantined: 0 });
    assert.equal(ledger.list().length, 1);
    secondDb.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("BAE memory outbox recovers expired leases", () => {
  const db = new DatabaseSync(":memory:");
  const outbox = new BaeMemoryOutbox(db);
  const event = outbox.enqueue(input({ idempotencyKey: "lease-1" }));
  db.prepare("UPDATE bae_memory_outbox SET status='PROCESSING',lease_until=? WHERE event_id=?").run("2000-01-01T00:00:00.000Z", event.eventId);
  assert.equal(outbox.recoverExpired("2026-01-01T00:00:00.000Z"), 1);
  assert.equal(outbox.stats().pending, 1);
});

test("BAE memory outbox quarantines identity failures after bounded attempts", () => {
  const db = new DatabaseSync(":memory:");
  const outbox = new BaeMemoryOutbox(db);
  outbox.enqueue(input({ idempotencyKey: "bad-identity" }));
  const core = { acquire: () => { throw new Error("should not be called for mismatched identity"); } } as never;
  const identity = { project: "other-project", root: "C:/lab/outbox", session: "session-a" };
  const result = outbox.drain(core, identity, { maxAttempts: 1 });
  assert.deepEqual(result, { delivered: 0, retried: 0, quarantined: 1 });
  assert.equal(outbox.stats().quarantined, 1);
});

test("BAE reconciliation publishes only after an authoritative terminal outcome exists", () => {
  const db = new DatabaseSync(":memory:");
  const outbox = new BaeMemoryOutbox(db);
  const bridge = new BaeMemoryBridge({ outbox, identity: { project: "outbox-project", root: "C:/lab/outbox", session: "session-a" } });
  assert.equal(bridge.reconcileTerminalTasks([]), 0);
  assert.equal(outbox.stats().pending, 0);
  assert.equal(bridge.reconcileTerminalTasks([{ taskId: "completed-later", status: "COMPLETED", goal: "verified" }]), 1);
  assert.equal(outbox.stats().pending, 1);
});

test("BAE outbox recovers when memory processing completed before acknowledgement", () => {
  const db = new DatabaseSync(":memory:");
  const outbox = new BaeMemoryOutbox(db);
  const event = outbox.enqueue(input({ idempotencyKey: "process-before-ack" }));
  let acquireCalls = 0;
  const core = { acquire: () => { acquireCalls++; return { candidate: null, candidateStored: false, canonical: null, disposition: "REJECT", reason: "ack-window-test" }; } } as never;
  const identity = { project: "outbox-project", root: "C:/lab/outbox", session: "session-a" };
  assert.deepEqual(outbox.drain(core, identity, { maxAttempts: 1 }), { delivered: 1, retried: 0, quarantined: 0 });
  assert.equal(acquireCalls, 1);
  // Simulate a worker crash after ledger ingestion but before outbox ACK.
  db.prepare("UPDATE bae_memory_outbox SET status='PROCESSING',lease_until=? WHERE event_id=?").run("2000-01-01T00:00:00.000Z", event.eventId);
  assert.deepEqual(outbox.drain(core, identity, { maxAttempts: 1 }), { delivered: 1, retried: 0, quarantined: 0 });
  assert.equal(acquireCalls, 1);
  assert.equal(outbox.acquisitionLedger().list().length, 1);
});

test("BAE outbox retries a transient delivery failure and preserves the source outcome", () => {
  const db = new DatabaseSync(":memory:");
  const outbox = new BaeMemoryOutbox(db);
  const event = outbox.enqueue(input({ idempotencyKey: "retry-window", text: "source outcome remains stable" }));
  const wrongIdentity = { project: "wrong-project", root: "C:/lab/outbox", session: "session-a" };
  assert.deepEqual(outbox.drain({ acquire: () => { throw new Error("must not acquire"); } } as never, wrongIdentity, { maxAttempts: 3 }), { delivered: 0, retried: 1, quarantined: 0 });
  db.prepare("UPDATE bae_memory_outbox SET available_at=? WHERE event_id=?").run("2000-01-01T00:00:00.000Z", event.eventId);
  const identity = { project: "outbox-project", root: "C:/lab/outbox", session: "session-a" };
  assert.deepEqual(outbox.drain({ acquire: () => ({ candidate: null, candidateStored: false, canonical: null, disposition: "REJECT", reason: "retry-recovered" }) } as never, identity, { maxAttempts: 3 }), { delivered: 1, retried: 0, quarantined: 0 });
  const stored = db.prepare("SELECT text,outcome,status FROM bae_memory_outbox WHERE event_id=?").get(event.eventId) as { text: string; outcome: string; status: string };
  assert.equal(stored.text, "source outcome remains stable");
  assert.equal(stored.outcome, "success");
  assert.equal(stored.status, "DELIVERED");
});
