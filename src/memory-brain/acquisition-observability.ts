import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { createRuntimeTraceRecorder, type RuntimeTraceEvent, type RuntimeTraceRecorder, type RuntimeTraceStatus } from "../core/runtime-trace.ts";
import type { AcquisitionResult, MemoryEvent, MemoryIdentity } from "./contracts.ts";
import type { AcquisitionStageTiming } from "./acquisition.ts";

type TraceMetadata = Record<string, unknown>;

export interface AcquisitionTraceCounters {
  traceAvailable: boolean;
  eventsReceived: number;
  eventsRejected: number;
  eventsFiltered: number;
  acquireCalls: number;
  candidateCreated: number;
  candidateMerged: number;
  candidateRejected: number;
  conflictsCreated: number;
  evidenceAttached: number;
  storageWrites: number;
  duplicateSuppressed: number;
  outboxPending: number;
  outboxRetried: number;
  outboxFailed: number;
}

const ACQUISITION_COUNTER_TRACE_COLUMNS = [
  "id", "event_id", "trace_id", "component_id", "operation", "status", "session_id", "project_scope", "created_at", "safe_preview",
] as const;

export interface AcquisitionLedgerTraceInput {
  readonly eventId: string;
  readonly correlationId?: string;
  readonly source: string;
  readonly operation: "host_event_received" | "ledger_duplicate" | "ledger_retry" | "ledger_filtered" | "ledger_failed" | "ledger_quarantined";
  readonly status: RuntimeTraceStatus;
  readonly reason: string;
  readonly candidateId?: string | null;
  readonly memoryId?: string | null;
}

const MAX_PENDING_LEDGER_TRACES = 32;
const pendingLedgerTraces = new WeakMap<DatabaseSync, Array<{ identity: MemoryIdentity; input: AcquisitionLedgerTraceInput }>>();

function opaque(value: string): string {
  const normalized = value.trim();
  return /^[A-Za-z0-9._:/-]{1,160}$/u.test(normalized)
    ? normalized
    : `sha256:${createHash("sha256").update(normalized).digest("hex").slice(0, 24)}`;
}

function evidenceDigest(value: string | undefined): string | null {
  if (!value || value.trim() === "") return null;
  return `sha256:${createHash("sha256").update(value).digest("hex").slice(0, 24)}`;
}

/**
 * Records the ledger boundary even when an event is rejected, deduplicated or
 * quarantined before MemoryBrainCore.acquire() can run. The trace contains
 * only bounded identifiers and outcome metadata; the payload remains in the
 * acquisition ledger where its retention policy applies.
 */
export function recordAcquisitionLedgerTrace(
  db: DatabaseSync,
  identity: MemoryIdentity,
  input: AcquisitionLedgerTraceInput,
): boolean {
  const recorder = createRuntimeTraceRecorder(db, { enabled: true });
  if (!recorder.enabled) return false;
  const traceId = opaque(input.correlationId ?? input.eventId);
  const eventId = `memory-ledger-${randomUUID()}`;
  const recorded = recorder.record({
    eventId,
    traceId,
    componentId: "memory.acquisition",
    operation: input.operation,
    sessionId: identity.session,
    projectScope: identity.project,
    workspaceScope: identity.root,
    source: `memory-brain.${opaque(input.source)}`,
    sourceRefs: ["src/memory-brain/acquisition-event.ts"],
    status: input.status,
    reason: input.reason,
    inputCount: 1,
    outputCount: input.candidateId === undefined ? 0 : 1,
    safePreview: {
      event_id: opaque(input.eventId),
      candidate_id: input.candidateId === undefined || input.candidateId === null ? null : opaque(input.candidateId),
      memory_id: input.memoryId === undefined || input.memoryId === null ? null : opaque(input.memoryId),
    },
  });
  recorder.close();
  return recorded !== null;
}

