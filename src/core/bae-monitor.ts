/**
 * Read-only observability for the existing BAE AutonomousEngineer store.
 *
 * This module deliberately opens the existing BAE SQLite file in read-only
 * mode. It does not construct an AutonomousEngineer, acquire its runtime lock,
 * append events, or execute any tool. The monitor is therefore a view over
 * confirmed task, step, and event rows rather than a second worker.
 */
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { ObservabilityRuntime } from "./observability-runtime.ts";

export const BAE_MONITOR_SCHEMA_VERSION = 1;

export type BaeMonitorState = "OBSERVED" | "UNKNOWN";
export type BaeMonitorPhase =
  | "OFFLINE"
  | "QUEUED"
  | "ANALYZING"
  | "EXECUTING"
  | "WAITING_TOOL"
  | "WAITING_MODEL"
  | "VERIFYING"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED"
  | "MANUAL_INTERVENTION_REQUIRED";

export interface BaeMonitorEvent {
  event_id: string;
  task_id: string | null;
  event_type: string;
  created_at: string;
  summary: string;
  details: Record<string, unknown>;
}

export interface BaeMonitorStep {
  sequence: number;
  tool_id: string | null;
  status: string;
  verified: boolean | null;
  summary: string | null;
  error_code: string | null;
  created_at: string;
}

export interface BaeMonitorTask {
  task_id: string;
  project: string;
  title: string;
  status: string;
  phase: BaeMonitorPhase;
  provider: string | null;
  source: string;
  current_action: string;
  last_activity_at: string;
  elapsed_ms: number | null;
  completed_tools: number;
  failed_tools: number;
  pending_operations: number;
  model_calls: number;
  last_error: string | null;
  linked_ai_panic: { plan_id: string; task_id: string; agent_id: string } | null;
  last_event: BaeMonitorEvent | null;
  recent_steps: BaeMonitorStep[];
}

export interface BaeMonitorSnapshot {
  schema_version: number;
  state: BaeMonitorState;
  observed_at: string;
  project: string | null;
  tasks: BaeMonitorTask[];
  recent_events: BaeMonitorEvent[];
  reason?: string;
}

export interface ReadBaeMonitorOptions {
  path: string;
  project: string;
  taskId?: string;
  eventLimit?: number;
  stepLimit?: number;
  observability?: ObservabilityRuntime;
}

const SECRET_KEY = /(?:api[_-]?key|authorization|password|secret|token|private[_-]?key|credential|passphrase|connection[_-]?string|database[_-]?url|dsn)/iu;
const ALLOWED_EVENT_KEYS = new Set([
  "accepted", "action", "active_tasks", "attempt_count", "changed_file_count", "cycle", "duration_ms",
  "error_code", "launched", "new_observations", "next_step", "observations", "provider", "provider_id",
  "reason", "sequence", "status", "tool_id", "verification_kind", "verified",
]);

function boundedText(value: unknown, max: number): string {
  const text = typeof value === "string" ? value : String(value ?? "");
  const redacted = text.replace(/Bearer\s+[A-Za-z0-9._~+\/=\-]+/giu, "Bearer [REDACTED]")
    .replace(/((?:api[_-]?key|authorization|password|secret|token|private[_-]?key|credential)\s*[:=]\s*)([^\s,;]+)/giu, "$1[REDACTED]");
  return redacted.length <= max ? redacted : `${redacted.slice(0, Math.max(0, max - 14))}...[truncated]`;
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return undefined; }
}

function safeDetails(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (!ALLOWED_EVENT_KEYS.has(key) || SECRET_KEY.test(key)) continue;
    if (typeof item === "string") result[key] = boundedText(item, 160);
    else if (typeof item === "number" || typeof item === "boolean" || item === null) result[key] = item;
    else if (Array.isArray(item)) result[key] = item.slice(0, 8).map((entry) => boundedText(entry, 80));
  }
  return result;
}

function safeTitle(value: unknown): string {
  return boundedText(value, 180) || "untitled task";
}

function safeError(value: unknown): string | null {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  return boundedText(value, 240);
}

