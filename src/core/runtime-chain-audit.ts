import type { RuntimeTraceEvent } from "./runtime-trace.ts";

export const RUNTIME_CHAIN_STATUSES = ["PASS", "FAIL", "BLOCKED", "UNKNOWN", "NOT_APPLICABLE"] as const;
export type RuntimeChainStatus = (typeof RUNTIME_CHAIN_STATUSES)[number];

export interface RuntimeChainStage {
  key: string;
  componentId?: string;
  operation?: string;
  required?: boolean;
}

export interface RuntimeChainIssue {
  kind: "MISSING_STAGE" | "MISSING_PARENT" | "CROSS_TRACE_PARENT" | "IDENTITY_CONFLICT" | "DUPLICATE_EVENT" | "DELIVERY_WITHOUT_OUTCOME" | "STRATEGY_DEVIATION" | "INTERRUPTED" | "UNKNOWN_STATUS";
  eventIds: string[];
  detail: string;
}

export interface RuntimeChainAudit {
  status: RuntimeChainStatus;
  eventCount: number;
  traceIds: string[];
  missingStages: string[];
  duplicateEventIds: string[];
  repeatedComponents: Record<string, number>;
  correlationErrors: RuntimeChainIssue[];
  deliveredWithoutOutcome: string[];
  strategyDeviation: Array<{ eventId: string; recommended: string; actual: string }>;
  interruptedEvents: string[];
  unknownEvents: string[];
  issues: RuntimeChainIssue[];
  limitations: string[];
}

export interface RuntimeChainAuditOptions {
  expectedStages?: readonly RuntimeChainStage[];
  /** A delivery event is only attributable to an outcome in the same trace/task scope. */
  outcomeOperations?: readonly string[];
}

