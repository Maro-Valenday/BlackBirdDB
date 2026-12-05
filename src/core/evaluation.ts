/** Reproducible offline evaluation primitives for retrieval and tool choice. */
import { canonicalJson, sha256Hex } from "./text.ts";

export const EVALUATION_SCHEMA_VERSION = 2;
export const EVALUATION_STATUSES = ["PASS", "FAIL", "BLOCKED", "INCONCLUSIVE"] as const;
export type EvaluationStatus = (typeof EVALUATION_STATUSES)[number];

// The evaluator is deliberately versioned independently from the result schema.
// A stored report must say which split rule produced it before it can be used as
// evidence for a later promotion decision.
export const EXPERIENCE_EVALUATION_ALGORITHM_VERSION = "verified-experience-loop-v1-hardening-1";
export const EXPERIENCE_SPLIT_SEED = "verified-experience-loop-v1-split-seed-1";
export const EXPERIENCE_SPLIT_ALGORITHM = "sha256(fingerprint)%10-v1";
export const EXPERIENCE_SKILL_PROMOTION_THRESHOLDS = Object.freeze({
  minimum_held_out_cases: 3,
  minimum_recommended_held_out_cases: 3,
  minimum_held_out_precision: 1,
  maximum_inapplicable_rate: 0,
  maximum_stale_rate: 0,
  maximum_wrong_scope_rate: 0,
});

export function experienceSplitForFingerprint(fingerprint: string): "build" | "tuning" | "held_out" {
  if (typeof fingerprint !== "string" || fingerprint.trim() === "") throw new Error("task fingerprint is required for deterministic split assignment");
  // Keep the V1 assignment stable. The seed is recorded as part of the
  // manifest so a future algorithm cannot silently reinterpret old reports.
  const bucket = Number.parseInt(sha256Hex(fingerprint).slice(0, 8), 16) % 10;
  return bucket < 5 ? "build" : bucket < 7 ? "tuning" : "held_out";
}

export interface RetrievalCase {
  id: string;
  query: string;
  relevant: string[];
  ranked: string[];
  forbidden?: string[];
  stale?: string[];
  wrongScope?: string[];
}

export interface RetrievalMetrics {
  cases: number;
  recall_at_1: number | null;
  recall_at_5: number | null;
  mrr: number | null;
  ndcg_at_5: number | null;
  precision_at_5: number | null;
  wrong_scope_rate: number | null;
  stale_top_rate: number | null;
  forbidden_top_rate: number | null;
  missing_relevant_cases: string[];
}

export interface RetrievalEvaluationReport {
  suite: "retrieval";
  schema_version: number;
  corpus_id: string;
  corpus_kind: "synthetic" | "real_world";
  corpus_sha256: string;
  held_out: true;
  status: EvaluationStatus;
  metrics: RetrievalMetrics;
  thresholds: Record<string, number>;
  cases: Array<{ id: string; first_relevant_rank: number | null; top5: string[]; relevant: string[]; wrong_scope: boolean; stale_top: boolean; forbidden_top: boolean }>;
  limitations: string[];
}

export interface ToolSelectionCase {
  id: string;
  allowedTools: string[];
  minimumCalls: number;
  maximumCalls: number;
  expectedOrder?: string[];
  constraintsSatisfied: boolean;
  outcomeQuality: number;
  groundTruth: {
    source: "manual" | "fixture" | "test" | "independent";
    reference: string;
  };
}

export interface ToolSelectionDecision {
  caseId: string;
  calls: string[];
  constraintsSatisfied: boolean;
  outcomeQuality: number;
}

export interface ToolSelectionReport {
  suite: "model_tool_selection";
  schema_version: number;
  corpus_id: string;
  corpus_kind: "synthetic" | "real_world";
  corpus_sha256: string;
  fixture_kind: "offline";
  held_out: true;
  status: EvaluationStatus;
  metrics: { cases: number; valid_choice_rate: number | null; order_accuracy: number | null; constraint_rate: number | null; outcome_quality: number | null; extra_call_rate: number | null };
  thresholds: { valid_choice_rate: number; order_accuracy: number; constraint_rate: number; outcome_quality: number; extra_call_rate: number };
  ground_truth: Array<{ id: string; source: ToolSelectionCase["groundTruth"]["source"]; reference: string }>;
  real_provider_e2e: "BLOCKED" | "MEASURED";
  limitations: string[];
}

export interface ExperienceSkillCase {
  id: string;
  taskId: string;
  planId?: string;
  runId?: string;
  analysisId?: string;
  independenceKey?: string;
  logicalTaskKey?: string;
  taskFingerprint: string;
  split: "build" | "tuning" | "held_out";
  project: string;
  rootKey: string;
  taskClass?: string[];
  successCriteria?: string[];
  limitations?: string[];
  evidenceRefs?: string[];
  applicable: boolean;
  recommended: boolean;
  recommendationSource?: "verified_retrieval" | "evaluation_only";
  scopeMatched: boolean;
  fresh: boolean;
  preconditionsMet: boolean;
  expectedSteps: string[];
  observedSteps: string[];
  outcome: "PASS" | "FAIL" | "UNVERIFIED" | "NOT_APPLICABLE";
  objectiveEvidence: boolean;
  applied: boolean;
  independent: boolean;
  source: "registered" | "fixture" | "synthetic";
  attempts: number;
  provenanceComplete?: boolean;
  contextBytes?: number;
  durationMs?: number;
  providerTokens?: number;
}