/** Queue only bounded, redacted ledger diagnostics when SQLite is temporarily locked. */
export function queueAcquisitionLedgerTrace(
  db: DatabaseSync,
  identity: MemoryIdentity,
  input: AcquisitionLedgerTraceInput,
): void {
  const pending = pendingLedgerTraces.get(db) ?? [];
  if (pending.length >= MAX_PENDING_LEDGER_TRACES) pending.shift();
  pending.push({ identity, input });
  pendingLedgerTraces.set(db, pending);
}

/** Retry queued diagnostics after a later operation observes that the DB is writable. */
export function flushQueuedAcquisitionLedgerTraces(db: DatabaseSync): void {
  const pending = pendingLedgerTraces.get(db);
  if (pending === undefined || pending.length === 0) return;
  while (pending.length > 0) {
    const item = pending[0];
    if (!recordAcquisitionLedgerTrace(db, item.identity, item.input)) break;
    pending.shift();
  }
  if (pending.length === 0) pendingLedgerTraces.delete(db);
}

function metadataValue(event: MemoryEvent, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = (event.metadata as TraceMetadata | undefined)?.[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim().slice(0, 160);
  }
  return undefined;
}

function statusFor(result: AcquisitionResult): RuntimeTraceStatus {
  if (result.disposition === "REJECT") return "SKIPPED";
  return "SUCCEEDED";
}

function stage(
  recorder: RuntimeTraceRecorder,
  traceId: string,
  parentEventId: string | null,
  identity: MemoryIdentity,
  event: MemoryEvent,
  operation: string,
  status: RuntimeTraceStatus,
  reason: string,
  preview: Record<string, unknown>,
  timing?: AcquisitionStageTiming,
): RuntimeTraceEvent | null {
  const started = recorder.start({
    traceId,
    parentEventId,
    componentId: "memory.acquisition",
    operation,
    sessionId: identity.session,
    projectScope: identity.project,
    workspaceScope: identity.root,
    source: `memory-brain.${event.source}`,
    sourceRefs: ["src/memory-brain/core.ts", "src/memory-brain/acquisition.ts"],
    ...(timing === undefined ? {} : { startedAt: timing.startedAt }),
    safePreview: preview,
  });
  if (started === null) return null;
  return recorder.finish(started.event_id, {
    status,
    reason,
    ...(timing === undefined ? { durationMs: null } : { finishedAt: timing.finishedAt, durationMs: timing.durationMs }),
    safePreview: preview,
  });
}

