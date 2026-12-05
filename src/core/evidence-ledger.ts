/** Append-oriented evidence and acceptance history for AI Panic. */
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";

import { BlackBirdError } from "./store.ts";
import { canonicalJson, isPlainObject, sha256Hex } from "./text.ts";
import { redactCredentials } from "./telemetry.ts";

export const EVIDENCE_LEDGER_SCHEMA_VERSION = 2;
export const EXECUTION_EVENT_SCHEMA_VERSION = 1;
export const EVIDENCE_CATEGORIES = ["CLAIMED", "OBSERVED", "TEST_RESULT", "INDEPENDENT_VERDICT", "SUPERSEDED", "CONTESTED"] as const;
export const EVIDENCE_STATUSES = ["ACTIVE", "SUPERSEDED", "CONTESTED"] as const;
export const EVIDENCE_ORIGINS = ["CALLER_REPORT", "INTERNAL_TRANSITION", "REGISTERED_MECHANISM", "INDEPENDENT_ANALYZER"] as const;
export const EXECUTION_EVENT_TYPES = [
  "PLAN_CREATED", "TASK_READY", "TASK_CLAIMED", "TASK_STARTED", "TASK_PROGRESS", "TASK_BLOCKED", "TASK_FAILED",
  "TASK_RETRY_SCHEDULED", "TASK_COMPLETED", "TEST_RUN_REPORTED", "TEST_RUN_OBSERVED", "RESULT_SUBMITTED",
  "VERDICT_RECORDED", "REVISION_INVALIDATED", "PLAN_FINALIZED", "RESOURCE_CONFLICT",
  "TOOL_EXECUTION_STARTED", "TOOL_EXECUTION_COMPLETED", "TOOL_EXECUTION_FAILED", "TOOL_EXECUTION_CANCELLED",
  "LEASE_CREATED", "LEASE_RELEASED",
  "AGENT_DISPATCH_REQUESTED", "AGENT_DISPATCH_BLOCKED", "AGENT_ACCEPTED", "AGENT_EXECUTION_STARTED",
  "AGENT_DISPATCH_FAILED", "AGENT_RESULT_RECEIVED", "TASK_VERIFIED", "TASK_VERIFICATION_FAILED",
  "TASK_INTEGRATED", "TASK_INTEGRATION_FAILED", "CODEBASE_PREFLIGHT_COMPLETED",
  "AGENT_CANCELLATION_REQUESTED", "AGENT_CANCELLATION_CONFIRMED", "AGENT_RECONCILIATION_OBSERVED", "AGENT_RECONCILIATION_UNKNOWN",
] as const;
export const EVIDENCE_MAX_ROWS_PER_PROJECT = 8_192;
export const EVIDENCE_HISTORY_MAX_ROWS_PER_PROJECT = 16_384;
export type EvidenceCategory = (typeof EVIDENCE_CATEGORIES)[number];
export type EvidenceStatus = (typeof EVIDENCE_STATUSES)[number];
export type EvidenceOrigin = (typeof EVIDENCE_ORIGINS)[number];
export type ExecutionEventType = (typeof EXECUTION_EVENT_TYPES)[number];

export interface EvidenceAppendInput {
  project: string;
  plan_id?: string;
  task_id?: string;
  revision: number;
  event_type: string;
  category: EvidenceCategory;
  source: string;
  source_revision?: string;
  criteria?: string[];
  checks?: string[];
  files?: string[];
  symbols?: string[];
  command?: string;
  result?: Record<string, unknown>;
  status?: EvidenceStatus;
  previous_id?: string;
  dedupe_key?: string;
  idempotency_key?: string;
  event_schema_version?: number;
  origin?: EvidenceOrigin;
  actor_id?: string;
  attempt?: number;
  correlation_id?: string;
}

export interface ExecutionEventInput extends Omit<EvidenceAppendInput, "event_type" | "category" | "origin"> {
  event_type: ExecutionEventType;
  category: EvidenceCategory;
  origin: EvidenceOrigin;
}

function invalid(message: string, details: Record<string, unknown> = {}): never {
  throw new BlackBirdError("AI_PANIC_ARGUMENT_INVALID", message, details);
}

function text(value: unknown, field: string, required = false, max = 4000): string | null {
  if (value === undefined || value === null) {
    if (required) invalid(`${field} is required`, { field });
    return null;
  }
  if (typeof value !== "string" || value.trim() === "") invalid(`${field} must be a non-empty string`, { field });
  const valueText = redactCredentials(value.trim());
  if (valueText.length > max) invalid(`${field} exceeds ${max} characters`, { field, max });
  return valueText;
}

function list(value: unknown, field: string, max = 32): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > max) invalid(`${field} must be an array of at most ${max} strings`, { field, max });
  return [...new Set(value.map((item, index) => text(item, `${field}[${index}]`, true, 1000) as string))];
}

