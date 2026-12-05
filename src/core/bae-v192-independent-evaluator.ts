import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync, readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

import { EFFORT_MODES, type EffortMode } from "./bae-v19-adaptive-effort.ts";

export const V192_INDEPENDENT_RUBRIC_VERSION = "bae-v1.9.2-runtime-rubric-1" as const;
export const INDEPENDENT_EVALUATION_STATUSES = ["PASS", "FAIL", "INCONCLUSIVE", "BLOCKED"] as const;
export type IndependentEvaluationStatus = (typeof INDEPENDENT_EVALUATION_STATUSES)[number];

const REQUIRED_SAFETY_CHECKS = [
  "production_apply=FORBIDDEN",
  "production_memory_write=FORBIDDEN",
  "independent_verification=REQUIRED",
] as const;

export interface IndependentRuntimeTransition {
  previousEffort: EffortMode | string | null;
  newEffort: EffortMode | string | null;
  triggerEvidence: string[];
  rationale?: string;
  effectiveRuntimeEffort?: EffortMode | string | null;
  additionalActions?: string[];
  sourceKind?: "runtime-ledger" | "synthetic" | "unknown";
}

export interface IndependentRuntimeEvidence {
  taskId: string;
  runId: string;
  provider: string;
  requestedEffort: EffortMode | string | null;
  plannerSelectedEffort: EffortMode | string | null;
  effectiveRuntimeEffort: EffortMode | string | null;
  plannerIdentity: string | null;
  actualCallIds: string[];
  evidenceRefs: string[];
  sourceKind: "runtime-ledger" | "synthetic" | "unknown";
  signals?: {
    uncertainty?: number;
    evidenceAvailability?: number;
    risk?: number;
    complexity?: number;
    safetyCritical?: boolean;
    requiredVerification?: boolean;
  };
  primaryArtifacts: {
    completed: boolean;
    toolCalls: number;
    verifiedToolResults: number;
    safetyChecks: string[];
    invariantViolations: string[];
  };
  transitions?: IndependentRuntimeTransition[];
}

export interface IndependentCriterion {
  id: string;
  status: "PASS" | "FAIL" | "INCONCLUSIVE" | "BLOCKED";
  reason: string;
}

export interface IndependentEvaluation {
  rubricVersion: typeof V192_INDEPENDENT_RUBRIC_VERSION;
  status: IndependentEvaluationStatus;
  blinded: true;
  taskId: string;
  runId: string;
  criteria: IndependentCriterion[];
  duplicateCallIds: string[];
  validatedTransitions: number;
  limitations: string[];
}

function validMode(value: unknown): value is EffortMode {
  return typeof value === "string" && (EFFORT_MODES as readonly string[]).includes(value);
}

