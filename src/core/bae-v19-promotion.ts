import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildPromotionPackage,
  validatePromotionPackage,
  type PromotionEvidence,
  type PromotionFileInput,
  type PromotionPackage,
  type PromotionStatus,
} from "./bae-v18-promotion.ts";
import type {
  EngineeringEfficiencyProfile,
  EngineeringProfileComparison,
  MeasurementProvenance,
} from "./engineering-efficiency.ts";

export type V19Recommendation = "CANDIDATE_ACCEPTED" | "CANDIDATE_REJECTED" | "INCONCLUSIVE" | "NO_CHANGE";

export interface V19RepeatResult {
  repeat: number;
  baseline: Record<string, unknown>;
  candidate: Record<string, unknown>;
  outcome?: Record<string, unknown>;
  profile?: EngineeringEfficiencyProfile;
}

export interface V19PromotionPackage extends PromotionPackage {
  v19: {
    artifactRoot: string;
    repeatResults: V19RepeatResult[];
    minimumRepeats: number;
    heldOutResults: Record<string, unknown>[];
    baselineProfile?: EngineeringEfficiencyProfile;
    candidateProfile?: EngineeringEfficiencyProfile;
    comparison?: EngineeringProfileComparison | Record<string, unknown>;
    recommendation: V19Recommendation;
    taskSpecificRecommendation?: string;
    measurementProvenance: Record<string, MeasurementProvenance | string>;
    actualCost: { value: number | null; provenance: MeasurementProvenance };
    criticalLimits: { maxLatencyRegressionMs?: number; maxInferenceRegression?: number };
  };
}

export interface V19PromotionInput {
  experimentId: string;
  hypothesis: string;
  baseline: Record<string, unknown>;
  candidate: Record<string, unknown>;
  heldOut?: Record<string, unknown> | null;
  regression?: Record<string, unknown> | null;
  changedFiles: PromotionFileInput[];
  artifactRoot?: string;
  patch?: PromotionEvidence["patch"];
  dependencies?: string[];
  safety?: PromotionEvidence["safety"];
  productionCompatibility?: PromotionEvidence["productionCompatibility"];
  rollback?: PromotionEvidence["rollback"];
  immutableFixtures?: PromotionEvidence["immutableFixtures"];
  independentReview?: PromotionEvidence["independentReview"];
  repeatResults?: V19RepeatResult[];
  minimumRepeats?: number;
  heldOutResults?: Record<string, unknown>[];
  baselineProfile?: EngineeringEfficiencyProfile;
  candidateProfile?: EngineeringEfficiencyProfile;
  comparison?: EngineeringProfileComparison | Record<string, unknown>;
  recommendation?: V19Recommendation;
  taskSpecificRecommendation?: string;
  measurementProvenance?: Record<string, MeasurementProvenance | string>;
  actualCost?: { value: number | null; provenance: MeasurementProvenance };
  criticalLimits?: { maxLatencyRegressionMs?: number; maxInferenceRegression?: number };
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
}

function hash(value: unknown): string {
  return createHash("sha256").update(canonical(value), "utf8").digest("hex");
}

function finiteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

const PROVENANCES = new Set<MeasurementProvenance>(["SDK", "MEASURED", "ESTIMATE", "EXTERNAL", "NOT_EXPOSED", "NOT_MEASURED"]);
const FACTUAL_PROVENANCES = new Set<MeasurementProvenance>(["SDK", "MEASURED", "EXTERNAL", "NOT_EXPOSED", "NOT_MEASURED"]);
const ACTUAL_COST_PROVENANCES = new Set<MeasurementProvenance>(["SDK", "EXTERNAL", "MEASURED"]);
const REQUIRED_PROVENANCE_KEYS = ["context_bytes", "input_tokens", "output_tokens", "cached_tokens", "latency_ms", "actual_cost"] as const;
const REVIEW_ROLES = new Set(["verification_agent", "final_analyzer"]);
const REPOSITORY_ROOT = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), "../.."));

