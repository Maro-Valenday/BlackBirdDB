/**
 * Process-local MCP observability.
 *
 * This is deliberately separate from the memory database. It records bounded,
 * scalar event facts in a second SQLite file only when explicitly enabled.
 * Arguments, record ids, query text, bodies, error messages and project names
 * never cross the event-store boundary.
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { estimateTokens } from "./tokenizer.ts";
import { guardDiagnosticPath, setDiagnosticReadOnly } from "./diagnostic-isolation.ts";

export const OBSERVABILITY_SCHEMA_VERSION = 2;
export const OBSERVABILITY_ENABLED_ENV = "BBDB_OBSERVABILITY_ENABLED";
export const OBSERVABILITY_PATH_ENV = "BBDB_OBSERVABILITY_PATH";
export const OBSERVABILITY_MAX_EVENTS_ENV = "BBDB_OBSERVABILITY_MAX_EVENTS";
export const OBSERVABILITY_RETENTION_DAYS_ENV = "BBDB_OBSERVABILITY_RETENTION_DAYS";
export const DEFAULT_OBSERVABILITY_PATH = join("data", "blackbird-observability.db");
export const DEFAULT_OBSERVABILITY_MAX_EVENTS = 5000;
export const DEFAULT_OBSERVABILITY_RETENTION_DAYS = 30;

/** The public MCP surface. Keep this list in step with TOOL_NAMES in mcp/tools. */
const KNOWN_TOOLS = new Set([
  "memory_search",
  "memory_get",
  "memory_save",
  "memory_snapshot",
  "memory_lifecycle",
  "codebase_map",
  "error_memory",
  "engineering_invariants",
  "codebase_experience",
  "ai_panic",
  "coordination",
]);
const LIFECYCLE_OPERATIONS = new Set(["reinforce", "supersede", "retract", "merge", "archive"]);
const SEARCH_SCOPES = new Set(["project", "global", "both"]);
const SEARCH_VIEWS = new Set(["full", "compact"]);
const ERROR_CODE = /^[A-Z][A-Z0-9_]{1,63}$/;

export interface ObservedToolCall {
  eventId?: string;
  tool: unknown;
  args: unknown;
  result: {
    content?: unknown;
    structuredContent?: unknown;
    isError?: unknown;
  };
  sessionId: string | null;
  durationMs: number;
  runId?: string | null;
  taskId?: string | null;
  correlationId?: string | null;
  parentEventId?: string | null;
  project?: string | null;
  source?: string;
  measurementOrigin?: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface ObservabilityEvent {
  event_id: string;
  schema_version: number;
  at: string;
  started_at: string;
  finished_at: string;
  session_present: boolean;
  tool: string;
  operation: string | null;
  duration_ms: number;
  success: boolean;
  outcome: "VALIDATION_FAILURE" | "EXECUTED_SUCCESS" | "RUNTIME_ERROR" | "TIMEOUT" | "CANCELLED" | "RETRY";
  error_code: string | null;
  error_type: string | null;
  source: string;
  measurement_origin: string;
  scope_key: string | null;
  run_id: string | null;
  task_id: string | null;
  correlation_id: string | null;
  parent_event_id: string | null;
  result_count: number | null;
  empty_result: boolean | null;
  estimated_tokens: number | null;
  wire_tokens: number | null;
  input_tokens: number | null;
  view_mode: string | null;
  scope_category: string | null;
  repeat_count: number | null;
  repeat_kind: string | null;
  search_get_overlap_records: number | null;
  search_get_overlap_tokens: number | null;
  result_chars: number | null;
}

export interface ObservabilityRow extends ObservabilityEvent {
  id: number;
}

export interface ObservabilityOptions {
  enabled?: boolean;
  path?: string;
  maxEvents?: number;
  retentionDays?: number;
  env?: Record<string, string | undefined>;
  now?: () => Date;
}

export interface ObservabilityRecorder {
  readonly path: string;
  readonly enabled: boolean;
  readonly writeFailures: number;
  readonly droppedEvents: number;
  record(call: ObservedToolCall): void;
  flush(): void;
  close(): void;
}

interface SearchHitMemory {
  generation: number;
  hits: Map<string, { title: string; excerpt: string }>;
  empty: boolean;
}

interface SeenCall {
  count: number;
  tool: string;
  operation: string | null;
}

interface SessionState {
  generation: number;
  fingerprints: Map<string, SeenCall>;
  lastSearch?: SearchHitMemory;
}

interface JsonObject {
  [key: string]: unknown;
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asObject(value: unknown): JsonObject | null {
  return isObject(value) ? value : null;
}

function asArgs(value: unknown): JsonObject {
  return asObject(value) ?? {};
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function boundedInteger(value: string | undefined, fallback: number, minimum: number, maximum: number): number {
  const parsed = value === undefined ? Number.NaN : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(minimum, Math.min(maximum, Math.trunc(parsed)));
}

export function observabilityEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env[OBSERVABILITY_ENABLED_ENV] === "true";
}

export function observabilityPath(env: Record<string, string | undefined> = process.env): string {
  const configured = env[OBSERVABILITY_PATH_ENV];
  return typeof configured === "string" && configured.trim() !== "" ? configured.trim() : DEFAULT_OBSERVABILITY_PATH;
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!isObject(value)) return value;
  const sorted: JsonObject = {};
  for (const key of Object.keys(value).sort()) sorted[key] = stableValue(value[key]);
  return sorted;
}

function digest(value: unknown): string {
  try {
    return createHash("sha256").update(JSON.stringify(stableValue(value))).digest("hex");
  } catch {
    return "unhashable";
  }
}

function sessionKey(sessionId: string | null): string {
  return sessionId === null || sessionId === "" ? "none" : digest(sessionId);
}

function knownTool(value: unknown): string {
  return typeof value === "string" && KNOWN_TOOLS.has(value) ? value : "unknown";
}

function operationFor(tool: string, args: JsonObject): string | null {
  if (tool === "memory_search") return "search";
  if (tool === "memory_get") return "get";
  if (tool === "memory_save") return "save";
  if (tool === "memory_snapshot") return "snapshot";
  if (tool === "memory_lifecycle") {
    const operation = asString(args.operation);
    return operation !== null && LIFECYCLE_OPERATIONS.has(operation) ? operation : "invalid";
  }
  if (tool === "codebase_map" || tool === "error_memory" || tool === "engineering_invariants" || tool === "codebase_experience" || tool === "ai_panic") {
    const operation = asString(args.operation);
    return operation === null ? "invalid" : operation.slice(0, 80);
  }
  if (tool === "coordination") {
    const operation = asString(args.operation);
    return operation === null ? "invalid" : operation.slice(0, 80);
  }
  return null;
}

function boundedMetadata(value: unknown, max = 160): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const clean = value.trim();
  return clean.length > max ? clean.slice(0, max) : clean;
}

