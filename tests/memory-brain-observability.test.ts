import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { MemoryBrainCore } from "../src/memory-brain/core.ts";
import { snapshotAcquisitionCounters } from "../src/memory-brain/acquisition-observability.ts";
import { ingestMemoryAcquisitionEvent, MemoryAcquisitionLedger } from "../src/memory-brain/acquisition-event.ts";
import { openMigratedStore, provisionMemoryBrainRuntimeSchema } from "./support/migrated-store.ts";
import { openStore } from "../src/core/store.ts";

test("Memory Brain acquisition emits a bounded end-to-end trace", (t) => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-memory-acquisition-trace-"));
  const store = openMigratedStore({ path: join(root, "blackbird.db") });
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });

  const brain = new MemoryBrainCore({ identity: { project: "trace-project", root, session: "trace-session" }, db: store.db }).start();
  const result = brain.acquire({
    text: "X-TRACE-731 is the test component protocol",
    source: "user",
    explicitRemember: true,
    evidence: { source: "user", kind: "user_statement", reference: "prompt:trace-1" },
    metadata: { event_id: "host-event-trace-1", correlation_id: "host-trace-1", prompt: "PRIVATE RAW PROMPT" },
  });
  assert.ok(result.candidate);

  const rows = store.db.prepare("SELECT trace_id, parent_event_id, component_id, operation, status, safe_preview, started_at, finished_at, duration_ms FROM runtime_trace_events WHERE trace_id=? ORDER BY id").all("host-trace-1") as Array<Record<string, unknown>>;
  assert.deepEqual(rows.map((row) => row.operation), [
    "event_received", "adapter", "classification", "candidate", "evidence", "deduplication", "conflict", "storage",
  ]);
  assert.ok(rows.every((row) => typeof row.started_at === "string" && typeof row.finished_at === "string"));
  assert.ok(rows.every((row) => Number(row.duration_ms) >= 0));
  assert.ok(rows.every((row) => row.component_id === "memory.acquisition"));
  assert.ok(rows.slice(1).every((row) => row.parent_event_id !== null));
  const previews = rows.map((row) => String(row.safe_preview ?? "")).join("\n");
  assert.doesNotMatch(previews, /X-TRACE-731/iu);
  assert.doesNotMatch(previews, /PRIVATE RAW PROMPT/iu);
  assert.match(previews, /candidate_id/iu);
  assert.deepEqual(snapshotAcquisitionCounters(store.db, { projectScope: "trace-project" }), {
    traceAvailable: true,
    eventsReceived: 1,
    eventsRejected: 0,
    eventsFiltered: 0,
    acquireCalls: 1,
    candidateCreated: 1,
    candidateMerged: 0,
    candidateRejected: 0,
    conflictsCreated: 0,
    evidenceAttached: 1,
    storageWrites: 1,
    duplicateSuppressed: 0,
    outboxPending: 0,
    outboxRetried: 0,
    outboxFailed: 0,
  });
});

test("missing trace storage is reported as unavailable instead of zero-event success", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const counters = snapshotAcquisitionCounters(db);
    assert.equal(counters.traceAvailable, false);
    assert.equal(counters.eventsReceived, 0);
    assert.equal(counters.acquireCalls, 0);
  } finally {
    db.close();
  }
});

test("an incompatible trace schema is reported as unavailable", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE runtime_trace_events (id INTEGER PRIMARY KEY)");
    assert.equal(snapshotAcquisitionCounters(db).traceAvailable, false);
  } finally {
    db.close();
  }
});