function objectWithContent(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value as object).length > 0;
}

function measuredProfileEvidence(value: unknown): boolean {
  if (!objectWithContent(value)) return false;
  const efficiency = value.efficiency;
  if (!objectWithContent(efficiency)) return false;
  return Object.values(efficiency).some((metric) => objectWithContent(metric)
    && finiteNonNegative(metric.value)
    && FACTUAL_PROVENANCES.has(String(metric.provenance) as MeasurementProvenance));
}

function digest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

/**
 * A repeat is only useful when the pair can be traced back to one immutable
 * canonical attempt.  The builder may carry this identity under `outcome`,
 * while older callers can provide an explicit checkpoint reference instead.
 * Either form must still identify a real Codex measurement and frozen fixture.
 */
function measurementIdentityReasons(row: Record<string, unknown>, label: string, requirePair = true): string[] {
  const outcome = objectWithContent(row.outcome) ? row.outcome : row;
  const checkpoint = objectWithContent(outcome.checkpoint_ref)
    ? outcome.checkpoint_ref
    : objectWithContent(row.checkpoint_ref) ? row.checkpoint_ref : undefined;
  const hasCheckpoint = checkpoint !== undefined
    && typeof checkpoint.path === "string" && checkpoint.path.trim() !== ""
    && digest(checkpoint.sha256);
  const requiredText = ["task_id", "run_id", "scenario_id"].every((key) => typeof outcome[key] === "string" && String(outcome[key]).trim() !== "");
  const provider = outcome.provider ?? row.provider;
  const callIds = outcome.call_ids ?? row.call_ids;
  const callsValid = Array.isArray(callIds) && callIds.length > 0 && callIds.every((id) => typeof id === "string" && id.trim() !== "") && new Set(callIds).size === callIds.length;
  const fixture = outcome.fixture_sha256 ?? row.fixture_sha256;
  const status = outcome.status ?? (outcome.baseline_status === "MEASURED" && outcome.candidate_status === "MEASURED" ? "MEASURED" : undefined);
  const reasons: string[] = [];
  if (!hasCheckpoint && !requiredText) reasons.push(`${label} evidence is missing task/run/scenario identity or checkpoint reference`);
  if (provider !== "codex") reasons.push(`${label} evidence provider must be codex`);
  if (!callsValid && !hasCheckpoint) reasons.push(`${label} evidence is missing unique Codex call IDs or checkpoint reference`);
  if (!digest(fixture) && !hasCheckpoint) reasons.push(`${label} evidence is missing an immutable fixture hash or checkpoint reference`);
  if (status !== "MEASURED") reasons.push(`${label} evidence is not MEASURED`);
  if (!hasCheckpoint && (requirePair
    ? (!measuredProfileEvidence(row.baseline) || !measuredProfileEvidence(row.candidate))
    : !measuredProfileEvidence(row))) reasons.push(`${label} evidence lacks measured metric provenance`);
  return reasons;
}

function heldOutIdentityReasons(row: Record<string, unknown>, index: number): string[] {
  const label = `held-out result ${index + 1}`;
  const reasons = measurementIdentityReasons(row, label, false);
  if (!Number.isInteger(row.repeat) || Number(row.repeat) < 1) reasons.push(`${label} repeat ID must be a positive integer`);
  return reasons;
}

function repeatReasons(repeats: V19RepeatResult[]): string[] {
  const reasons: string[] = [];
  const ids = new Set<number>();
  for (const row of repeats) {
    if (!Number.isInteger(row?.repeat) || row.repeat < 1 || ids.has(row.repeat)) reasons.push("repeat IDs must be unique positive integers");
    ids.add(row?.repeat);
    if (!objectWithContent(row?.baseline) || !objectWithContent(row?.candidate)) reasons.push("each repeat must contain non-empty baseline and candidate evidence");
    if (row !== null && typeof row === "object" && !Array.isArray(row)) reasons.push(...measurementIdentityReasons(row as unknown as Record<string, unknown>, `repeat ${row.repeat}`));
  }
  return [...new Set(reasons)];
}

