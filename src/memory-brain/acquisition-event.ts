import type { DatabaseSync } from "node:sqlite";

import { hardTruncate, redactCredentials } from "../core/telemetry.ts";
import { canonicalJson, isoTimestamp, isPlainObject, sha256Hex } from "../core/text.ts";
import type {
  AcquisitionResult,
  MemoryAcquisitionEvidenceMetadata,
  MemoryAcquisitionEvent,
  MemoryAcquisitionOrigin,
  MemoryAcquisitionPayloadValue,
  MemoryAcquisitionStatus,
  MemoryEvent,
  MemoryIdentity,
  MemorySource,
} from "./contracts.ts";
import { MEMORY_ACQUISITION_SOURCES, MEMORY_BRAIN_API_VERSION } from "./contracts.ts";
import { flushQueuedAcquisitionLedgerTraces, queueAcquisitionLedgerTrace, recordAcquisitionLedgerTrace } from "./acquisition-observability.ts";

const MAX_ID = 200;
const MAX_EVENT_TYPE = 120;
const MAX_SOURCE_VERSION = 80;
const MAX_PAYLOAD_STRING = 2_000;
const MAX_PAYLOAD_KEYS = 64;
const MAX_PAYLOAD_ITEMS = 64;
const MAX_PAYLOAD_DEPTH = 5;
const MAX_PAYLOAD_JSON = 12_000;
const MAX_EVIDENCE_REFS = 16;
const MAX_EVIDENCE_REF = 300;
const MAX_REASON = 500;
const ACQUISITION_RETENTION_DAYS = 30;
const ACQUISITION_CLAIM_TTL_MS = 30_000;

const RECORD_KINDS = ["fact", "decision", "constraint", "failure", "fix", "snapshot"] as const;
const EVIDENCE_KINDS = ["command_output", "test_run", "file_read", "api_response", "user_statement"] as const;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/u;
const configuredAcquisitionDatabases = new WeakSet<DatabaseSync>();

export type MemoryAcquisitionInput = Record<string, unknown>;

export interface MemoryAcquisitionHostContext {
  readonly identity: MemoryIdentity;
  readonly adapter: string;
  readonly source: MemorySource;
  readonly source_version?: string;
  readonly sourceVersion?: string;
  readonly consumer?: string;
  readonly origin_brain?: MemoryAcquisitionOrigin;
  readonly originBrain?: MemoryAcquisitionOrigin;
}

export type MemoryAcquisitionAcquire = (
  event: MemoryEvent,
  envelope: MemoryAcquisitionEvent,
) => AcquisitionResult;

export interface MemoryAcquisitionLedgerRow {
  readonly event_id: string;
  readonly idempotency_key: string;
  readonly api_version: string;
  readonly event_type: string;
  readonly source: string;
  readonly source_version: string;
  readonly project: string;
  readonly root: string;
  readonly session: string;
  readonly timestamp: string;
  readonly payload_type: string;
  readonly payload: Record<string, unknown>;
  readonly evidence_metadata: MemoryAcquisitionEvidenceMetadata | null;
  readonly correlation_id: string;
  readonly causation_id: string | null;
  readonly origin_brain: string;
  readonly consumer: string;
  readonly payload_hash: string;
  readonly status: MemoryAcquisitionStatus;
  readonly reason: string;
  readonly candidate_id: string | null;
  readonly memory_id: string | null;
  readonly attempts: number;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface MemoryAcquisitionReceipt {
  readonly status: MemoryAcquisitionStatus;
  readonly event_id: string;
  readonly idempotency_key: string;
  readonly duplicate: boolean;
  readonly event: MemoryAcquisitionEvent | null;
  readonly memory_event: MemoryEvent | null;
  readonly result: AcquisitionResult | null;
  readonly reason: string;
  readonly ledger: MemoryAcquisitionLedgerRow | null;
}

export class MemoryAcquisitionValidationError extends TypeError {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "MemoryAcquisitionValidationError";
    this.code = code;
  }
}

function fail(code: string, message: string): never {
  throw new MemoryAcquisitionValidationError(code, message);
}

function boundedText(value: unknown, field: string, max: number, required = true): string | null {
  if (typeof value !== "string") {
    if (required) fail("MEMORY_ACQUISITION_FIELD_INVALID", `${field} must be a string`);
    return null;
  }
  const clean = redactCredentials(value.replace(/[\u0000-\u001f\u007f]/gu, " ").trim());
  if (clean === "") {
    if (required) fail("MEMORY_ACQUISITION_FIELD_INVALID", `${field} is required`);
    return null;
  }
  return Array.from(clean).slice(0, max).join("");
}

function strictText(value: unknown, field: string, max: number, required = true): string | null {
  if (typeof value !== "string") {
    if (required) fail("MEMORY_ACQUISITION_FIELD_INVALID", `${field} must be a string`);
    return null;
  }
  const clean = redactCredentials(value.replace(/[\u0000-\u001f\u007f]/gu, " ").trim());
  if (clean === "") {
    if (required) fail("MEMORY_ACQUISITION_FIELD_INVALID", `${field} is required`);
    return null;
  }
  if (Array.from(clean).length > max) fail("MEMORY_ACQUISITION_FIELD_INVALID", `${field} exceeds ${max} characters`);
  return clean;
}

function identifier(value: unknown, field: string, required = true): string | null {
  const clean = strictText(value, field, MAX_ID, required);
  if (clean === null) return null;
  if (!ID_PATTERN.test(clean)) fail("MEMORY_ACQUISITION_IDENTIFIER_INVALID", `${field} has an invalid format`);
  return clean;
}

function firstValue(row: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) if (Object.prototype.hasOwnProperty.call(row, key) && row[key] !== undefined) return row[key];
  return undefined;
}