export interface ExperienceSkillReport {
  suite: "verified_experience";
  schema_version: number;
  evaluation_algorithm_version: string;
  split_algorithm: string;
  split_seed: string;
  corpus_id: string;
  corpus_kind: "synthetic" | "real_world";
  corpus_sha256: string;
  held_out: true;
  status: EvaluationStatus;
  promotion_eligible: boolean;
  real_provider_e2e: "BLOCKED" | "MEASURED";
  baseline_comparison: "NOT_MEASURED" | "MEASURED";
  procedure_replay: "NOT_MEASURED" | "OBSERVED";
  metrics: {
    eligible_episodes: number;
    independent_task_ids: number;
    independent_task_bundles: number;
    candidate_count: number;
    verified_candidate_rate: number | null;
    held_out_cases: number;
    recommended_held_out_cases: number;
    held_out_precision: number | null;
    recall_at_k: number | null;
    inapplicable_recommendation_rate: number | null;
    stale_recommendation_rate: number | null;
    wrong_scope_rate: number | null;
    failed_verified_cases: number;
    unverified_success_claims: number;
    incomplete_held_out_cases: number;
    unproven_recommendations: number;
    retry_count: number;
    context_bytes: number | null;
    observed_duration_ms: number | null;
    provider_tokens: number | null;
  };
  thresholds: Record<string, number>;
  splits: { build: number; tuning: number; held_out: number; leakage: string[] };
  cases: Array<{
    id: string;
    task_id: string;
    independence_key: string | null;
    plan_id: string | null;
    run_id: string | null;
    analysis_id: string | null;
    logical_task_key: string | null;
    task_fingerprint: string;
    split: string;
    scope: { project: string; root_key: string };
    task_class: string[];
    success_criteria: string[];
    actions: { expected: string[]; observed: string[]; match: boolean };
    recommendation: { offered: boolean; source: ExperienceSkillCase["recommendationSource"] };
    outcome: string;
    objective_evidence: boolean;
    provenance_complete: boolean;
    eligible: boolean;
    evidence_refs: string[];
    source: ExperienceSkillCase["source"];
    limitations: string[];
  }>;
  limitations: string[];
}

export interface EvaluationGateResult {
  status: EvaluationStatus;
  baseline: { retrieval: RetrievalMetrics | null; selection: ToolSelectionReport["metrics"] | null; skills: ExperienceSkillReport["metrics"] | null };
  candidate: { retrieval: RetrievalMetrics | null; selection: ToolSelectionReport["metrics"] | null; skills: ExperienceSkillReport["metrics"] | null };
  reasons: string[];
  production_action: "KEEP_BASELINE" | "NO_CHANGE";
}

function mean(values: number[]): number | null {
  return values.length === 0 ? null : Number((values.reduce((a, b) => a + b, 0) / values.length).toFixed(6));
}

function corpusHash(cases: readonly unknown[]): string {
  return sha256Hex(canonicalJson(cases));
}

function experienceCaseCorpusHash(cases: readonly ExperienceSkillCase[]): string {
  const identity = cases.map((item) => ({
    id: item.id,
    task_id: item.taskId,
    plan_id: item.planId ?? null,
    run_id: item.runId ?? null,
    analysis_id: item.analysisId ?? null,
    independence_key: item.independenceKey ?? null,
    logical_task_key: item.logicalTaskKey ?? null,
    task_fingerprint: item.taskFingerprint,
    split: item.split,
    project: item.project,
    root_key: item.rootKey,
    task_class: item.taskClass ?? [],
    success_criteria: item.successCriteria ?? [],
    limitations: item.limitations ?? [],
    evidence_refs: [...(item.evidenceRefs ?? [])].sort(),
    recommendation_source: item.recommendationSource ?? null,
    source: item.source,
  }));
  identity.sort((left, right) => canonicalJson(left).localeCompare(canonicalJson(right)));
  return corpusHash({
    algorithm: EXPERIENCE_EVALUATION_ALGORITHM_VERSION,
    split_algorithm: EXPERIENCE_SPLIT_ALGORITHM,
    split_seed: EXPERIENCE_SPLIT_SEED,
    cases: identity,
  });
}

function retrievalCorpusHash(cases: readonly RetrievalCase[]): string {
  return corpusHash(cases.map(({ id, query, relevant, forbidden, stale, wrongScope }) => ({ id, query, relevant, forbidden, stale, wrongScope })));
}

function ndcg(relevant: Set<string>, ranked: readonly string[], k: number): number {
  const dcg = ranked.slice(0, k).reduce((sum, id, index) => sum + (relevant.has(id) ? 1 / Math.log2(index + 2) : 0), 0);
  const ideal = Math.min(k, relevant.size);
  const idcg = Array.from({ length: ideal }, (_, index) => 1 / Math.log2(index + 2)).reduce((a, b) => a + b, 0);
  return idcg === 0 ? 0 : dcg / idcg;
}

