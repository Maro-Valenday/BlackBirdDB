import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { REDACTED, SECRET_KEYS, redactCredentials } from "./telemetry.ts";
import {
  appendRuntimeProvenanceRef,
  normalizeRuntimeProvenance,
  runtimeProvenanceContextFor,
  splitRuntimeProvenanceRefs,
  type RuntimeProvenanceEnvelope,
  type RuntimeProvenanceInput,
} from "./runtime-provenance.ts";

export const RUNTIME_TRACE_STATUSES = [
  "STARTED", "SUCCEEDED", "FAILED", "SKIPPED", "BLOCKED", "TIMEOUT", "NOT_APPLICABLE", "UNKNOWN",
] as const;
export type RuntimeTraceStatus = (typeof RUNTIME_TRACE_STATUSES)[number];
export const RUNTIME_TRACE_RETENTION_DAYS_ENV = "BBDB_RUNTIME_TRACE_RETENTION_DAYS";
export const RUNTIME_TRACE_MAX_EVENTS_ENV = "BBDB_RUNTIME_TRACE_MAX_EVENTS";
export const DEFAULT_RUNTIME_TRACE_RETENTION_DAYS = 30;
export const DEFAULT_RUNTIME_TRACE_MAX_EVENTS = 10_000;
const RUNTIME_TRACE_PRUNABLE_STATUSES = ["SUCCEEDED", "SKIPPED", "NOT_APPLICABLE", "UNKNOWN"] as const;

export interface RuntimeTraceInput {
  eventId?: string;
  traceId?: string;
  parentEventId?: string | null;
  componentId: string;
  operation: string;
  sessionId?: string | null;
  turnId?: string | null;
  toolUseId?: string | null;
  taskId?: string | null;
  investigationId?: string | null;
  skillId?: string | null;
  projectScope?: string | null;
  workspaceScope?: string | null;
  startedAt?: string;
  finishedAt?: string | null;
  durationMs?: number | null;
  status?: RuntimeTraceStatus;
  source?: string;
  inputCount?: number | null;
  outputCount?: number | null;
  contextSize?: number | null;
  sourceRefs?: string[];
  reason?: string | null;
  safePreview?: unknown;
  payload?: unknown;
  provenance?: RuntimeProvenanceInput | RuntimeProvenanceEnvelope;
}

export interface RuntimeTraceEvent {
  id?: number;
  event_id: string;
  trace_id: string;
  parent_event_id: string | null;
  component_id: string;
  operation: string;
  session_id: string | null;
  turn_id: string | null;
  tool_use_id: string | null;
  task_id: string | null;
  investigation_id: string | null;
  skill_id: string | null;
  project_scope: string | null;
  workspace_scope: string | null;
  started_at: string;
  finished_at: string | null;
  duration_ms: number | null;
  status: RuntimeTraceStatus;
  source: string;
  input_count: number | null;
  output_count: number | null;
  context_size: number | null;
  source_refs: string[];
  reason: string | null;
  safe_preview: string | null;
  payload_hash: string | null;
  created_at: string;
  provenance: RuntimeProvenanceEnvelope | null;
}

export interface RuntimeTraceFilters {
  traceId?: string;
  sessionId?: string;
  turnId?: string;
  componentId?: string;
  status?: RuntimeTraceStatus;
  since?: string;
  until?: string;
  limit?: number;
}

export interface RuntimeTraceSummary {
  event_count: number;
  by_component: Record<string, number>;
  by_status: Record<string, number>;
  duration_ms: number;
  traces: number;
}

export interface RuntimeTraceRetentionOptions {
  retentionDays?: number;
  maxEvents?: number;
  now?: Date;
  env?: Record<string, string | undefined>;
}

export interface RuntimeTracePruneResult {
  deletedByAge: number;
  deletedByCount: number;
  remaining: number;
}

export interface RuntimeTraceRecorder {
  readonly enabled: boolean;
  readonly writeFailures: number;
  readonly droppedEvents: number;
  record(input: RuntimeTraceInput): RuntimeTraceEvent | null;
  start(input: Omit<RuntimeTraceInput, "status" | "finishedAt" | "durationMs">): RuntimeTraceEvent | null;
  finish(eventId: string, patch?: Partial<RuntimeTraceInput> & { status?: RuntimeTraceStatus }): RuntimeTraceEvent | null;
  query(filters?: RuntimeTraceFilters): RuntimeTraceEvent[];
  summary(filters?: RuntimeTraceFilters): RuntimeTraceSummary;
  close(): void;
}