function source(value: unknown, field: string): MemorySource {
  const clean = boundedText(value, field, MAX_ID);
  if (clean === null || !(MEMORY_ACQUISITION_SOURCES as readonly string[]).includes(clean)) {
    fail("MEMORY_ACQUISITION_SOURCE_INVALID", `${field} is not a supported memory source`);
  }
  return clean as MemorySource;
}

function originFor(sourceName: MemorySource): MemoryAcquisitionOrigin {
  if (sourceName === "experience") return "experience";
  if (sourceName === "bae") return "bae";
  return "host";
}

function contextSourceVersion(context: MemoryAcquisitionHostContext): string {
  return context.source_version ?? context.sourceVersion ?? "";
}

function contextOrigin(context: MemoryAcquisitionHostContext, sourceName: MemorySource): MemoryAcquisitionOrigin {
  return context.origin_brain ?? context.originBrain ?? originFor(sourceName);
}

function sanitizeScalar(value: unknown, field: string): MemoryAcquisitionPayloadValue {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail("MEMORY_ACQUISITION_PAYLOAD_INVALID", `${field} contains a non-finite number`);
    return value;
  }
  if (typeof value === "string") return hardTruncate(redactCredentials(value.replace(/[\u0000-\u001f\u007f]/gu, " ")), MAX_PAYLOAD_STRING);
  fail("MEMORY_ACQUISITION_PAYLOAD_INVALID", `${field} contains a non-JSON value`);
}

function secretKey(key: string): boolean {
  return /(?:password|passwd|secret|token|api[-_]?key|authorization|cookie|private[-_]?key)/iu.test(key);
}

function sanitizePayloadValue(value: unknown, field: string, depth: number): MemoryAcquisitionPayloadValue {
  if (depth > MAX_PAYLOAD_DEPTH) return "[TRUNCATED]";
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") return sanitizeScalar(value, field);
  if (Array.isArray(value)) return value.slice(0, MAX_PAYLOAD_ITEMS).map((item, index) => sanitizePayloadValue(item, `${field}[${index}]`, depth + 1));
  if (!isPlainObject(value)) fail("MEMORY_ACQUISITION_PAYLOAD_INVALID", `${field} must contain JSON data`);
  const output: Record<string, MemoryAcquisitionPayloadValue> = {};
  for (const key of Object.keys(value).slice(0, MAX_PAYLOAD_KEYS)) {
    const safeKey = hardTruncate(key.replace(/[\u0000-\u001f\u007f]/gu, " ").trim(), 120);
    if (safeKey === "") continue;
    output[safeKey] = secretKey(safeKey) ? "[REDACTED]" : sanitizePayloadValue(value[key], `${field}.${safeKey}`, depth + 1);
  }
  return output;
}

function payloadObject(value: unknown): Record<string, MemoryAcquisitionPayloadValue> {
  const sourceValue = typeof value === "string" ? { text: value } : value;
  if (!isPlainObject(sourceValue)) fail("MEMORY_ACQUISITION_PAYLOAD_INVALID", "payload must be a JSON object or text");
  const clean = sanitizePayloadValue(sourceValue, "payload", 0);
  if (!isPlainObject(clean)) fail("MEMORY_ACQUISITION_PAYLOAD_INVALID", "payload must normalize to an object");
  let result = clean as Record<string, MemoryAcquisitionPayloadValue>;
  if (Array.from(canonicalJson(result)).length > MAX_PAYLOAD_JSON) {
    const trimmed: Record<string, MemoryAcquisitionPayloadValue> = {};
    for (const [key, item] of Object.entries(result)) {
      trimmed[key] = item;
      if (Array.from(canonicalJson(trimmed)).length > MAX_PAYLOAD_JSON) {
        delete trimmed[key];
        break;
      }
    }
    result = trimmed;
  }
  return result;
}

function checkIdentityOverride(raw: Record<string, unknown>, context: MemoryAcquisitionHostContext): void {
  const identity = context.identity;
  const values: Array<[string, string, string]> = [
    ["project", "project", identity.project], ["root", "root", identity.root], ["session", "session", identity.session],
    ["project_identity", "project_identity", identity.project], ["repository_root", "repository_root", identity.root], ["session_identity", "session_identity", identity.session],
  ];
  for (const [key, field, trusted] of values) {
    if (raw[key] !== undefined && (typeof raw[key] !== "string" || raw[key].trim() !== trusted)) {
      fail("MEMORY_ACQUISITION_IDENTITY_OVERRIDE_REJECTED", `identity override rejected: ${field} does not match trusted host identity`);
    }
  }
  const nested = raw.trusted;
  if (nested !== undefined) {
    if (!isPlainObject(nested)) fail("MEMORY_ACQUISITION_IDENTITY_OVERRIDE_REJECTED", "identity override rejected: trusted metadata is not an object");
    for (const [key, field, trusted] of [["project", "project", identity.project], ["root", "root", identity.root], ["session", "session", identity.session]] as const) {
      if (nested[key] !== undefined && (typeof nested[key] !== "string" || nested[key].trim() !== trusted)) {
        fail("MEMORY_ACQUISITION_IDENTITY_OVERRIDE_REJECTED", `identity override rejected: ${field} does not match trusted host identity`);
      }
    }
  }
}

