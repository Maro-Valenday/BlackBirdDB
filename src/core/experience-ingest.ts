/**
 * Provenance-preserving ingestion staging for the existing Experience Store.
 *
 * Ingestion is deliberately separate from candidate search and feedback. It
 * records normalized observations, never creates a precedent, never promotes a
 * result to PROVEN, and tolerates duplicate delivery through a unique key.
 */
import type { ExperienceStore } from "./experience.ts";
import { readLedgerRecord, type AiPanicStore } from "./ai-panic.ts";
import {
  EXPERIENCE_EVIDENCE_LEVELS,
  EXPERIENCE_SOURCE_TYPES,
  type ExperienceEvidenceLevel,
  type ExperienceSourceType,
} from "./experience.ts";
import { redactCredentials } from "./telemetry.ts";
import { isoTimestamp, sha256Hex } from "./text.ts";

export const EXPERIENCE_INGEST_SCHEMA_VERSION = 3;
export const EXPERIENCE_INGEST_STATUSES = ["UNCONFIRMED", "CONFIRMED", "REJECTED", "SUPERSEDED"] as const;
export type ExperienceIngestStatus = (typeof EXPERIENCE_INGEST_STATUSES)[number];

export interface ExperienceIngestInput {
  project: string;
  root?: string;
  planId?: string;
  taskId?: string;
  runId?: string;
  revision?: number;
  attempt?: number;
  sourceType: ExperienceSourceType;
  sourceRef: string;
  eventType: string;
  observedAt?: string;
  evidenceLevel: ExperienceEvidenceLevel;
  payload?: Record<string, unknown>;
  correlationId?: string;
  dedupeKey?: string;
}

export interface ExperienceIngestRecord {
  event_id: string;
  project: string;
  root_key: string | null;
  plan_id: string | null;
  task_id: string | null;
  run_id: string | null;
  revision: number | null;
  attempt: number | null;
  source_type: ExperienceSourceType;
  source_ref: string;
  event_type: string;
  observed_at: string;
  evidence_level: ExperienceEvidenceLevel;
  payload: Record<string, unknown>;
  correlation_id: string | null;
  status: ExperienceIngestStatus;
  status_reason: string | null;
  provenance: {
    source_type: ExperienceSourceType;
    source_ref: string;
    evidence_level: ExperienceEvidenceLevel;
    receipt: "BBDB_RECEIPT_TIME";
  };
  deduplicated?: boolean;
}

export interface ExperienceIngestStoreStatus {
  schema_version: number;
  total: number;
  by_status: Record<string, number>;
  by_source: Record<string, number>;
  unconfirmed: number;
  limitations: string[];
}

function text(value: unknown, field: string, max: number, required = true): string | null {
  if (typeof value !== "string" || value.trim() === "") {
    if (required) throw new Error(`${field} is required`);
    return null;
  }
  const valueText = redactCredentials(value.trim());
  if (Array.from(valueText).length > max) throw new Error(`${field} exceeds ${max} characters`);
  return valueText;
}

function rootKey(root: string | undefined): string | null {
  return root === undefined ? null : `root_${sha256Hex(root.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()).slice(0, 32)}`;
}

function payload(value: Record<string, unknown> | undefined): Record<string, unknown> {
  if (value === undefined) return {};
  const allowed = new Set([
    "status", "outcome", "exit_code", "duration_ms", "changed_file_count", "test_count", "passed", "failed",
    "skipped", "command_hash", "file_hash", "result_hash", "error_type", "tool_name", "event_status", "check_count",
    "retry", "rework", "verification_id", "task_state", "terminal", "failure_attempt", "attempt", "evidence_category", "evidence_origin", "source_name", "source_revision",
  ]);
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (!allowed.has(key)) continue;
    if (typeof item === "string") output[key] = text(item, `payload.${key}`, 300);
    else if (typeof item === "number" && Number.isFinite(item)) output[key] = item;
    else if (typeof item === "boolean" || item === null) output[key] = item;
  }
  return output;
}

