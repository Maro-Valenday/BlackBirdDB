/**
 * Real execution boundary adapter for AI Panic's evidence ledger.
 *
 * The bridge is intentionally small: it does not execute commands itself and
 * it never turns a plan or a caller report into an observation. A caller wraps
 * an actual tool/command promise with `executeTool`; only that wrapper emits
 * OBSERVED events. The ledger remains the durable source of truth and keeps
 * dedupe, project isolation and provenance checks.
 */
import { sha256Hex } from "./text.ts";
import {
  appendExecutionEvent,
  type ExecutionEventInput,
  type ExecutionEventType,
} from "./evidence-ledger.ts";
import type { AiPanicStore } from "./ai-panic.ts";

export interface ExecutionBridgeContext {
  project: string;
  planId?: string;
  taskId?: string;
  revision: number;
  actorId?: string;
  runId?: string;
}

export interface ToolExecutionStart {
  toolName: string;
  command?: string;
  correlationId?: string;
  attempt?: number;
  resourceKey?: string;
}

export interface ToolExecutionResult {
  status?: string;
  summary?: string;
  resultHash?: string;
  outputHash?: string;
  exitCode?: number;
  durationMs?: number;
  changedFileCount?: number;
  checkCount?: number;
  retry?: boolean;
  rework?: boolean;
}

export interface ToolExecutionHandle extends ToolExecutionStart {
  eventId: string;
  startedAt: string;
  context: ExecutionBridgeContext;
}

export interface ExecutionBridgeEvent {
  event_type: ExecutionEventType;
  evidence_id: string;
  deduplicated: boolean;
  correlation_id: string;
  project: string;
}

function bounded(value: string | undefined, max = 300): string | undefined {
  if (value === undefined) return undefined;
  const clean = value.trim();
  if (clean === "") return undefined;
  return clean.slice(0, max);
}

function commandHash(command: string | undefined): string | undefined {
  return command === undefined ? undefined : sha256Hex(command).slice(0, 32);
}

function resultObject(result: ToolExecutionResult | undefined): Record<string, unknown> | undefined {
  if (result === undefined) return undefined;
  const value: Record<string, unknown> = {
    status: bounded(result.status, 80),
    summary: bounded(result.summary, 300),
    result_hash: bounded(result.resultHash, 100),
    output_hash: bounded(result.outputHash, 100),
    exit_code: result.exitCode,
    duration_ms: result.durationMs,
    changed_file_count: result.changedFileCount,
    check_count: result.checkCount,
    retry: result.retry,
    rework: result.rework,
  };
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

function compactResult(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

function eventInput(
  context: ExecutionBridgeContext,
  eventType: ExecutionEventType,
  correlationId: string,
  dedupeKey: string,
  result?: Record<string, unknown>,
  extra: Partial<ExecutionEventInput> = {},
): ExecutionEventInput {
  const eventResult = { ...(result ?? {}), ...(context.runId === undefined ? {} : { run_id: bounded(context.runId, 160) }) };
  return {
    project: context.project,
    plan_id: context.planId,
    task_id: context.taskId,
    revision: context.revision,
    event_type: eventType,
    category: "OBSERVED",
    origin: "INTERNAL_TRANSITION",
    source: "bbdb.execution-bridge",
    result: Object.keys(eventResult).length === 0 ? undefined : eventResult,
    dedupe_key: dedupeKey,
    actor_id: context.actorId,
    attempt: extra.attempt,
    correlation_id: correlationId,
  };
}

export class ExecutionBridgeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ExecutionBridgeError";
    this.code = code;
  }
}

export class ExecutionBridge {
  private readonly active = new Map<string, ToolExecutionHandle>();
  private readonly store: AiPanicStore;
  private readonly context: ExecutionBridgeContext;

  constructor(store: AiPanicStore, context: ExecutionBridgeContext) {
    this.store = store;
    this.context = context;
    if (context.project.trim() === "") throw new ExecutionBridgeError("PROJECT_REQUIRED", "execution bridge requires a project");
    if (!Number.isInteger(context.revision) || context.revision < 1) throw new ExecutionBridgeError("REVISION_INVALID", "execution bridge revision must be positive");
  }

  private append(input: ExecutionEventInput): ExecutionBridgeEvent {
    const row = appendExecutionEvent(this.store.db, input, true);
    return {
      event_type: input.event_type,
      evidence_id: String(row.evidence_id),
      deduplicated: row.deduplicated === true,
      correlation_id: String(input.correlation_id),
      project: this.context.project,
    };
  }