/** Records the bounded acquisition chain without making telemetry a dependency. */
export function recordAcquisitionTrace(
  db: DatabaseSync,
  identity: MemoryIdentity,
  event: MemoryEvent,
  result: AcquisitionResult,
  error?: unknown,
  timingInput: { durationMs?: number; stageTimings?: ReadonlyMap<string, AcquisitionStageTiming> } = {},
): void {
  const recorder = createRuntimeTraceRecorder(db, { enabled: true });
  if (!recorder.enabled) return;
  const metadata = event.metadata as TraceMetadata | undefined;
  const suppliedTrace = metadataValue(event, "correlation_id", "correlationId", "trace_id", "traceId");
  const suppliedEvent = metadataValue(event, "event_id", "eventId", "idempotency_key", "idempotencyKey");
  const traceId = suppliedTrace === undefined ? `memory-acquisition-${opaque(identity.session)}-${Date.now()}` : opaque(suppliedTrace);
  const scopedEventId = suppliedEvent === undefined
    ? undefined
    : `memory-acquisition-${createHash("sha256").update(`${identity.project}\u0000${identity.root}\u0000${identity.session}\u0000${suppliedEvent}`).digest("hex").slice(0, 32)}:received`;
  const root = recorder.start({
    traceId,
    eventId: scopedEventId,
    componentId: "memory.acquisition",
    operation: "event_received",
    sessionId: identity.session,
    projectScope: identity.project,
    workspaceScope: identity.root,
    source: `memory-brain.${event.source}`,
    sourceRefs: ["src/memory-brain/core.ts"],
    inputCount: 1,
     safePreview: {
       source: event.source,
       event_id: suppliedEvent === undefined ? null : opaque(suppliedEvent),
       has_evidence: event.evidence !== undefined,
       metadata_present: metadata !== undefined,
     },
    payload: { source: event.source, has_evidence: event.evidence !== undefined },
  });
  if (root === null) return;
  const failure = error !== undefined;
  const finalStatus: RuntimeTraceStatus = failure ? "FAILED" : statusFor(result);
  const finalReason = failure ? "acquisition_failed" : result.reason;
  recorder.finish(root.event_id, {
    status: finalStatus,
    reason: finalReason,
    finishedAt: new Date().toISOString(),
    durationMs: timingInput.durationMs ?? null,
  });

  const parent = root.event_id;
  const stages = timingInput.stageTimings;
  stage(recorder, traceId, parent, identity, event, "adapter", failure ? "FAILED" : "SUCCEEDED", failure ? "acquisition_failed" : "event accepted by memory brain", { source: event.source }, stages?.get("adapter"));
  stage(recorder, traceId, parent, identity, event, "classification", failure ? "FAILED" : finalStatus, finalReason, { disposition: result.disposition, reason: result.reason }, stages?.get("classification"));
  stage(recorder, traceId, parent, identity, event, "candidate", failure ? "NOT_APPLICABLE" : result.candidate === null ? "SKIPPED" : "SUCCEEDED", result.candidate === null ? result.reason : "candidate evaluated", {
    candidate_id: result.candidate?.id ?? null,
    classification: result.candidate?.classification ?? null,
    disposition: result.disposition,
  }, stages?.get("candidate"));
  stage(recorder, traceId, parent, identity, event, "evidence", failure ? "NOT_APPLICABLE" : event.evidence === undefined ? "SKIPPED" : "SUCCEEDED", event.evidence === undefined ? "no evidence supplied" : "evidence reference attached", {
    evidence_reference_hash: evidenceDigest(event.evidence?.reference),
    evidence_kind: event.evidence?.kind ?? null,
  }, stages?.get("evidence"));
  stage(recorder, traceId, parent, identity, event, "deduplication", failure ? "NOT_APPLICABLE" : result.disposition === "MERGE" ? "SUCCEEDED" : "SKIPPED", result.disposition === "MERGE" ? "duplicate suppressed or merged" : "no duplicate merge", {
    disposition: result.disposition,
    duplicate_of: result.candidate?.duplicateOf ?? null,
  }, stages?.get("deduplication"));
  stage(recorder, traceId, parent, identity, event, "conflict", failure ? "NOT_APPLICABLE" : result.candidate?.classification === "conflict" ? "SUCCEEDED" : "SKIPPED", result.candidate?.classification === "conflict" ? "conflict detected" : "no conflict detected", {
    conflict_with: result.candidate?.conflictWith ?? [],
  }, stages?.get("conflict"));
  stage(recorder, traceId, parent, identity, event, "storage", failure ? "FAILED" : result.candidateStored || result.canonical !== null ? "SUCCEEDED" : "SKIPPED", failure ? finalReason : result.candidateStored || result.canonical !== null ? "memory state persisted" : result.reason, {
    candidate_stored: result.candidateStored,
    canonical_id: result.canonical?.id ?? null,
  }, stages?.get("storage"));
  recorder.close();
}