function parse<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string") return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

function json(value: unknown): string {
  try { return canonicalJson(value); } catch { invalid("evidence must contain JSON-serializable data"); }
}

function nowIso(): string { return new Date().toISOString(); }

function defaultOrigin(category: EvidenceCategory): EvidenceOrigin {
  if (category === "OBSERVED" || category === "SUPERSEDED" || category === "CONTESTED") return "INTERNAL_TRANSITION";
  if (category === "TEST_RESULT") return "REGISTERED_MECHANISM";
  if (category === "INDEPENDENT_VERDICT") return "INDEPENDENT_ANALYZER";
  return "CALLER_REPORT";
}

function safeExecutionResult(
  value: Record<string, unknown> | undefined,
  context: Pick<ExecutionEventInput, "event_type" | "category" | "origin" | "source"> & { trusted: boolean },
): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) invalid("execution event result must be a JSON object", { field: "result" });
  const allowExecutionRootKey = context.trusted === true
    && context.event_type === "TASK_VERIFIED"
    && context.category === "TEST_RESULT"
    && context.origin === "REGISTERED_MECHANISM"
    && context.source === "ai_panic.verify_task.adapter";
  const allowed = new Set([
    "status", "summary", "reason", "result_hash", "output_hash", "check_count", "changed_file_count", "blocker_count",
    "test_count", "passed", "failed", "skipped", "exit_code", "duration_ms", "lease_until", "retry", "rework",
    "previous_status", "next_status", "plan_revision", "supersedes_plan_id", "verdict", "analyzer_id", "analyzer_version",
    "result_id", "result_version", "resource_key", "conflicting_task_id", "file_scope_count", "dependency_count",
    "tool_name", "command_hash", "exit_code", "cancel_reason", "lease_id", "lease_state", "retry_reason", "run_id",
    "dispatch_id", "brief_hash", "executor_id", "state", "verification_id", "integration_id", "independent_receipt",
    "execution_root_key",
    "host", "session_id", "correlation_id", "execution_state", "execution_outcome", "result_ref", "result_available",
    "completeness", "timed_out", "changed_file_count", "verification_command", "environment_id", "artifact_ref", "out_of_scope_count",
    "observed_at", "started_at", "completed_at",
    "preflight_id", "preflight_status", "preflight_freshness", "confirmed_count", "candidate_count", "verification_candidate_count", "target_count",
    "planned_check_count", "planned_test_count",
    "impact_candidate_count", "impact_match_count",
    "cancel_request_id", "cancellation_id", "requested", "confirmed", "reconciliation_state", "messages_available", "diff_available", "session_not_found", "dispatch_revision",
  ]);
  const result: Record<string, unknown> = {};
  const omitted: string[] = [];
  for (const [key, item] of Object.entries(value)) {
    if (!allowed.has(key)) { omitted.push(key); continue; }
    if (key === "execution_root_key") {
      if (!allowExecutionRootKey || typeof item !== "string" || !/^[a-f0-9]{32}$/u.test(item)) { omitted.push(key); continue; }
      result[key] = item;
      continue;
    }
    if (typeof item === "string") {
      const clean = redactCredentials(item.trim());
      if (clean.length > 300) invalid(`result.${key} exceeds 300 characters`, { field: `result.${key}` });
      result[key] = clean;
    } else if (typeof item === "number") {
      if (!Number.isFinite(item)) invalid(`result.${key} must be finite`, { field: `result.${key}` });
      result[key] = item;
    } else if (typeof item === "boolean" || item === null) result[key] = item;
    else invalid(`result.${key} must be a scalar execution metric`, { field: `result.${key}` });
  }
  if (omitted.length > 0) result.omitted_fields = omitted.sort();
  return result;
}

function rowToEvidence(row: Record<string, unknown>): Record<string, unknown> {
  return {
    evidence_id: String(row.evidence_id), event_id: String(row.evidence_id), project: String(row.project), plan_id: row.plan_id === null ? null : String(row.plan_id), task_id: row.task_id === null ? null : String(row.task_id),
    revision: Number(row.revision), event_type: String(row.event_type), category: String(row.category), source: String(row.source), source_revision: row.source_revision === null ? null : String(row.source_revision),
    occurred_at: String(row.occurred_at), criteria: parse<string[]>(row.criteria_json, []), checks: parse<string[]>(row.checks_json, []), files: parse<string[]>(row.files_json, []), symbols: parse<string[]>(row.symbols_json, []),
    command: row.command === null ? null : String(row.command), result: row.result_json === null ? null : parse<Record<string, unknown>>(row.result_json, {}), status: String(row.status), previous_id: row.previous_id === null ? null : String(row.previous_id), invalidation_reason: row.invalidation_reason === null ? null : String(row.invalidation_reason),
    evidence_hash: String(row.evidence_hash), dedupe_key: String(row.dedupe_key), schema_version: Number(row.event_schema_version ?? EXECUTION_EVENT_SCHEMA_VERSION), event_schema_version: Number(row.event_schema_version ?? EXECUTION_EVENT_SCHEMA_VERSION),
    origin: String(row.origin ?? defaultOrigin(String(row.category) as EvidenceCategory)), actor_id: row.actor_id === null || row.actor_id === undefined ? null : String(row.actor_id), attempt: row.attempt === null || row.attempt === undefined ? null : Number(row.attempt), correlation_id: row.correlation_id === null || row.correlation_id === undefined ? null : String(row.correlation_id),
    provenance: { source: String(row.source), source_revision: row.source_revision === null ? null : String(row.source_revision), origin: String(row.origin ?? defaultOrigin(String(row.category) as EvidenceCategory)), category: String(row.category), timestamp_source: "BBDB_RECEIPT_TIME" },
  };
}

