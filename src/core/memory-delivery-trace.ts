import type { RuntimeTraceInput, RuntimeTraceStatus } from "./runtime-trace.ts";

export const MEMORY_DELIVERY_STAGES = [
  "prompt",
  "context_delivery",
  "retrieval",
  "ranking",
  "agent",
  "tool_execution",
  "experience_brain",
  "decision_trace",
] as const;

export type MemoryDeliveryStage = (typeof MEMORY_DELIVERY_STAGES)[number];
export type MemoryDeliveryCacheState = "cold" | "warm" | "refresh" | "stale_if_error" | "bypass";
export type MemoryDeliveryHostStatus = "DELIVERED_TO_HOST" | "HOST_REJECTED" | "HOST_UNAVAILABLE" | "NOT_MEASURED";

export interface MemoryDeliveryTraceInput {
  traceId: string;
  correlationId: string;
  parentEventId?: string | null;
  sessionId?: string | null;
  turnId?: string | null;
  host: "codex" | "opencode" | "local" | "bae" | "unknown";
  cacheState: MemoryDeliveryCacheState;
  memoryRevision?: string | null;
  codeRevision?: string | null;
  policyRevision?: string | null;
  contextBudget?: number | null;
  contextChars?: number | null;
  estimatedTokens?: number | null;
  selectedRecords?: number | null;
  excludedRecords?: number | null;
  retrievalMs?: number | null;
  contextBuildMs?: number | null;
  invalidation?: "memory" | "code" | "policy" | "session" | "compaction" | "none";
  timeout?: boolean;
  hostStatus: MemoryDeliveryHostStatus;
  /** Model-side consumption is not inferred from host delivery. */
  modelConsumption?: "CONFIRMED" | "NOT_MEASURED";
  stageStatuses?: Partial<Record<MemoryDeliveryStage, RuntimeTraceStatus>>;
}

function boundedText(value: string | null | undefined, max = 24): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.replace(/[\u0000-\u001f\u007f]/gu, " ").trim();
  return normalized === "" ? null : normalized.slice(0, max);
}

function boundedId(value: string | null | undefined, fallback: string): string {
  return boundedText(value, 160)?.replace(/[^A-Za-z0-9._:/-]/gu, "_") ?? fallback;
}

function boundedNumber(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(1_000_000_000, Math.trunc(value)));
}

function stageOperation(stage: MemoryDeliveryStage): string {
  return `stage:${stage}`;
}

function statusFor(input: MemoryDeliveryTraceInput, stage: MemoryDeliveryStage): RuntimeTraceStatus {
  const explicit = input.stageStatuses?.[stage];
  if (explicit !== undefined) return explicit;
  if (stage === "context_delivery") return input.hostStatus === "DELIVERED_TO_HOST" ? "SUCCEEDED" : input.hostStatus === "HOST_REJECTED" ? "FAILED" : "UNKNOWN";
  if (input.timeout && stage === "retrieval") return "TIMEOUT";
  if (stage === "agent") return input.modelConsumption === "CONFIRMED" ? "SUCCEEDED" : "NOT_APPLICABLE";
  return "SUCCEEDED";
}

function preview(input: MemoryDeliveryTraceInput, stage: MemoryDeliveryStage): Record<string, unknown> {
  return {
    stage,
    correlation_id: boundedId(input.correlationId, "unknown"),
    host: input.host,
    cache: input.cacheState,
    memory_revision: boundedText(input.memoryRevision),
    code_revision: boundedText(input.codeRevision),
    policy_revision: boundedText(input.policyRevision),
    context_budget: boundedNumber(input.contextBudget),
    context_chars: boundedNumber(input.contextChars),
    estimated_tokens: boundedNumber(input.estimatedTokens),
    selected_records: boundedNumber(input.selectedRecords),
    excluded_records: boundedNumber(input.excludedRecords),
    retrieval_ms: boundedNumber(input.retrievalMs),
    context_build_ms: boundedNumber(input.contextBuildMs),
    invalidation: input.invalidation ?? "none",
    timeout: input.timeout === true,
    host_status: input.hostStatus,
    model_consumption: input.modelConsumption ?? "NOT_MEASURED",
  };
}

/**
 * Build scalar-only RuntimeTraceInput entries for a delivery lifecycle.
 * The returned previews intentionally contain no prompt, memory body, project
 * name, task id, or permission data. Host delivery is recorded separately from
 * model consumption, which remains NOT_MEASURED unless independently proven.
 */
export function buildMemoryDeliveryTrace(input: MemoryDeliveryTraceInput): RuntimeTraceInput[] {
  const traceId = boundedId(input.traceId, "trace_memory_delivery");
  const correlationId = boundedId(input.correlationId, "corr_memory_delivery");
  const parentEventId = boundedText(input.parentEventId, 160);
  const sessionId = boundedText(input.sessionId, 160);
  const turnId = boundedText(input.turnId, 160);
  return MEMORY_DELIVERY_STAGES.map((stage, index) => ({
    eventId: `${correlationId}:${stage}`,
    traceId,
    parentEventId: index === 0 ? parentEventId : `${correlationId}:prompt`,
    componentId: stage === "context_delivery" ? "memory.context_delivery" : `memory.delivery.${stage}`,
    operation: stageOperation(stage),
    sessionId,
    turnId,
    status: statusFor(input, stage),
    source: "memory-delivery",
    inputCount: stage === "retrieval" ? boundedNumber(input.contextBudget) : null,
    outputCount: stage === "retrieval" ? boundedNumber(input.selectedRecords) : null,
    contextSize: stage === "context_delivery" ? boundedNumber(input.contextChars) : null,
    reason: input.timeout === true ? "bounded_timeout_or_host_boundary" : null,
    safePreview: preview({ ...input, correlationId }, stage),
  }));
}