test("an active idempotency duplicate is visible in acquisition counters", (t) => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-memory-active-duplicate-"));
  const path = join(root, "blackbird.db");
  const first = openMigratedStore({ path, busyTimeoutMs: 250 });
  provisionMemoryBrainRuntimeSchema(first);
  const second = openStore({ path, schemaCheck: "enforce", busyTimeoutMs: 250 });
  t.after(() => { first.close(); second.close(); rmSync(root, { recursive: true, force: true }); });
  const identity = { project: "active-duplicate-project", root, session: "active-duplicate-session" } as const;
  const context = { identity, adapter: "observability-test", source: "test" as const, source_version: "test.v1", origin_brain: "host" as const, consumer: "memory-brain" };
  const event = {
    api_version: "memory-brain.v1" as const,
    event_id: "active-duplicate-event",
    event_type: "test.observation",
    source: "test" as const,
    source_version: "test.v1",
    trusted: { ...identity, adapter: "observability-test" },
    timestamp: new Date().toISOString(),
    payload_type: "text",
    payload: { text: "Remember active duplicate protocol ACTIVE-DUPLICATE-731" },
    correlation_id: "active-duplicate-trace",
    origin_brain: "host" as const,
    consumer: "memory-brain",
    idempotency_key: "active-duplicate-key",
  };
  const accepted = () => ({ candidate: null, candidateStored: false, canonical: null, disposition: "KEEP" as const, reason: "accepted" });
  let competing: ReturnType<typeof ingestMemoryAcquisitionEvent> | null = null;
  const result = ingestMemoryAcquisitionEvent(first.db, event, context, () => {
    competing = ingestMemoryAcquisitionEvent(second.db, event, context, accepted, { autoCreateSchema: false });
    return accepted();
  }, { autoCreateSchema: false });
  assert.equal(result.status, "ACQUIRED");
  assert.equal(competing?.reason, "acquisition_in_progress");
  assert.equal(snapshotAcquisitionCounters(first.db, { projectScope: identity.project }).duplicateSuppressed, 1);
});

test("Experience ingestion emits the same acquisition stages", (t) => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-experience-trace-"));
  const store = openMigratedStore({ path: join(root, "blackbird.db") });
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const brain = new MemoryBrainCore({ identity: { project: "experience-project", root, session: "experience-session" }, db: store.db }).start();
  const result = brain.acceptExperience({
    apiVersion: "memory-brain.v1",
    identity: { project: "experience-project", root, session: "experience-session" },
    text: "The bounded retrieval strategy succeeded",
    outcome: "success",
    source: "experience",
    evidenceRefs: ["decision:trace-2"],
  });
  assert.ok(result.candidate);
  const rows = store.db.prepare("SELECT operation, source, status FROM runtime_trace_events WHERE component_id='memory.acquisition' AND session_id=? ORDER BY id").all("experience-session") as Array<Record<string, unknown>>;
  assert.equal(rows.length, 8);
  assert.ok(rows.every((row) => row.source === "memory-brain.experience"));
});

test("ledger diagnostics show filtered and duplicate events before acquire is called", (t) => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-memory-ledger-trace-"));
  const store = openMigratedStore({ path: join(root, "blackbird.db") });
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });

  const ledger = new MemoryAcquisitionLedger(store.db);
  const identity = { project: "ledger-trace-project", root, session: "ledger-session" };
  const context = { identity, adapter: "test-adapter", source: "test" as const, source_version: "test.v1" };
  const event = {
    api_version: "memory-brain.v1" as const,
    event_id: "ledger-event-1",
    event_type: "test.observation",
    source: "test" as const,
    source_version: "test.v1",
    trusted: { ...identity, adapter: "test-adapter" },
    timestamp: new Date().toISOString(),
    payload_type: "text",
    payload: { text: "ordinary?" },
    correlation_id: "ledger-trace-1",
    origin_brain: "host" as const,
    consumer: "memory-brain",
    idempotency_key: "ledger-key-1",
  };
  let calls = 0;
  assert.equal(ledger.ingest(event, context, () => { calls++; return { candidate: null, candidateStored: false, canonical: null, disposition: "REJECT", reason: "noise" }; }).status, "FILTERED");
  assert.equal(ledger.ingest(event, context, () => { calls++; throw new Error("must not run"); }).reason, "duplicate_idempotency_suppressed");
  assert.equal(calls, 1);
  const operations = (store.db.prepare("SELECT operation,status FROM runtime_trace_events WHERE component_id='memory.acquisition' ORDER BY id").all() as Array<Record<string, unknown>>).map((row) => `${row.operation}:${row.status}`);
  assert.ok(operations.some((value) => value === "host_event_received:SUCCEEDED"));
  assert.ok(operations.some((value) => value === "ledger_filtered:SKIPPED"));
  assert.ok(operations.some((value) => value === "ledger_duplicate:SKIPPED"));
});