  startTool(input: ToolExecutionStart): ToolExecutionHandle & { event: ExecutionBridgeEvent } {
    const toolName = bounded(input.toolName, 160);
    if (toolName === undefined) throw new ExecutionBridgeError("TOOL_REQUIRED", "toolName is required");
    const correlationId = bounded(input.correlationId, 300) ?? `run_${sha256Hex(`${this.context.project}:${this.context.taskId ?? ""}:${toolName}:${input.attempt ?? 0}`).slice(0, 24)}`;
    if (this.active.has(correlationId)) throw new ExecutionBridgeError("EXECUTION_ALREADY_ACTIVE", "an execution with this correlation id is already active");
    const attempt = input.attempt ?? 0;
    const handle: ToolExecutionHandle = {
      ...input,
      toolName,
      correlationId,
      attempt,
      eventId: `tool_${sha256Hex(`${this.context.project}:${correlationId}:start:${attempt}`).slice(0, 24)}`,
      startedAt: new Date().toISOString(),
      context: this.context,
    };
    const event = this.append(eventInput(this.context, "TOOL_EXECUTION_STARTED", correlationId, `tool:${correlationId}:started:${attempt}`, compactResult({
      status: "started",
      tool_name: toolName,
      command_hash: commandHash(input.command),
      resource_key: bounded(input.resourceKey, 160),
    }), { attempt }));
    this.active.set(correlationId, handle);
    return { ...handle, event };
  }

  completeTool(handle: ToolExecutionHandle, result: ToolExecutionResult = {}): ExecutionBridgeEvent {
    this.assertActive(handle);
    const event = this.append(eventInput(this.context, "TOOL_EXECUTION_COMPLETED", handle.correlationId, `tool:${handle.correlationId}:completed:${handle.attempt ?? 0}`, compactResult({
      ...resultObject(result),
      status: result.status ?? "completed",
      tool_name: bounded(handle.toolName, 160),
      command_hash: commandHash(handle.command),
    }), { attempt: handle.attempt }));
    this.active.delete(handle.correlationId);
    return event;
  }

  failTool(handle: ToolExecutionHandle, error: unknown, result: ToolExecutionResult = {}): ExecutionBridgeEvent {
    this.assertActive(handle);
    const reason = error instanceof Error ? error.name : "EXECUTION_FAILED";
    const event = this.append(eventInput(this.context, "TOOL_EXECUTION_FAILED", handle.correlationId, `tool:${handle.correlationId}:failed:${handle.attempt ?? 0}`, compactResult({
      ...resultObject(result),
      status: "failed",
      reason,
      tool_name: bounded(handle.toolName, 160),
      command_hash: commandHash(handle.command),
    }), { attempt: handle.attempt }));
    this.active.delete(handle.correlationId);
    return event;
  }

  cancelTool(handle: ToolExecutionHandle, reason = "cancelled"): ExecutionBridgeEvent {
    this.assertActive(handle);
    const event = this.append(eventInput(this.context, "TOOL_EXECUTION_CANCELLED", handle.correlationId, `tool:${handle.correlationId}:cancelled:${handle.attempt ?? 0}`, compactResult({
      status: "cancelled",
      cancel_reason: bounded(reason, 200),
      tool_name: bounded(handle.toolName, 160),
      command_hash: commandHash(handle.command),
    }), { attempt: handle.attempt }));
    this.active.delete(handle.correlationId);
    return event;
  }

  async executeTool<T>(input: ToolExecutionStart, execute: () => Promise<T>, resultFor?: (value: T) => ToolExecutionResult): Promise<T> {
    const handle = this.startTool(input);
    try {
      const value = await execute();
      this.completeTool(handle, resultFor?.(value));
      return value;
    } catch (error) {
      if (error instanceof Error && (error.name === "AbortError" || error.name === "CancelledError")) this.cancelTool(handle, error.name);
      else this.failTool(handle, error);
      throw error;
    }
  }

  createLease(leaseId: string, taskId = this.context.taskId): ExecutionBridgeEvent {
    const id = bounded(leaseId, 160);
    if (id === undefined) throw new ExecutionBridgeError("LEASE_REQUIRED", "leaseId is required");
    return this.append(eventInput({ ...this.context, taskId }, "LEASE_CREATED", `lease:${id}`, `lease:${id}:created`, { status: "created", lease_id: id }));
  }

  releaseLease(leaseId: string, state = "released", taskId = this.context.taskId): ExecutionBridgeEvent {
    const id = bounded(leaseId, 160);
    if (id === undefined) throw new ExecutionBridgeError("LEASE_REQUIRED", "leaseId is required");
    return this.append(eventInput({ ...this.context, taskId }, "LEASE_RELEASED", `lease:${id}`, `lease:${id}:released`, { status: state, lease_id: id, lease_state: state }));
  }

  activeExecutions(): number { return this.active.size; }

  private assertActive(handle: ToolExecutionHandle): void {
    const active = this.active.get(handle.correlationId);
    if (active === undefined || active.eventId !== handle.eventId) throw new ExecutionBridgeError("EXECUTION_ORDER_INVALID", "execution completion does not match an active start event");
  }
}

export function createExecutionBridge(store: AiPanicStore, context: ExecutionBridgeContext): ExecutionBridge {
  return new ExecutionBridge(store, context);
}