function evidenceMetadata(value: unknown, eventSource: MemorySource): MemoryAcquisitionEvidenceMetadata | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    const reference = boundedText(value, "evidence_metadata", MAX_EVIDENCE_REF, false);
    return reference === null ? undefined : { references: [reference], source: eventSource };
  }
  if (!isPlainObject(value)) fail("MEMORY_ACQUISITION_EVIDENCE_INVALID", "evidence metadata must be an object or reference");
  const refsValue = firstValue(value, "references", "refs", "evidence_refs", "evidenceRefs");
  const references = Array.isArray(refsValue)
    ? refsValue.map((item, index) => boundedText(item, `evidence_metadata.references[${index}]`, MAX_EVIDENCE_REF, false)).filter((item): item is string => item !== null).slice(0, MAX_EVIDENCE_REFS)
    : typeof refsValue === "string" ? [boundedText(refsValue, "evidence_metadata.reference", MAX_EVIDENCE_REF) as string] : [];
  const rawKind = boundedText(value.kind, "evidence_metadata.kind", 40, false);
  const kind = rawKind !== null && (EVIDENCE_KINDS as readonly string[]).includes(rawKind) ? rawKind as MemoryAcquisitionEvidenceMetadata["kind"] : undefined;
  if (rawKind !== null && kind === undefined) fail("MEMORY_ACQUISITION_EVIDENCE_INVALID", "evidence metadata kind is unsupported");
  const rawSource = value.source === undefined ? undefined : source(value.source, "evidence_metadata.source");
  const summary = boundedText(firstValue(value, "summary", "text"), "evidence_metadata.summary", MAX_PAYLOAD_STRING, false) ?? undefined;
  if (references.length === 0 && kind === undefined && rawSource === undefined && summary === undefined) return undefined;
  return { ...(references.length === 0 ? {} : { references }), ...(kind === undefined ? {} : { kind }), ...(rawSource === undefined ? { source: eventSource } : { source: rawSource }), ...(summary === undefined ? {} : { summary }) };
}