function rowEvent(row: Record<string, unknown>): BaeMonitorEvent {
  const eventType = boundedText(row.event_type, 100) || "UNKNOWN_EVENT";
  const details = safeDetails(parseJson(row.payload_json));
  const action = typeof details.action === "string" ? details.action : undefined;
  const toolId = typeof details.tool_id === "string" ? details.tool_id : undefined;
  const status = typeof details.status === "string" ? details.status : undefined;
  const summary = eventType === "TOOL_STARTED" && toolId !== undefined
    ? `tool started: ${toolId}`
    : eventType === "TOOL_RESULT" && toolId !== undefined
      ? `tool result: ${toolId}${status === undefined ? "" : ` (${status})`}`
      : eventType === "PLANNER_STARTED"
        ? "planner started"
        : eventType === "PLANNER_RESULT"
          ? "planner result received"
          : eventType === "TASK_STARTED"
            ? "task execution started"
            : eventType === "TASK_COMPLETED"
              ? "task completed"
              : eventType === "TASK_FAILED"
                ? "task failed"
                : eventType === "TASK_CANCELLED"
                  ? "task cancelled"
                  : eventType === "TASK_BLOCKED"
                    ? "task blocked"
                    : action === undefined ? eventType : `${eventType}: ${action}`;
  return {
    event_id: boundedText(row.event_id, 120),
    task_id: row.task_id === null || row.task_id === undefined ? null : boundedText(row.task_id, 120),
    event_type: eventType,
    created_at: boundedText(row.created_at, 80),
    summary: boundedText(summary, 220),
    details,
  };
}

function phaseFor(status: string, nextStep: string | null, event: BaeMonitorEvent | null): BaeMonitorPhase {
  if (status === "COMPLETED") return "COMPLETED";
  if (status === "FAILED") return "FAILED";
  if (status === "CANCELLED") return "CANCELLED";
  if (status === "BLOCKED") return "MANUAL_INTERVENTION_REQUIRED";
  if (status === "QUEUED") return "QUEUED";
  if (status === "WAITING") {
    return /MODEL|PLANNER|PROVIDER|CLOUD/iu.test(nextStep ?? "") ? "WAITING_MODEL" : "WAITING_TOOL";
  }
  if (event?.event_type === "PLANNER_STARTED" || event?.event_type === "PLANNER_RESULT") return "ANALYZING";
  if (event?.event_type === "TASK_CHECKPOINT_SAVED" && /MODEL|PLANNER/iu.test(nextStep ?? "")) return "WAITING_MODEL";
  if (event?.event_type === "TOOL_STARTED" || event?.event_type === "TOOL_RESULT") return "EXECUTING";
  if (event?.event_type === "TASK_COMPLETED") return "COMPLETED";
  return status === "RUNNING" ? "EXECUTING" : "OFFLINE";
}

function actionFor(status: string, nextStep: string | null, event: BaeMonitorEvent | null): string {
  if (event !== null) return event.summary;
  if (nextStep !== null && nextStep.trim() !== "") return `next: ${boundedText(nextStep, 120)}`;
  return status === "QUEUED" ? "waiting for runtime" : status.toLowerCase();
}

function elapsedMs(createdAt: string, updatedAt: string, status: string, observedAtMs: number): number | null {
  const start = Date.parse(createdAt);
  if (!Number.isFinite(start)) return null;
  const end = ["COMPLETED", "FAILED", "CANCELLED", "BLOCKED"].includes(status) ? Date.parse(updatedAt) : observedAtMs;
  return Number.isFinite(end) ? Math.max(0, end - start) : null;
}

function taskEvents(db: DatabaseSync, project: string, taskId: string, limit: number): BaeMonitorEvent[] {
  return (db.prepare(`SELECT event_id,task_id,event_type,payload_json,created_at FROM bae_events
    WHERE project=? AND task_id=? ORDER BY created_at DESC,event_id DESC LIMIT ?`).all(project, taskId, limit) as Array<Record<string, unknown>>).map(rowEvent);
}