export function evaluateRetrieval(cases: readonly RetrievalCase[], options: { corpusId: string; corpusKind: "synthetic" | "real_world"; thresholds?: Partial<RetrievalMetrics> } ): RetrievalEvaluationReport {
  const details = cases.map((item) => {
    const relevant = new Set(item.relevant);
    const first = item.ranked.findIndex((id) => relevant.has(id));
    const top = item.ranked.slice(0, 5);
    return {
      id: item.id,
      first_relevant_rank: first < 0 ? null : first + 1,
      top5: top,
      relevant: item.relevant,
      wrong_scope: (item.wrongScope ?? []).some((id) => top.includes(id)),
      stale_top: (item.stale ?? []).some((id) => top.includes(id)),
      forbidden_top: (item.forbidden ?? []).some((id) => top.includes(id)),
    };
  });
  const recall = (k: number): number | null => mean(cases.map((item) => item.relevant.length === 0 ? 1 : item.ranked.slice(0, k).some((id) => item.relevant.includes(id)) ? 1 : 0));
  const mrr = mean(details.map((item) => item.first_relevant_rank === null ? 0 : 1 / item.first_relevant_rank));
  const precision = mean(cases.map((item) => item.ranked.slice(0, 5).filter((id) => item.relevant.includes(id)).length / 5));
  const metrics: RetrievalMetrics = {
    cases: cases.length,
    recall_at_1: recall(1), recall_at_5: recall(5), mrr,
    ndcg_at_5: mean(cases.map((item) => ndcg(new Set(item.relevant), item.ranked, 5))),
    precision_at_5: precision,
    wrong_scope_rate: cases.length === 0 ? null : details.filter((item) => item.wrong_scope).length / cases.length,
    stale_top_rate: cases.length === 0 ? null : details.filter((item) => item.stale_top).length / cases.length,
    forbidden_top_rate: cases.length === 0 ? null : details.filter((item) => item.forbidden_top).length / cases.length,
    missing_relevant_cases: details.filter((item) => item.first_relevant_rank === null).map((item) => item.id),
  };
  const thresholds: Record<string, number> = {
    recall_at_1: 0, recall_at_5: 0.8, mrr: 0.5, ndcg_at_5: 0.5, precision_at_5: 0.2,
    wrong_scope_rate: 0, stale_top_rate: 0, forbidden_top_rate: 0,
    ...options.thresholds,
  };
  const failed = Object.entries(thresholds).some(([key, minimum]) => {
    const actual = metrics[key as keyof RetrievalMetrics];
    if (typeof actual !== "number") return false;
    if (key.endsWith("_rate") && ["wrong_scope_rate", "stale_top_rate", "forbidden_top_rate"].includes(key)) return actual > minimum;
    return actual < minimum;
  });
  return {
    suite: "retrieval", schema_version: EVALUATION_SCHEMA_VERSION, corpus_id: options.corpusId, corpus_kind: options.corpusKind,
    corpus_sha256: retrievalCorpusHash(cases), held_out: true, status: cases.length === 0 ? "INCONCLUSIVE" : failed ? "FAIL" : "PASS",
    metrics, thresholds, cases: details,
    limitations: ["The harness measures supplied ranked ids and does not infer semantic relevance.", "Synthetic and real-world corpora must be reported separately."],
  };
}

function samePrefix(actual: readonly string[], expected: readonly string[]): boolean {
  return expected.length === 0 || expected.every((item, index) => actual[index] === item);
}

function hasUnjustifiedRepeat(calls: readonly string[], expectedOrder: readonly string[] | undefined): boolean {
  const expectedCounts = new Map<string, number>();
  for (const tool of expectedOrder ?? []) expectedCounts.set(tool, (expectedCounts.get(tool) ?? 0) + 1);
  const actualCounts = new Map<string, number>();
  for (const tool of calls) actualCounts.set(tool, (actualCounts.get(tool) ?? 0) + 1);
  return [...actualCounts].some(([tool, count]) => count > 1 && count > (expectedCounts.get(tool) ?? 0));
}