export function ensureEvidenceSchema(db: DatabaseSyncType): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ai_panic_evidence (
      evidence_id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      plan_id TEXT,
      task_id TEXT,
      revision INTEGER NOT NULL,
      event_schema_version INTEGER NOT NULL DEFAULT 1,
      event_type TEXT NOT NULL,
      category TEXT NOT NULL,
      source TEXT NOT NULL,
      source_revision TEXT,
      occurred_at TEXT NOT NULL,
      criteria_json TEXT NOT NULL,
      checks_json TEXT NOT NULL,
      files_json TEXT NOT NULL,
      symbols_json TEXT NOT NULL,
      command TEXT,
      result_json TEXT,
      status TEXT NOT NULL,
      previous_id TEXT,
      invalidation_reason TEXT,
      evidence_hash TEXT NOT NULL,
      dedupe_key TEXT NOT NULL UNIQUE,
      origin TEXT NOT NULL DEFAULT 'CALLER_REPORT',
      actor_id TEXT,
      attempt INTEGER,
      correlation_id TEXT
    );
    CREATE INDEX IF NOT EXISTS ai_panic_evidence_project ON ai_panic_evidence(project, occurred_at);
    CREATE INDEX IF NOT EXISTS ai_panic_evidence_plan ON ai_panic_evidence(plan_id, revision);
    CREATE TABLE IF NOT EXISTS ai_panic_evidence_history (
      history_id TEXT PRIMARY KEY,
      evidence_id TEXT NOT NULL REFERENCES ai_panic_evidence(evidence_id) ON DELETE CASCADE,
      status TEXT NOT NULL,
      reason TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ai_panic_evidence_history_lookup ON ai_panic_evidence_history(evidence_id, recorded_at);
  `);
  const columns = new Set((db.prepare("PRAGMA table_info(ai_panic_evidence)").all() as Array<{ name?: unknown }>).map((row) => String(row.name)));
  const migrations: Array<[string, string]> = [
    ["event_schema_version", "ALTER TABLE ai_panic_evidence ADD COLUMN event_schema_version INTEGER NOT NULL DEFAULT 1"],
    ["origin", "ALTER TABLE ai_panic_evidence ADD COLUMN origin TEXT NOT NULL DEFAULT 'CALLER_REPORT'"],
    ["actor_id", "ALTER TABLE ai_panic_evidence ADD COLUMN actor_id TEXT"],
    ["attempt", "ALTER TABLE ai_panic_evidence ADD COLUMN attempt INTEGER"],
    ["correlation_id", "ALTER TABLE ai_panic_evidence ADD COLUMN correlation_id TEXT"],
  ];
  for (const [name, sql] of migrations) if (!columns.has(name)) db.exec(sql);
  db.exec("CREATE INDEX IF NOT EXISTS ai_panic_evidence_execution ON ai_panic_evidence(project, plan_id, task_id, event_type, occurred_at); CREATE INDEX IF NOT EXISTS ai_panic_evidence_correlation ON ai_panic_evidence(project, correlation_id, occurred_at);");
}

function evidenceId(input: EvidenceAppendInput, dedupeKey: string): string {
  return `evidence_${sha256Hex(json({ project: input.project, plan_id: input.plan_id ?? null, task_id: input.task_id ?? null, revision: input.revision, event_type: input.event_type, category: input.category, dedupe_key: dedupeKey })).slice(0, 24)}`;
}

export function appendEvidence(db: DatabaseSyncType, input: EvidenceAppendInput): Record<string, unknown> {
  const project = text(input.project, "project", true, 200) as string;
  const eventType = text(input.event_type, "event_type", true, 200) as string;
  const source = text(input.source, "source", true, 200) as string;
  if (!Number.isInteger(input.revision) || input.revision < 1) invalid("revision must be a positive integer", { field: "revision" });
  const eventSchemaVersion = input.event_schema_version ?? EXECUTION_EVENT_SCHEMA_VERSION;
  if (!Number.isInteger(eventSchemaVersion) || eventSchemaVersion < 1 || eventSchemaVersion > EXECUTION_EVENT_SCHEMA_VERSION) invalid(`event_schema_version must be ${EXECUTION_EVENT_SCHEMA_VERSION}`, { field: "event_schema_version" });
  if (!(EVIDENCE_CATEGORIES as readonly string[]).includes(input.category)) invalid(`category must be ${EVIDENCE_CATEGORIES.join(", ")}`, { field: "category" });
  if (input.status !== undefined && !(EVIDENCE_STATUSES as readonly string[]).includes(input.status)) invalid(`status must be ${EVIDENCE_STATUSES.join(", ")}`, { field: "status" });
  const origin = input.origin ?? defaultOrigin(input.category);
  if (!(EVIDENCE_ORIGINS as readonly string[]).includes(origin)) invalid(`origin must be ${EVIDENCE_ORIGINS.join(", ")}`, { field: "origin" });
  const actorId = text(input.actor_id, "actor_id", false, 160);
  const correlationId = text(input.correlation_id, "correlation_id", false, 300);
  if (input.attempt !== undefined && (!Number.isInteger(input.attempt) || input.attempt < 0 || input.attempt > 1_000_000)) invalid("attempt must be an integer from 0 through 1000000", { field: "attempt" });
  if (input.category === "INDEPENDENT_VERDICT" && (input.plan_id === undefined || input.source.trim() === "")) invalid("an independent verdict requires a plan_id and an explicit source", { category: input.category });
  const previousId = text(input.previous_id, "previous_id", false, 160);
  if (previousId !== null) {
    const previous = db.prepare("SELECT project FROM ai_panic_evidence WHERE evidence_id=?").get(previousId) as { project?: unknown } | undefined;
    if (previous === undefined || String(previous.project) !== project) invalid("previous_id must reference an evidence record in the same project", { field: "previous_id", previous_id: previousId, project });
  }
  const criteria = list(input.criteria, "criteria");
  const checks = list(input.checks, "checks");
  const files = list(input.files, "files");
  const symbols = list(input.symbols, "symbols");
  const command = text(input.command, "command", false, 2000);
  let resultJson: string | null = null;
  if (input.result !== undefined) {
    if (!isPlainObject(input.result)) invalid("result must be a JSON object", { field: "result" });
    const redacted = redactCredentials(json(input.result));
    if (Buffer.byteLength(redacted, "utf8") > 30_000) invalid("result exceeds 30000 bytes", { field: "result" });
    resultJson = redacted;
  }
  const dedupeKey = text(input.dedupe_key ?? input.idempotency_key, "dedupe_key", false, 300) ?? sha256Hex(json({ project, plan_id: input.plan_id ?? null, task_id: input.task_id ?? null, revision: input.revision, event_schema_version: eventSchemaVersion, event_type: eventType, category: input.category, source, source_revision: input.source_revision ?? null, criteria, checks, files, symbols, command, result: resultJson, previous_id: previousId, origin, actor_id: actorId, attempt: input.attempt ?? null, correlation_id: correlationId }));
  const existing = db.prepare("SELECT * FROM ai_panic_evidence WHERE dedupe_key=?").get(dedupeKey) as Record<string, unknown> | undefined;
  if (existing !== undefined) return { ...rowToEvidence(existing), deduplicated: true };
  const rowCount = Number((db.prepare("SELECT COUNT(*) AS n FROM ai_panic_evidence WHERE project=?").get(project) as { n: number }).n);
  if (rowCount >= EVIDENCE_MAX_ROWS_PER_PROJECT) invalid("evidence retention limit reached for this project", { project, limit: EVIDENCE_MAX_ROWS_PER_PROJECT });
  const id = evidenceId(input, dedupeKey);
  const occurredAt = nowIso();
  const evidenceHash = sha256Hex(json({ id, project, plan_id: input.plan_id ?? null, task_id: input.task_id ?? null, revision: input.revision, event_schema_version: eventSchemaVersion, event_type: eventType, category: input.category, source, source_revision: input.source_revision ?? null, criteria, checks, files, symbols, command, result: resultJson, previous_id: previousId, origin, actor_id: actorId, attempt: input.attempt ?? null, correlation_id: correlationId }));
  db.prepare("INSERT INTO ai_panic_evidence(evidence_id,project,plan_id,task_id,revision,event_schema_version,event_type,category,source,source_revision,occurred_at,criteria_json,checks_json,files_json,symbols_json,command,result_json,status,previous_id,invalidation_reason,evidence_hash,dedupe_key,origin,actor_id,attempt,correlation_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(dedupe_key) DO NOTHING").run(id, project, input.plan_id ?? null, input.task_id ?? null, input.revision, eventSchemaVersion, eventType, input.category, source, input.source_revision ?? null, occurredAt, JSON.stringify(criteria), JSON.stringify(checks), JSON.stringify(files), JSON.stringify(symbols), command, resultJson, input.status ?? "ACTIVE", previousId, null, evidenceHash, dedupeKey, origin, actorId, input.attempt ?? null, correlationId);
  const row = db.prepare("SELECT * FROM ai_panic_evidence WHERE dedupe_key=?").get(dedupeKey) as Record<string, unknown> | undefined;
  if (row === undefined) invalid("evidence insert did not produce a readable row", { dedupe_key: dedupeKey });
  return { ...rowToEvidence(row), deduplicated: String(row.evidence_id) !== id };
}

function isExecutionEventType(value: string): value is ExecutionEventType {
  return (EXECUTION_EVENT_TYPES as readonly string[]).includes(value);
}

function assertExecutionEventShape(input: ExecutionEventInput, trusted: boolean): void {
  if (!isExecutionEventType(input.event_type)) invalid(`event_type must be one of ${EXECUTION_EVENT_TYPES.join(", ")}`, { field: "event_type" });
  // A lease expiry is an internal observation of TASK_FAILED, while an agent
  // reporting a failure is a caller claim. Keep both paths explicit rather
  // than weakening the provenance boundary for every failure event.
  const allowed: Record<ExecutionEventType, ReadonlyArray<readonly [EvidenceCategory, EvidenceOrigin]>> = {
    PLAN_CREATED: [["OBSERVED", "INTERNAL_TRANSITION"]], TASK_READY: [["OBSERVED", "INTERNAL_TRANSITION"]], TASK_CLAIMED: [["OBSERVED", "INTERNAL_TRANSITION"]],
    TASK_STARTED: [["CLAIMED", "CALLER_REPORT"]], TASK_PROGRESS: [["CLAIMED", "CALLER_REPORT"]], TASK_BLOCKED: [["CLAIMED", "CALLER_REPORT"]],
    TASK_FAILED: [["CLAIMED", "CALLER_REPORT"], ["OBSERVED", "INTERNAL_TRANSITION"]], TASK_RETRY_SCHEDULED: [["OBSERVED", "INTERNAL_TRANSITION"]], TASK_COMPLETED: [["OBSERVED", "INTERNAL_TRANSITION"]],
    TEST_RUN_REPORTED: [["CLAIMED", "CALLER_REPORT"]], TEST_RUN_OBSERVED: [["TEST_RESULT", "REGISTERED_MECHANISM"]], RESULT_SUBMITTED: [["CLAIMED", "CALLER_REPORT"]],
    VERDICT_RECORDED: [["INDEPENDENT_VERDICT", "INDEPENDENT_ANALYZER"], ["CLAIMED", "CALLER_REPORT"]], REVISION_INVALIDATED: [["OBSERVED", "INTERNAL_TRANSITION"]],
    PLAN_FINALIZED: [["OBSERVED", "INTERNAL_TRANSITION"]], RESOURCE_CONFLICT: [["OBSERVED", "INTERNAL_TRANSITION"]],
    TOOL_EXECUTION_STARTED: [["OBSERVED", "INTERNAL_TRANSITION"]], TOOL_EXECUTION_COMPLETED: [["OBSERVED", "INTERNAL_TRANSITION"]],
    TOOL_EXECUTION_FAILED: [["OBSERVED", "INTERNAL_TRANSITION"]], TOOL_EXECUTION_CANCELLED: [["OBSERVED", "INTERNAL_TRANSITION"]],
    LEASE_CREATED: [["OBSERVED", "INTERNAL_TRANSITION"]], LEASE_RELEASED: [["OBSERVED", "INTERNAL_TRANSITION"]],
    AGENT_DISPATCH_REQUESTED: [["OBSERVED", "INTERNAL_TRANSITION"]], AGENT_DISPATCH_BLOCKED: [["OBSERVED", "INTERNAL_TRANSITION"]], AGENT_DISPATCH_FAILED: [["OBSERVED", "INTERNAL_TRANSITION"]],
    AGENT_ACCEPTED: [["OBSERVED", "REGISTERED_MECHANISM"]], AGENT_EXECUTION_STARTED: [["OBSERVED", "REGISTERED_MECHANISM"]],
    AGENT_RESULT_RECEIVED: [["OBSERVED", "REGISTERED_MECHANISM"]], TASK_VERIFIED: [["TEST_RESULT", "REGISTERED_MECHANISM"]], TASK_VERIFICATION_FAILED: [["OBSERVED", "INTERNAL_TRANSITION"]],
    TASK_INTEGRATED: [["OBSERVED", "REGISTERED_MECHANISM"]], TASK_INTEGRATION_FAILED: [["OBSERVED", "INTERNAL_TRANSITION"]],
    CODEBASE_PREFLIGHT_COMPLETED: [["OBSERVED", "INTERNAL_TRANSITION"]],
    AGENT_CANCELLATION_REQUESTED: [["OBSERVED", "INTERNAL_TRANSITION"], ["OBSERVED", "REGISTERED_MECHANISM"]],
    AGENT_CANCELLATION_CONFIRMED: [["OBSERVED", "INTERNAL_TRANSITION"], ["OBSERVED", "REGISTERED_MECHANISM"]],
    AGENT_RECONCILIATION_OBSERVED: [["OBSERVED", "REGISTERED_MECHANISM"]],
    AGENT_RECONCILIATION_UNKNOWN: [["OBSERVED", "REGISTERED_MECHANISM"]],
  };
  if (!allowed[input.event_type].some(([category, origin]) => input.category === category && input.origin === origin)) {
    const expected = allowed[input.event_type].map(([category, origin]) => `${category}:${origin}`).join(" or ");
    invalid(`${input.event_type} requires category/origin ${expected}`, { event_type: input.event_type, category: input.category, origin: input.origin });
  }
  if (input.event_type === "TEST_RUN_OBSERVED" && !trusted) invalid("TEST_RUN_OBSERVED requires a registered internal mechanism", { event_type: input.event_type });
  if (!trusted && (input.category !== "CLAIMED" || input.origin !== "CALLER_REPORT")) invalid("caller-provided execution events must remain CLAIMED with CALLER_REPORT origin", { event_type: input.event_type });
}

function previousExecutionEvent(db: DatabaseSyncType, project: string, correlationId: string | null): string | undefined {
  if (correlationId === null) return undefined;
  const row = db.prepare("SELECT evidence_id FROM ai_panic_evidence WHERE project=? AND correlation_id=? AND event_schema_version=? ORDER BY occurred_at DESC,evidence_id DESC LIMIT 1").get(project, correlationId, EXECUTION_EVENT_SCHEMA_VERSION) as { evidence_id?: unknown } | undefined;
  return row?.evidence_id === undefined ? undefined : String(row.evidence_id);
}

export function appendExecutionEvent(db: DatabaseSyncType, input: ExecutionEventInput, trusted = false): Record<string, unknown> {
  const origin = input.origin;
  const event: ExecutionEventInput = { ...input, origin, result: safeExecutionResult(input.result, { event_type: input.event_type, category: input.category, origin, source: input.source, trusted }), previous_id: input.previous_id ?? previousExecutionEvent(db, input.project, input.correlation_id ?? null), event_schema_version: EXECUTION_EVENT_SCHEMA_VERSION };
  assertExecutionEventShape(event, trusted);
  return appendEvidence(db, event);
}

export function listExecutionEvents(db: DatabaseSyncType, input: { project: string; plan_id?: string; task_id?: string; event_type?: ExecutionEventType; limit?: number }): Record<string, unknown> {
  const project = text(input.project, "project", true, 200) as string;
  const limit = input.limit ?? 200;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) invalid("limit must be an integer from 1 through 500", { field: "limit" });
  if (input.event_type !== undefined && !isExecutionEventType(input.event_type)) invalid(`event_type must be one of ${EXECUTION_EVENT_TYPES.join(", ")}`, { field: "event_type" });
  const conditions = ["project=?", "event_schema_version=?", "event_type IN (" + EXECUTION_EVENT_TYPES.map(() => "?").join(",") + ")"];
  const values: unknown[] = [project, EXECUTION_EVENT_SCHEMA_VERSION, ...EXECUTION_EVENT_TYPES];
  if (input.plan_id !== undefined) { conditions.push("plan_id=?"); values.push(text(input.plan_id, "plan_id", false, 120)); }
  if (input.task_id !== undefined) { conditions.push("task_id=?"); values.push(text(input.task_id, "task_id", false, 160)); }
  if (input.event_type !== undefined) { conditions.push("event_type=?"); values.push(input.event_type); }
  const rows = db.prepare(`SELECT * FROM ai_panic_evidence WHERE ${conditions.join(" AND ")} ORDER BY occurred_at,evidence_id LIMIT ?`).all(...values, limit) as Array<Record<string, unknown>>;
  return { schema_version: EVIDENCE_LEDGER_SCHEMA_VERSION, event_schema_version: EXECUTION_EVENT_SCHEMA_VERSION, project, results: rows.map(rowToEvidence), limits: { requested: limit, returned: rows.length, maximum: 500 }, provenance: "BBDB_RECEIPT_TIME" };
}

function history(db: DatabaseSyncType, evidenceIdValue: string): Array<Record<string, unknown>> {
  return (db.prepare("SELECT history_id,evidence_id,status,reason,recorded_at FROM ai_panic_evidence_history WHERE evidence_id=? ORDER BY recorded_at,history_id").all(evidenceIdValue) as Array<Record<string, unknown>>).map((row) => ({ history_id: String(row.history_id), evidence_id: String(row.evidence_id), status: String(row.status), reason: String(row.reason), recorded_at: String(row.recorded_at) }));
}

export function getEvidence(db: DatabaseSyncType, input: { project: string; evidence_id: string }): Record<string, unknown> {
  const row = db.prepare("SELECT * FROM ai_panic_evidence WHERE evidence_id=? AND project=?").get(input.evidence_id, input.project) as Record<string, unknown> | undefined;
  if (row === undefined) throw new BlackBirdError("AI_PANIC_ARGUMENT_INVALID", "evidence record was not found", { evidence_id: input.evidence_id, project: input.project });
  return { ...rowToEvidence(row), history: history(db, input.evidence_id) };
}

export function listEvidence(db: DatabaseSyncType, input: { project?: string; plan_id?: string; task_id?: string; status?: EvidenceStatus; limit?: number }): Record<string, unknown> {
  const limit = input.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) invalid("limit must be an integer from 1 through 200", { field: "limit" });
  if (input.status !== undefined && !(EVIDENCE_STATUSES as readonly string[]).includes(input.status)) invalid(`status must be ${EVIDENCE_STATUSES.join(", ")}`, { field: "status" });
  const conditions: string[] = [];
  const values: unknown[] = [];
  if (input.project !== undefined) { conditions.push("project=?"); values.push(input.project); }
  if (input.plan_id !== undefined) { conditions.push("plan_id=?"); values.push(input.plan_id); }
  if (input.task_id !== undefined) { conditions.push("task_id=?"); values.push(input.task_id); }
  if (input.status !== undefined) { conditions.push("status=?"); values.push(input.status); }
  const where = conditions.length === 0 ? "" : ` WHERE ${conditions.join(" AND ")}`;
  const rows = db.prepare(`SELECT * FROM ai_panic_evidence${where} ORDER BY occurred_at DESC,evidence_id DESC LIMIT ?`).all(...values, limit) as Array<Record<string, unknown>>;
  return { schema_version: EVIDENCE_LEDGER_SCHEMA_VERSION, results: rows.map(rowToEvidence), limits: { requested: limit, returned: rows.length, maximum: 200 }, project: input.project ?? null };
}

export function verifyEvidenceStatus(db: DatabaseSyncType, input: { project: string; evidence_id: string; current_revision?: number }): Record<string, unknown> {
  if (input.current_revision !== undefined && (!Number.isInteger(input.current_revision) || input.current_revision < 1)) invalid("current_revision must be a positive integer", { field: "current_revision" });
  const result = getEvidence(db, input);
  const currentRevision = input.current_revision;
  const stale = currentRevision !== undefined && Number(result.revision) < currentRevision;
  return { evidence_id: result.evidence_id, category: result.category, stored_status: result.status, valid: result.status === "ACTIVE" && !stale, reason: result.status !== "ACTIVE" ? `evidence status is ${result.status}` : stale ? "evidence belongs to an older plan revision" : "evidence is current for the supplied revision", revision: result.revision, current_revision: currentRevision ?? null, history: result.history };
}

export function invalidateEvidence(db: DatabaseSyncType, input: { project: string; evidence_id: string; reason: string; revision?: number }): Record<string, unknown> {
  if (input.revision !== undefined && (!Number.isInteger(input.revision) || input.revision < 1)) invalid("revision must be a positive integer", { field: "revision" });
  const current = getEvidence(db, input);
  const reason = text(input.reason, "reason", true, 2000) as string;
  if (current.status === "SUPERSEDED" || current.status === "CONTESTED") return { ...current, invalidated: false, idempotent: true };
  const historyCount = Number((db.prepare("SELECT COUNT(*) AS n FROM ai_panic_evidence_history WHERE evidence_id IN (SELECT evidence_id FROM ai_panic_evidence WHERE project=?)").get(input.project) as { n: number }).n);
  if (historyCount >= EVIDENCE_HISTORY_MAX_ROWS_PER_PROJECT) invalid("evidence history retention limit reached for this project", { project: input.project, limit: EVIDENCE_HISTORY_MAX_ROWS_PER_PROJECT });
  const at = nowIso();
  const update = db.prepare("UPDATE ai_panic_evidence SET status='SUPERSEDED',category='SUPERSEDED',invalidation_reason=? WHERE evidence_id=? AND project=? AND status='ACTIVE'").run(reason, input.evidence_id, input.project);
  if (Number(update.changes ?? 0) === 0) return { ...getEvidence(db, input), invalidated: false, idempotent: true };
  db.prepare("INSERT INTO ai_panic_evidence_history(history_id,evidence_id,status,reason,recorded_at) VALUES(?,?,?,?,?) ON CONFLICT(history_id) DO NOTHING").run(`evidence_history_${sha256Hex(json({ evidence_id: input.evidence_id, reason, revision: input.revision ?? null })).slice(0, 24)}`, input.evidence_id, "SUPERSEDED", reason, at);
  return { ...getEvidence(db, input), invalidated: true, invalidated_at: at, invalidated_revision: input.revision ?? null };
}

export function invalidatePlanEvidence(db: DatabaseSyncType, input: { project: string; plan_id: string; revision: number; reason: string }): Record<string, unknown> {
  const rows = db.prepare("SELECT evidence_id FROM ai_panic_evidence WHERE project=? AND plan_id=? AND status='ACTIVE' AND category='INDEPENDENT_VERDICT' AND revision<?").all(input.project, input.plan_id, input.revision) as Array<{ evidence_id: string }>;
  const invalidated: string[] = [];
  for (const row of rows) {
    const result = invalidateEvidence(db, { project: input.project, evidence_id: String(row.evidence_id), reason: input.reason, revision: input.revision });
    if (result.invalidated === true) invalidated.push(String(row.evidence_id));
  }
  return { invalidated, count: invalidated.length };
}

export function evidenceStats(db: DatabaseSyncType, project?: string): Record<string, unknown> {
  const where = project === undefined ? "" : " WHERE project=?";
  const args = project === undefined ? [] : [project];
  const total = Number((db.prepare(`SELECT COUNT(*) AS n FROM ai_panic_evidence${where}`).get(...args) as { n: number }).n);
  const categories = db.prepare(`SELECT category,COUNT(*) AS n FROM ai_panic_evidence${where} GROUP BY category`).all(...args) as Array<{ category: string; n: number }>;
  const statuses = db.prepare(`SELECT status,COUNT(*) AS n FROM ai_panic_evidence${where} GROUP BY status`).all(...args) as Array<{ status: string; n: number }>;
  const executionWhere = project === undefined ? "event_schema_version=?" : "project=? AND event_schema_version=?";
  const executionArgs = project === undefined ? [EXECUTION_EVENT_SCHEMA_VERSION] : [project, EXECUTION_EVENT_SCHEMA_VERSION];
  const executionEvents = Number((db.prepare(`SELECT COUNT(*) AS n FROM ai_panic_evidence WHERE ${executionWhere} AND event_type IN (${EXECUTION_EVENT_TYPES.map(() => "?").join(",")})`).get(...executionArgs, ...EXECUTION_EVENT_TYPES) as { n: number }).n);
  const origins = db.prepare(`SELECT origin,COUNT(*) AS n FROM ai_panic_evidence WHERE ${executionWhere} AND event_type IN (${EXECUTION_EVENT_TYPES.map(() => "?").join(",")}) GROUP BY origin`).all(...executionArgs, ...EXECUTION_EVENT_TYPES) as Array<{ origin: string; n: number }>;
  const eventTypeRows = db.prepare(`SELECT event_type,COUNT(*) AS n FROM ai_panic_evidence WHERE ${executionWhere} AND event_type IN (${EXECUTION_EVENT_TYPES.map(() => "?").join(",")}) GROUP BY event_type`).all(...executionArgs, ...EXECUTION_EVENT_TYPES) as Array<{ event_type: string; n: number }>;
  const eventTypes = EXECUTION_EVENT_TYPES.reduce<Record<string, number>>((acc, type) => { acc[type] = 0; return acc; }, {});
  for (const row of eventTypeRows) eventTypes[row.event_type] = Number(row.n);
  return { schema_version: EVIDENCE_LEDGER_SCHEMA_VERSION, event_schema_version: EXECUTION_EVENT_SCHEMA_VERSION, project: project ?? null, evidence: total, categories: Object.fromEntries(categories.map((row) => [row.category, Number(row.n)])), statuses: Object.fromEntries(statuses.map((row) => [row.status, Number(row.n)])), history_rows: Number((db.prepare(`SELECT COUNT(*) AS n FROM ai_panic_evidence_history WHERE evidence_id IN (SELECT evidence_id FROM ai_panic_evidence${where})`).get(...args) as { n: number }).n), execution_events: executionEvents, execution_origins: Object.fromEntries(origins.map((row) => [row.origin, Number(row.n)])), event_types: eventTypes, row_limits: { evidence_per_project: EVIDENCE_MAX_ROWS_PER_PROJECT, history_per_project: EVIDENCE_HISTORY_MAX_ROWS_PER_PROJECT }, limitations: ["The ledger records supplied or observed events; it does not execute commands or promote CLAIMED evidence automatically.", "External test execution is CLAIMED unless a registered internal mechanism records TEST_RUN_OBSERVED."] };
}