function isValidationErrorCode(errorCode: string | null): boolean {
  if (errorCode === null) return false;
  if (new Set(["ARG_INVALID", "ARGUMENTS_INVALID", "ARG_REQUIRED", "TOOL_UNKNOWN", "AI_PANIC_ARGUMENT_INVALID"]).has(errorCode)) return true;
  return /(?:^|_)(?:ARG|ARGUMENTS|FIELD|OPERATION|PARAMS|INPUT|SCOPE|LIMIT|STATUS|TYPE|VIEW|SHAPE)_INVALID$/u.test(errorCode)
    || /(?:^|_)(?:ARG|ARGUMENT|FIELD|OPERATION|PARAMS|INPUT|SCOPE|LIMIT|STATUS)_REQUIRED$/u.test(errorCode)
    || errorCode.endsWith("_NOT_APPLICABLE");
}

function errorTypeFor(errorCode: string | null): string | null {
  if (errorCode === null) return null;
  if (isValidationErrorCode(errorCode)) return "validation";
  if (errorCode === "TIMEOUT" || errorCode === "ETIMEDOUT") return "timeout";
  if (errorCode === "CANCELLED" || errorCode === "ABORTED") return "cancelled";
  return "runtime";
}

function outcomeFor(tool: string, result: ObservedToolCall["result"], errorCode: string | null): ObservabilityEvent["outcome"] {
  if (errorCode === "TIMEOUT" || errorCode === "ETIMEDOUT") return "TIMEOUT";
  if (errorCode === "CANCELLED" || errorCode === "ABORTED") return "CANCELLED";
  if (result.isError === true) return isValidationErrorCode(errorCode) ? "VALIDATION_FAILURE" : "RUNTIME_ERROR";
  return "EXECUTED_SUCCESS";
}

function safeErrorCode(result: ObservedToolCall["result"]): string | null {
  const structured = asObject(result.structuredContent);
  const error = asObject(structured?.error);
  const code = asString(error?.code);
  return code !== null && ERROR_CODE.test(code) ? code : result.isError === true ? "INTERNAL_ERROR" : null;
}

function contentText(result: ObservedToolCall["result"]): string {
  const content = Array.isArray(result.content) ? result.content[0] : null;
  const text = asObject(content)?.text;
  return typeof text === "string" ? text : "";
}

function structuredObject(result: ObservedToolCall["result"]): JsonObject | null {
  return asObject(result.structuredContent);
}

function resultCount(tool: string, result: ObservedToolCall["result"]): number | null {
  const structured = structuredObject(result);
  if (structured === null || result.isError === true) return null;
  if (tool === "memory_search") {
    return Array.isArray(structured.hits) ? structured.hits.length : null;
  }
  if (tool === "memory_get") return 1;
  return null;
}

function emptyResult(tool: string, result: ObservedToolCall["result"]): boolean | null {
  if (tool !== "memory_search" || result.isError === true) return null;
  return resultCount(tool, result) === 0;
}