const MAX_TEXT = 240;
const MAX_REASON = 500;
const MAX_REFS = 32;
const SECRET_KEY_SET = new Set(SECRET_KEYS.map((key) => key.replace(/[-_]/gu, "").toLowerCase()));
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/gu;

function sanitize(value: unknown, seen = new Set<object>()): unknown {
  if (typeof value === "string") return redactCredentials(value).replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, `Bearer ${REDACTED}`);
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  if (Array.isArray(value)) return value.slice(0, MAX_REFS).map((item) => sanitize(item, seen));
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 64)) {
    const normalized = key.replace(/[-_]/gu, "").toLowerCase();
    output[key.slice(0, 80)] = SECRET_KEY_SET.has(normalized) || normalized.includes("privatekey") || normalized.includes("password")
      ? REDACTED
      : sanitize(item, seen);
  }
  return output;
}

function text(value: unknown, max = MAX_TEXT): string | null {
  if (typeof value !== "string") return null;
  const normalized = redactCredentials(value).replace(CONTROL_CHARS, " ").trim();
  return normalized === "" ? null : normalized.slice(0, max);
}

function identifier(value: unknown, fallback: string): string {
  const normalized = text(value, 160);
  if (normalized === null) return fallback;
  return normalized.replace(/[^A-Za-z0-9._:/-]/gu, "_").slice(0, 160) || fallback;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : null;
}

function boundedOption(value: unknown, fallback: number, minimum: number, maximum: number): number {
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(minimum, Math.min(maximum, Math.trunc(numeric)));
}

export function runtimeTraceRetentionDays(env: Record<string, string | undefined> = process.env): number {
  return boundedOption(env[RUNTIME_TRACE_RETENTION_DAYS_ENV], DEFAULT_RUNTIME_TRACE_RETENTION_DAYS, 1, 3_650);
}

export function runtimeTraceMaxEvents(env: Record<string, string | undefined> = process.env): number {
  return boundedOption(env[RUNTIME_TRACE_MAX_EVENTS_ENV], DEFAULT_RUNTIME_TRACE_MAX_EVENTS, 1, 1_000_000);
}

/** Explicit maintenance only; normal runtime never prunes trace rows. */
export function pruneRuntimeTrace(db: DatabaseSync, options: RuntimeTraceRetentionOptions = {}): RuntimeTracePruneResult {
  const exists = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='runtime_trace_events'").get() !== undefined;
  if (!exists) return { deletedByAge: 0, deletedByCount: 0, remaining: 0 };
  const env = options.env ?? process.env;
  const retentionDays = boundedOption(options.retentionDays ?? runtimeTraceRetentionDays(env), DEFAULT_RUNTIME_TRACE_RETENTION_DAYS, 1, 3_650);
  const maxEvents = boundedOption(options.maxEvents ?? runtimeTraceMaxEvents(env), DEFAULT_RUNTIME_TRACE_MAX_EVENTS, 1, 1_000_000);
  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1_000).toISOString();
  db.exec("BEGIN IMMEDIATE");
  try {
    const age = db.prepare(`DELETE FROM runtime_trace_events
      WHERE created_at < ?
        AND status IN (${RUNTIME_TRACE_PRUNABLE_STATUSES.map(() => "?").join(",")})
        AND (
          json_valid(COALESCE(source_refs_json, '[]')) = 1
          AND (
            TRIM(COALESCE(source_refs_json, '')) IN ('', '[]')
            OR NOT EXISTS (
              SELECT 1 FROM json_each(source_refs_json)
              WHERE CAST(value AS TEXT) NOT LIKE 'bbdb:provenance:v1:%'
            )
          )
        )`)
      .run(cutoff, ...RUNTIME_TRACE_PRUNABLE_STATUSES).changes;
    const countBefore = Number((db.prepare("SELECT COUNT(*) AS count FROM runtime_trace_events").get() as { count?: unknown }).count ?? 0);
    const excess = Math.max(0, countBefore - maxEvents);
    let byCount = 0;
    if (excess > 0) {
      byCount = db.prepare(`DELETE FROM runtime_trace_events WHERE id IN (
        SELECT id FROM runtime_trace_events
        WHERE status IN (${RUNTIME_TRACE_PRUNABLE_STATUSES.map(() => "?").join(",")})
          AND (
            json_valid(COALESCE(source_refs_json, '[]')) = 1
            AND (
              TRIM(COALESCE(source_refs_json, '')) IN ('', '[]')
              OR NOT EXISTS (
                SELECT 1 FROM json_each(source_refs_json)
                WHERE CAST(value AS TEXT) NOT LIKE 'bbdb:provenance:v1:%'
              )
            )
          )
        ORDER BY id ASC LIMIT ?
      )`).run(...RUNTIME_TRACE_PRUNABLE_STATUSES, excess).changes;
    }
    db.exec("COMMIT");
    const remaining = Number((db.prepare("SELECT COUNT(*) AS count FROM runtime_trace_events").get() as { count?: unknown }).count ?? 0);
    return { deletedByAge: Number(age), deletedByCount: Number(byCount), remaining };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* preserve the original maintenance error */ }
    throw error;
  }
}