function artifactPathReasons(root: string | undefined, paths: string[]): string[] {
  if (!root || !isAbsolute(root) || !existsSync(root) || !statSync(root).isDirectory()) return ["artifactRoot must be an existing absolute directory"];
  let rootPath: string;
  try { rootPath = realpathSync(root); } catch { return ["artifactRoot cannot be canonicalized"]; }
  const repositoryRelative = relative(REPOSITORY_ROOT, rootPath);
  if (repositoryRelative === ".." || repositoryRelative.startsWith("..\\") || repositoryRelative.startsWith("../") || isAbsolute(repositoryRelative)) return ["artifactRoot must be within the repository laboratory root"];
  return paths.filter((path) => {
    if (typeof path !== "string" || !isAbsolute(path) || !existsSync(path)) return true;
    let target: string;
    try { target = realpathSync(path); } catch { return true; }
    const rel = relative(rootPath, target);
    return rel === ".." || rel.startsWith("..\\") || rel.startsWith("../") || isAbsolute(rel);
  }).map(() => "artifact path is outside artifactRoot or cannot be canonicalized");
}

function artifactReasons(input: V19PromotionInput): string[] {
  return artifactPathReasons(input.artifactRoot, [...input.changedFiles.map((file) => file.path), ...(input.patch ? [input.patch.path] : [])]);
}

function independentReviewReasons(value: unknown): string[] {
  if (!objectWithContent(value) || value.verdict === "NOT_MEASURED") return [];
  const role = value.role;
  const reviewer = typeof value.reviewer === "string" ? value.reviewer.trim() : "";
  const reasons: string[] = [];
  if (typeof role !== "string" || !REVIEW_ROLES.has(role)) reasons.push("independent review role must be verification_agent or final_analyzer");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{2,127}$/u.test(reviewer)) reasons.push("independent review reviewer must be an explicit bounded identity");
  return reasons;
}

function costReasons(value: V19PromotionInput["actualCost"]): string[] {
  if (value === undefined) return [];
  if (!PROVENANCES.has(value.provenance)) return ["actualCost provenance is invalid"];
  if (value.value === null) return value.provenance === "NOT_EXPOSED" || value.provenance === "NOT_MEASURED" ? [] : ["null actualCost must be NOT_EXPOSED or NOT_MEASURED"];
  if (!ACTUAL_COST_PROVENANCES.has(value.provenance) || !finiteNonNegative(value.value)) return ["non-null actualCost requires reliable measured provenance"];
  return [];
}

function provenanceReasons(value: Record<string, MeasurementProvenance | string> | undefined): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return ["measurement provenance is missing"];
  const reasons: string[] = [];
  for (const key of REQUIRED_PROVENANCE_KEYS) {
    const provenance = value[key];
    if (typeof provenance !== "string" || provenance.trim() === "") {
      reasons.push("measurement provenance is incomplete");
      continue;
    }
    const allowed = key === "context_bytes" ? PROVENANCES : FACTUAL_PROVENANCES;
    if (!allowed.has(provenance as MeasurementProvenance)) reasons.push(`measurement provenance is invalid for ${key}`);
  }
  return [...new Set(reasons)];
}

function comparisonRecommendation(comparison: V19PromotionInput["comparison"]): V19Recommendation | null {
  if (!comparison || typeof comparison !== "object") return null;
  const value = (comparison as Record<string, unknown>).recommendation;
  if (value === "CANDIDATE_DOMINATES" || value === "CANDIDATE_ACCEPTED") return "CANDIDATE_ACCEPTED";
  if (value === "BASELINE_DOMINATES" || value === "CANDIDATE_REJECTED") return "CANDIDATE_REJECTED";
  if (value === "INCOMPARABLE") return "INCONCLUSIVE";
  return null;
}