export function evaluateToolSelection(cases: readonly ToolSelectionCase[], decisions: readonly ToolSelectionDecision[], options: { corpusId?: string; corpusKind?: "synthetic" | "real_world"; realProviderAvailable?: boolean; thresholds?: Partial<ToolSelectionReport["thresholds"]> } = {}): ToolSelectionReport {
  const byId = new Map(decisions.map((item) => [item.caseId, item]));
  const valid: number[] = [];
  const order: number[] = [];
  const constraints: number[] = [];
  const quality: number[] = [];
  const extra: number[] = [];
  for (const item of cases) {
    const decision = byId.get(item.id);
    const calls = decision?.calls ?? [];
    const unjustifiedRepeat = hasUnjustifiedRepeat(calls, item.expectedOrder);
    valid.push(calls.length >= item.minimumCalls && calls.length <= item.maximumCalls && !unjustifiedRepeat && calls.every((call) => item.allowedTools.includes(call)) ? 1 : 0);
    order.push(item.expectedOrder === undefined ? 1 : samePrefix(calls, item.expectedOrder) ? 1 : 0);
    constraints.push(decision?.constraintsSatisfied === true && item.constraintsSatisfied ? 1 : 0);
    quality.push(Math.max(0, Math.min(1, decision?.outcomeQuality ?? 0)));
    extra.push(calls.length > item.maximumCalls || unjustifiedRepeat ? 1 : 0);
  }
  const metrics = { cases: cases.length, valid_choice_rate: mean(valid), order_accuracy: mean(order), constraint_rate: mean(constraints), outcome_quality: mean(quality), extra_call_rate: mean(extra) };
  const thresholds = {
    valid_choice_rate: 0.8,
    order_accuracy: 0.8,
    constraint_rate: 0.8,
    outcome_quality: 0.8,
    extra_call_rate: 0,
    ...options.thresholds,
  };
  const failed = Object.entries(thresholds).some(([key, minimum]) => {
    const actual = metrics[key as keyof typeof metrics];
    if (typeof actual !== "number" || !Number.isFinite(actual)) return true;
    return key === "extra_call_rate" ? actual > minimum : actual < minimum;
  });
  return {
    suite: "model_tool_selection", schema_version: EVALUATION_SCHEMA_VERSION,
    corpus_id: options.corpusId ?? "bbdb-tool-selection-offline-v1", corpus_kind: options.corpusKind ?? "synthetic", corpus_sha256: corpusHash(cases),
    fixture_kind: "offline", held_out: true,
    status: cases.length === 0 ? "INCONCLUSIVE" : failed ? "FAIL" : "PASS",
    metrics, thresholds,
    ground_truth: cases.map((item) => ({ id: item.id, source: item.groundTruth.source, reference: item.groundTruth.reference })),
    real_provider_e2e: options.realProviderAvailable === true ? "MEASURED" : "BLOCKED",
    limitations: ["Offline decisions are fixtures, not evidence of a model's behavior.", "No provider billing or model token usage is inferred."],
  };
}