function searchHits(result: ObservedToolCall["result"]): Map<string, { title: string; excerpt: string }> {
  const hits = new Map<string, { title: string; excerpt: string }>();
  const structured = structuredObject(result);
  if (!Array.isArray(structured?.hits)) return hits;
  for (const value of structured.hits.slice(0, 20)) {
    const hit = asObject(value);
    const id = asString(hit?.id);
    if (id === null) continue;
    hits.set(id, { title: asString(hit?.title) ?? "", excerpt: asString(hit?.excerpt) ?? "" });
  }
  return hits;
}

function getRecordText(result: ObservedToolCall["result"]): { title: string; body: string } | null {
  const structured = structuredObject(result);
  if (structured === null || result.isError === true) return null;
  const title = asString(structured.title);
  const body = asString(structured.body);
  return title !== null && body !== null ? { title, body } : null;
}

function overlapTokens(hit: { title: string; excerpt: string }, record: { title: string; body: string }): number {
  let total = 0;
  if (hit.title !== "" && hit.title === record.title) total += estimateTokens(hit.title);
  if (hit.excerpt !== "" && record.body.includes(hit.excerpt)) total += estimateTokens(hit.excerpt);
  return total;
}

function viewMode(tool: string, args: JsonObject): string | null {
  if (tool !== "memory_search") return null;
  const value = asString(args.view);
  return value === null ? "full" : SEARCH_VIEWS.has(value) ? value : "invalid";
}

function scopeCategory(tool: string, args: JsonObject): string | null {
  if (tool !== "memory_search") return null;
  const value = asString(args.scope);
  return value === null ? "project" : SEARCH_SCOPES.has(value) ? value : "invalid";
}

function buildEvent(call: ObservedToolCall, tracker: SessionTracker, now: Date): ObservabilityEvent {
  const tool = knownTool(call.tool);
  const args = asArgs(call.args);
  const operation = operationFor(tool, args);
  const text = contentText(call.result);
  const errorCode = safeErrorCode(call.result);
  const finishedAt = call.finishedAt ?? now.toISOString();
  const startedAt = call.startedAt ?? new Date(now.getTime() - Math.max(0, call.durationMs)).toISOString();
  const input = call.args === undefined ? null : estimateTokens(JSON.stringify(call.args));
  const output = text === "" ? null : estimateTokens(text);
  const wire = estimateTokens(JSON.stringify({ content: call.result.content ?? null, structuredContent: call.result.structuredContent ?? null }));
  const repeat = tracker.observe(tool, operation, args, call.result, call.sessionId);
  const event: ObservabilityEvent = {
    event_id: boundedMetadata(call.eventId, 200) ?? `obs_${randomUUID()}`,
    schema_version: OBSERVABILITY_SCHEMA_VERSION,
    at: finishedAt,
    started_at: startedAt,
    finished_at: finishedAt,
    session_present: typeof call.sessionId === "string" && call.sessionId.trim() !== "",
    tool,
    operation,
    duration_ms: round(Math.max(0, call.durationMs)),
    success: call.result.isError !== true,
    outcome: outcomeFor(tool, call.result, errorCode),
    error_code: errorCode,
    error_type: errorTypeFor(errorCode),
    source: boundedMetadata(call.source) ?? "mcp.callTool",
    measurement_origin: boundedMetadata(call.measurementOrigin) ?? "client_wall_clock",
    scope_key: call.project === null || call.project === undefined ? null : `scope_${digest(call.project).slice(0, 24)}`,
    run_id: boundedMetadata(call.runId),
    task_id: boundedMetadata(call.taskId),
    correlation_id: boundedMetadata(call.correlationId),
    parent_event_id: boundedMetadata(call.parentEventId, 200),
    result_count: resultCount(tool, call.result),
    empty_result: emptyResult(tool, call.result),
    estimated_tokens: output,
    wire_tokens: wire,
    input_tokens: input,
    view_mode: viewMode(tool, args),
    scope_category: scopeCategory(tool, args),
    repeat_count: repeat.repeatCount,
    repeat_kind: repeat.repeatKind,
    search_get_overlap_records: repeat.overlapRecords,
    search_get_overlap_tokens: repeat.overlapTokens,
    result_chars: text === "" ? null : Array.from(text).length,
  };
  tracker.finish(tool, args, call.result, event.success, repeat.fingerprint, call.sessionId);
  return event;
}

interface RepeatObservation {
  fingerprint: string;
  repeatCount: number | null;
  repeatKind: string | null;
  overlapRecords: number | null;
  overlapTokens: number | null;
}

class SessionTracker {
  private readonly sessions = new Map<string, SessionState>();

  private state(sessionId: string): SessionState {
    const current = this.sessions.get(sessionId);
    if (current !== undefined) return current;
    if (this.sessions.size >= 64) {
      const first = this.sessions.keys().next().value;
      if (typeof first === "string") this.sessions.delete(first);
    }
    const created: SessionState = { generation: 0, fingerprints: new Map() };
    this.sessions.set(sessionId, created);
    return created;
  }