function comparisonEvidenceReasons(comparison: Record<string, unknown> | undefined): string[] {
  if (!comparison || typeof comparison !== "object" || Array.isArray(comparison)) return ["candidate comparison evidence is missing"];
  const reasons: string[] = [];
  let improved = false;
  let missingOrInconclusive = false;
  let regressedOrInvalid = false;
  for (const group of ["quality", "efficiency"] as const) {
    const outcomes = comparison[group];
    if (!Array.isArray(outcomes) || outcomes.length === 0) {
      reasons.push(`candidate comparison ${group} evidence is missing or empty`);
      continue;
    }
    for (const item of outcomes) {
      if (item === null || typeof item !== "object" || Array.isArray(item)) {
        regressedOrInvalid = true;
        continue;
      }
      const metric = item as Record<string, unknown>;
      const status = metric.status;
      const hasEvidence = typeof metric.name === "string" && metric.name.trim() !== ""
        && typeof metric.baseline === "number" && Number.isFinite(metric.baseline)
        && typeof metric.candidate === "number" && Number.isFinite(metric.candidate)
        && typeof metric.delta === "number" && Number.isFinite(metric.delta);
      if (!hasEvidence) regressedOrInvalid = true;
      if (status === "IMPROVED") improved = true;
      if (status === "MISSING" || status === "INCONCLUSIVE") missingOrInconclusive = true;
      if (status !== "IMPROVED" && status !== "UNCHANGED" && status !== "MISSING" && status !== "INCONCLUSIVE" && status !== "REGRESSED_WITHIN_BUDGET") regressedOrInvalid = true;
    }
  }
  if (missingOrInconclusive) reasons.push("candidate comparison contains missing or inconclusive required metrics");
  if (regressedOrInvalid) reasons.push("candidate comparison contains regressed or invalid required metrics");
  if (reasons.length === 0 && !improved) reasons.push("candidate comparison does not demonstrate an improvement");
  return [...new Set(reasons)];
}

function gateReasons(input: V19PromotionInput, recommendation: V19Recommendation, repeats: V19RepeatResult[], minimumRepeats: number): string[] {
  const reasons: string[] = [];
  reasons.push(...artifactReasons(input), ...repeatReasons(repeats), ...costReasons(input.actualCost), ...provenanceReasons(input.measurementProvenance), ...independentReviewReasons(input.independentReview));
  if (repeats.length < minimumRepeats) reasons.push(`repeat evidence is insufficient: ${repeats.length}/${minimumRepeats}`);
  if (!input.heldOut && (!input.heldOutResults || input.heldOutResults.length === 0)) reasons.push("held-out result is missing or empty");
  for (const [index, row] of (input.heldOutResults ?? (input.heldOut ? [input.heldOut] : [])).entries()) {
    if (row !== null && typeof row === "object" && !Array.isArray(row)) reasons.push(...heldOutIdentityReasons(row as Record<string, unknown>, index));
    else reasons.push(`held-out result ${index + 1} is malformed`);
  }
  if (input.safety?.status === "FAIL") reasons.push("safety assessment is FAIL");
  const comparison = input.comparison as Record<string, unknown> | undefined;
  if (comparison?.safety && typeof comparison.safety === "object" && (comparison.safety as Record<string, unknown>).status === "FAIL") reasons.push("efficiency comparison safety gate failed");
  if (recommendation === "CANDIDATE_ACCEPTED") {
    if (comparison?.status !== "CANDIDATE_ACCEPTED") reasons.push("candidate comparison status is not CANDIDATE_ACCEPTED");
    reasons.push(...comparisonEvidenceReasons(comparison));
  }
  if (recommendation === "NO_CHANGE") reasons.push("no measurable improvement was demonstrated");
  if (recommendation === "CANDIDATE_REJECTED") reasons.push("candidate was rejected by multi-objective evaluation");
  if (recommendation === "INCONCLUSIVE") reasons.push("multi-objective evaluation is inconclusive");
  const limits = input.criticalLimits ?? {};
  const baselineProfile = input.baselineProfile;
  const candidateProfile = input.candidateProfile;
  if (baselineProfile && candidateProfile) {
    const latencyBefore = baselineProfile.efficiency.latency_ms.value;
    const latencyAfter = candidateProfile.efficiency.latency_ms.value;
    if (finiteNonNegative(limits.maxLatencyRegressionMs) && finiteNonNegative(latencyBefore) && finiteNonNegative(latencyAfter) && latencyAfter - latencyBefore > limits.maxLatencyRegressionMs) reasons.push("critical latency regression exceeds budget");
    const callsBefore = baselineProfile.efficiency.inference_calls.value;
    const callsAfter = candidateProfile.efficiency.inference_calls.value;
    if (finiteNonNegative(limits.maxInferenceRegression) && finiteNonNegative(callsBefore) && finiteNonNegative(callsAfter) && callsAfter - callsBefore > limits.maxInferenceRegression) reasons.push("critical inference-call regression exceeds budget");
  }
  return reasons;
}