function hash(value: unknown): string | null {
  if (value === undefined) return null;
  try { return createHash("sha256").update(JSON.stringify(sanitize(value))).digest("hex"); } catch { return "unhashable"; }
}

function preview(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return text(value);
  try { return text(JSON.stringify(sanitize(value))); } catch { return "[unserializable]"; }
}

function safeRefs(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string" && item.trim() !== "")
    .slice(0, MAX_REFS)
    .map((item) => {
      const sanitized = redactCredentials(item)
        .replace(/([a-z][a-z\d+.-]*:\/\/)[^\/@\s]+:[^\/@\s]+@/giu, "$1<redacted>:<redacted>@")
        .replace(CONTROL_CHARS, " ")
        .trim();
      return sanitized.slice(0, 300);
    });
}

function normalize(input: RuntimeTraceInput, now = new Date().toISOString(), defaultProvenance?: RuntimeProvenanceInput): RuntimeTraceEvent {
  const started = text(input.startedAt, 80) ?? now;
  const finished = input.finishedAt === null ? null : text(input.finishedAt, 80);
  const duration = input.durationMs === null || input.durationMs === undefined ? null : Math.max(0, Number(input.durationMs));
  const status = RUNTIME_TRACE_STATUSES.includes(input.status ?? "UNKNOWN") ? (input.status ?? "UNKNOWN") : "UNKNOWN";
  const eventId = text(input.eventId, 160) ?? `rt_${randomUUID()}`;
  const provenance = normalizeRuntimeProvenance(input.provenance ?? defaultProvenance, eventId, now);
  return {
    event_id: eventId,
    trace_id: text(input.traceId, 160) ?? `trace_${randomUUID()}`,
    parent_event_id: text(input.parentEventId, 160),
    component_id: identifier(input.componentId, "unknown"),
    operation: identifier(input.operation, "unknown"),
    session_id: text(input.sessionId, 160), turn_id: text(input.turnId, 160), tool_use_id: text(input.toolUseId, 160),
    task_id: text(input.taskId, 160), investigation_id: text(input.investigationId, 160), skill_id: text(input.skillId, 160),
    project_scope: text(input.projectScope, 160), workspace_scope: text(input.workspaceScope, 240),
    started_at: started, finished_at: finished, duration_ms: duration, status,
    source: text(input.source, 160) ?? "unknown",
    input_count: count(input.inputCount), output_count: count(input.outputCount), context_size: count(input.contextSize),
    source_refs: safeRefs(input.sourceRefs), reason: text(input.reason, MAX_REASON),
    safe_preview: preview(input.safePreview), payload_hash: hash(input.payload ?? input.safePreview), created_at: now,
    provenance,
  };
}

