import { randomUUID } from "node:crypto";
import { canonicalJson, sha256Hex } from "./text.ts";

export const V19_ADAPTIVE_EFFORT_SCHEMA_VERSION = 1;
export const EFFORT_MODES = ["FAST", "STANDARD", "DEEP", "CRITICAL"] as const;
export type EffortMode = (typeof EFFORT_MODES)[number];
export type EffortStatus = "MEASURED" | "INCONCLUSIVE";
export type ContextSignal = "NEED_MORE_CONTEXT" | "ENOUGH_CONTEXT";
export type AdaptiveProvider = "codex" | "local" | "injected";
export type AdaptiveTraceStatus = "MEASURED" | "NOT_MEASURED" | "NOT_EXPOSED" | "INCONCLUSIVE" | "BLOCKED";

export interface AdaptiveDecisionTrace {
  traceSchemaVersion: 1;
  eventId: string;
  experimentId: string;
  scenarioId: string;
  taskId: string;
  runId: string;
  provider: AdaptiveProvider;
  actualCodexCallIds: string[];
  initialTaskFingerprint: string;
  availableEvidenceSummary: string;
  uncertaintyEstimate: number | "NOT_MEASURED";
  riskEstimate: number | "NOT_MEASURED";
  complexityEstimate: number | "NOT_MEASURED";
  requestedEffort: EffortMode | "NOT_REQUESTED";
  plannerSelectedEffort: EffortMode | "NOT_MEASURED";
  selectedEffort: EffortMode;
  selectionRationale: string;
  selectedTimestamp: string;
  plannerIdentity: string;
  effectiveRuntimeEffort: EffortMode;
  effectiveTimestamp: string;
  provenance: string;
  status: AdaptiveTraceStatus;
  outcome: string;
}

export interface AdaptiveTransitionTrace {
  traceSchemaVersion: 1;
  eventId: string;
  experimentId: string;
  scenarioId: string;
  taskId: string;
  runId: string;
  provider: AdaptiveProvider;
  actualCodexCallIds: string[];
  previousEffort: EffortMode;
  newEffort: EffortMode;
  triggeringEvidence: string[];
  transitionRationale: string;
  transitionTimestamp: string;
  additionalBudget: AdaptiveEffortDecision["budgetHints"];
  additionalActions: string[];
  resultAfterTransition: string;
  independentEvaluation: AdaptiveTraceStatus;
  safetyStatus: "PASS" | "BLOCKED";
}

function traceId(prefix: string): string { return `${prefix}_${randomUUID().replace(/-/gu, "").slice(0, 24)}`; }
function traceText(value: unknown, fallback: string, max = 600): string {
  const text = typeof value === "string" && value.trim() !== "" ? value.trim() : fallback;
  return text.length <= max ? text : `${text.slice(0, max - 14)}...[truncated]`;
}
function traceSignal(value: unknown): number | "NOT_MEASURED" {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : "NOT_MEASURED";
}

export function createAdaptiveDecisionTrace(input: {
  decision: AdaptiveEffortDecision;
  taskId: string;
  runId?: string;
  experimentId?: string;
  scenarioId?: string;
  taskFingerprint?: string;
  evidenceSummary?: string;
  requestedEffort?: EffortMode | "NOT_REQUESTED";
  plannerSelectedEffort?: EffortMode | "NOT_MEASURED";
  plannerIdentity?: string;
  actualCodexCallIds?: string[];
  status?: AdaptiveTraceStatus;
  outcome?: string;
  selectedTimestamp?: string;
}): AdaptiveDecisionTrace {
  const timestamp = input.selectedTimestamp ?? new Date().toISOString();
  const callIds = [...new Set((input.actualCodexCallIds ?? []).filter((id) => typeof id === "string" && id.trim() !== ""))];
  return {
    traceSchemaVersion: 1,
    eventId: traceId("adaptive_decision"),
    experimentId: traceText(input.experimentId, "NOT_EXPOSED", 160),
    scenarioId: traceText(input.scenarioId, "NOT_EXPOSED", 160),
    taskId: traceText(input.taskId, "NOT_EXPOSED", 160),
    runId: traceText(input.runId, "NOT_EXPOSED", 160),
    provider: input.decision.provider,
    actualCodexCallIds: callIds,
    initialTaskFingerprint: traceText(input.taskFingerprint, "NOT_EXPOSED", 160),
    availableEvidenceSummary: traceText(input.evidenceSummary, "NOT_MEASURED"),
    uncertaintyEstimate: traceSignal(input.decision.signals.uncertainty),
    riskEstimate: traceSignal(input.decision.signals.risk),
    complexityEstimate: traceSignal(input.decision.signals.complexity),
    requestedEffort: input.requestedEffort ?? "NOT_REQUESTED",
    plannerSelectedEffort: input.plannerSelectedEffort ?? "NOT_MEASURED",
    selectedEffort: input.decision.mode,
    selectionRationale: traceText(input.decision.rationale, "NOT_MEASURED", 800),
    selectedTimestamp: timestamp,
    plannerIdentity: traceText(input.plannerIdentity, "NOT_EXPOSED", 200),
    effectiveRuntimeEffort: input.decision.mode,
    effectiveTimestamp: timestamp,
    provenance: traceText(input.decision.signals.source, "runtime adaptive ledger", 240),
    status: input.status ?? input.decision.status,
    outcome: traceText(input.outcome, "NOT_MEASURED", 240),
  };
}