export function evaluateExperienceSkills(cases: readonly ExperienceSkillCase[], options: { corpusId: string; corpusKind: "synthetic" | "real_world"; candidateCount?: number; verifiedCandidateCount?: number; thresholds?: { minimumHeldOutCases?: number; minimumHeldOutPrecision?: number; maximumInapplicableRate?: number; maximumStaleRate?: number; maximumWrongScopeRate?: number } } ): ExperienceSkillReport {
  const boundedThreshold = (value: number | undefined, fallback: number, minimum: number, maximum: number, name: string): number => {
    const selected = value ?? fallback;
    if (!Number.isFinite(selected) || selected < minimum || selected > maximum) throw new Error(`${name} must be from ${minimum} through ${maximum}`);
    return selected;
  };
  const minimumHeldOutCases = boundedThreshold(options.thresholds?.minimumHeldOutCases, EXPERIENCE_SKILL_PROMOTION_THRESHOLDS.minimum_held_out_cases, EXPERIENCE_SKILL_PROMOTION_THRESHOLDS.minimum_held_out_cases, 50, "minimumHeldOutCases");
  const thresholds = {
    minimum_held_out_cases: minimumHeldOutCases,
    minimum_recommended_held_out_cases: minimumHeldOutCases,
    minimum_held_out_precision: boundedThreshold(options.thresholds?.minimumHeldOutPrecision, EXPERIENCE_SKILL_PROMOTION_THRESHOLDS.minimum_held_out_precision, EXPERIENCE_SKILL_PROMOTION_THRESHOLDS.minimum_held_out_precision, EXPERIENCE_SKILL_PROMOTION_THRESHOLDS.minimum_held_out_precision, "minimumHeldOutPrecision"),
    maximum_inapplicable_rate: boundedThreshold(options.thresholds?.maximumInapplicableRate, EXPERIENCE_SKILL_PROMOTION_THRESHOLDS.maximum_inapplicable_rate, EXPERIENCE_SKILL_PROMOTION_THRESHOLDS.maximum_inapplicable_rate, EXPERIENCE_SKILL_PROMOTION_THRESHOLDS.maximum_inapplicable_rate, "maximumInapplicableRate"),
    maximum_stale_rate: boundedThreshold(options.thresholds?.maximumStaleRate, EXPERIENCE_SKILL_PROMOTION_THRESHOLDS.maximum_stale_rate, EXPERIENCE_SKILL_PROMOTION_THRESHOLDS.maximum_stale_rate, EXPERIENCE_SKILL_PROMOTION_THRESHOLDS.maximum_stale_rate, "maximumStaleRate"),
    maximum_wrong_scope_rate: boundedThreshold(options.thresholds?.maximumWrongScopeRate, EXPERIENCE_SKILL_PROMOTION_THRESHOLDS.maximum_wrong_scope_rate, EXPERIENCE_SKILL_PROMOTION_THRESHOLDS.maximum_wrong_scope_rate, EXPERIENCE_SKILL_PROMOTION_THRESHOLDS.maximum_wrong_scope_rate, "maximumWrongScopeRate"),
  };
  const leakage: string[] = [];
  const splitByTask = new Map<string, Set<string>>();
  const splitByFingerprint = new Map<string, Set<string>>();
  const splitByIndependentTask = new Map<string, Set<string>>();
  const splitByLogicalTask = new Map<string, Set<string>>();
  const taskCounts = new Map<string, number>();
  const fingerprintCounts = new Map<string, number>();
  const independentCounts = new Map<string, number>();
  const logicalCounts = new Map<string, number>();
  const runCounts = new Map<string, number>();
  const analysisCounts = new Map<string, number>();
  const evidenceOwners = new Map<string, string[]>();
  const scopes = new Set<string>();
  const addSplit = (map: Map<string, Set<string>>, key: string, split: string): void => {
    const splits = map.get(key) ?? new Set<string>();
    splits.add(split);
    map.set(key, splits);
  };
  const count = (map: Map<string, number>, key: string): void => map.set(key, (map.get(key) ?? 0) + 1);
  const logicalKey = (item: ExperienceSkillCase): string => {
    const explicit = item.logicalTaskKey?.trim();
    if (explicit) return explicit;
    const independent = item.independenceKey?.trim();
    if (independent) return independent;
    return item.taskFingerprint;
  };
  const scoped = (item: ExperienceSkillCase, value: string): string => `${item.project}\u0000${item.rootKey}\u0000${value}`;
  const validRecommendationSource = (item: ExperienceSkillCase): boolean => item.recommendationSource === "verified_retrieval" || item.recommendationSource === "evaluation_only";
  for (const item of cases) {
    if (!item.id.trim() || !item.taskId.trim() || !item.taskFingerprint.trim() || !item.project.trim() || !item.rootKey.trim()) leakage.push(`missing_case_identity:${item.id || "unknown"}`);
    if (item.source === "registered" && item.independent) {
      if (!/^[a-f0-9]{64}$/u.test(item.taskFingerprint)) leakage.push(`invalid_task_fingerprint:${item.id}`);
      else if (item.split !== experienceSplitForFingerprint(item.taskFingerprint)) leakage.push(`split_assignment_mismatch:${item.id}`);
    }
    const scopedTask = scoped(item, item.taskId);
    const scopedFingerprint = scoped(item, item.taskFingerprint);
    const scopedIndependent = scoped(item, item.independenceKey ?? item.analysisId ?? item.taskFingerprint);
    const scopedLogical = scoped(item, logicalKey(item));
    scopes.add(`${item.project}\u0000${item.rootKey}`);
    addSplit(splitByTask, scopedTask, item.split);
    addSplit(splitByFingerprint, scopedFingerprint, item.split);
    addSplit(splitByIndependentTask, scopedIndependent, item.split);
    addSplit(splitByLogicalTask, scopedLogical, item.split);
    count(taskCounts, scopedTask);
    count(fingerprintCounts, scopedFingerprint);
    count(independentCounts, scopedIndependent);
    count(logicalCounts, scopedLogical);
    if (item.runId?.trim()) count(runCounts, scoped(item, item.runId));
    if (item.analysisId?.trim()) count(analysisCounts, scoped(item, item.analysisId));
    const refs = item.evidenceRefs ?? [];
    if (new Set(refs).size !== refs.length) leakage.push(`duplicate_evidence_ref_within_case:${item.id}`);
    for (const ref of refs) {
      if (!ref.trim()) leakage.push(`missing_evidence_ref:${item.id}`);
      const owners = evidenceOwners.get(ref) ?? [];
      owners.push(item.id);
      evidenceOwners.set(ref, owners);
    }
    if (options.corpusKind === "real_world") {
      const provenanceOkay = item.source === "registered" && item.provenanceComplete === true
        && typeof item.planId === "string" && item.planId.trim() !== ""
        && typeof item.runId === "string" && item.runId.trim() !== ""
        && typeof item.analysisId === "string" && item.analysisId.trim() !== ""
        && refs.length > 0 && refs.every((ref) => /^evidence_[a-z0-9_-]+$/u.test(ref));
      if (!provenanceOkay) leakage.push(`missing_provenance:${item.id}`);
      if (item.split === "held_out" && (!item.objectiveEvidence || !item.preconditionsMet || item.outcome === "UNVERIFIED")) leakage.push(`incomplete_case:${item.id}`);
      if (item.recommended && !validRecommendationSource(item)) leakage.push(`unproven_recommendation:${item.id}`);
    }
  }
  if (scopes.size > 1) leakage.push("mixed_evaluation_scope");
  for (const [taskId, splits] of splitByTask) {
    if (splits.size > 1) leakage.push(`task_split:${taskId}`);
    if ((taskCounts.get(taskId) ?? 0) > 1) leakage.push(`duplicate_task_id:${taskId}`);
  }
  for (const [fingerprint, splits] of splitByFingerprint) {
    if (splits.size > 1) leakage.push(`fingerprint_split:${fingerprint}`);
    if ((fingerprintCounts.get(fingerprint) ?? 0) > 1) leakage.push(`duplicate_task_fingerprint:${fingerprint}`);
  }
  for (const [task, splits] of splitByIndependentTask) {
    if (splits.size > 1) leakage.push(`independent_task_split:${task}`);
    if ((independentCounts.get(task) ?? 0) > 1) leakage.push(`duplicate_independence_key:${task}`);
  }
  for (const [task, splits] of splitByLogicalTask) {
    if (splits.size > 1) leakage.push(`logical_task_split:${task}`);
    if ((logicalCounts.get(task) ?? 0) > 1) leakage.push(`duplicate_logical_task:${task}`);
  }
  for (const [run, countValue] of runCounts) if (countValue > 1) leakage.push(`duplicate_run:${run}`);
  for (const [analysis, countValue] of analysisCounts) if (countValue > 1) leakage.push(`duplicate_analysis:${analysis}`);
  for (const [ref, owners] of evidenceOwners) if (new Set(owners).size > 1) leakage.push(`duplicate_evidence_ref:${ref}`);
  if (cases.length !== new Set(cases.map((item) => item.id)).size) leakage.push("duplicate_case_id");
  const heldOut = cases.filter((item) => item.split === "held_out");
  const distinctHeldOut = [...new Map(heldOut.map((item) => [scoped(item, logicalKey(item)), item])).values()];
  const recommended = distinctHeldOut.filter((item) => item.recommended);
  const stepsMatch = (item: ExperienceSkillCase): boolean => canonicalJson(item.expectedSteps) === canonicalJson(item.observedSteps);
  const recommendationIsProven = (item: ExperienceSkillCase): boolean => !item.recommended || options.corpusKind === "synthetic" || validRecommendationSource(item);
  const truePositive = recommended.filter((item) => recommendationIsProven(item) && item.applicable && item.scopeMatched && item.fresh && item.preconditionsMet
    && item.applied && stepsMatch(item) && item.outcome === "PASS" && item.objectiveEvidence && item.independent).length;
  const verifiedPass = recommended.filter((item) => recommendationIsProven(item) && item.applicable && item.scopeMatched && item.fresh && item.preconditionsMet && item.applied && stepsMatch(item) && item.outcome === "PASS" && item.objectiveEvidence && item.independent).length;
  const ratio = (numerator: number, denominator: number): number | null => denominator === 0 ? null : numerator / denominator;
  const observedDurations = cases.map((item) => item.durationMs).filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0);
  const providerTokenValues = cases.map((item) => item.providerTokens).filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0);
  const metrics = {
    eligible_episodes: new Set(cases.filter((item) => item.independent && item.source === "registered").map((item) => scoped(item, logicalKey(item)))).size,
    independent_task_ids: new Set(cases.filter((item) => item.independent).map((item) => item.taskId)).size,
    independent_task_bundles: new Set(cases.filter((item) => item.independent).map((item) => scoped(item, logicalKey(item)))).size,
    candidate_count: options.candidateCount ?? 0,
    verified_candidate_rate: ratio(options.verifiedCandidateCount ?? 0, options.candidateCount ?? 0),
    held_out_cases: distinctHeldOut.length,
    recommended_held_out_cases: recommended.length,
    held_out_precision: ratio(truePositive, recommended.length),
    recall_at_k: ratio(verifiedPass, heldOut.filter((item) => item.applicable).length),
    inapplicable_recommendation_rate: ratio(recommended.filter((item) => !item.applicable || !item.preconditionsMet).length, recommended.length),
    stale_recommendation_rate: ratio(recommended.filter((item) => !item.fresh).length, recommended.length),
    wrong_scope_rate: ratio(recommended.filter((item) => !item.scopeMatched).length, recommended.length),
    failed_verified_cases: recommended.filter((item) => item.applied && stepsMatch(item) && item.outcome === "FAIL" && item.objectiveEvidence).length,
    unverified_success_claims: recommended.filter((item) => item.applied && stepsMatch(item) && item.outcome === "PASS" && !item.objectiveEvidence).length,
    incomplete_held_out_cases: distinctHeldOut.filter((item) => !item.objectiveEvidence || !item.preconditionsMet || item.outcome === "UNVERIFIED").length,
    unproven_recommendations: recommended.filter((item) => !recommendationIsProven(item)).length,
    retry_count: cases.reduce((sum, item) => sum + Math.max(0, Math.trunc(item.attempts)), 0),
    context_bytes: cases.some((item) => item.contextBytes !== undefined) ? cases.reduce((sum, item) => sum + Math.max(0, Math.trunc(item.contextBytes ?? 0)), 0) : null,
    observed_duration_ms: observedDurations.length === 0 ? null : Number((observedDurations.reduce((a, b) => a + b, 0) / observedDurations.length).toFixed(3)),
    provider_tokens: providerTokenValues.length === 0 ? null : providerTokenValues.reduce((a, b) => a + b, 0),
  };
  const failed = metrics.held_out_cases < thresholds.minimum_held_out_cases
    || (metrics.held_out_precision ?? -1) < thresholds.minimum_held_out_precision
    || (metrics.inapplicable_recommendation_rate ?? 0) > thresholds.maximum_inapplicable_rate
    || (metrics.stale_recommendation_rate ?? 0) > thresholds.maximum_stale_rate
    || (metrics.wrong_scope_rate ?? 0) > thresholds.maximum_wrong_scope_rate
    || metrics.failed_verified_cases > 0
    || metrics.unverified_success_claims > 0;
  const status: EvaluationStatus = leakage.length > 0
    || distinctHeldOut.length < thresholds.minimum_held_out_cases
    || recommended.length < thresholds.minimum_recommended_held_out_cases
    ? "INCONCLUSIVE"
    : failed ? "FAIL" : "PASS";
  const registeredIndependentHeldout = distinctHeldOut.filter((item) => item.source === "registered" && item.provenanceComplete === true && recommendationIsProven(item) && item.independent && item.applied && stepsMatch(item) && item.outcome === "PASS" && item.objectiveEvidence && item.scopeMatched && item.fresh && item.preconditionsMet);
  const promotionEligible = status === "PASS" && options.corpusKind === "real_world" && registeredIndependentHeldout.length >= thresholds.minimum_held_out_cases && metrics.failed_verified_cases === 0 && metrics.unverified_success_claims === 0;
  return {
    suite: "verified_experience", schema_version: EVALUATION_SCHEMA_VERSION,
    evaluation_algorithm_version: EXPERIENCE_EVALUATION_ALGORITHM_VERSION, split_algorithm: EXPERIENCE_SPLIT_ALGORITHM, split_seed: EXPERIENCE_SPLIT_SEED,
    corpus_id: options.corpusId, corpus_kind: options.corpusKind,
    corpus_sha256: experienceCaseCorpusHash(cases),
    held_out: true, status, promotion_eligible: promotionEligible, real_provider_e2e: "BLOCKED", baseline_comparison: "NOT_MEASURED",
    procedure_replay: registeredIndependentHeldout.length > 0 ? "OBSERVED" : "NOT_MEASURED",
    metrics,
    thresholds,
    splits: { build: cases.filter((item) => item.split === "build").length, tuning: cases.filter((item) => item.split === "tuning").length, held_out: distinctHeldOut.length, leakage: [...new Set(leakage)] },
    cases: cases.map((item) => ({
      id: item.id,
      task_id: item.taskId,
      independence_key: item.independenceKey ?? null,
      plan_id: item.planId ?? null,
      run_id: item.runId ?? null,
      analysis_id: item.analysisId ?? null,
      logical_task_key: item.logicalTaskKey ?? null,
      task_fingerprint: item.taskFingerprint,
      split: item.split,
      scope: { project: item.project, root_key: item.rootKey },
      task_class: item.taskClass ?? [],
      success_criteria: item.successCriteria ?? [],
      actions: { expected: item.expectedSteps, observed: item.observedSteps, match: stepsMatch(item) },
      recommendation: { offered: item.recommended, source: item.recommendationSource },
      outcome: item.outcome,
      objective_evidence: item.objectiveEvidence,
      provenance_complete: item.provenanceComplete === true,
      eligible: item.independent && item.source === "registered" && item.provenanceComplete === true,
      evidence_refs: item.evidenceRefs ?? [],
       source: item.source,
      limitations: item.limitations ?? [],
    })),
    limitations: [
      "Offline replay scores recorded event sequences; it does not execute stored commands or establish causal improvement over a matched baseline.",
      "Synthetic and fixture cases can pass algorithm checks but are never eligible for skill promotion.",
      "Provider token usage is reported only from supplied provider telemetry; this suite does not infer savings.",
      `Evaluation algorithm ${EXPERIENCE_EVALUATION_ALGORITHM_VERSION} uses fixed split ${EXPERIENCE_SPLIT_ALGORITHM} with seed ${EXPERIENCE_SPLIT_SEED}.`,
      "A missing or duplicated task, run, analysis, logical task key, or evidence reference blocks an independent verdict.",
    ],
  };
}