  observe(tool: string, operation: string | null, args: JsonObject, result: ObservedToolCall["result"], sessionId: string | null): RepeatObservation {
    const key = sessionKey(sessionId);
    const state = this.state(key);
    const fingerprint = digest({ tool, args });
    const previous = state.fingerprints.get(fingerprint);
    const repeatCount = previous === undefined ? null : previous.count;
    let repeatKind: string | null = previous === undefined ? null : "same_call";
    let overlapRecords: number | null = null;
    let overlapTokensValue: number | null = null;
    if (tool === "memory_search" && previous !== undefined && state.lastSearch?.empty === true) repeatKind = "empty_search_repeat";
    if (tool === "memory_get") {
      const id = asString(args.id);
      if (id !== null && state.lastSearch !== undefined) {
        const hit = state.lastSearch.hits.get(id);
        overlapRecords = hit === undefined ? 0 : 1;
        if (hit !== undefined) {
          const record = getRecordText(result);
          overlapTokensValue = record === null ? 0 : overlapTokens(hit, record);
          if (previous === undefined) {
            repeatKind = state.lastSearch.generation === state.generation ? "get_after_search" : "get_after_write";
          } else {
            repeatKind = state.lastSearch.generation === state.generation ? "same_get" : "get_after_write";
          }
        }
      } else if (previous !== undefined) {
        repeatKind = "same_get";
      }
    }
    return { fingerprint, repeatCount, repeatKind, overlapRecords, overlapTokens: overlapTokensValue };
  }

  finish(tool: string, args: JsonObject, result: ObservedToolCall["result"], success: boolean, fingerprint: string, sessionId: string | null): void {
    const key = sessionKey(sessionId);
    const state = this.state(key);
    const previous = state.fingerprints.get(fingerprint);
    state.fingerprints.set(fingerprint, {
      count: (previous?.count ?? 0) + 1,
      tool,
      operation: operationFor(tool, args),
    });
    while (state.fingerprints.size > 256) {
      const first = state.fingerprints.keys().next().value;
      if (typeof first !== "string") break;
      state.fingerprints.delete(first);
    }
    if (tool === "memory_search" && success) {
      state.lastSearch = { generation: state.generation, hits: searchHits(result), empty: emptyResult(tool, result) === true };
    }
    if (success && (tool === "memory_save" || tool === "memory_snapshot" || tool === "memory_lifecycle")) state.generation += 1;
  }
}

class SqliteObservabilityRecorder implements ObservabilityRecorder {
  readonly enabled = true;
  readonly path: string;
  private db: DatabaseSync | null = null;
  private disabled = false;
  private writes = 0;
  private sinceTrim = 0;
  private failuresValue = 0;
  private droppedEventsValue = 0;
  private pending: ObservedToolCall[] = [];
  private readonly batchSize = 16;
  private flushHandle: ReturnType<typeof setImmediate> | null = null;
  private readonly maxEvents: number;
  private readonly retentionDays: number;
  private readonly now: () => Date;
  private readonly env: Record<string, string | undefined>;
  private readonly tracker = new SessionTracker();

  constructor(path: string, options: ObservabilityOptions) {
    this.path = path;
    const env = options.env ?? process.env;
    this.env = env;
    if (path !== ":memory:") guardDiagnosticPath({ env, path });
    this.maxEvents = options.maxEvents ?? boundedInteger(env[OBSERVABILITY_MAX_EVENTS_ENV], DEFAULT_OBSERVABILITY_MAX_EVENTS, 1, 1_000_000);
    this.retentionDays = options.retentionDays ?? boundedInteger(env[OBSERVABILITY_RETENTION_DAYS_ENV], DEFAULT_OBSERVABILITY_RETENTION_DAYS, 1, 3650);
    this.now = options.now ?? (() => new Date());
  }

  get writeFailures(): number {
    return this.failuresValue;
  }

  get droppedEvents(): number {
    return this.droppedEventsValue;
  }