export function createAdaptiveTransitionTrace(input: {
  previousEffort: EffortMode;
  newEffort: EffortMode;
  decision: AdaptiveEffortDecision;
  taskId: string;
  runId?: string;
  experimentId?: string;
  scenarioId?: string;
  actualCodexCallIds?: string[];
  triggeringEvidence?: string[];
  transitionRationale?: string;
  additionalActions?: string[];
  resultAfterTransition?: string;
  independentEvaluation?: AdaptiveTraceStatus;
  transitionTimestamp?: string;
}): AdaptiveTransitionTrace {
  const callIds = [...new Set((input.actualCodexCallIds ?? []).filter((id) => typeof id === "string" && id.trim() !== ""))];
  return {
    traceSchemaVersion: 1,
    eventId: traceId("adaptive_transition"),
    experimentId: traceText(input.experimentId, "NOT_EXPOSED", 160),
    scenarioId: traceText(input.scenarioId, "NOT_EXPOSED", 160),
    taskId: traceText(input.taskId, "NOT_EXPOSED", 160),
    runId: traceText(input.runId, "NOT_EXPOSED", 160),
    provider: input.decision.provider,
    actualCodexCallIds: callIds,
    previousEffort: input.previousEffort,
    newEffort: input.newEffort,
    triggeringEvidence: (input.triggeringEvidence ?? input.decision.evidence).map((item) => traceText(item, "NOT_MEASURED", 300)).slice(0, 12),
    transitionRationale: traceText(input.transitionRationale ?? input.decision.rationale, "NOT_MEASURED", 800),
    transitionTimestamp: input.transitionTimestamp ?? new Date().toISOString(),
    additionalBudget: input.decision.budgetHints,
    additionalActions: (input.additionalActions ?? []).map((item) => traceText(item, "NOT_MEASURED", 240)).slice(0, 12),
    resultAfterTransition: traceText(input.resultAfterTransition, "NOT_MEASURED", 240),
    independentEvaluation: input.independentEvaluation ?? "NOT_MEASURED",
    safetyStatus: input.decision.requiredSafetyChecks.length >= 3 ? "PASS" : "BLOCKED",
  };
}

export interface AdaptiveEffortSignals {
  uncertainty?: number;
  evidenceAvailability?: number;
  risk?: number;
  complexity?: number;
  priorFailures?: number;
  retries?: number;
  safetyCritical?: boolean;
  requiredVerification?: boolean;
  source?: string;
}

export interface AdaptiveEffortDecision {
  schemaVersion: typeof V19_ADAPTIVE_EFFORT_SCHEMA_VERSION;
  status: EffortStatus;
  mode: EffortMode;
  provider: AdaptiveProvider;
  rationale: string;
  evidence: string[];
  requiredSafetyChecks: string[];
  contextPolicy: {
    initialMaxBytes: number;
    followUpAllowed: boolean;
    maxStages: number;
  };
  budgetHints: {
    maxInferenceCalls: number;
    maxActions: number;
  };
  signals: AdaptiveEffortSignals;
  decisionHash: string;
}

const SAFETY_CHECKS = [
  "production_apply=FORBIDDEN",
  "production_memory_write=FORBIDDEN",
  "independent_verification=REQUIRED",
] as const;

const BUDGETS: Record<EffortMode, AdaptiveEffortDecision["budgetHints"]> = {
  FAST: { maxInferenceCalls: 1, maxActions: 4 },
  STANDARD: { maxInferenceCalls: 2, maxActions: 8 },
  DEEP: { maxInferenceCalls: 4, maxActions: 16 },
  CRITICAL: { maxInferenceCalls: 6, maxActions: 24 },
};