/** Derives acquisition counters from the authoritative runtime trace rows. */
export function snapshotAcquisitionCounters(
  db: DatabaseSync,
  filters: { sessionId?: string; projectScope?: string; since?: string; until?: string } = {},
): AcquisitionTraceCounters {
  type CounterTraceRow = Pick<RuntimeTraceEvent, "event_id" | "trace_id" | "operation" | "status" | "safe_preview">;
  const tableExists = (name: string): boolean => {
    try { return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined; }
    catch { return false; }
  };
  const traceAvailable = (() => {
    if (!tableExists("runtime_trace_events")) return false;
    try {
      const columns = new Set((db.prepare("PRAGMA table_info(runtime_trace_events)").all() as Array<{ name?: unknown }>).map((row) => String(row.name)));
      return ACQUISITION_COUNTER_TRACE_COLUMNS.every((column) => columns.has(column));
    } catch { return false; }
  })();
  const rows: CounterTraceRow[] = (() => {
    if (!traceAvailable) return [];
    try {
      const clauses = ["component_id=?"];
      const args: unknown[] = ["memory.acquisition"];
      if (filters.sessionId !== undefined) { clauses.push("session_id=?"); args.push(filters.sessionId); }
      if (filters.projectScope !== undefined) { clauses.push("project_scope=?"); args.push(filters.projectScope); }
      if (filters.since !== undefined) { clauses.push("created_at>=?"); args.push(filters.since); }
      if (filters.until !== undefined) { clauses.push("created_at<=?"); args.push(filters.until); }
      // This is an aggregate counter path, so it deliberately does not use
      // RuntimeTraceRecorder.query's UI page size. Silent truncation made
      // counters at scale look correct while dropping older events.
      return db.prepare(`SELECT event_id,trace_id,operation,status,safe_preview
        FROM runtime_trace_events WHERE ${clauses.join(" AND ")} ORDER BY id`).all(...args) as CounterTraceRow[];
    } catch {
      return [];
    }
  })();
  const count = (operation: string, status?: RuntimeTraceStatus): number => rows.filter((row) => row.operation === operation && (status === undefined || row.status === status)).length;
  let outboxPending = 0;
  let outboxRetried = 0;
  let outboxFailed = 0;
  if (tableExists("bae_memory_outbox")) {
    try {
      const counts = db.prepare(`SELECT
        SUM(CASE WHEN status IN ('PENDING','PROCESSING') THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN attempts > 1 THEN attempts - 1 ELSE 0 END) AS retried,
        SUM(CASE WHEN status='QUARANTINED' THEN 1 ELSE 0 END) AS failed
        FROM bae_memory_outbox`).get() as Record<string, unknown> | undefined;
      outboxPending = Number(counts?.pending ?? 0);
      outboxRetried = Number(counts?.retried ?? 0);
      outboxFailed = Number(counts?.failed ?? 0);
    } catch { /* counters remain zero when the optional outbox is unreadable */ }
  }
  const rootTraces = new Set(rows.filter((row) => row.operation === "event_received").map((row) => row.trace_id));
  const receivedEvents = new Set<string>();
  for (const row of rows) {
    if (row.operation !== "event_received" && (row.operation !== "host_event_received" || rootTraces.has(row.trace_id))) continue;
    let logicalEvent = row.event_id;
    try {
      const preview = row.safe_preview === null ? null : JSON.parse(row.safe_preview) as Record<string, unknown>;
      if (typeof preview?.event_id === "string" && preview.event_id.trim() !== "") logicalEvent = preview.event_id;
    } catch { /* fall back to the bounded runtime event id */ }
    receivedEvents.add(logicalEvent);
  }
  return {
    traceAvailable,
    eventsReceived: receivedEvents.size,
    eventsRejected: rows.filter((row) => (row.operation === "ledger_quarantined" || row.operation === "ledger_failed") && (row.status === "BLOCKED" || row.status === "FAILED")).length,
    eventsFiltered: rows.filter((row) => (row.operation === "classification" || row.operation === "ledger_filtered") && row.status === "SKIPPED").length,
    acquireCalls: count("adapter"),
    candidateCreated: count("candidate", "SUCCEEDED"),
    candidateMerged: count("deduplication", "SUCCEEDED"),
    candidateRejected: count("candidate", "SKIPPED"),
    conflictsCreated: count("conflict", "SUCCEEDED"),
    evidenceAttached: count("evidence", "SUCCEEDED"),
    storageWrites: count("storage", "SUCCEEDED"),
    duplicateSuppressed: rows.filter((row) =>
      (row.operation === "deduplication" && row.status === "SUCCEEDED")
      || (row.operation === "ledger_duplicate" && (row.status === "SUCCEEDED" || row.status === "SKIPPED")),
    ).length,
    outboxPending,
    outboxRetried,
    outboxFailed,
  };
}