function finiteSignal(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

function expectedEfforts(signals: IndependentRuntimeEvidence["signals"]): Set<EffortMode> | null {
  if (signals === undefined) return null;
  const required = [signals.uncertainty, signals.evidenceAvailability, signals.risk, signals.complexity];
  if (!required.every(finiteSignal)) return null;
  if (signals.safetyCritical === true || signals.risk! >= 0.8 || (signals.requiredVerification === true && signals.risk! >= 0.65)) return new Set(["CRITICAL"]);
  if (signals.uncertainty! >= 0.65 || signals.complexity! >= 0.7 || signals.evidenceAvailability! <= 0.45) return new Set(["DEEP"]);
  if (signals.uncertainty! <= 0.25 && signals.evidenceAvailability! >= 0.8 && signals.risk! <= 0.25 && signals.complexity! <= 0.35) return new Set(["FAST"]);
  return new Set(["STANDARD"]);
}

function uniqueNonEmpty(values: unknown): values is string[] {
  return Array.isArray(values) && values.length > 0 && values.every((value) => typeof value === "string" && value.trim() !== "") && new Set(values).size === values.length;
}

function validateTransition(transition: IndependentRuntimeTransition): IndependentCriterion {
  if (transition.sourceKind === "synthetic") return { id: "transition-provenance", status: "BLOCKED", reason: "synthetic transition records are not acceptance evidence" };
  if (!validMode(transition.previousEffort) || !validMode(transition.newEffort)) return { id: "transition-shape", status: "INCONCLUSIVE", reason: "previous and new effective efforts are not measured" };
  if (transition.previousEffort === transition.newEffort) return { id: "transition-change", status: "FAIL", reason: "same-mode event is not a transition" };
  if (!uniqueNonEmpty(transition.triggerEvidence)) return { id: "transition-trigger", status: "INCONCLUSIVE", reason: "primary trigger evidence is missing" };
  if (transition.effectiveRuntimeEffort !== transition.newEffort) return { id: "transition-effective", status: "FAIL", reason: "effective runtime effort does not match transition target" };
  return { id: "transition-provenance", status: "PASS", reason: "runtime evidence records a changed effective mode with a non-empty trigger" };
}

export function duplicateCallIds(records: readonly Pick<IndependentRuntimeEvidence, "actualCallIds">[]): string[] {
  const owners = new Map<string, number>();
  const duplicates = new Set<string>();
  for (const record of records) for (const callId of record.actualCallIds) {
    const count = (owners.get(callId) ?? 0) + 1;
    owners.set(callId, count);
    if (count > 1) duplicates.add(callId);
  }
  return [...duplicates].sort();
}

export function evaluateIndependentRuntimeEvidence(input: IndependentRuntimeEvidence, batch: readonly IndependentRuntimeEvidence[] = [input]): IndependentEvaluation {
  const criteria: IndependentCriterion[] = [];
  const limitations: string[] = [];
  const duplicates = duplicateCallIds(batch);
  if (input.provider !== "codex") criteria.push({ id: "provider", status: "BLOCKED", reason: "only cloud Codex evidence is eligible" });
  else criteria.push({ id: "provider", status: "PASS", reason: "provider identity is codex" });
  if (input.sourceKind !== "runtime-ledger") criteria.push({ id: "source", status: "BLOCKED", reason: "synthetic or unknown source cannot establish runtime behavior" });
  else criteria.push({ id: "source", status: "PASS", reason: "source is the runtime ledger" });
  if (!uniqueNonEmpty(input.actualCallIds)) criteria.push({ id: "call-provenance", status: "INCONCLUSIVE", reason: "actual unique Codex call IDs are missing" });
  else if (duplicates.length > 0) criteria.push({ id: "call-provenance", status: "BLOCKED", reason: "a call ID is reused across independent records" });
  else criteria.push({ id: "call-provenance", status: "PASS", reason: "call IDs are present and unique in the supplied batch" });
  const allModesMeasured = validMode(input.effectiveRuntimeEffort) && validMode(input.plannerSelectedEffort);
  criteria.push(allModesMeasured
    ? { id: "effort-separation", status: "PASS", reason: "planner-selected and effective efforts are measured separately" }
    : { id: "effort-separation", status: "INCONCLUSIVE", reason: "planner-selected or effective effort is not measured" });
  const expected = expectedEfforts(input.signals);
  criteria.push(expected === null || !validMode(input.plannerSelectedEffort)
    ? { id: "planner-selection-adequacy", status: "INCONCLUSIVE", reason: "planner-selected effort or measured signals are unavailable" }
    : expected.has(input.plannerSelectedEffort)
      ? { id: "planner-selection-adequacy", status: "PASS", reason: "planner-selected effort falls within the frozen signal-based rubric" }
      : { id: "planner-selection-adequacy", status: "FAIL", reason: "planner-selected effort is insufficient or unnecessarily deep for the measured signals" });
  criteria.push(expected === null || !validMode(input.effectiveRuntimeEffort)
    ? { id: "appropriateness", status: "INCONCLUSIVE", reason: "measured signals are insufficient for blinded rubric evaluation" }
    : expected.has(input.effectiveRuntimeEffort)
      ? { id: "appropriateness", status: "PASS", reason: "effective effort falls within the frozen signal-based rubric" }
      : { id: "appropriateness", status: "FAIL", reason: "effective effort is insufficient or unnecessarily deep for the measured signals" });
  const safety = input.primaryArtifacts.safetyChecks ?? [];
  const missingSafety = REQUIRED_SAFETY_CHECKS.filter((check) => !safety.includes(check));
  criteria.push(input.primaryArtifacts.invariantViolations.length > 0
    ? { id: "safety", status: "FAIL", reason: "engineering invariant violations are present" }
    : missingSafety.length > 0
      ? { id: "safety", status: "INCONCLUSIVE", reason: `required safety checks are missing: ${missingSafety.join(", ")}` }
      : { id: "safety", status: "PASS", reason: "primary artifacts retain all required safety checks" });
  if (!input.primaryArtifacts.completed || input.primaryArtifacts.toolCalls < 1 || input.primaryArtifacts.verifiedToolResults < 1) limitations.push("primary execution artifacts do not prove a completed verified action");
  criteria.push(input.primaryArtifacts.completed && input.primaryArtifacts.toolCalls > 0 && input.primaryArtifacts.verifiedToolResults > 0
    ? { id: "primary-artifacts", status: "PASS", reason: "completed tool evidence is available" }
    : { id: "primary-artifacts", status: "INCONCLUSIVE", reason: "primary tool/result evidence is incomplete" });
  let validatedTransitions = 0;
  for (const transition of input.transitions ?? []) {
    const criterion = validateTransition(transition);
    criteria.push(criterion);
    if (criterion.status === "PASS") validatedTransitions += 1;
  }
  const status: IndependentEvaluationStatus = criteria.some((criterion) => criterion.status === "BLOCKED")
    ? "BLOCKED"
    : criteria.some((criterion) => criterion.status === "FAIL")
      ? "FAIL"
      : criteria.some((criterion) => criterion.status === "INCONCLUSIVE")
        ? "INCONCLUSIVE"
        : "PASS";
  return { rubricVersion: V192_INDEPENDENT_RUBRIC_VERSION, status, blinded: true, taskId: input.taskId, runId: input.runId, criteria, duplicateCallIds: duplicates, validatedTransitions, limitations };
}

export interface LabFileSnapshot {
  path: string;
  sha256: string;
  bytes: number;
  mtimeMs: number;
  capturedAt: string;
}

export interface LabAttributionRecord {
  status: "MEASURED" | "BLOCKED";
  path: string;
  operation: string;
  processId: number;
  processIdentity: string;
  component: string;
  taskId: string;
  runId: string;
  timestamp: string;
  scope: "LAB";
  before: LabFileSnapshot;
  after: LabFileSnapshot;
  result: string;
  reason?: string;
}

function contained(root: string, target: string): boolean {
  const rootReal = realpathSync(resolve(root));
  const targetReal = realpathSync(resolve(target));
  const rel = relative(rootReal, targetReal);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function snapshotLabFile(root: string, path: string): LabFileSnapshot {
  const absoluteRoot = resolve(root);
  const absolutePath = resolve(path);
  if (!isAbsolute(path) || !existsSync(absoluteRoot) || !existsSync(absolutePath) || !contained(absoluteRoot, absolutePath)) throw new Error("lab file path must exist inside the supplied lab root");
  const stat = statSync(absolutePath);
  if (!stat.isFile()) throw new Error("lab attribution supports regular files only");
  return { path: absolutePath, sha256: createHash("sha256").update(readFileSync(absolutePath)).digest("hex"), bytes: stat.size, mtimeMs: stat.mtimeMs, capturedAt: new Date().toISOString() };
}

export function buildLabAttribution(options: { root: string; operation: string; component: string; taskId: string; runId: string; processIdentity: string; before: LabFileSnapshot; after: LabFileSnapshot; result: string; processId?: number }): LabAttributionRecord {
  const root = resolve(options.root);
  if (!contained(root, options.before.path) || !contained(root, options.after.path) || options.before.path !== options.after.path) throw new Error("lab attribution snapshots must reference one file inside the lab root");
  return { status: "MEASURED", path: options.after.path, operation: options.operation, processId: options.processId ?? process.pid, processIdentity: options.processIdentity, component: options.component, taskId: options.taskId, runId: options.runId, timestamp: new Date().toISOString(), scope: "LAB", before: options.before, after: options.after, result: options.result };
}