function rowToEvent(row: Record<string, unknown>): RuntimeTraceEvent {
  let refs: string[] = [];
  let provenance: RuntimeProvenanceEnvelope | null = null;
  try {
    const split = splitRuntimeProvenanceRefs(JSON.parse(String(row.source_refs_json ?? "[]")));
    refs = safeRefs(split.refs);
    provenance = split.provenance;
  } catch { refs = []; provenance = null; }
  return {
    id: typeof row.id === "number" ? row.id : Number(row.id), event_id: String(row.event_id), trace_id: String(row.trace_id),
    parent_event_id: row.parent_event_id === null ? null : String(row.parent_event_id), component_id: String(row.component_id), operation: String(row.operation),
    session_id: row.session_id === null ? null : String(row.session_id), turn_id: row.turn_id === null ? null : String(row.turn_id), tool_use_id: row.tool_use_id === null ? null : String(row.tool_use_id),
    task_id: row.task_id === null ? null : String(row.task_id), investigation_id: row.investigation_id === null ? null : String(row.investigation_id), skill_id: row.skill_id === null ? null : String(row.skill_id),
    project_scope: row.project_scope === null ? null : String(row.project_scope), workspace_scope: row.workspace_scope === null ? null : String(row.workspace_scope),
    started_at: String(row.started_at), finished_at: row.finished_at === null ? null : String(row.finished_at), duration_ms: row.duration_ms === null ? null : Number(row.duration_ms),
    status: RUNTIME_TRACE_STATUSES.includes(String(row.status) as RuntimeTraceStatus) ? String(row.status) as RuntimeTraceStatus : "UNKNOWN", source: String(row.source),
    input_count: row.input_count === null ? null : Number(row.input_count), output_count: row.output_count === null ? null : Number(row.output_count), context_size: row.context_size === null ? null : Number(row.context_size),
    source_refs: refs, reason: row.reason === null ? null : String(row.reason), safe_preview: row.safe_preview === null ? null : String(row.safe_preview), payload_hash: row.payload_hash === null ? null : String(row.payload_hash), created_at: String(row.created_at), provenance,
  };
}