function normalized(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

function matchesStage(event: RuntimeTraceEvent, stage: RuntimeChainStage): boolean {
  if (stage.componentId !== undefined && event.component_id !== stage.componentId) return false;
  if (stage.operation !== undefined && event.operation !== stage.operation) return false;
  if (stage.componentId === undefined && stage.operation === undefined) {
    return event.component_id === stage.key || event.operation === stage.key;
  }
  return true;
}

function sameScope(left: RuntimeTraceEvent, right: RuntimeTraceEvent): boolean {
  const fields: Array<keyof RuntimeTraceEvent> = ["trace_id", "session_id", "turn_id", "task_id", "project_scope", "workspace_scope"];
  return fields.every((field) => {
    const a = left[field];
    const b = right[field];
    return a === null || b === null || a === b;
  });
}

function parsePreview(event: RuntimeTraceEvent): Record<string, unknown> | null {
  if (event.safe_preview === null) return null;
  try {
    const value: unknown = JSON.parse(event.safe_preview);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function textValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function strategyPair(event: RuntimeTraceEvent): { recommended: string; actual: string } | null {
  const preview = parsePreview(event);
  if (preview === null) return null;
  const recommended = textValue(preview.recommended_strategy ?? preview.recommendedStrategy ?? preview.recommendation);
  const actual = textValue(preview.actual_strategy ?? preview.actualStrategy ?? preview.selected_strategy ?? preview.selectedStrategy);
  if (recommended === null || actual === null || normalized(recommended) === normalized(actual)) return null;
  return { recommended, actual };
}

function isDelivery(event: RuntimeTraceEvent): boolean {
  const text = `${event.component_id} ${event.operation}`.toLowerCase();
  return /additional[_ -]?context|context[_ -]?deliver|context[_ -]?activation|deliver/.test(text);
}

function isOutcome(event: RuntimeTraceEvent, outcomeOperations: ReadonlySet<string>): boolean {
  const text = `${event.component_id} ${event.operation}`.toLowerCase();
  return outcomeOperations.has(event.operation) || /outcome|execution[_ -]?result|policy[_ -]?(update|learning)|skill[_ -]?execution/.test(text);
}

export function auditRuntimeChain(events: readonly RuntimeTraceEvent[], options: RuntimeChainAuditOptions = {}): RuntimeChainAudit {
  const sorted = [...events].sort((a, b) => a.started_at.localeCompare(b.started_at) || a.event_id.localeCompare(b.event_id));
  const traceIds = [...new Set(sorted.map((event) => event.trace_id))].sort();
  const issues: RuntimeChainIssue[] = [];
  const missingStages: string[] = [];
  const duplicateEventIds: string[] = [];
  const repeatedComponents: Record<string, number> = {};
  const unknownEvents: string[] = [];
  const interruptedEvents: string[] = [];
  const deliveredWithoutOutcome: string[] = [];
  const strategyDeviation: Array<{ eventId: string; recommended: string; actual: string }> = [];

  if (sorted.length === 0) {
    return { status: "NOT_APPLICABLE", eventCount: 0, traceIds: [], missingStages: [], duplicateEventIds: [], repeatedComponents: {}, correlationErrors: [], deliveredWithoutOutcome: [], strategyDeviation: [], interruptedEvents: [], unknownEvents: [], issues: [], limitations: ["no runtime events were supplied"] };
  }

  const byId = new Map<string, RuntimeTraceEvent>();
  const idCounts = new Map<string, number>();
  for (const event of sorted) {
    idCounts.set(event.event_id, (idCounts.get(event.event_id) ?? 0) + 1);
    repeatedComponents[event.component_id] = (repeatedComponents[event.component_id] ?? 0) + 1;
    if (event.status === "UNKNOWN") {
      unknownEvents.push(event.event_id);
      issues.push({ kind: "UNKNOWN_STATUS", eventIds: [event.event_id], detail: "event status is UNKNOWN" });
    }
    if (event.status === "STARTED" || event.status === "TIMEOUT") interruptedEvents.push(event.event_id);
    if (!byId.has(event.event_id)) byId.set(event.event_id, event);
    const pair = strategyPair(event);
    if (pair !== null) {
      strategyDeviation.push({ eventId: event.event_id, ...pair });
      issues.push({ kind: "STRATEGY_DEVIATION", eventIds: [event.event_id], detail: `recommended strategy ${pair.recommended} differs from observed strategy ${pair.actual}` });
    }
  }
  for (const [eventId, count] of idCounts) {
    if (count > 1) {
      duplicateEventIds.push(eventId);
      issues.push({ kind: "DUPLICATE_EVENT", eventIds: [eventId], detail: `event id appears ${count} times` });
    }
  }

  for (const event of sorted) {
    if (event.parent_event_id === null) continue;
    const parent = byId.get(event.parent_event_id);
    if (parent === undefined) {
      issues.push({ kind: "MISSING_PARENT", eventIds: [event.event_id, event.parent_event_id], detail: "parent event is not present in the supplied chain" });
    } else if (parent.trace_id !== event.trace_id) {
      issues.push({ kind: "CROSS_TRACE_PARENT", eventIds: [event.event_id, parent.event_id], detail: "parent event belongs to a different trace" });
    } else if (!sameScope(parent, event)) {
      issues.push({ kind: "IDENTITY_CONFLICT", eventIds: [event.event_id, parent.event_id], detail: "parent and child correlation identity fields conflict" });
    }
  }

  for (const stage of options.expectedStages ?? []) {
    if (stage.required !== false && !sorted.some((event) => matchesStage(event, stage))) {
      missingStages.push(stage.key);
      issues.push({ kind: "MISSING_STAGE", eventIds: [], detail: `required stage ${stage.key} was not observed` });
    }
  }

  const outcomeOperations = new Set(options.outcomeOperations ?? []);
  for (const delivery of sorted.filter(isDelivery)) {
    const hasOutcome = sorted.some((event) => event.started_at >= delivery.started_at && isOutcome(event, outcomeOperations) && event.trace_id === delivery.trace_id && (event.task_id === null || delivery.task_id === null || event.task_id === delivery.task_id));
    if (!hasOutcome) {
      deliveredWithoutOutcome.push(delivery.event_id);
      issues.push({ kind: "DELIVERY_WITHOUT_OUTCOME", eventIds: [delivery.event_id], detail: "context/delivery event has no later attributable outcome in the same trace scope" });
    }
  }

  const structural = issues.some((issue) => ["MISSING_STAGE", "MISSING_PARENT", "CROSS_TRACE_PARENT", "IDENTITY_CONFLICT", "DUPLICATE_EVENT"].includes(issue.kind));
  const blocked = sorted.some((event) => event.status === "BLOCKED" || event.status === "TIMEOUT") || interruptedEvents.length > 0;
  const incomplete = issues.some((issue) => issue.kind === "DELIVERY_WITHOUT_OUTCOME" || issue.kind === "UNKNOWN_STATUS");
  const hasOnlyUnknown = sorted.every((event) => event.status === "UNKNOWN") && issues.length > 0;
  let status: RuntimeChainStatus = "PASS";
  if (structural) status = "FAIL";
  else if (blocked) status = "BLOCKED";
  else if (incomplete) status = "UNKNOWN";
  else if (hasOnlyUnknown || options.expectedStages === undefined) status = issues.length === 0 ? "UNKNOWN" : "UNKNOWN";

  return {
    status, eventCount: sorted.length, traceIds, missingStages, duplicateEventIds,
    repeatedComponents, correlationErrors: issues.filter((issue) => ["MISSING_PARENT", "CROSS_TRACE_PARENT", "IDENTITY_CONFLICT"].includes(issue.kind)),
    deliveredWithoutOutcome, strategyDeviation, interruptedEvents, unknownEvents, issues,
    limitations: ["runtime trace proves local recorded boundaries only; it cannot prove model-side context consumption", "unobserved internal calls remain NOT_OBSERVABLE"],
  };
}