function ensureSchema(store: ExperienceStore): void {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS experience_ingest_events (
      event_id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      root_key TEXT,
      plan_id TEXT,
      task_id TEXT,
      run_id TEXT,
      revision INTEGER,
      attempt INTEGER,
      source_type TEXT NOT NULL,
      source_ref TEXT NOT NULL,
      event_type TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      evidence_level TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      correlation_id TEXT,
      status TEXT NOT NULL DEFAULT 'UNCONFIRMED',
      status_reason TEXT,
      dedupe_key TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS experience_ingest_project ON experience_ingest_events(project, observed_at);
    CREATE INDEX IF NOT EXISTS experience_ingest_status ON experience_ingest_events(project, status);
  `);
  const columns = store.db.prepare("PRAGMA table_info(experience_ingest_events)").all() as Array<{ name?: unknown }>;
  const names = new Set(columns.map((column) => String(column.name)));
  if (!names.has("status_reason")) store.db.exec("ALTER TABLE experience_ingest_events ADD COLUMN status_reason TEXT");
  if (!names.has("plan_id")) store.db.exec("ALTER TABLE experience_ingest_events ADD COLUMN plan_id TEXT");
  if (!names.has("task_id")) store.db.exec("ALTER TABLE experience_ingest_events ADD COLUMN task_id TEXT");
  if (!names.has("run_id")) store.db.exec("ALTER TABLE experience_ingest_events ADD COLUMN run_id TEXT");
  if (!names.has("revision")) store.db.exec("ALTER TABLE experience_ingest_events ADD COLUMN revision INTEGER");
  if (!names.has("attempt")) store.db.exec("ALTER TABLE experience_ingest_events ADD COLUMN attempt INTEGER");
  store.db.exec("CREATE INDEX IF NOT EXISTS experience_ingest_task ON experience_ingest_events(project,root_key,plan_id,task_id,revision)");
}

function row(row: Record<string, unknown>): ExperienceIngestRecord {
  const sourceType = String(row.source_type) as ExperienceSourceType;
  const evidenceLevel = String(row.evidence_level) as ExperienceEvidenceLevel;
  return {
    event_id: String(row.event_id), project: String(row.project), root_key: row.root_key === null ? null : String(row.root_key),
    plan_id: row.plan_id === null || row.plan_id === undefined ? null : String(row.plan_id),
    task_id: row.task_id === null || row.task_id === undefined ? null : String(row.task_id),
    run_id: row.run_id === null || row.run_id === undefined ? null : String(row.run_id),
    revision: row.revision === null || row.revision === undefined ? null : Number(row.revision),
    attempt: row.attempt === null || row.attempt === undefined ? null : Number(row.attempt),
    source_type: sourceType, source_ref: String(row.source_ref), event_type: String(row.event_type), observed_at: String(row.observed_at),
    evidence_level: evidenceLevel, payload: typeof row.payload_json === "string" ? JSON.parse(row.payload_json) as Record<string, unknown> : {},
    correlation_id: row.correlation_id === null ? null : String(row.correlation_id), status: String(row.status) as ExperienceIngestStatus,
    status_reason: row.status_reason === null || row.status_reason === undefined ? null : String(row.status_reason),
    provenance: { source_type: sourceType, source_ref: String(row.source_ref), evidence_level: evidenceLevel, receipt: "BBDB_RECEIPT_TIME" },
  };
}

function statusReason(value: unknown, required: boolean): string | null {
  if (typeof value !== "string" || value.trim() === "") {
    if (required) throw new Error("reason is required for rejection or supersession");
    return null;
  }
  const clean = redactCredentials(value.trim());
  if (Array.from(clean).length > 500) throw new Error("reason exceeds 500 characters");
  return clean;
}

function transitionAllowed(from: ExperienceIngestStatus, to: ExperienceIngestStatus): boolean {
  if (from === to) return true;
  if (from === "UNCONFIRMED") return to === "CONFIRMED" || to === "REJECTED" || to === "SUPERSEDED";
  if (from === "CONFIRMED") return to === "REJECTED" || to === "SUPERSEDED";
  return false;
}

function inputChecked(input: ExperienceIngestInput): { project: string; root_key: string | null; planId: string | null; taskId: string | null; runId: string | null; revision: number | null; attempt: number | null; sourceType: ExperienceSourceType; sourceRef: string; eventType: string; observedAt: string; evidenceLevel: ExperienceEvidenceLevel; payload: Record<string, unknown>; correlationId: string | null; dedupeKey: string } {
  const project = text(input.project, "project", 200) as string;
  const planId = text(input.planId, "planId", 120, false);
  const taskId = text(input.taskId, "taskId", 160, false);
  const runId = text(input.runId, "runId", 160, false);
  const revision = input.revision ?? null;
  if (revision !== null && (!Number.isInteger(revision) || revision < 1)) throw new Error("revision must be a positive integer");
  const attempt = input.attempt ?? null;
  if (attempt !== null && (!Number.isInteger(attempt) || attempt < 0)) throw new Error("attempt must be a non-negative integer");
  const sourceRef = text(input.sourceRef, "sourceRef", 300) as string;
  const eventType = text(input.eventType, "eventType", 120) as string;
  if (!(EXPERIENCE_SOURCE_TYPES as readonly string[]).includes(input.sourceType)) throw new Error("sourceType is not supported");
  if (!(EXPERIENCE_EVIDENCE_LEVELS as readonly string[]).includes(input.evidenceLevel)) throw new Error("evidenceLevel is not supported");
  const observedAt = input.observedAt === undefined ? isoTimestamp() : text(input.observedAt, "observedAt", 80) as string;
  if (!Number.isFinite(Date.parse(observedAt))) throw new Error("observedAt must be an ISO timestamp");
  const correlationId = text(input.correlationId, "correlationId", 300, false);
  const normalizedPayload = payload(input.payload);
  const suppliedDedupeKey = text(input.dedupeKey, "dedupeKey", 300, false);
  // The storage schema keeps a single unique index for compatibility with the
  // first ingest table. Scope the caller key before it reaches that index so a
  // retry token from one project cannot deduplicate, or expose, another
  // project's observation.
  const dedupeKey = `ingest:${sha256Hex(JSON.stringify({
    project,
    root: rootKey(input.root),
    planId,
    taskId,
    runId,
    revision,
    attempt,
    supplied: suppliedDedupeKey,
    sourceType: input.sourceType,
    sourceRef,
    eventType,
    evidenceLevel: input.evidenceLevel,
    payload: normalizedPayload,
    correlationId,
  }))}`;
  return { project, root_key: rootKey(input.root), planId, taskId, runId, revision, attempt, sourceType: input.sourceType, sourceRef, eventType, observedAt, evidenceLevel: input.evidenceLevel, payload: normalizedPayload, correlationId, dedupeKey };
}

export function ingestExperienceEvent(store: ExperienceStore, input: ExperienceIngestInput): ExperienceIngestRecord {
  ensureSchema(store);
  const checked = inputChecked(input);
  const existing = store.db.prepare("SELECT * FROM experience_ingest_events WHERE dedupe_key=?").get(checked.dedupeKey) as Record<string, unknown> | undefined;
  if (existing !== undefined) return { ...row(existing), deduplicated: true };
  const id = `ingest_${sha256Hex(checked.dedupeKey).slice(0, 24)}`;
  store.db.prepare("INSERT INTO experience_ingest_events(event_id,project,root_key,plan_id,task_id,run_id,revision,attempt,source_type,source_ref,event_type,observed_at,evidence_level,payload_json,correlation_id,status,dedupe_key,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(dedupe_key) DO NOTHING")
    .run(id, checked.project, checked.root_key, checked.planId, checked.taskId, checked.runId, checked.revision, checked.attempt, checked.sourceType, checked.sourceRef, checked.eventType, checked.observedAt, checked.evidenceLevel, JSON.stringify(checked.payload), checked.correlationId, "UNCONFIRMED", checked.dedupeKey, isoTimestamp());
  const inserted = store.db.prepare("SELECT * FROM experience_ingest_events WHERE dedupe_key=?").get(checked.dedupeKey) as Record<string, unknown> | undefined;
  if (inserted === undefined) throw new Error("experience ingestion insert was not readable");
  return { ...row(inserted), deduplicated: String(inserted.event_id) !== id };
}

export function updateExperienceIngestStatus(store: ExperienceStore, input: { eventId: string; status: ExperienceIngestStatus; reason?: string }): ExperienceIngestRecord {
  ensureSchema(store);
  if (!(EXPERIENCE_INGEST_STATUSES as readonly string[]).includes(input.status)) throw new Error("status is not supported");
  const current = store.db.prepare("SELECT * FROM experience_ingest_events WHERE event_id=?").get(input.eventId) as Record<string, unknown> | undefined;
  if (current === undefined) throw new Error("experience ingest event was not found");
  const currentStatus = String(current.status) as ExperienceIngestStatus;
  if (!(EXPERIENCE_INGEST_STATUSES as readonly string[]).includes(currentStatus)) throw new Error("stored ingestion status is not supported");
  if (!transitionAllowed(currentStatus, input.status)) throw new Error(`cannot transition ingestion from ${currentStatus} to ${input.status}`);
  if (currentStatus === input.status) return row(current);
  if (input.status === "CONFIRMED") throw new Error("only the registered evidence projector can confirm ingestion");
  const reason = statusReason(input.reason, input.status === "REJECTED" || input.status === "SUPERSEDED");
  store.db.prepare("UPDATE experience_ingest_events SET status=?,status_reason=? WHERE event_id=?").run(input.status, reason, input.eventId);
  const updated = store.db.prepare("SELECT * FROM experience_ingest_events WHERE event_id=?").get(input.eventId) as Record<string, unknown>;
  return row(updated);
}

function evidencePayload(record: Record<string, unknown>): Record<string, unknown> {
  const result = record.result !== null && typeof record.result === "object" && !Array.isArray(record.result)
    ? record.result as Record<string, unknown>
    : {};
  const clean = (value: unknown, max = 160): string => typeof value === "string"
    ? Array.from(redactCredentials(value.trim())).slice(0, max).join("")
    : "";
  const payload: Record<string, unknown> = {
    evidence_category: clean(record.category, 80),
    evidence_origin: clean(record.origin, 80),
    source_name: clean(record.source),
    event_status: clean(record.event_type, 100),
  };
  if (record.source_revision != null) payload.source_revision = clean(record.source_revision);
  const textFields: Array<[string, string]> = [
    ["status", "status"], ["task_state", "state"], ["outcome", "verdict"], ["tool_name", "tool_name"],
    ["command_hash", "command_hash"], ["verification_id", "verification_id"],
  ];
  for (const [target, source] of textFields) if (result[source] !== undefined) payload[target] = clean(result[source], target === "command_hash" ? 100 : 160);
  for (const key of ["exit_code", "duration_ms", "changed_file_count", "check_count", "test_count", "passed", "failed", "skipped", "retry", "rework", "terminal", "failure_attempt"] as const) {
    if (result[key] !== undefined) payload[key] = result[key];
  }
  if (record.attempt != null) payload.attempt = Number(record.attempt);
  return payload;
}

const trustedExecutionTypes = new Set(["TOOL_EXECUTION_STARTED", "TOOL_EXECUTION_COMPLETED", "TOOL_EXECUTION_FAILED", "TOOL_EXECUTION_CANCELLED"]);
const trustedVerificationTypes = new Set(["TASK_VERIFIED", "TEST_RUN_OBSERVED"]);

function registeredEvidence(aiPanic: AiPanicStore, input: ExperienceIngestInput): { record: Record<string, unknown>; runId: string | undefined } {
  if (input.evidenceLevel !== "independently_observed" || !input.sourceRef.startsWith("evidence_")) {
    throw new Error("registered ingestion requires an independently observed evidence-ledger reference");
  }
  const record = readLedgerRecord(aiPanic, { evidence_id: input.sourceRef, project: input.project });
  const eventType = String(record.event_type);
  const registeredExecution = trustedExecutionTypes.has(eventType) && record.category === "OBSERVED" && record.origin === "INTERNAL_TRANSITION";
  const registeredTest = trustedVerificationTypes.has(eventType) && record.category === "TEST_RESULT" && record.origin === "REGISTERED_MECHANISM";
  const registeredFailure = eventType === "TASK_VERIFICATION_FAILED" && record.category === "OBSERVED" && record.origin === "INTERNAL_TRANSITION";
  if (record.status !== "ACTIVE" || (!registeredExecution && !registeredTest && !registeredFailure)) {
    throw new Error("evidence-ledger record is not active registered execution or verification evidence");
  }
  if (record.project !== input.project || record.plan_id !== input.planId || record.task_id !== input.taskId
    || Number(record.revision) !== input.revision || input.eventType !== `ai_panic.${eventType}`
    || input.observedAt !== record.occurred_at || (input.correlationId ?? null) !== (record.correlation_id ?? null)
    || (input.attempt ?? null) !== (record.attempt ?? null)) {
    throw new Error("ingestion identity does not match the referenced evidence-ledger record");
  }
  const plan = aiPanic.db.prepare("SELECT revision,status FROM ai_panic_plans WHERE plan_id=? AND project=?").get(record.plan_id, input.project) as { revision?: unknown; status?: unknown } | undefined;
  const task = aiPanic.db.prepare("SELECT 1 AS present FROM ai_panic_tasks WHERE task_id=? AND plan_id=?").get(record.task_id, record.plan_id);
  if (plan === undefined || Number(plan.revision) !== Number(record.revision) || plan.status === "CANCELLED" || task === undefined) {
    throw new Error("evidence-ledger record is not bound to the current plan revision and task");
  }
  const result = record.result !== null && typeof record.result === "object" && !Array.isArray(record.result)
    ? record.result as Record<string, unknown>
    : {};
  const storedRunId = typeof result.run_id === "string" && result.run_id.trim() !== "" ? result.run_id : undefined;
  let runId = storedRunId;
  if (storedRunId !== undefined && input.runId !== storedRunId) throw new Error("run_id does not match the evidence-ledger result");
  if (storedRunId === undefined && input.runId !== undefined) {
    if (!trustedVerificationTypes.has(eventType) && eventType !== "TASK_VERIFICATION_FAILED") throw new Error("run_id cannot be supplied for an event that does not contain one");
    const rows = aiPanic.db.prepare(`SELECT result_json FROM ai_panic_evidence
      WHERE project=? AND plan_id=? AND task_id=? AND revision=? AND status='ACTIVE'
        AND event_type IN ('TOOL_EXECUTION_STARTED','TOOL_EXECUTION_COMPLETED','TOOL_EXECUTION_FAILED','TOOL_EXECUTION_CANCELLED')
        AND category='OBSERVED' AND origin='INTERNAL_TRANSITION'`).all(input.project, record.plan_id, record.task_id, record.revision) as Array<{ result_json?: unknown }>;
    const runIds = new Set(rows.flatMap((row) => {
      if (typeof row.result_json !== "string") return [];
      try {
        const parsed = JSON.parse(row.result_json) as Record<string, unknown>;
        return typeof parsed.run_id === "string" && parsed.run_id.trim() !== "" ? [parsed.run_id] : [];
      } catch { return []; }
    }));
    if (runIds.size !== 1 || !runIds.has(input.runId)) throw new Error("verification evidence is not uniquely associated with this execution run");
    runId = input.runId;
  }
  return { record, runId };
}

export function ingestRegisteredExperienceEvent(store: ExperienceStore, aiPanic: AiPanicStore, input: ExperienceIngestInput): ExperienceIngestRecord {
  ensureSchema(store);
  const { record, runId } = registeredEvidence(aiPanic, input);
  const checkedInput: ExperienceIngestInput = {
    ...input,
    runId,
    revision: Number(record.revision),
    sourceType: trustedExecutionTypes.has(String(record.event_type)) ? "tool" : "test",
    sourceRef: String(record.evidence_id),
    eventType: `ai_panic.${String(record.event_type)}`,
    observedAt: String(record.occurred_at),
    evidenceLevel: "independently_observed",
    payload: evidencePayload(record),
    dedupeKey: `ledger:${String(record.evidence_id)}`,
  };
  store.db.exec("BEGIN IMMEDIATE");
  try {
    const inserted = ingestExperienceEvent(store, checkedInput);
    if (inserted.status !== "CONFIRMED") {
      store.db.prepare("UPDATE experience_ingest_events SET status='CONFIRMED',status_reason='registered evidence-ledger projection' WHERE event_id=? AND status='UNCONFIRMED'").run(inserted.event_id);
    }
    const confirmed = store.db.prepare("SELECT * FROM experience_ingest_events WHERE event_id=?").get(inserted.event_id) as Record<string, unknown> | undefined;
    if (confirmed === undefined || confirmed.status !== "CONFIRMED") throw new Error("registered ingestion confirmation did not persist");
    store.db.exec("COMMIT");
    return { ...row(confirmed), deduplicated: inserted.deduplicated === true };
  } catch (error) {
    try { store.db.exec("ROLLBACK"); } catch { /* preserve original */ }
    throw error;
  }
}

export function supersedeExperienceLedgerProjection(store: ExperienceStore, project: string, sourceRef: string, reason: string, includeUnconfirmed = false): ExperienceIngestRecord | null {
  ensureSchema(store);
  const row = store.db.prepare("SELECT event_id,status FROM experience_ingest_events WHERE project=? AND source_ref=? AND event_type LIKE 'ai_panic.%' ORDER BY created_at DESC,event_id DESC LIMIT 1").get(project, sourceRef) as { event_id?: unknown; status?: unknown } | undefined;
  if (row === undefined || (row.status !== "CONFIRMED" && !(includeUnconfirmed && row.status === "UNCONFIRMED"))) return null;
  return updateExperienceIngestStatus(store, { eventId: String(row.event_id), status: "SUPERSEDED", reason });
}

export function listExperienceIngestEvents(store: ExperienceStore, input: { project?: string; root?: string; taskId?: string; status?: ExperienceIngestStatus; limit?: number } = {}): ExperienceIngestRecord[] {
  ensureSchema(store);
  const limit = input.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error("limit must be between 1 and 500");
  const where: string[] = [];
  const args: unknown[] = [];
  if (input.project !== undefined) { where.push("project=?"); args.push(input.project); }
  if (input.root !== undefined) { where.push("root_key=?"); args.push(rootKey(input.root)); }
  if (input.taskId !== undefined) { where.push("task_id=?"); args.push(input.taskId); }
  if (input.status !== undefined) { where.push("status=?"); args.push(input.status); }
  const rows = store.db.prepare(`SELECT * FROM experience_ingest_events${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY observed_at DESC,event_id DESC LIMIT ?`).all(...args, limit) as Array<Record<string, unknown>>;
  return rows.map(row);
}

export function experienceIngestStatus(store: ExperienceStore, project?: string): ExperienceIngestStoreStatus {
  ensureSchema(store);
  const status = readExperienceIngestStatus(store, project);
  if (status === null) throw new Error("experience ingest schema was not initialized");
  return status;
}

/**
 * Read ingestion counters without creating the optional ingestion table. This
 * is used by health checks, which must never turn observation into a write.
 */
export function readExperienceIngestStatus(store: ExperienceStore, project?: string): ExperienceIngestStoreStatus | null {
  const exists = store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='experience_ingest_events'").get();
  if (exists === undefined) return null;
  const where = project === undefined ? "" : " WHERE project=?";
  const args = project === undefined ? [] : [project];
  const total = Number((store.db.prepare(`SELECT COUNT(*) AS n FROM experience_ingest_events${where}`).get(...args) as { n: number }).n);
  const statuses = store.db.prepare(`SELECT status,COUNT(*) AS n FROM experience_ingest_events${where} GROUP BY status`).all(...args) as Array<{ status: string; n: number }>;
  const sources = store.db.prepare(`SELECT source_type,COUNT(*) AS n FROM experience_ingest_events${where} GROUP BY source_type`).all(...args) as Array<{ source_type: string; n: number }>;
  return {
    schema_version: EXPERIENCE_INGEST_SCHEMA_VERSION,
    total,
    by_status: Object.fromEntries(statuses.map((item) => [item.status, Number(item.n)])),
    by_source: Object.fromEntries(sources.map((item) => [item.source_type, Number(item.n)])),
    unconfirmed: Number((store.db.prepare(`SELECT COUNT(*) AS n FROM experience_ingest_events${where}${where ? " AND" : " WHERE"} status='UNCONFIRMED'`).get(...args) as { n: number }).n),
    limitations: ["Ingestion does not synthesize precedents, skills or strategies.", "Caller-reported feedback remains unconfirmed until a registered mechanism supplies evidence.", "Status reasons are provenance annotations and do not independently confirm usefulness."],
  };
}