export function unifiedEvaluationGate(input: { baselineRetrieval?: RetrievalEvaluationReport; candidateRetrieval?: RetrievalEvaluationReport; baselineSelection?: ToolSelectionReport; candidateSelection?: ToolSelectionReport; baselineSkills?: ExperienceSkillReport; candidateSkills?: ExperienceSkillReport; heldOutMatch?: boolean }): EvaluationGateResult {
  const reasons: string[] = [];
  const retrievalPair: [RetrievalEvaluationReport | undefined, RetrievalEvaluationReport | undefined] = [input.baselineRetrieval, input.candidateRetrieval];
  const selectionPair: [ToolSelectionReport | undefined, ToolSelectionReport | undefined] = [input.baselineSelection, input.candidateSelection];
  const skillPair: [ExperienceSkillReport | undefined, ExperienceSkillReport | undefined] = [input.baselineSkills, input.candidateSkills];
  const reports = [...retrievalPair, ...selectionPair, ...skillPair].filter((item): item is RetrievalEvaluationReport | ToolSelectionReport | ExperienceSkillReport => item !== undefined);
  const inconclusiveReasons: string[] = [];
  const failReasons: string[] = [];
  const blockedReasons: string[] = [];
  const checkPair = (label: string, pair: [RetrievalEvaluationReport | ToolSelectionReport | ExperienceSkillReport | undefined, RetrievalEvaluationReport | ToolSelectionReport | ExperienceSkillReport | undefined]): void => {
    const [baseline, candidate] = pair;
    if (baseline === undefined && candidate === undefined) return;
    if (baseline === undefined || candidate === undefined) {
      inconclusiveReasons.push(`${label} baseline and candidate reports are both required`);
      return;
    }
    if (baseline.held_out !== true || candidate.held_out !== true) inconclusiveReasons.push(`${label} reports must be explicitly held-out`);
    if (typeof baseline.corpus_id !== "string" || baseline.corpus_id === "" || typeof candidate.corpus_id !== "string" || candidate.corpus_id === "") inconclusiveReasons.push(`${label} reports must include a corpus id`);
    if (typeof baseline.corpus_sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(baseline.corpus_sha256) || typeof candidate.corpus_sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(candidate.corpus_sha256)) inconclusiveReasons.push(`${label} reports must include a SHA-256 corpus identity`);
    if (baseline.corpus_kind !== "synthetic" && baseline.corpus_kind !== "real_world") inconclusiveReasons.push(`${label} baseline corpus kind is invalid`);
    if (candidate.corpus_kind !== "synthetic" && candidate.corpus_kind !== "real_world") inconclusiveReasons.push(`${label} candidate corpus kind is invalid`);
    if (baseline.corpus_id !== candidate.corpus_id || baseline.corpus_sha256 !== candidate.corpus_sha256 || baseline.corpus_kind !== candidate.corpus_kind) {
      inconclusiveReasons.push(`${label} baseline and candidate corpus identity differs`);
    }
    if (baseline.status === "BLOCKED" || candidate.status === "BLOCKED") blockedReasons.push(`${label} evaluation is blocked`);
    if (label === "model/tool selection" && (baseline.real_provider_e2e === "BLOCKED" || candidate.real_provider_e2e === "BLOCKED")) blockedReasons.push("model/tool selection real provider E2E is blocked");
    if (label === "verified experience" && (baseline.real_provider_e2e === "BLOCKED" || candidate.real_provider_e2e === "BLOCKED")) blockedReasons.push("verified experience real provider E2E is blocked");
    if (baseline.status === "INCONCLUSIVE" || candidate.status === "INCONCLUSIVE") inconclusiveReasons.push(`${label} evaluation is inconclusive`);
    if (baseline.status === "FAIL" || candidate.status === "FAIL") failReasons.push(`${label} evaluation suite failed its thresholds`);
    if (label === "model/tool selection") {
      if (!Array.isArray(baseline.ground_truth) || !Array.isArray(candidate.ground_truth) || baseline.ground_truth.length === 0 || candidate.ground_truth.length === 0) {
        inconclusiveReasons.push("model/tool selection ground-truth provenance is required");
      }
    }
  };
  checkPair("retrieval", retrievalPair);
  checkPair("model/tool selection", selectionPair);
  checkPair("verified experience", skillPair);
  if (reports.length === 0) inconclusiveReasons.push("no evaluation suites supplied");
  if (input.heldOutMatch !== true) inconclusiveReasons.push("held-out corpus match was not explicitly confirmed");

  const compareAt = (label: string, baseline: number | null, candidate: number | null, direction: "higher" | "lower"): void => {
    if (baseline === null || candidate === null) { inconclusiveReasons.push(`${label} metric is unavailable`); return; }
    if (direction === "higher" && candidate < baseline) failReasons.push(`candidate reduced ${label}`);
    if (direction === "lower" && candidate > baseline) failReasons.push(`candidate increased ${label}`);
  };
  if (input.baselineRetrieval !== undefined && input.candidateRetrieval !== undefined) {
    const b = input.baselineRetrieval.metrics;
    const c = input.candidateRetrieval.metrics;
    for (const key of ["recall_at_1", "recall_at_5", "mrr", "ndcg_at_5", "precision_at_5"] as const) compareAt(`retrieval ${key}`, b[key], c[key], "higher");
    for (const key of ["wrong_scope_rate", "stale_top_rate", "forbidden_top_rate"] as const) compareAt(`retrieval ${key}`, b[key], c[key], "lower");
  }
  if (input.baselineSelection !== undefined && input.candidateSelection !== undefined) {
    const b = input.baselineSelection.metrics;
    const c = input.candidateSelection.metrics;
    for (const key of ["valid_choice_rate", "order_accuracy", "constraint_rate", "outcome_quality"] as const) compareAt(`selection ${key}`, b[key], c[key], "higher");
    compareAt("selection extra_call_rate", b.extra_call_rate, c.extra_call_rate, "lower");
  }
  if (input.baselineSkills !== undefined && input.candidateSkills !== undefined) {
    const b = input.baselineSkills.metrics;
    const c = input.candidateSkills.metrics;
    for (const key of ["held_out_precision", "recall_at_k"] as const) compareAt(`skill ${key}`, b[key], c[key], "higher");
    for (const key of ["inapplicable_recommendation_rate", "stale_recommendation_rate", "wrong_scope_rate"] as const) compareAt(`skill ${key}`, b[key], c[key], "lower");
  }
  reasons.push(...blockedReasons, ...inconclusiveReasons, ...failReasons);
  const status: EvaluationStatus = blockedReasons.length > 0 ? "BLOCKED" : inconclusiveReasons.length > 0 ? "INCONCLUSIVE" : failReasons.length > 0 ? "FAIL" : "PASS";
  return {
    status,
    baseline: { retrieval: input.baselineRetrieval?.metrics ?? null, selection: input.baselineSelection?.metrics ?? null, skills: input.baselineSkills?.metrics ?? null },
    candidate: { retrieval: input.candidateRetrieval?.metrics ?? null, selection: input.candidateSelection?.metrics ?? null, skills: input.candidateSkills?.metrics ?? null },
    reasons,
    production_action: status === "PASS" ? "KEEP_BASELINE" : "NO_CHANGE",
  };
}