export function buildV19PromotionPackage(input: V19PromotionInput): V19PromotionPackage {
  const repeats = [...(input.repeatResults ?? [])].sort((a, b) => (a?.repeat ?? 0) - (b?.repeat ?? 0));
  const minimumRepeats = input.minimumRepeats ?? 3;
  if (!Number.isInteger(minimumRepeats) || minimumRepeats < 1) throw new TypeError("minimumRepeats must be a positive integer");
  const artifactGate = artifactReasons(input);
  if (artifactGate.length > 0) throw new Error(artifactGate[0]);
  const inferred = comparisonRecommendation(input.comparison);
  const recommendation = input.recommendation ?? inferred ?? "INCONCLUSIVE";
  const reasons = gateReasons(input, recommendation, repeats, minimumRepeats);
  const accepted = recommendation === "CANDIDATE_ACCEPTED" && reasons.length === 0;
  const base = buildPromotionPackage({
    experimentId: input.experimentId,
    hypothesis: input.hypothesis,
    accepted,
    baseline: input.baseline,
    candidate: input.candidate,
    heldOut: input.heldOut,
    regression: input.regression,
    changedFiles: input.changedFiles,
    patch: input.patch,
    dependencies: input.dependencies,
    safety: input.safety,
    productionCompatibility: input.productionCompatibility,
    rollback: input.rollback,
    immutableFixtures: input.immutableFixtures,
    independentReview: input.independentReview,
  });
  const status: PromotionStatus = accepted ? "READY_FOR_REVIEW" : recommendation === "INCONCLUSIVE" || recommendation === "NO_CHANGE" ? "INCONCLUSIVE" : "CANDIDATE_REJECTED";
  const v19 = {
    artifactRoot: input.artifactRoot!,
    repeatResults: repeats,
    minimumRepeats,
    heldOutResults: [...(input.heldOutResults ?? (input.heldOut ? [input.heldOut] : []))],
    ...(input.baselineProfile ? { baselineProfile: input.baselineProfile } : {}),
    ...(input.candidateProfile ? { candidateProfile: input.candidateProfile } : {}),
    ...(input.comparison ? { comparison: input.comparison } : {}),
    recommendation,
    ...(input.taskSpecificRecommendation ? { taskSpecificRecommendation: input.taskSpecificRecommendation } : {}),
    measurementProvenance: { ...(input.measurementProvenance ?? {}) },
    actualCost: input.actualCost ?? { value: null, provenance: "NOT_EXPOSED" as const },
    criticalLimits: { ...(input.criticalLimits ?? {}) },
  };
  // V1.8's digest covers only its evidence body; do not embed that intermediate
  // digest in the V1.9 body or validation would hash a different object.
  const { packageSha256: _baseDigest, ...baseEvidence } = base;
  const body = { ...baseEvidence, status, reasons: [...new Set([...base.reasons, ...reasons])], v19 };
  return { ...body, packageSha256: hash(body) } as V19PromotionPackage;
}