function taskSteps(db: DatabaseSync, taskId: string, limit: number): BaeMonitorStep[] {
  const rows = db.prepare(`SELECT sequence,tool_id,status,result_json,created_at FROM bae_steps
    WHERE task_id=? ORDER BY sequence DESC LIMIT ?`).all(taskId, limit) as Array<Record<string, unknown>>;
  return rows.reverse().map((row) => {
    const result = parseJson(row.result_json);
    const record = result !== null && typeof result === "object" && !Array.isArray(result) ? result as Record<string, unknown> : {};
    return {
      sequence: Number(row.sequence),
      tool_id: row.tool_id === null || row.tool_id === undefined ? null : boundedText(row.tool_id, 120),
      status: boundedText(row.status, 40),
      verified: typeof record.verified === "boolean" ? record.verified : null,
      summary: record.summary === undefined ? null : boundedText(record.summary, 180),
      error_code: record.errorCode === undefined ? null : boundedText(record.errorCode, 100),
      created_at: boundedText(row.created_at, 80),
    };
  });
}

function readTasks(db: DatabaseSync, options: ReadBaeMonitorOptions): BaeMonitorTask[] {
  const taskRows = (options.taskId === undefined
    ? db.prepare("SELECT task_id,project,title,status,provider,source,next_step,last_error,model_calls,created_at,updated_at,linked_ai_panic_json FROM bae_tasks WHERE project=? ORDER BY updated_at DESC,task_id").all(options.project)
    : db.prepare("SELECT task_id,project,title,status,provider,source,next_step,last_error,model_calls,created_at,updated_at,linked_ai_panic_json FROM bae_tasks WHERE project=? AND task_id=? ORDER BY updated_at DESC").all(options.project, options.taskId)) as Array<Record<string, unknown>>;
  const observedAtMs = Date.now();
  const eventLimit = Math.max(1, Math.min(50, Math.trunc(options.eventLimit ?? 12)));
  const stepLimit = Math.max(1, Math.min(20, Math.trunc(options.stepLimit ?? 8)));
  return taskRows.map((row) => {
    const taskId = boundedText(row.task_id, 120);
    const events = taskEvents(db, options.project, taskId, eventLimit);
    const lastEvent = events[0] ?? null;
    const steps = taskSteps(db, taskId, stepLimit);
    const completedTools = steps.filter((step) => step.tool_id !== null && step.status === "EXECUTED").length;
    const failedTools = steps.filter((step) => step.tool_id !== null && step.status === "FAILED").length;
    const pendingOperations = steps.filter((step) => step.status === "PLANNED").length + (["QUEUED", "WAITING"].includes(String(row.status)) ? 1 : 0);
    const status = boundedText(row.status, 40);
    let linked: { plan_id: string; task_id: string; agent_id: string } | null = null;
    const rawLinked = parseJson(row.linked_ai_panic_json);
    if (rawLinked !== null && typeof rawLinked === "object" && !Array.isArray(rawLinked)) {
      const value = rawLinked as Record<string, unknown>;
      if (typeof value.planId === "string" && typeof value.taskId === "string" && typeof value.agentId === "string") {
        linked = { plan_id: boundedText(value.planId, 120), task_id: boundedText(value.taskId, 120), agent_id: boundedText(value.agentId, 120) };
      }
    }
    const createdAt = boundedText(row.created_at, 80);
    const updatedAt = boundedText(row.updated_at, 80);
    const activityAt = lastEvent?.created_at ?? updatedAt ?? createdAt;
    return {
      task_id: taskId,
      project: boundedText(row.project, 200),
      title: safeTitle(row.title),
      status,
      phase: phaseFor(status, row.next_step === null ? null : boundedText(row.next_step, 120), lastEvent),
      provider: row.provider === null || row.provider === undefined ? null : boundedText(row.provider, 80),
      source: boundedText(row.source, 120),
      current_action: actionFor(status, row.next_step === null ? null : boundedText(row.next_step, 120), lastEvent),
      last_activity_at: activityAt,
      elapsed_ms: elapsedMs(createdAt, updatedAt, status, observedAtMs),
      completed_tools: completedTools,
      failed_tools: failedTools,
      pending_operations: pendingOperations,
      model_calls: Number(row.model_calls ?? 0),
      last_error: safeError(row.last_error),
      linked_ai_panic: linked,
      last_event: lastEvent,
      recent_steps: steps,
    };
  });
}