function payloadText(payload: Record<string, MemoryAcquisitionPayloadValue>): string {
  for (const key of ["text", "prompt", "message", "claim", "summary", "content", "output", "result"]) {
    const value = payload[key];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return hardTruncate(canonicalJson(payload), 6_000);
}

function optionalBoolean(payload: Record<string, MemoryAcquisitionPayloadValue>, ...keys: string[]): boolean | undefined {
  for (const key of keys) if (typeof payload[key] === "boolean") return payload[key] as boolean;
  return undefined;
}

function optionalKind(payload: Record<string, MemoryAcquisitionPayloadValue>): MemoryEvent["kind"] | undefined {
  const value = payload.kind;
  return typeof value === "string" && (RECORD_KINDS as readonly string[]).includes(value) ? value as MemoryEvent["kind"] : undefined;
}

/** Normalize an untrusted host payload using identity and source metadata from the adapter. */
export function normalizeMemoryAcquisitionEvent(rawValue: unknown, context: MemoryAcquisitionHostContext): MemoryAcquisitionEvent {
  if (!isPlainObject(rawValue)) fail("MEMORY_ACQUISITION_EVENT_INVALID", "acquisition event must be an object");
  const raw = rawValue as Record<string, unknown>;
  if (!context || !isPlainObject(context.identity)) fail("MEMORY_ACQUISITION_CONTEXT_INVALID", "trusted adapter identity is required");
  const project = strictText(context.identity.project, "trusted.project", MAX_ID);
  const root = strictText(context.identity.root, "trusted.root", 500);
  const session = strictText(context.identity.session, "trusted.session", MAX_ID);
  const adapter = identifier(context.adapter, "trusted.adapter");
  const trustedSource = source(context.source, "trusted.source");
  const trustedSourceVersion = strictText(contextSourceVersion(context), "trusted.source_version", MAX_SOURCE_VERSION);
  if (project === null || root === null || session === null || adapter === null || trustedSourceVersion === null) fail("MEMORY_ACQUISITION_CONTEXT_INVALID", "trusted adapter identity is incomplete");
  checkIdentityOverride(raw, context);

  const apiVersion = boundedText(firstValue(raw, "api_version", "apiVersion"), "api_version", 40);
  if (apiVersion !== MEMORY_BRAIN_API_VERSION) fail("MEMORY_ACQUISITION_VERSION_UNSUPPORTED", `unsupported acquisition contract ${apiVersion ?? "missing"}`);
  const eventId = identifier(firstValue(raw, "event_id", "eventId"), "event_id");
  const eventType = boundedText(firstValue(raw, "event_type", "eventType"), "event_type", MAX_EVENT_TYPE);
  const rawSource = raw.source === undefined ? trustedSource : source(raw.source, "source");
  if (rawSource !== trustedSource) fail("MEMORY_ACQUISITION_SOURCE_OVERRIDE_REJECTED", "source does not match the trusted adapter");
  const rawSourceVersion = firstValue(raw, "source_version", "sourceVersion");
  const sourceVersion = rawSourceVersion === undefined ? trustedSourceVersion : strictText(rawSourceVersion, "source_version", MAX_SOURCE_VERSION);
  if (sourceVersion !== trustedSourceVersion) fail("MEMORY_ACQUISITION_SOURCE_VERSION_OVERRIDE_REJECTED", "source_version does not match the trusted adapter");
  const timestamp = boundedText(firstValue(raw, "timestamp", "observed_at", "observedAt"), "timestamp", 80, false) ?? isoTimestamp();
  if (!Number.isFinite(Date.parse(timestamp))) fail("MEMORY_ACQUISITION_TIMESTAMP_INVALID", "timestamp must be an ISO timestamp");
  const payloadType = boundedText(firstValue(raw, "payload_type", "payloadType"), "payload_type", 120);
  const payload = payloadObject(raw.payload);
  const evidence = evidenceMetadata(firstValue(raw, "evidence_metadata", "evidenceMetadata", "evidence"), trustedSource);
  const correlationId = identifier(firstValue(raw, "correlation_id", "correlationId"), "correlation_id", false) ?? eventId;
  const causationId = identifier(firstValue(raw, "causation_id", "causationId"), "causation_id", false);
  const origin = contextOrigin(context, trustedSource);
  const consumer = identifier(context.consumer ?? firstValue(raw, "consumer"), "consumer", false) ?? "memory-brain";
  const rawIdempotency = firstValue(raw, "idempotency_key", "idempotencyKey");
  const idempotencyKey = identifier(rawIdempotency, "idempotency_key", false) ?? eventId;
  return {
    api_version: MEMORY_BRAIN_API_VERSION,
    event_id: eventId,
    event_type: eventType!,
    source: trustedSource,
    source_version: sourceVersion!,
    trusted: { project, root, session, adapter },
    timestamp,
    payload_type: payloadType!,
    payload,
    ...(evidence === undefined ? {} : { evidence_metadata: evidence }),
    correlation_id: correlationId,
    ...(causationId === null ? {} : { causation_id: causationId }),
    origin_brain: origin,
    consumer,
    idempotency_key: idempotencyKey,
  };
}

/** Convert one normalized envelope into the existing Memory Brain input contract. */
export function memoryEventFromAcquisitionEvent(event: MemoryAcquisitionEvent): MemoryEvent {
  const payload = event.payload as Record<string, MemoryAcquisitionPayloadValue>;
  const evidence = event.evidence_metadata;
  const reference = evidence?.references?.[0];
  const eventEvidence = evidence === undefined && reference === undefined ? undefined : {
    source: evidence?.source ?? event.source,
    ...(reference === undefined ? {} : { reference }),
    ...(evidence?.summary === undefined ? {} : { text: evidence.summary }),
    ...(evidence?.kind === undefined ? {} : { kind: evidence.kind }),
  };
  const explicitRemember = optionalBoolean(payload, "explicit_remember", "explicitRemember")
    ?? (/\b(?:remember|memorize|save|запомни|сохрани)\b/iu.test(payloadText(payload)) ? true : undefined);
  const metadata = {
    acquisition_event_id: event.event_id,
    acquisition_event_type: event.event_type,
    acquisition_source_version: event.source_version,
    correlation_id: event.correlation_id,
    ...(event.causation_id === undefined || event.causation_id === null ? {} : { causation_id: event.causation_id }),
    idempotency_key: event.idempotency_key,
    origin_brain: event.origin_brain,
    adapter: event.trusted.adapter,
  };
  const revisionValue = payload.revision;
  return {
    text: payloadText(payload),
    ...(typeof payload.title === "string" && payload.title.trim() !== "" ? { title: payload.title } : {}),
    ...(optionalKind(payload) === undefined ? {} : { kind: optionalKind(payload) }),
    source: event.source,
    ...(eventEvidence === undefined ? {} : { evidence: eventEvidence }),
    project: event.trusted.project,
    root: event.trusted.root,
    session: event.trusted.session,
    ...(typeof revisionValue === "string" ? { revision: revisionValue } : typeof revisionValue === "number" && Number.isFinite(revisionValue) ? { revision: String(revisionValue) } : {}),
    observedAt: event.timestamp,
    ...(explicitRemember === undefined ? {} : { explicitRemember }),
    metadata,
  };
}

function payloadHash(event: MemoryAcquisitionEvent): string {
  return sha256Hex(canonicalJson({ event_type: event.event_type, source: event.source, source_version: event.source_version, payload_type: event.payload_type, payload: event.payload, evidence_metadata: event.evidence_metadata ?? null }));
}

export interface MemoryAcquisitionLedgerOptions {
  /** Runtime hosts pass false so an un-migrated database is never mutated. */
  readonly autoCreateSchema?: boolean;
}

const MEMORY_ACQUISITION_REQUIRED_COLUMNS = [
  "event_id", "idempotency_key", "api_version", "event_type", "source", "source_version",
  "project", "root", "session", "timestamp", "payload_type", "payload_json", "evidence_json",
  "correlation_id", "causation_id", "origin_brain", "consumer", "payload_hash", "status", "reason",
  "candidate_id", "memory_id", "attempts", "created_at", "updated_at",
] as const;

export function memoryAcquisitionSchemaReady(db: DatabaseSync): boolean {
  const table = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='memory_acquisition_ledger'").get() as { present?: unknown } | undefined;
  if (table === undefined) return false;
  const columns = new Set((db.prepare("PRAGMA table_info(memory_acquisition_ledger)").all() as Array<{ name?: unknown }>).map((row) => String(row.name)));
  return MEMORY_ACQUISITION_REQUIRED_COLUMNS.every((column) => columns.has(column));
}

function ensureLedgerSchema(db: DatabaseSync, options: MemoryAcquisitionLedgerOptions = {}): void {
  if (options.autoCreateSchema === false) {
    // The host connection owns its request-path busy timeout. A readiness
    // check must not silently widen that bound (Codex uses 250 ms).
    if (!memoryAcquisitionSchemaReady(db)) throw new Error("MEMORY_ACQUISITION_SCHEMA_UNAVAILABLE");
    return;
  }
  if (!configuredAcquisitionDatabases.has(db)) {
    db.exec("PRAGMA busy_timeout = 5000");
    configuredAcquisitionDatabases.add(db);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_acquisition_ledger (
      event_id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL,
      api_version TEXT NOT NULL,
      event_type TEXT NOT NULL,
      source TEXT NOT NULL,
      source_version TEXT NOT NULL,
      project TEXT NOT NULL,
      root TEXT NOT NULL,
      session TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      payload_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      evidence_json TEXT,
      correlation_id TEXT NOT NULL,
      causation_id TEXT,
      origin_brain TEXT NOT NULL,
      consumer TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      status TEXT NOT NULL,
      reason TEXT NOT NULL,
      candidate_id TEXT,
      memory_id TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS memory_acquisition_ledger_scope ON memory_acquisition_ledger(project, root, session, created_at);
    CREATE INDEX IF NOT EXISTS memory_acquisition_ledger_idempotency ON memory_acquisition_ledger(idempotency_key, project, root, session);
    CREATE INDEX IF NOT EXISTS memory_acquisition_ledger_status ON memory_acquisition_ledger(status, updated_at);
  `);
}

function rowFromDatabase(row: Record<string, unknown>): MemoryAcquisitionLedgerRow {
  let payload: Record<string, unknown> = {};
  let evidence: MemoryAcquisitionEvidenceMetadata | null = null;
  try { payload = JSON.parse(String(row.payload_json)) as Record<string, unknown>; } catch { payload = {}; }
  try { evidence = row.evidence_json === null ? null : JSON.parse(String(row.evidence_json)) as MemoryAcquisitionEvidenceMetadata; } catch { evidence = null; }
  return {
    event_id: String(row.event_id), idempotency_key: String(row.idempotency_key), api_version: String(row.api_version), event_type: String(row.event_type),
    source: String(row.source), source_version: String(row.source_version), project: String(row.project), root: String(row.root), session: String(row.session), timestamp: String(row.timestamp), payload_type: String(row.payload_type), payload, evidence_metadata: evidence,
    correlation_id: String(row.correlation_id), causation_id: row.causation_id === null ? null : String(row.causation_id), origin_brain: String(row.origin_brain), consumer: String(row.consumer), payload_hash: String(row.payload_hash), status: String(row.status) as MemoryAcquisitionStatus, reason: String(row.reason), candidate_id: row.candidate_id === null ? null : String(row.candidate_id), memory_id: row.memory_id === null ? null : String(row.memory_id), attempts: Number(row.attempts), created_at: String(row.created_at), updated_at: String(row.updated_at),
  };
}

function insertRow(db: DatabaseSync, event: MemoryAcquisitionEvent, status: MemoryAcquisitionStatus, reason: string, hash: string, eventId = event.event_id, idempotencyKey = event.idempotency_key, result: AcquisitionResult | null = null): MemoryAcquisitionLedgerRow {
  const now = isoTimestamp();
  const values = [
    eventId, idempotencyKey, event.api_version, event.event_type, event.source, event.source_version, event.trusted.project, event.trusted.root, event.trusted.session, event.timestamp, event.payload_type, JSON.stringify(event.payload), event.evidence_metadata === undefined ? null : JSON.stringify(event.evidence_metadata), event.correlation_id, event.causation_id ?? null, event.origin_brain, event.consumer, hash, status, hardTruncate(redactCredentials(reason), MAX_REASON), result?.candidate?.id ?? null, result?.canonical?.id ?? null, now, now,
  ];
  const insert = (storedEventId: string): void => {
    db.prepare(`INSERT INTO memory_acquisition_ledger(event_id,idempotency_key,api_version,event_type,source,source_version,project,root,session,timestamp,payload_type,payload_json,evidence_json,correlation_id,causation_id,origin_brain,consumer,payload_hash,status,reason,candidate_id,memory_id,attempts,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)`).run(storedEventId, ...values.slice(1));
  };
  try { insert(eventId); }
  catch (error) {
    // Host event IDs are expected to be globally unique. If an adapter scopes
    // IDs to a session and reuses one in another project, preserve both rows by
    // assigning a deterministic storage key that includes trusted identity.
    if (!String(error).toLowerCase().includes("unique") && !String(error).toLowerCase().includes("constraint")) throw error;
    const scopedEventId = `maq_${sha256Hex(`${event.trusted.project}\u0000${event.trusted.root}\u0000${event.trusted.session}\u0000${eventId}`).slice(0, 28)}`;
    insert(scopedEventId);
    eventId = scopedEventId;
  }
  return rowFromDatabase(db.prepare("SELECT * FROM memory_acquisition_ledger WHERE event_id=?").get(eventId) as Record<string, unknown>);
}

function updateRow(db: DatabaseSync, existingEventId: string, event: MemoryAcquisitionEvent, status: MemoryAcquisitionStatus, reason: string, hash: string, result: AcquisitionResult | null = null, incrementAttempts = true): MemoryAcquisitionLedgerRow {
  const attempts = incrementAttempts ? "attempts+1" : "attempts";
  db.prepare(`UPDATE memory_acquisition_ledger SET api_version=?,event_type=?,source=?,source_version=?,project=?,root=?,session=?,timestamp=?,payload_type=?,payload_json=?,evidence_json=?,correlation_id=?,causation_id=?,origin_brain=?,consumer=?,payload_hash=?,status=?,reason=?,candidate_id=?,memory_id=?,attempts=${attempts},updated_at=? WHERE event_id=?`)
    .run(event.api_version, event.event_type, event.source, event.source_version, event.trusted.project, event.trusted.root, event.trusted.session, event.timestamp, event.payload_type, JSON.stringify(event.payload), event.evidence_metadata === undefined ? null : JSON.stringify(event.evidence_metadata), event.correlation_id, event.causation_id ?? null, event.origin_brain, event.consumer, hash, status, hardTruncate(redactCredentials(reason), MAX_REASON), result?.candidate?.id ?? null, result?.canonical?.id ?? null, isoTimestamp(), existingEventId);
  return rowFromDatabase(db.prepare("SELECT * FROM memory_acquisition_ledger WHERE event_id=?").get(existingEventId) as Record<string, unknown>);
}

function scopedWhere(event: MemoryAcquisitionEvent): { sql: string; args: unknown[] } {
  // Idempotency belongs to the trusted project/root stream. Session is
  // provenance, but must not create a second processing stream for one key.
  return { sql: "idempotency_key=? AND project=? AND root=?", args: [event.idempotency_key, event.trusted.project, event.trusted.root] };
}

function quarantineScopeWhere(key: string, context: MemoryAcquisitionHostContext): { sql: string; args: unknown[] } {
  return { sql: "idempotency_key=? AND project=? AND root=?", args: [key, context.identity.project, context.identity.root] };
}

function claimAcquisition(db: DatabaseSync, event: MemoryAcquisitionEvent, hash: string): { existing: MemoryAcquisitionLedgerRow | null; claimed: MemoryAcquisitionLedgerRow | null; retry: boolean } {
  // The claim transaction is intentionally short. MemoryBrainCore.acquire()
  // performs its own writes, so it runs after COMMIT while the durable ledger
  // row prevents another process from entering the same idempotency stream.
  db.exec("BEGIN IMMEDIATE");
  try {
    const scope = scopedWhere(event);
    const existing = db.prepare(`SELECT * FROM memory_acquisition_ledger WHERE ${scope.sql}`).get(...scope.args) as Record<string, unknown> | undefined;
    if (existing !== undefined) {
      const prior = rowFromDatabase(existing);
      const eligibleRetry = prior.payload_hash === hash
        && prior.status === "FAILED"
        && !claimIsActive(prior)
        && (prior.reason === "acquisition_in_progress" || prior.session === event.trusted.session);
      if (eligibleRetry) {
        const now = isoTimestamp();
        const changed = Number(db.prepare(`UPDATE memory_acquisition_ledger
          SET session=?, reason=?, updated_at=?
          WHERE event_id=? AND status='FAILED' AND updated_at=?`).run(
          event.trusted.session, "acquisition_in_progress", now, prior.event_id, prior.updated_at,
        ).changes);
        if (changed === 1) {
          const claimed = rowFromDatabase(db.prepare("SELECT * FROM memory_acquisition_ledger WHERE event_id=?").get(prior.event_id) as Record<string, unknown>);
          db.exec("COMMIT");
          return { existing: null, claimed, retry: true };
        }
      }
      db.exec("COMMIT");
      return { existing: rowFromDatabase(db.prepare("SELECT * FROM memory_acquisition_ledger WHERE event_id=?").get(prior.event_id) as Record<string, unknown>), claimed: null, retry: false };
    }
    const claimed = insertRow(db, event, "FAILED", "acquisition_in_progress", hash);
    db.exec("COMMIT");
    return { existing: null, claimed, retry: false };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* preserve the original database error */ }
    throw error;
  }
}

function claimIsActive(row: MemoryAcquisitionLedgerRow): boolean {
  if (row.reason !== "acquisition_in_progress") return false;
  const updated = Date.parse(row.updated_at);
  return Number.isFinite(updated) && Date.now() - updated < ACQUISITION_CLAIM_TTL_MS;
}

function tryIdentifier(value: unknown, field: string): string | null {
  try { return identifier(value, field, false); } catch { return null; }
}

function quarantineEvent(raw: unknown, context: MemoryAcquisitionHostContext, error: unknown, db: DatabaseSync): MemoryAcquisitionReceipt {
  const rawObject = isPlainObject(raw) ? raw as Record<string, unknown> : {};
  const baseId = tryIdentifier(firstValue(rawObject, "event_id", "eventId"), "event_id") ?? `invalid_${sha256Hex(String(raw)).slice(0, 24)}`;
  const rawKey = tryIdentifier(firstValue(rawObject, "idempotency_key", "idempotencyKey"), "idempotency_key") ?? baseId;
  const safePayload = (() => { try { return payloadObject(rawObject.payload); } catch { return { invalid_payload: true } as Record<string, MemoryAcquisitionPayloadValue>; } })();
  const rawVersion = boundedText(firstValue(rawObject, "api_version", "apiVersion"), "api_version", 40, false) ?? "unknown";
  const event: MemoryAcquisitionEvent = {
    api_version: rawVersion,
    event_id: baseId,
    event_type: boundedText(firstValue(rawObject, "event_type", "eventType"), "event_type", MAX_EVENT_TYPE, false) ?? "invalid",
    source: context.source,
    source_version: contextSourceVersion(context) || "unknown",
    trusted: { project: context.identity.project, root: context.identity.root, session: context.identity.session, adapter: context.adapter },
    timestamp: isoTimestamp(), payload_type: "invalid", payload: safePayload,
    correlation_id: baseId, origin_brain: contextOrigin(context, context.source), consumer: context.consumer ?? "memory-brain", idempotency_key: rawKey,
  };
  const hash = sha256Hex(canonicalJson({ raw: safePayload, error: error instanceof Error ? error.message : String(error) }));
  const eventId = `maq_q_${sha256Hex(`${rawKey}:${hash}`).slice(0, 28)}`;
  const idempotencyKey = `quarantine:${rawKey}:${hash.slice(0, 28)}`;
  const quarantineScope = quarantineScopeWhere(idempotencyKey, context);
  const existing = db.prepare(`SELECT * FROM memory_acquisition_ledger WHERE ${quarantineScope.sql}`).get(...quarantineScope.args) as Record<string, unknown> | undefined;
  const ledger = existing === undefined ? insertRow(db, event, "QUARANTINED", error instanceof Error ? error.message : "invalid acquisition event", hash, eventId, idempotencyKey) : rowFromDatabase(existing);
  try {
    recordAcquisitionLedgerTrace(db, context.identity, {
      eventId: baseId,
      source: context.source,
      operation: "ledger_quarantined",
      status: "BLOCKED",
      reason: "invalid_acquisition_event",
    });
  } catch { /* diagnostics never change quarantine semantics */ }
  return { status: "QUARANTINED", event_id: eventId, idempotency_key: rawKey, duplicate: existing !== undefined, event: null, memory_event: null, result: null, reason: ledger.reason, ledger };
}

/**
 * Ingest one host event and invoke the injected Memory Brain acquisition API.
 * The ledger is intentionally created on the same SQLite handle as memory
 * storage; no second database or implicit migration is involved.
 */
export function ingestMemoryAcquisitionEvent(
  db: DatabaseSync,
  raw: unknown,
  context: MemoryAcquisitionHostContext,
  acquire: MemoryAcquisitionAcquire,
  options: MemoryAcquisitionLedgerOptions = {},
): MemoryAcquisitionReceipt {
  ensureLedgerSchema(db, options);
  flushQueuedAcquisitionLedgerTraces(db);
  let event: MemoryAcquisitionEvent;
  try { event = normalizeMemoryAcquisitionEvent(raw, context); } catch (error) { return quarantineEvent(raw, context, error, db); }
  const hash = payloadHash(event);
  try {
    recordAcquisitionLedgerTrace(db, { project: event.trusted.project, root: event.trusted.root, session: event.trusted.session }, {
      eventId: event.event_id,
      correlationId: event.correlation_id,
      source: event.source,
      operation: "host_event_received",
      status: "SUCCEEDED",
      reason: "host_event_accepted",
    });
  } catch { /* diagnostics never change acquisition semantics */ }
  let claim: { existing: MemoryAcquisitionLedgerRow | null; claimed: MemoryAcquisitionLedgerRow | null; retry: boolean };
  try {
    claim = claimAcquisition(db, event, hash);
  } catch (error) {
    const message = hardTruncate(redactCredentials(error instanceof Error ? error.message : String(error)), MAX_REASON);
    const reason = hardTruncate(`acquisition_claim_failed:${message}`, MAX_REASON);
    const diagnostic = {
        eventId: event.event_id,
        correlationId: event.correlation_id,
        source: event.source,
        operation: "ledger_failed",
        status: "FAILED",
        reason: "acquisition_claim_failed",
      } as const;
    try {
      if (!recordAcquisitionLedgerTrace(db, event.trusted, diagnostic)) queueAcquisitionLedgerTrace(db, event.trusted, diagnostic);
    } catch { queueAcquisitionLedgerTrace(db, event.trusted, diagnostic); }
    return { status: "FAILED", event_id: event.event_id, idempotency_key: event.idempotency_key, duplicate: false, event, memory_event: null, result: null, reason, ledger: null };
  }
  if (claim.existing !== null) {
    const prior = claim.existing;
    if (prior.payload_hash === hash) {
      if (claimIsActive(prior)) {
        try {
          recordAcquisitionLedgerTrace(db, event.trusted, {
            eventId: event.event_id,
            correlationId: event.correlation_id,
            source: event.source,
            operation: "ledger_duplicate",
            status: "SKIPPED",
            reason: "acquisition_in_progress",
          });
        } catch { /* diagnostics never change duplicate semantics */ }
        return { status: "FAILED", event_id: event.event_id, idempotency_key: event.idempotency_key, duplicate: true, event, memory_event: null, result: null, reason: "acquisition_in_progress", ledger: prior };
      }
      if (prior.status === "FAILED" && (prior.session === event.trusted.session || prior.reason === "acquisition_in_progress")) {
        const memoryEvent = memoryEventFromAcquisitionEvent(event);
        try {
          recordAcquisitionLedgerTrace(db, event.trusted, {
            eventId: event.event_id,
            correlationId: event.correlation_id,
            source: event.source,
            operation: "ledger_retry",
            status: "STARTED",
            reason: "retrying_prior_failed_acquisition",
          });
        } catch { /* diagnostics never change retry semantics */ }
        try {
          const result = acquire(memoryEvent, event);
          const unavailable = result.candidate === null && result.candidateStored === false && result.canonical === null && result.reason === "database_unavailable";
          const status: MemoryAcquisitionStatus = unavailable ? "FAILED" : result.disposition === "REJECT" ? "FILTERED" : "ACQUIRED";
          const reason = result.disposition === "REJECT" ? result.reason : result.reason || "acquisition_retry_completed";
          const ledger = updateRow(db, prior.event_id, event, status, reason, hash, result);
          return { status, event_id: event.event_id, idempotency_key: event.idempotency_key, duplicate: false, event, memory_event: memoryEvent, result, reason, ledger };
        } catch (error) {
          const message = hardTruncate(redactCredentials(error instanceof Error ? error.message : String(error)), MAX_REASON);
          const ledger = updateRow(db, prior.event_id, event, "FAILED", message, hash, null);
          try {
            recordAcquisitionLedgerTrace(db, event.trusted, {
              eventId: event.event_id,
              correlationId: event.correlation_id,
              source: event.source,
              operation: "ledger_failed",
              status: "FAILED",
              reason: "acquisition_retry_failed",
            });
          } catch { /* diagnostics never change retry semantics */ }
          return { status: "FAILED", event_id: event.event_id, idempotency_key: event.idempotency_key, duplicate: false, event, memory_event: memoryEvent, result: null, reason: message, ledger };
        }
      }
      try {
        recordAcquisitionLedgerTrace(db, event.trusted, {
          eventId: event.event_id,
          correlationId: event.correlation_id,
          source: event.source,
          operation: "ledger_duplicate",
          status: "SKIPPED",
          reason: "duplicate_idempotency_suppressed",
        });
      } catch { /* diagnostics never change duplicate semantics */ }
      return { status: prior.status, event_id: event.event_id, idempotency_key: event.idempotency_key, duplicate: true, event, memory_event: null, result: null, reason: "duplicate_idempotency_suppressed", ledger: prior };
    }
    const replayEventId = `maq_q_${sha256Hex(`${event.idempotency_key}:${hash}`).slice(0, 28)}`;
    const replayKey = `quarantine:${event.idempotency_key}:${hash.slice(0, 28)}`;
    const replayScope = { sql: "idempotency_key=? AND project=? AND root=?", args: [replayKey, event.trusted.project, event.trusted.root] };
    const replayExisting = db.prepare(`SELECT * FROM memory_acquisition_ledger WHERE ${replayScope.sql}`).get(...replayScope.args) as Record<string, unknown> | undefined;
    const ledger = replayExisting === undefined ? insertRow(db, event, "QUARANTINED", "changed_payload_replay", hash, replayEventId, replayKey) : rowFromDatabase(replayExisting);
    try {
      recordAcquisitionLedgerTrace(db, event.trusted, {
        eventId: event.event_id,
        correlationId: event.correlation_id,
        source: event.source,
        operation: "ledger_quarantined",
        status: "BLOCKED",
        reason: "changed_payload_replay",
      });
    } catch { /* diagnostics never change replay semantics */ }
    return { status: "QUARANTINED", event_id: event.event_id, idempotency_key: event.idempotency_key, duplicate: true, event, memory_event: null, result: null, reason: "changed_payload_replay", ledger };
  }
  const memoryEvent = memoryEventFromAcquisitionEvent(event);
  let result: AcquisitionResult;
  try { result = acquire(memoryEvent, event); }
  catch (error) {
    const message = hardTruncate(redactCredentials(error instanceof Error ? error.message : String(error)), MAX_REASON);
    const ledger = updateRow(db, claim.claimed?.event_id ?? event.event_id, event, "FAILED", message, hash, null, claim.retry);
    try {
      recordAcquisitionLedgerTrace(db, event.trusted, {
        eventId: event.event_id,
        correlationId: event.correlation_id,
        source: event.source,
        operation: "ledger_failed",
        status: "FAILED",
        reason: "acquisition_failed",
      });
    } catch { /* diagnostics never change failure semantics */ }
    return { status: "FAILED", event_id: event.event_id, idempotency_key: event.idempotency_key, duplicate: false, event, memory_event: memoryEvent, result: null, reason: message, ledger };
  }
  const unavailable = result.candidate === null && result.candidateStored === false && result.canonical === null && result.reason === "database_unavailable";
  const status: MemoryAcquisitionStatus = unavailable ? "FAILED" : result.disposition === "REJECT" ? "FILTERED" : "ACQUIRED";
  const reason = result.disposition === "REJECT" ? result.reason : result.reason || "acquisition_completed";
  const ledger = updateRow(db, claim.claimed?.event_id ?? event.event_id, event, status, reason, hash, result, claim.retry);
  if (status === "FILTERED") {
    try {
      recordAcquisitionLedgerTrace(db, event.trusted, {
        eventId: event.event_id,
        correlationId: event.correlation_id,
        source: event.source,
        operation: "ledger_filtered",
        status: "SKIPPED",
        reason,
        candidateId: result.candidate?.id ?? null,
        memoryId: result.canonical?.id ?? null,
      });
    } catch { /* diagnostics never change policy semantics */ }
  }
  return { status, event_id: event.event_id, idempotency_key: event.idempotency_key, duplicate: false, event, memory_event: memoryEvent, result, reason, ledger };
}

export class MemoryAcquisitionLedger {
  private readonly db: DatabaseSync;
  private readonly options: MemoryAcquisitionLedgerOptions;

  constructor(db: DatabaseSync, options: MemoryAcquisitionLedgerOptions = {}) {
    this.db = db;
    this.options = options;
    ensureLedgerSchema(db, options);
  }

  ingest(raw: unknown, context: MemoryAcquisitionHostContext, acquire: MemoryAcquisitionAcquire): MemoryAcquisitionReceipt {
    return ingestMemoryAcquisitionEvent(this.db, raw, context, acquire, this.options);
  }

  list(limit = 100): MemoryAcquisitionLedgerRow[] {
    const bounded = Math.max(1, Math.min(1_000, Math.trunc(limit)));
    return (this.db.prepare("SELECT * FROM memory_acquisition_ledger ORDER BY created_at DESC LIMIT ?").all(bounded) as Array<Record<string, unknown>>).map(rowFromDatabase);
  }

  get(eventId: string): MemoryAcquisitionLedgerRow | null {
    const row = this.db.prepare("SELECT * FROM memory_acquisition_ledger WHERE event_id=?").get(eventId) as Record<string, unknown> | undefined;
    return row === undefined ? null : rowFromDatabase(row);
  }

  counts(): Record<MemoryAcquisitionStatus, number> {
    const rows = this.db.prepare("SELECT status,COUNT(*) AS count FROM memory_acquisition_ledger GROUP BY status").all() as Array<{ status: string; count: number }>;
    return { FILTERED: Number(rows.find((row) => row.status === "FILTERED")?.count ?? 0), ACQUIRED: Number(rows.find((row) => row.status === "ACQUIRED")?.count ?? 0), FAILED: Number(rows.find((row) => row.status === "FAILED")?.count ?? 0), QUARANTINED: Number(rows.find((row) => row.status === "QUARANTINED")?.count ?? 0) };
  }
}

export interface AcquisitionLedgerPruneResult {
  readonly deletedByAge: number;
  readonly remaining: number;
}

/** Explicit maintenance only. Evidence-bearing, failed, and quarantined rows are retained. */
export function pruneMemoryAcquisitionLedger(
  db: DatabaseSync,
  options: { retentionDays?: number; now?: Date } = {},
): AcquisitionLedgerPruneResult {
  const exists = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='memory_acquisition_ledger'").get() !== undefined;
  if (!exists) return { deletedByAge: 0, remaining: 0 };
  const retentionDays = Math.max(1, Math.min(3_650, Math.trunc(options.retentionDays ?? ACQUISITION_RETENTION_DAYS)));
  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1_000).toISOString();
  const deletedByAge = Number(db.prepare(`DELETE FROM memory_acquisition_ledger
    WHERE updated_at < ?
      AND status IN ('FILTERED','ACQUIRED')
      AND evidence_json IS NULL
      AND candidate_id IS NULL
      AND memory_id IS NULL`).run(cutoff).changes);
  const remaining = Number((db.prepare("SELECT COUNT(*) AS count FROM memory_acquisition_ledger").get() as { count?: unknown }).count ?? 0);
  return { deletedByAge, remaining };
}