  private open(): DatabaseSync {
    if (this.db !== null) return this.db;
    if (this.path !== ":memory:") {
      guardDiagnosticPath({ env: this.env, path: this.path });
      mkdirSync(dirname(this.path), { recursive: true });
    }
    const db = new DatabaseSync(this.path);
    db.exec("PRAGMA busy_timeout = 50; PRAGMA journal_mode = DELETE; PRAGMA synchronous = NORMAL;");
    db.exec(`
      CREATE TABLE IF NOT EXISTS observability_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL,
        schema_version INTEGER NOT NULL,
        at TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT NOT NULL,
        session_present INTEGER NOT NULL,
        tool TEXT NOT NULL,
        operation TEXT,
        duration_ms REAL NOT NULL,
        success INTEGER NOT NULL CHECK (success IN (0, 1)),
        outcome TEXT NOT NULL,
        error_code TEXT,
        error_type TEXT,
        source TEXT NOT NULL,
        measurement_origin TEXT NOT NULL,
        scope_key TEXT,
        run_id TEXT,
        task_id TEXT,
        correlation_id TEXT,
        parent_event_id TEXT,
        result_count INTEGER,
        empty_result INTEGER,
        estimated_tokens INTEGER,
        wire_tokens INTEGER,
        input_tokens INTEGER,
        view_mode TEXT,
        scope_category TEXT,
        repeat_count INTEGER,
        repeat_kind TEXT,
        search_get_overlap_records INTEGER,
        search_get_overlap_tokens INTEGER,
        result_chars INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_observability_at ON observability_events(at);
      CREATE INDEX IF NOT EXISTS idx_observability_tool ON observability_events(tool, operation);
    `);
    const columns = new Set((db.prepare("PRAGMA table_info(observability_events)").all() as Array<{ name?: unknown }>).map((row) => String(row.name)));
    const additions: Array<[string, string]> = [
      ["event_id", "ALTER TABLE observability_events ADD COLUMN event_id TEXT"],
      ["started_at", "ALTER TABLE observability_events ADD COLUMN started_at TEXT"],
      ["finished_at", "ALTER TABLE observability_events ADD COLUMN finished_at TEXT"],
      ["outcome", "ALTER TABLE observability_events ADD COLUMN outcome TEXT"],
      ["error_type", "ALTER TABLE observability_events ADD COLUMN error_type TEXT"],
      ["source", "ALTER TABLE observability_events ADD COLUMN source TEXT"],
      ["measurement_origin", "ALTER TABLE observability_events ADD COLUMN measurement_origin TEXT"],
      ["scope_key", "ALTER TABLE observability_events ADD COLUMN scope_key TEXT"],
      ["run_id", "ALTER TABLE observability_events ADD COLUMN run_id TEXT"],
      ["task_id", "ALTER TABLE observability_events ADD COLUMN task_id TEXT"],
      ["correlation_id", "ALTER TABLE observability_events ADD COLUMN correlation_id TEXT"],
      ["parent_event_id", "ALTER TABLE observability_events ADD COLUMN parent_event_id TEXT"],
    ];
    for (const [name, sql] of additions) if (!columns.has(name)) db.exec(sql);
    const legacyRows = db.prepare("SELECT id FROM observability_events WHERE event_id IS NULL OR event_id='' ").all() as Array<{ id?: unknown }>;
    for (const row of legacyRows) db.prepare("UPDATE observability_events SET event_id=?,started_at=COALESCE(started_at,at),finished_at=COALESCE(finished_at,at),outcome=COALESCE(outcome,CASE WHEN success=1 THEN 'EXECUTED_SUCCESS' ELSE 'RUNTIME_ERROR' END),source=COALESCE(source,'legacy'),measurement_origin=COALESCE(measurement_origin,'client_wall_clock') WHERE id=?").run(`obs_legacy_${String(row.id)}`, row.id);
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_observability_event_id ON observability_events(event_id)");
    this.db = db;
    return db;
  }


  private trim(db: DatabaseSync): void {
    db.prepare(
      `DELETE FROM observability_events
       WHERE id NOT IN (SELECT id FROM observability_events ORDER BY id DESC LIMIT ?)`
    ).run(this.maxEvents);
    const cutoff = new Date(this.now().getTime() - this.retentionDays * 24 * 60 * 60 * 1000).toISOString();
    db.prepare("DELETE FROM observability_events WHERE at < ?").run(cutoff);
  }