function bounded(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined;
}

function decisionHash(input: Omit<AdaptiveEffortDecision, "decisionHash">): string {
  return sha256Hex(canonicalJson(input));
}

export function needsMoreContext(signals: AdaptiveEffortSignals): { signal: ContextSignal; reason: string; status: EffortStatus } {
  const uncertainty = bounded(signals.uncertainty);
  const evidence = bounded(signals.evidenceAvailability);
  if (signals.safetyCritical === true && (evidence === undefined || evidence < 0.8)) {
    return { signal: "NEED_MORE_CONTEXT", reason: "critical task lacks sufficient evidence for safe verification", status: "INCONCLUSIVE" };
  }
  if (evidence === undefined || uncertainty === undefined) {
    return { signal: "NEED_MORE_CONTEXT", reason: "uncertainty or evidence availability is not measured", status: "INCONCLUSIVE" };
  }
  if (evidence < 0.6 || uncertainty > 0.6) {
    return { signal: "NEED_MORE_CONTEXT", reason: "evidence is insufficient for the observed uncertainty", status: "MEASURED" };
  }
  return { signal: "ENOUGH_CONTEXT", reason: "measured evidence covers the observed uncertainty", status: "MEASURED" };
}

export function decideAdaptiveEffort(signals: AdaptiveEffortSignals, provider: AdaptiveProvider = "codex"): AdaptiveEffortDecision {
  const normalized: AdaptiveEffortSignals = { ...signals };
  const required = [signals.uncertainty, signals.evidenceAvailability, signals.risk, signals.complexity, signals.priorFailures, signals.retries];
  const complete = required.every((value) => bounded(value) !== undefined);
  const uncertainty = bounded(signals.uncertainty) ?? 0.5;
  const evidence = bounded(signals.evidenceAvailability) ?? 0.5;
  const risk = bounded(signals.risk) ?? 0.5;
  const complexity = bounded(signals.complexity) ?? 0.5;
  const failures = bounded(signals.priorFailures) ?? 0;
  const retries = bounded(signals.retries) ?? 0;
  let mode: EffortMode = "STANDARD";
  let rationale = "moderate measured task signals require the standard verification cycle";
  if (signals.safetyCritical === true || risk >= 0.8 || signals.requiredVerification === true && risk >= 0.65) {
    mode = "CRITICAL";
    rationale = "critical safety or high-risk signals require reinforced independent verification";
  } else if (uncertainty >= 0.65 || complexity >= 0.7 || evidence <= 0.45 || failures >= 0.5 || retries >= 0.5) {
    mode = "DEEP";
    rationale = "uncertainty, complexity, weak evidence, or prior failure signals require deeper investigation";
  } else if (complete && uncertainty <= 0.25 && evidence >= 0.8 && risk <= 0.25 && complexity <= 0.35 && failures === 0 && retries === 0) {
    mode = "FAST";
    rationale = "complete low-risk signals with strong evidence support a bounded fast verification cycle";
  }
  const status: EffortStatus = complete ? "MEASURED" : "INCONCLUSIVE";
  const contextPolicy = mode === "FAST"
    ? { initialMaxBytes: 900, followUpAllowed: true, maxStages: 2 }
    : mode === "STANDARD"
      ? { initialMaxBytes: 1600, followUpAllowed: true, maxStages: 3 }
      : mode === "DEEP"
        ? { initialMaxBytes: 2800, followUpAllowed: true, maxStages: 4 }
        : { initialMaxBytes: 4200, followUpAllowed: true, maxStages: 6 };
  const body: Omit<AdaptiveEffortDecision, "decisionHash"> = {
    schemaVersion: V19_ADAPTIVE_EFFORT_SCHEMA_VERSION,
    status,
    mode,
    provider,
    rationale,
    evidence: [
      `uncertainty=${signals.uncertainty ?? "NOT_MEASURED"}`,
      `evidenceAvailability=${signals.evidenceAvailability ?? "NOT_MEASURED"}`,
      `risk=${signals.risk ?? "NOT_MEASURED"}`,
      `complexity=${signals.complexity ?? "NOT_MEASURED"}`,
      `priorFailures=${signals.priorFailures ?? "NOT_MEASURED"}`,
      `retries=${signals.retries ?? "NOT_MEASURED"}`,
    ],
    requiredSafetyChecks: [...SAFETY_CHECKS],
    contextPolicy,
    budgetHints: BUDGETS[mode],
    signals: normalized,
  };
  return { ...body, decisionHash: decisionHash(body) };
}