export function readBaeMonitorSnapshot(options: ReadBaeMonitorOptions): BaeMonitorSnapshot {
  const observedAt = new Date().toISOString();
  const span = options.observability?.startSpan("bae.monitor.read", { attributes: { component: "bae", operation: "monitor_read" }, context: { project_id: options.project } });
  const path = resolve(options.path);
  if (!existsSync(path)) {
    span?.setAttributes({ result_status: "UNKNOWN", task_count: 0 });
    span?.end("OK");
    return { schema_version: BAE_MONITOR_SCHEMA_VERSION, state: "UNKNOWN", observed_at: observedAt, project: options.project, tasks: [], recent_events: [], reason: "BAE_DB_UNAVAILABLE" };
  }
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.exec("PRAGMA query_only=ON");
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name?: unknown }>).map((row) => String(row.name ?? "")));
    if (!tables.has("bae_tasks") || !tables.has("bae_steps") || !tables.has("bae_events")) {
      span?.setAttributes({ result_status: "UNKNOWN", task_count: 0 });
      span?.end("OK");
      return { schema_version: BAE_MONITOR_SCHEMA_VERSION, state: "UNKNOWN", observed_at: observedAt, project: options.project, tasks: [], recent_events: [], reason: "BAE_SCHEMA_UNAVAILABLE" };
    }
    const tasks = readTasks(db, options);
    const eventLimit = Math.max(1, Math.min(100, Math.trunc(options.eventLimit ?? 12)));
    const recentEvents = (db.prepare(`SELECT event_id,task_id,event_type,payload_json,created_at FROM bae_events
      WHERE project=? ORDER BY created_at DESC,event_id DESC LIMIT ?`).all(options.project, eventLimit) as Array<Record<string, unknown>>).map(rowEvent);
    span?.setAttributes({ result_status: "OBSERVED", task_count: tasks.length, event_count: recentEvents.length });
    span?.end("OK");
    return { schema_version: BAE_MONITOR_SCHEMA_VERSION, state: "OBSERVED", observed_at: observedAt, project: options.project, tasks, recent_events: recentEvents };
  } catch (error) {
    span?.recordError(error, "BAE_MONITOR_READ_FAILED");
    span?.end("ERROR");
    return { schema_version: BAE_MONITOR_SCHEMA_VERSION, state: "UNKNOWN", observed_at: observedAt, project: options.project, tasks: [], recent_events: [], reason: error instanceof Error ? error.name : "BAE_MONITOR_READ_FAILED" };
  } finally {
    try { db?.close(); } catch { /* read-only observer cleanup is bounded */ }
  }
}

function formatDuration(value: number | null): string {
  if (value === null) return "unknown";
  const seconds = Math.floor(value / 1_000);
  const hours = Math.floor(seconds / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  const remainder = seconds % 60;
  return hours > 0 ? `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}` : `${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`;
}

export function formatBaeMonitor(snapshot: BaeMonitorSnapshot): string {
  if (snapshot.state !== "OBSERVED") return `[BBDB Engineer] monitor state=UNKNOWN project=${snapshot.project ?? "unknown"} reason=${snapshot.reason ?? "UNAVAILABLE"}`;
  const lines = [`[BBDB Engineer] project=${snapshot.project ?? "unknown"} tasks=${snapshot.tasks.length} observed_at=${snapshot.observed_at}`];
  if (snapshot.tasks.length === 0) {
    lines.push("[BBDB Engineer] no persisted BAE tasks for this project");
  } else {
    for (const task of snapshot.tasks) {
      lines.push(`[BBDB Engineer] status=${task.status} phase=${task.phase} task=${task.task_id} title=${task.title}`);
      lines.push(`  action=${task.current_action} last_activity=${task.last_activity_at} elapsed=${formatDuration(task.elapsed_ms)} tools=${task.completed_tools} failed=${task.failed_tools} pending=${task.pending_operations} model_calls=${task.model_calls}`);
      if (task.last_error !== null) lines.push(`  error=${task.last_error}`);
      if (task.linked_ai_panic !== null) lines.push(`  ai_panic=plan:${task.linked_ai_panic.plan_id} task:${task.linked_ai_panic.task_id} agent:${task.linked_ai_panic.agent_id}`);
    }
  }
  const latest = snapshot.recent_events.slice(0, 5).map((event) => `${event.created_at} ${event.task_id ?? "runtime"} ${event.summary}`);
  if (latest.length > 0) lines.push("[BBDB Engineer] recent_events=", ...latest.map((line) => `  ${line}`));
  return lines.join("\n");
}