  private insertEvents(db: DatabaseSync, events: readonly ObservabilityEvent[]): void {
    if (events.length === 0) return;
    db.exec("BEGIN IMMEDIATE");
    try {
      const insert = db.prepare(
        `INSERT INTO observability_events
          (event_id, schema_version, at, started_at, finished_at, session_present, tool, operation, duration_ms, success, outcome,
           error_type, source, measurement_origin, scope_key, run_id, task_id, correlation_id, parent_event_id,
           error_code, result_count, empty_result, estimated_tokens, wire_tokens,
           input_tokens, view_mode, scope_category, repeat_count, repeat_kind,
           search_get_overlap_records, search_get_overlap_tokens, result_chars)
         VALUES (
           ?, ?, ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(event_id) DO NOTHING`
      );
      for (const event of events) {
        insert.run(
          event.event_id,
          event.schema_version,
          event.at,
          event.started_at,
          event.finished_at,
          event.session_present ? 1 : 0,
          event.tool,
          event.operation,
          event.duration_ms,
          event.success ? 1 : 0,
          event.outcome,
          event.error_type,
          event.source,
          event.measurement_origin,
          event.scope_key,
          event.run_id,
          event.task_id,
          event.correlation_id,
          event.parent_event_id,
          event.error_code,
          event.result_count,
          event.empty_result === null ? null : event.empty_result ? 1 : 0,
          event.estimated_tokens,
          event.wire_tokens,
          event.input_tokens,
          event.view_mode,
          event.scope_category,
          event.repeat_count,
          event.repeat_kind,
          event.search_get_overlap_records,
          event.search_get_overlap_tokens,
          event.result_chars,
        );
      }
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // The original write error remains the meaningful failure.
      }
      throw error;
    }
    this.writes += events.length;
    this.sinceTrim += events.length;
    if (this.sinceTrim >= 32 || this.maxEvents <= 32) {
      // The batch is already committed. Retention maintenance is useful but
      // must not turn a successful insert into a reported dropped batch.
      try {
        this.trim(db);
      } catch {
        this.failuresValue += 1;
      }
      this.sinceTrim = 0;
    }
  }

  flush(): void {
    if (this.disabled || this.pending.length === 0) return;
    if (this.flushHandle !== null) {
      clearImmediate(this.flushHandle);
      this.flushHandle = null;
    }
    const calls = this.pending;
    this.pending = [];
    try {
      const events = calls.map((call) => buildEvent(call, this.tracker, this.now()));
      this.insertEvents(this.open(), events);
    } catch {
      this.failuresValue += 1;
      this.droppedEventsValue += calls.length;
      this.disabled = true;
      try {
        this.db?.close();
      } catch {
        // A failed telemetry close is still not allowed to affect the request.
      }
      this.db = null;
    }
  }

  record(call: ObservedToolCall): void {
    if (this.disabled) return;
    try {
      this.pending.push(call);
      if (this.pending.length >= this.batchSize && this.flushHandle === null) {
        this.flushHandle = setImmediate(() => {
          this.flushHandle = null;
          this.flush();
        });
      }
    } catch {
      this.failuresValue += 1;
      this.droppedEventsValue += 1;
    }
  }

  close(): void {
    if (this.flushHandle !== null) {
      clearImmediate(this.flushHandle);
      this.flushHandle = null;
    }
    this.flush();
    if (this.db === null) return;
    try {
      this.db.close();
    } catch {
      this.failuresValue += 1;
    } finally {
      this.db = null;
    }
  }
}

export function createObservabilityRecorder(options: ObservabilityOptions = {}): ObservabilityRecorder | null {
  const env = options.env ?? process.env;
  const enabled = options.enabled ?? observabilityEnabled(env);
  if (!enabled) return null;
  return new SqliteObservabilityRecorder(options.path ?? observabilityPath(env), options);
}

function readRows(path: string, where: string, params: unknown[], env: Record<string, string | undefined> = process.env): ObservabilityRow[] {
  if (!existsSync(path)) return [];
  guardDiagnosticPath({ env, path, readonly: true });
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    setDiagnosticReadOnly(db, true);
    const rows = db.prepare(`SELECT * FROM observability_events ${where} ORDER BY id`).all(...params) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: Number(row.id),
      event_id: row.event_id === null || row.event_id === undefined ? `obs_legacy_${String(row.id)}` : String(row.event_id),
      schema_version: Number(row.schema_version),
      at: String(row.at),
      started_at: row.started_at === null || row.started_at === undefined ? String(row.at) : String(row.started_at),
      finished_at: row.finished_at === null || row.finished_at === undefined ? String(row.at) : String(row.finished_at),
      session_present: Number(row.session_present) === 1,
      tool: String(row.tool),
      operation: row.operation === null ? null : String(row.operation),
      duration_ms: Number(row.duration_ms),
      success: Number(row.success) === 1,
      outcome: (row.outcome === null || row.outcome === undefined ? (Number(row.success) === 1 ? "EXECUTED_SUCCESS" : "RUNTIME_ERROR") : String(row.outcome)) as ObservabilityEvent["outcome"],
      error_code: row.error_code === null ? null : String(row.error_code),
      error_type: row.error_type === null || row.error_type === undefined ? null : String(row.error_type),
      source: row.source === null || row.source === undefined ? "legacy" : String(row.source),
      measurement_origin: row.measurement_origin === null || row.measurement_origin === undefined ? "client_wall_clock" : String(row.measurement_origin),
      scope_key: row.scope_key === null || row.scope_key === undefined ? null : String(row.scope_key),
      run_id: row.run_id === null || row.run_id === undefined ? null : String(row.run_id),
      task_id: row.task_id === null || row.task_id === undefined ? null : String(row.task_id),
      correlation_id: row.correlation_id === null || row.correlation_id === undefined ? null : String(row.correlation_id),
      parent_event_id: row.parent_event_id === null || row.parent_event_id === undefined ? null : String(row.parent_event_id),
      result_count: row.result_count === null ? null : Number(row.result_count),
      empty_result: row.empty_result === null ? null : Number(row.empty_result) === 1,
      estimated_tokens: row.estimated_tokens === null ? null : Number(row.estimated_tokens),
      wire_tokens: row.wire_tokens === null ? null : Number(row.wire_tokens),
      input_tokens: row.input_tokens === null ? null : Number(row.input_tokens),
      view_mode: row.view_mode === null ? null : String(row.view_mode),
      scope_category: row.scope_category === null ? null : String(row.scope_category),
      repeat_count: row.repeat_count === null ? null : Number(row.repeat_count),
      repeat_kind: row.repeat_kind === null ? null : String(row.repeat_kind),
      search_get_overlap_records: row.search_get_overlap_records === null ? null : Number(row.search_get_overlap_records),
      search_get_overlap_tokens: row.search_get_overlap_tokens === null ? null : Number(row.search_get_overlap_tokens),
      result_chars: row.result_chars === null ? null : Number(row.result_chars),
    }));
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // Read-only reporting must remain best effort.
    }
  }
}