export function validateV19PromotionPackage(pkg: V19PromotionPackage): { status: PromotionStatus; valid: boolean; reasons: string[]; packageSha256: string } {
  const { packageSha256, ...body } = pkg;
  const base = validatePromotionPackage(pkg);
  const reasons = [...new Set([...base.reasons, ...(pkg.reasons ?? []), ...independentReviewReasons(pkg.independentReview)])];
  const v19 = pkg.v19 as unknown as Record<string, unknown> | null;
  const validV19 = v19 !== null && typeof v19 === "object" && !Array.isArray(v19);
  if (!validV19) reasons.push("v19 evidence is missing or malformed");
  else {
    if (typeof v19.artifactRoot !== "string" || v19.artifactRoot.trim() === "") reasons.push("artifactRoot evidence is missing");
    else reasons.push(...artifactPathReasons(v19.artifactRoot, [...(pkg.changedFiles ?? []).map((file) => file.path), ...(pkg.patch ? [pkg.patch.path] : [])]));
    if (!Array.isArray(v19.repeatResults)) reasons.push("repeatResults evidence is missing");
    else {
      reasons.push(...repeatReasons(v19.repeatResults as V19RepeatResult[]));
      if (!Number.isInteger(v19.minimumRepeats) || (v19.minimumRepeats as number) < 1 || v19.repeatResults.length < (v19.minimumRepeats as number)) reasons.push("repeat evidence is insufficient");
    }
    if (!Array.isArray(v19.heldOutResults) || v19.heldOutResults.length === 0) reasons.push("held-out result is missing or empty");
    else for (const [index, row] of v19.heldOutResults.entries()) {
      if (row !== null && typeof row === "object" && !Array.isArray(row)) reasons.push(...heldOutIdentityReasons(row as Record<string, unknown>, index));
      else reasons.push(`held-out result ${index + 1} is malformed`);
    }
    reasons.push(...provenanceReasons(v19.measurementProvenance as Record<string, MeasurementProvenance | string> | undefined));
    const actualCost = v19.actualCost as V19PromotionPackage["v19"]["actualCost"] | undefined;
    if (!actualCost || typeof actualCost !== "object") reasons.push("actualCost evidence is missing");
    else if (!PROVENANCES.has(actualCost.provenance) || (actualCost.value === null ? !(actualCost.provenance === "NOT_EXPOSED" || actualCost.provenance === "NOT_MEASURED") : !ACTUAL_COST_PROVENANCES.has(actualCost.provenance) || !finiteNonNegative(actualCost.value))) reasons.push("actualCost is malformed");
    if (v19.criticalLimits === null || typeof v19.criticalLimits !== "object" || Array.isArray(v19.criticalLimits)) reasons.push("critical limits evidence is missing");
  }
  const comparison = (validV19 ? v19.comparison : undefined) as Record<string, unknown> | undefined;
  if (validV19 && v19.recommendation === "CANDIDATE_ACCEPTED") {
    if (comparison?.status !== "CANDIDATE_ACCEPTED") reasons.push("candidate comparison status is not CANDIDATE_ACCEPTED");
    reasons.push(...comparisonEvidenceReasons(comparison));
  }
  if (pkg.status === "READY_FOR_REVIEW" && pkg.v19?.recommendation !== "CANDIDATE_ACCEPTED") reasons.push("READY_FOR_REVIEW requires CANDIDATE_ACCEPTED recommendation");
  const actual = hash(body);
  if (actual !== packageSha256) reasons.push("package SHA-256 does not match its content");
  const valid = reasons.length === 0 && pkg.status === "READY_FOR_REVIEW" && base.valid;
  return { status: valid ? "READY_FOR_REVIEW" : pkg.status, valid, reasons, packageSha256: actual };
}

// Explicit V1.9 aliases keep call sites readable alongside the V1.8 contract.
export const buildPromotionPackageV19 = buildV19PromotionPackage;
export const validatePromotionPackageV19 = validateV19PromotionPackage;