export function createRuntimeTraceRecorder(db: DatabaseSync | null | undefined, options: { enabled?: boolean; provenanceContext?: RuntimeProvenanceInput } = {}): RuntimeTraceRecorder {
  const requested = options.enabled !== false && db !== null && db !== undefined;
  const boundProvenance = options.provenanceContext ?? (db === null || db === undefined ? undefined : runtimeProvenanceContextFor(db));
  let insert: ReturnType<DatabaseSync["prepare"]> | undefined;
  let storageReady = requested;
  try {
    if (requested && db !== undefined && db !== null) insert = db.prepare(`INSERT INTO runtime_trace_events
      (event_id,trace_id,parent_event_id,component_id,operation,session_id,turn_id,tool_use_id,task_id,investigation_id,skill_id,project_scope,workspace_scope,started_at,finished_at,duration_ms,status,source,input_count,output_count,context_size,source_refs_json,reason,safe_preview,payload_hash,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  } catch {
    storageReady = false;
  }
  let failures = storageReady ? 0 : 1;
  let dropped = 0;
  const recorder: RuntimeTraceRecorder = {
    enabled: storageReady,
    get writeFailures() { return failures; },
    get droppedEvents() { return dropped; },
    record(input) {
      if (!storageReady || insert === undefined) { dropped += 1; return null; }
      const event = normalize(input, new Date().toISOString(), input.provenance === undefined ? boundProvenance : undefined);
      try {
        insert.run(event.event_id,event.trace_id,event.parent_event_id,event.component_id,event.operation,event.session_id,event.turn_id,event.tool_use_id,event.task_id,event.investigation_id,event.skill_id,event.project_scope,event.workspace_scope,event.started_at,event.finished_at,event.duration_ms,event.status,event.source,event.input_count,event.output_count,event.context_size,JSON.stringify(appendRuntimeProvenanceRef(event.source_refs, event.provenance)),event.reason,event.safe_preview,event.payload_hash,event.created_at);
        return event;
      } catch { failures += 1; dropped += 1; return null; }
    },
    start(input) { return recorder.record({ ...input, status: "STARTED", finishedAt: null, durationMs: null }); },
    finish(eventId, patch = {}) {
      if (!storageReady || db === undefined || db === null) { dropped += 1; return null; }
      const fields: string[] = []; const values: unknown[] = [];
      if (patch.finishedAt !== undefined) { fields.push("finished_at=?"); values.push(patch.finishedAt); }
      if (patch.durationMs !== undefined) { fields.push("duration_ms=?"); values.push(patch.durationMs); }
      if (patch.status !== undefined) { fields.push("status=?"); values.push(RUNTIME_TRACE_STATUSES.includes(patch.status) ? patch.status : "UNKNOWN"); }
      if (patch.inputCount !== undefined) { fields.push("input_count=?"); values.push(count(patch.inputCount)); }
      if (patch.outputCount !== undefined) { fields.push("output_count=?"); values.push(count(patch.outputCount)); }
      if (patch.contextSize !== undefined) { fields.push("context_size=?"); values.push(count(patch.contextSize)); }
      if (patch.sourceRefs !== undefined || patch.provenance !== undefined) {
        let existingProvenance: RuntimeProvenanceEnvelope | null = null;
        let existingRefs: string[] = [];
        try {
          const existing = db.prepare("SELECT source_refs_json FROM runtime_trace_events WHERE event_id=?").get(eventId) as { source_refs_json?: unknown } | undefined;
          const split = splitRuntimeProvenanceRefs(JSON.parse(String(existing?.source_refs_json ?? "[]")));
          existingProvenance = split.provenance;
          existingRefs = safeRefs(split.refs);
        } catch { existingProvenance = null; }
        const nextProvenance = patch.provenance === undefined
          ? existingProvenance
          : normalizeRuntimeProvenance(patch.provenance, eventId);
        const nextRefs = patch.sourceRefs === undefined ? existingRefs : safeRefs(patch.sourceRefs);
        fields.push("source_refs_json=?"); values.push(JSON.stringify(nextProvenance ? appendRuntimeProvenanceRef(nextRefs, nextProvenance) : nextRefs));
      }
      if (patch.reason !== undefined) { fields.push("reason=?"); values.push(text(patch.reason, MAX_REASON)); }
      if (patch.safePreview !== undefined) { fields.push("safe_preview=?"); values.push(preview(patch.safePreview)); fields.push("payload_hash=?"); values.push(hash(patch.payload ?? patch.safePreview)); }
      if (fields.length === 0) return null;
      try {
        values.push(eventId); db.prepare(`UPDATE runtime_trace_events SET ${fields.join(",")} WHERE event_id=?`).run(...values);
        const row = db.prepare("SELECT * FROM runtime_trace_events WHERE event_id=?").get(eventId) as Record<string, unknown> | undefined;
        return row === undefined ? null : rowToEvent(row);
      } catch { failures += 1; return null; }
    },
    query(filters = {}) {
      if (!storageReady || db === undefined || db === null) return [];
      const where: string[] = []; const args: unknown[] = [];
      const add = (column: string, value: unknown) => { if (value !== undefined) { where.push(`${column}=?`); args.push(value); } };
      add("trace_id", filters.traceId); add("session_id", filters.sessionId); add("turn_id", filters.turnId); add("component_id", filters.componentId); add("status", filters.status);
      if (filters.since !== undefined) { where.push("created_at>=?"); args.push(filters.since); } if (filters.until !== undefined) { where.push("created_at<=?"); args.push(filters.until); }
      const limit = Math.max(1, Math.min(5000, Math.trunc(filters.limit ?? 500)));
      try { return (db.prepare(`SELECT * FROM runtime_trace_events${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY id ASC LIMIT ${limit}`).all(...args) as Array<Record<string, unknown>>).map(rowToEvent); } catch { failures += 1; return []; }
    },
    summary(filters = {}) {
      const rows = recorder.query(filters); const byComponent: Record<string, number> = {}; const byStatus: Record<string, number> = {}; const traces = new Set<string>(); let duration = 0;
      for (const row of rows) { byComponent[row.component_id] = (byComponent[row.component_id] ?? 0) + 1; byStatus[row.status] = (byStatus[row.status] ?? 0) + 1; traces.add(row.trace_id); duration += row.duration_ms ?? 0; }
      return { event_count: rows.length, by_component: byComponent, by_status: byStatus, duration_ms: duration, traces: traces.size };
    },
    close() { /* caller owns the primary database handle */ },
  };
  return recorder;
}