export interface ObservabilityFilters {
  tool?: string;
  since?: string;
  until?: string;
}

export function readObservabilityRows(path: string, filters: ObservabilityFilters = {}, env: Record<string, string | undefined> = process.env): ObservabilityRow[] {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filters.tool !== undefined) {
    clauses.push("tool = ?");
    params.push(filters.tool);
  }
  if (filters.since !== undefined) {
    clauses.push("at >= ?");
    params.push(filters.since);
  }
  if (filters.until !== undefined) {
    clauses.push("at <= ?");
    params.push(filters.until);
  }
  return readRows(path, clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`, params, env);
}

export function clearObservability(path: string, env: Record<string, string | undefined> = process.env): number {
  if (!existsSync(path)) return 0;
  guardDiagnosticPath({ env, path });
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(path);
    const result = db.prepare("DELETE FROM observability_events").run();
    return Number(result.changes);
  } catch {
    return 0;
  } finally {
    try {
      db?.close();
    } catch {
      // Best effort maintenance.
    }
  }
}

interface DurationSummary {
  count: number;
  mean_ms: number | null;
  median_ms: number | null;
  p95_ms: number | null;
}

function durationSummary(rows: readonly ObservabilityRow[]): DurationSummary {
  if (rows.length === 0) return { count: 0, mean_ms: null, median_ms: null, p95_ms: null };
  const values = rows.map((row) => row.duration_ms).sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  const median = values.length % 2 === 0 ? (values[middle - 1]! + values[middle]!) / 2 : values[middle]!;
  const p95 = values.length < 5 ? null : values[Math.min(values.length - 1, Math.ceil(values.length * 0.95) - 1)]!;
  return {
    count: values.length,
    mean_ms: round(values.reduce((sum, value) => sum + value, 0) / values.length),
    median_ms: round(median),
    p95_ms: p95 === null ? null : round(p95),
  };
}

function tokenSummary(rows: readonly ObservabilityRow[]): { total: number | null; mean: number | null } {
  const values = rows.map((row) => row.estimated_tokens).filter((value): value is number => value !== null);
  if (values.length === 0) return { total: null, mean: null };
  return { total: values.reduce((sum, value) => sum + value, 0), mean: round(values.reduce((sum, value) => sum + value, 0) / values.length) };
}

export interface ObservabilityReport {
  status: "MEASURED" | "N/A";
  schema_version: number;
  event_count: number;
  successful_events: number;
  error_events: number;
  empty_searches: number | null;
  view_usage: Record<string, number>;
  repeat_calls: number;
  repeat_kinds: Record<string, number>;
  search_get_overlap_records: number | null;
  search_get_overlap_tokens: number | null;
  estimated_tokens: { total: number | null; mean: number | null };
  wire_tokens: { total: number | null; mean: number | null };
  duration_ms: DurationSummary;
  by_tool: Record<string, {
    calls: number;
    successes: number;
    errors: number;
    empty_searches: number | null;
    estimated_tokens: { total: number | null; mean: number | null };
    duration_ms: DurationSummary;
    view_usage: Record<string, number>;
    repeat_calls: number;
    error_codes: Record<string, number>;
  }>;
  lifecycle_operations: Record<string, number>;
  error_codes: Record<string, number>;
  slowest_operations: Array<{ tool: string; operation: string | null; duration_ms: number }>;
}

function countBy(values: readonly (string | null)[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values) if (value !== null) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}

export function buildObservabilityReport(rows: readonly ObservabilityRow[]): ObservabilityReport {
  const byTool: ObservabilityReport["by_tool"] = {};
  const errorCodes = countBy(rows.map((row) => row.error_code));
  const repeatKinds = countBy(rows.map((row) => row.repeat_kind));
  const lifecycleOperations = countBy(rows.filter((row) => row.tool === "memory_lifecycle").map((row) => row.operation));
  const searchRows = rows.filter((row) => row.tool === "memory_search");
  const overlapRows = rows.filter((row) => row.search_get_overlap_records !== null);
  for (const tool of new Set(rows.map((row) => row.tool))) {
    const scoped = rows.filter((row) => row.tool === tool);
    const toolErrors = countBy(scoped.map((row) => row.error_code));
    const empties = scoped.filter((row) => row.empty_result === true).length;
    byTool[tool] = {
      calls: scoped.length,
      successes: scoped.filter((row) => row.success).length,
      errors: scoped.filter((row) => !row.success).length,
      empty_searches: tool === "memory_search" ? empties : null,
      estimated_tokens: tokenSummary(scoped),
      duration_ms: durationSummary(scoped),
      view_usage: countBy(scoped.map((row) => row.view_mode)),
      repeat_calls: scoped.filter((row) => row.repeat_count !== null || row.repeat_kind !== null).length,
      error_codes: toolErrors,
    };
  }
  return {
    status: rows.length === 0 ? "N/A" : "MEASURED",
    schema_version: OBSERVABILITY_SCHEMA_VERSION,
    event_count: rows.length,
    successful_events: rows.filter((row) => row.success).length,
    error_events: rows.filter((row) => !row.success).length,
    empty_searches: searchRows.length === 0 ? null : searchRows.filter((row) => row.empty_result === true).length,
    view_usage: countBy(searchRows.map((row) => row.view_mode)),
    repeat_calls: rows.filter((row) => row.repeat_count !== null || row.repeat_kind !== null).length,
    repeat_kinds: repeatKinds,
    search_get_overlap_records: overlapRows.length === 0 ? null : overlapRows.reduce((sum, row) => sum + (row.search_get_overlap_records ?? 0), 0),
    search_get_overlap_tokens: overlapRows.length === 0 ? null : overlapRows.reduce((sum, row) => sum + (row.search_get_overlap_tokens ?? 0), 0),
    estimated_tokens: tokenSummary(rows),
    wire_tokens: {
      total: rows.reduce((sum, row) => sum + (row.wire_tokens ?? 0), 0) || (rows.some((row) => row.wire_tokens !== null) ? 0 : null),
      mean: rows.some((row) => row.wire_tokens !== null) ? round(rows.reduce((sum, row) => sum + (row.wire_tokens ?? 0), 0) / rows.filter((row) => row.wire_tokens !== null).length) : null,
    },
    duration_ms: durationSummary(rows),
    by_tool: byTool,
    lifecycle_operations: lifecycleOperations,
    error_codes: errorCodes,
    slowest_operations: [...rows].sort((a, b) => b.duration_ms - a.duration_ms).slice(0, 5).map((row) => ({ tool: row.tool, operation: row.operation, duration_ms: row.duration_ms })),
  };
}

function display(value: unknown): string {
  return value === null || value === undefined ? "N/A" : String(value);
}

export function formatObservabilityReport(report: ObservabilityReport): string {
  const lines: string[] = [
    "# BBDB Observability V1",
    "",
    `status: ${report.status}`,
    `schema_version: ${report.schema_version}`,
    `events: ${report.event_count}`,
    `successes: ${report.successful_events}`,
    `errors: ${report.error_events}`,
    `empty_searches: ${display(report.empty_searches)}`,
    `estimated_tokens_total: ${display(report.estimated_tokens.total)}`,
    `estimated_tokens_mean: ${display(report.estimated_tokens.mean)}`,
    `wire_tokens_total: ${display(report.wire_tokens.total)}`,
    `repeat_calls: ${report.repeat_calls}`,
    `search_get_overlap_records: ${display(report.search_get_overlap_records)}`,
    `search_get_overlap_tokens: ${display(report.search_get_overlap_tokens)}`,
    `latency_mean_ms: ${display(report.duration_ms.mean_ms)}`,
    `latency_median_ms: ${display(report.duration_ms.median_ms)}`,
    `latency_p95_ms: ${display(report.duration_ms.p95_ms)}`,
    "",
    "## By tool",
    "",
  ];
  for (const [tool, value] of Object.entries(report.by_tool)) {
    lines.push(`- ${tool}: calls=${value.calls}, success=${value.successes}, errors=${value.errors}, empty_searches=${display(value.empty_searches)}, estimated_tokens=${display(value.estimated_tokens.total)}, mean_ms=${display(value.duration_ms.mean_ms)}, repeats=${value.repeat_calls}`);
  }
  lines.push("", "## Views", "", `- ${JSON.stringify(report.view_usage)}`, "", "## Lifecycle operations", "", `- ${JSON.stringify(report.lifecycle_operations)}`, "", "## Error codes", "", `- ${JSON.stringify(report.error_codes)}`, "", "## Repeat kinds", "", `- ${JSON.stringify(report.repeat_kinds)}`, "", "## Slowest operations", "");
  for (const row of report.slowest_operations) lines.push(`- ${row.tool}/${row.operation ?? "N/A"}: ${row.duration_ms} ms`);
  lines.push("", "Metrics are local observations. Token values come from estimateTokens and are planning estimates, not provider billing.", "Stored events contain only bounded technical fields; request text, memory content, ids, project names and error messages are excluded.");
  return `${lines.join("\n")}\n`;
}

