/** V1.8 multi-criteria efficiency measurements. Pure and side-effect free. */

export const QUALITY_METRICS = [
  "accuracy",
  "recall_at_1",
  "recall_at_5",
  "mrr",
  "task_success_rate",
  "correctness",
  "false_positive_rate",
] as const;

export const EFFICIENCY_METRICS = [
  "actions",
  "tool_calls",
  "inference_calls",
  "input_tokens",
  "context_bytes",
  "latency_ms",
  "repeated_work",
  "actual_cost",
  "estimated_cost",
] as const;

export type MeasurementStatus = "MEASURED" | "NOT_EXPOSED" | "NOT_MEASURED";
export type MeasurementProvenance = "SDK" | "MEASURED" | "ESTIMATE" | "EXTERNAL" | "NOT_EXPOSED" | "NOT_MEASURED";
export type MetricDirection = "maximize" | "minimize";
export type ComparisonStatus = "CANDIDATE_ACCEPTED" | "CANDIDATE_REJECTED" | "INCONCLUSIVE";

export interface ProvenancedMeasurement<T = number> {
  value: T | null;
  provenance: MeasurementProvenance;
  source?: string;
}

export interface EngineeringEfficiencyProfile {
  task_id: string;
  category: string;
  provider: string;
  model: string;
  thread_ids: string[];
  call_ids: string[];
  initial_state: Record<string, unknown> | null;
  final_result: Record<string, unknown> | null;
  verification: { status: "PASS" | "FAIL" | "NOT_MEASURED"; details: string[] };
  quality: Record<string, ProvenancedMeasurement<number>>;
  efficiency: {
    actions: ProvenancedMeasurement<number>;
    tool_calls: ProvenancedMeasurement<number>;
    inference_calls: ProvenancedMeasurement<number>;
    retries: ProvenancedMeasurement<number>;
    repeated_work: ProvenancedMeasurement<number>;
    latency_ms: ProvenancedMeasurement<number>;
    task_completion_time_ms: ProvenancedMeasurement<number>;
    prepared_utf16_code_units: ProvenancedMeasurement<number>;
    prepared_unicode_code_points: ProvenancedMeasurement<number>;
    prepared_utf8_bytes: ProvenancedMeasurement<number>;
    estimated_input_tokens: ProvenancedMeasurement<number>;
    input_tokens: ProvenancedMeasurement<number>;
    output_tokens: ProvenancedMeasurement<number>;
    cached_tokens: ProvenancedMeasurement<number>;
    actual_cost: ProvenancedMeasurement<number>;
    memory_records_used: ProvenancedMeasurement<number>;
    unique_context_utf8_bytes: ProvenancedMeasurement<number>;
    repeated_context_utf8_bytes: ProvenancedMeasurement<number>;
    repeated_context_segments: ProvenancedMeasurement<number>;
  };
  context_aggregation: "TASK_DEDUPLICATED" | "PER_OBSERVATION_SUM" | "NOT_MEASURED";
  safety: { status: "PASS" | "FAIL" | "NOT_MEASURED"; violations: string[] };
  provenance: Record<string, MeasurementProvenance>;
  observations: number;
}

export interface EngineeringProfileInput {
  task_id: string;
  category?: string;
  provider?: string;
  model?: string;
  thread_ids?: string[];
  call_ids?: string[];
  initial_state?: Record<string, unknown> | null;
  final_result?: Record<string, unknown> | null;
  verification?: EngineeringEfficiencyProfile["verification"];
  quality?: Record<string, ProvenancedMeasurement<number> | number | null>;
  observations?: EfficiencyObservation[];
  memory_records_used?: ProvenancedMeasurement<number> | number | null;
  safety?: EngineeringEfficiencyProfile["safety"];
  task_completion_time_ms?: ProvenancedMeasurement<number> | number | null;
}

export interface ContextMeasurement {
  prepared_utf16_code_units: number;
  prepared_unicode_code_points: number;
  prepared_utf8_bytes: number;
  estimated_input_tokens: number;
  estimated_input_tokens_status: "ESTIMATE";
  unique_utf8_bytes: number;
  repeated_utf8_bytes: number;
  repeated_segment_count: number;
  provider_input_tokens: number | null;
  provider_output_tokens: number | null;
  provider_cached_tokens: number | null;
  provider_usage_status: MeasurementStatus;
}

export interface EfficiencyObservation {
  actions?: number;
  tool_calls?: number;
  inference_calls?: number;
  retry_count?: number;
  repeated_work?: number;
  latency_ms?: number;
  task_completion_time_ms?: number;
  context_segments?: readonly string[];
  context?: ContextMeasurement;
  quality?: Record<string, number>;
  safety_violations?: string[];
  success?: boolean;
}

export interface TaskEfficiencyLedger {
  task_id: string;
  observations: EfficiencyObservation[];
  record(observation: EfficiencyObservation): void;
  aggregate(): EfficiencyObservation;
}

export interface MetricRule {
  name: string;
  direction: MetricDirection;
  minImprovement?: number;
  maxRegression?: number;
  required?: boolean;
}

export interface MetricOutcome {
  name: string;
  direction: MetricDirection;
  baseline: number | null;
  candidate: number | null;
  delta: number | null;
  status: "IMPROVED" | "REGRESSED" | "UNCHANGED" | "MISSING" | "INCONCLUSIVE";
  reason?: string;
}

export interface EfficiencyComparison {
  status: ComparisonStatus;
  quality: MetricOutcome[];
  efficiency: MetricOutcome[];
  safety: { status: "PASS" | "FAIL" | "NOT_MEASURED"; violations: string[] };
  pareto: { candidate_dominates: boolean; baseline_dominates: boolean; incomparable: boolean };
  reasons: string[];
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nonNegative(value: unknown, field: string): number {
  const result = finite(value);
  if (result === null || result < 0) throw new TypeError(`${field} must be a non-negative finite number`);
  return result;
}

/**
 * Measures the representation sent to a provider. Estimated tokens are a
 * planning estimate (UTF-8 bytes divided by four), never provider billing.
 * When segments are supplied, exact duplicate segments are counted once as
 * unique content and subsequent occurrences as repeated content.
 */
export function measureContext(
  value: string,
  segments: readonly string[] = [],
  provider: Partial<Pick<ContextMeasurement, "provider_input_tokens" | "provider_output_tokens" | "provider_cached_tokens">> = {},
): ContextMeasurement {
  if (typeof value !== "string") throw new TypeError("context must be a string");
  const prepared_utf8_bytes = Buffer.byteLength(value, "utf8");
  const unique = new Set<string>();
  let unique_utf8_bytes = 0;
  let repeated_utf8_bytes = 0;
  let repeated_segment_count = 0;
  for (const segment of segments) {
    if (typeof segment !== "string") throw new TypeError("context segments must be strings");
    const bytes = Buffer.byteLength(segment, "utf8");
    if (unique.has(segment)) {
      repeated_utf8_bytes += bytes;
      repeated_segment_count += 1;
    } else {
      unique.add(segment);
      unique_utf8_bytes += bytes;
    }
  }
  const providerValues = [provider.provider_input_tokens, provider.provider_output_tokens, provider.provider_cached_tokens];
  for (const item of providerValues) if (item !== undefined && item !== null) nonNegative(item, "provider token usage");
  const provider_usage_status: MeasurementStatus = providerValues.some((item) => item !== undefined && item !== null)
    ? "MEASURED"
    : "NOT_EXPOSED";
  return {
    prepared_utf16_code_units: value.length,
    prepared_unicode_code_points: Array.from(value).length,
    prepared_utf8_bytes,
    estimated_input_tokens: Math.ceil(prepared_utf8_bytes / 4),
    estimated_input_tokens_status: "ESTIMATE",
    unique_utf8_bytes: segments.length === 0 ? prepared_utf8_bytes : unique_utf8_bytes,
    repeated_utf8_bytes: segments.length === 0 ? 0 : repeated_utf8_bytes,
    repeated_segment_count,
    provider_input_tokens: provider.provider_input_tokens ?? null,
    provider_output_tokens: provider.provider_output_tokens ?? null,
    provider_cached_tokens: provider.provider_cached_tokens ?? null,
    provider_usage_status,
  };
}

function sum(observations: EfficiencyObservation[], field: keyof Pick<EfficiencyObservation, "actions" | "tool_calls" | "inference_calls" | "retry_count" | "repeated_work" | "latency_ms">): number | undefined {
  const values = observations.map((item) => item[field]).filter((item): item is number => item !== undefined);
  return values.length === 0 ? undefined : values.reduce((total, value) => total + nonNegative(value, field), 0);
}

function aggregateContext(observations: EfficiencyObservation[]): ContextMeasurement | undefined {
  const contexts = observations.map((item) => item.context).filter((item): item is ContextMeasurement => item !== undefined);
  if (contexts.length === 0) return undefined;
  const providerInput = contexts.every((item) => item.provider_input_tokens !== null)
    ? contexts.reduce((total, item) => total + (item.provider_input_tokens ?? 0), 0) : null;
  const providerOutput = contexts.every((item) => item.provider_output_tokens !== null)
    ? contexts.reduce((total, item) => total + (item.provider_output_tokens ?? 0), 0) : null;
  const providerCached = contexts.every((item) => item.provider_cached_tokens !== null)
    ? contexts.reduce((total, item) => total + (item.provider_cached_tokens ?? 0), 0) : null;
  const status: MeasurementStatus = providerInput === null && providerOutput === null && providerCached === null ? "NOT_EXPOSED" : "MEASURED";
  return {
    prepared_utf16_code_units: contexts.reduce((total, item) => total + item.prepared_utf16_code_units, 0),
    prepared_unicode_code_points: contexts.reduce((total, item) => total + item.prepared_unicode_code_points, 0),
    prepared_utf8_bytes: contexts.reduce((total, item) => total + item.prepared_utf8_bytes, 0),
    estimated_input_tokens: contexts.reduce((total, item) => total + item.estimated_input_tokens, 0),
    estimated_input_tokens_status: "ESTIMATE",
    unique_utf8_bytes: contexts.reduce((total, item) => total + item.unique_utf8_bytes, 0),
    repeated_utf8_bytes: contexts.reduce((total, item) => total + item.repeated_utf8_bytes, 0),
    repeated_segment_count: contexts.reduce((total, item) => total + item.repeated_segment_count, 0),
    provider_input_tokens: providerInput,
    provider_output_tokens: providerOutput,
    provider_cached_tokens: providerCached,
    provider_usage_status: status,
  };
}

function aggregateTaskContext(observations: EfficiencyObservation[]): { unique: number | null; repeated: number | null; repeatedSegments: number | null; mode: EngineeringEfficiencyProfile["context_aggregation"] } {
  const withContext = observations.filter((item) => item.context !== undefined);
  const withSegments = observations.filter((item) => Array.isArray(item.context_segments));
  if (withContext.length === 0 || withSegments.length !== withContext.length) return { unique: null, repeated: null, repeatedSegments: null, mode: "NOT_MEASURED" };
  const seen = new Set<string>();
  let unique = 0;
  let repeated = 0;
  let repeatedSegments = 0;
  for (const observation of withSegments) {
    for (const segment of observation.context_segments ?? []) {
      const bytes = Buffer.byteLength(segment, "utf8");
      if (seen.has(segment)) { repeated += bytes; repeatedSegments += 1; }
      else { seen.add(segment); unique += bytes; }
    }
  }
  return { unique, repeated, repeatedSegments, mode: "TASK_DEDUPLICATED" };
}

function explicitTaskCompletion(observations: EfficiencyObservation[]): ProvenancedMeasurement<number> {
  const values = observations.map((item) => item.task_completion_time_ms).filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  return values.length === 0 ? measurement(null, "NOT_MEASURED") : measurement(Math.max(...values), "MEASURED", "task completion observation");
}

export function createTaskEfficiencyLedger(taskId: string): TaskEfficiencyLedger {
  if (typeof taskId !== "string" || taskId.trim() === "") throw new TypeError("task_id is required");
  const observations: EfficiencyObservation[] = [];
  return {
    task_id: taskId,
    observations,
    record(observation) {
      if (observation === null || typeof observation !== "object") throw new TypeError("observation is required");
      for (const field of ["actions", "tool_calls", "inference_calls", "retry_count", "repeated_work", "latency_ms"] as const) {
        if (observation[field] !== undefined) nonNegative(observation[field], field);
      }
      observations.push(structuredClone(observation));
    },
    aggregate() {
      const safety = [...new Set(observations.flatMap((item) => item.safety_violations ?? []))];
      const qualities = observations.flatMap((item) => Object.entries(item.quality ?? []));
      const quality: Record<string, number> = {};
      for (const [name, value] of qualities) quality[name] = value;
      return {
        actions: sum(observations, "actions"), tool_calls: sum(observations, "tool_calls"), inference_calls: sum(observations, "inference_calls"),
        retry_count: sum(observations, "retry_count"), repeated_work: sum(observations, "repeated_work"), latency_ms: sum(observations, "latency_ms"),
        context: aggregateContext(observations), quality, safety_violations: safety, success: observations.length > 0 && observations.every((item) => item.success !== false),
      };
    },
  };
}

function compareMetric(rule: MetricRule, baseline: Record<string, unknown>, candidate: Record<string, unknown>): MetricOutcome {
  const before = finite(baseline[rule.name]);
  const after = finite(candidate[rule.name]);
  if (before === null || after === null) return { name: rule.name, direction: rule.direction, baseline: before, candidate: after, delta: null, status: rule.required === false ? "INCONCLUSIVE" : "MISSING", reason: "metric is not available" };
  const delta = after - before;
  const improvement = rule.direction === "maximize" ? delta : -delta;
  const maxRegression = rule.maxRegression ?? 0;
  const minImprovement = rule.minImprovement ?? 0;
  let status: MetricOutcome["status"] = improvement > 0
    ? (improvement < minImprovement ? "INCONCLUSIVE" : "IMPROVED")
    : improvement < 0 ? (improvement < -maxRegression ? "REGRESSED" : "UNCHANGED") : "UNCHANGED";
  if (status === "INCONCLUSIVE") return { name: rule.name, direction: rule.direction, baseline: before, candidate: after, delta, status, reason: `minimum improvement ${minImprovement} was not demonstrated` };
  return { name: rule.name, direction: rule.direction, baseline: before, candidate: after, delta, status };
}

export function compareEfficiency(input: {
  baseline: Record<string, unknown>;
  candidate: Record<string, unknown>;
  quality: MetricRule[];
  efficiency?: MetricRule[];
  baselineSafetyViolations?: string[];
  candidateSafetyViolations?: string[];
}): EfficiencyComparison {
  const quality = input.quality.map((rule) => compareMetric(rule, input.baseline, input.candidate));
  const efficiency = (input.efficiency ?? []).map((rule) => compareMetric(rule, input.baseline, input.candidate));
  const violations = [...new Set([...(input.baselineSafetyViolations ?? []), ...(input.candidateSafetyViolations ?? [])])];
  const safety = { status: violations.length === 0 ? "PASS" as const : "FAIL" as const, violations };
  const all = [...quality, ...efficiency];
  const valid = all.filter((item) => item.baseline !== null && item.candidate !== null);
  const candidateAtLeast = valid.length > 0 && valid.every((item) => item.status !== "REGRESSED");
  const candidateBetter = valid.some((item) => item.status === "IMPROVED");
  const baselineAtLeast = valid.length > 0 && valid.every((item) => item.status !== "IMPROVED");
  const baselineBetter = valid.some((item) => item.status === "REGRESSED");
  const reasons: string[] = [];
  if (violations.length > 0) reasons.push("safety gate failed");
  if (all.some((item) => item.status === "MISSING")) reasons.push("required metric missing");
  if (all.some((item) => item.status === "INCONCLUSIVE")) reasons.push("minimum improvement was not demonstrated");
  const status: ComparisonStatus = violations.length > 0 || all.some((item) => item.status === "REGRESSED" && (input.quality.some((rule) => rule.name === item.name && rule.maxRegression === undefined)))
    ? "CANDIDATE_REJECTED"
    : reasons.length > 0 || !candidateAtLeast ? "INCONCLUSIVE"
      : candidateBetter ? "CANDIDATE_ACCEPTED" : "INCONCLUSIVE";
  return { status, quality, efficiency, safety, pareto: { candidate_dominates: candidateAtLeast && candidateBetter, baseline_dominates: baselineAtLeast && baselineBetter, incomparable: !(candidateAtLeast && candidateBetter) && !(baselineAtLeast && baselineBetter) }, reasons };
}

function measurement(value: number | null | undefined, provenance: MeasurementProvenance, source?: string): ProvenancedMeasurement<number> {
  return { value: value === undefined ? null : value, provenance, ...(source === undefined ? {} : { source }) };
}

function observationMeasurement(value: number | undefined): ProvenancedMeasurement<number> {
  return measurement(value, value === undefined ? "NOT_MEASURED" : "MEASURED");
}

function providerMeasurement(value: number | null | undefined): ProvenancedMeasurement<number> {
  return measurement(value ?? null, value === undefined || value === null ? "NOT_EXPOSED" : "SDK", value === undefined || value === null ? "Codex SDK response contract" : "Codex SDK response");
}

function qualityMeasurements(observations: EfficiencyObservation[], input: EngineeringProfileInput): Record<string, ProvenancedMeasurement<number>> {
  const names = new Set<string>(Object.keys(input.quality ?? {}));
  for (const observation of observations) for (const name of Object.keys(observation.quality ?? {})) names.add(name);
  const result: Record<string, ProvenancedMeasurement<number>> = {};
  for (const name of names) {
    const supplied = input.quality?.[name];
    if (supplied !== undefined) {
      result[name] = typeof supplied === "object" && supplied !== null && "provenance" in supplied
        ? structuredClone(supplied as ProvenancedMeasurement<number>)
        : measurement(typeof supplied === "number" ? supplied : null, typeof supplied === "number" ? "EXTERNAL" : "NOT_MEASURED");
      continue;
    }
    const values = observations.map((item) => item.quality?.[name]).filter((value): value is number => typeof value === "number" && Number.isFinite(value));
    result[name] = measurement(values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length, values.length === 0 ? "NOT_MEASURED" : "MEASURED");
  }
  return result;
}

function provenanceForProfile(profile: EngineeringEfficiencyProfile): Record<string, MeasurementProvenance> {
  const result: Record<string, MeasurementProvenance> = {};
  for (const [name, value] of Object.entries(profile.quality)) result[`quality.${name}`] = value.provenance;
  for (const [name, value] of Object.entries(profile.efficiency)) result[`efficiency.${name}`] = value.provenance;
  return result;
}

/** Builds one task-level profile from every recorded planner/provider observation. */
export function createEngineeringEfficiencyProfile(input: EngineeringProfileInput): EngineeringEfficiencyProfile {
  if (typeof input.task_id !== "string" || input.task_id.trim() === "") throw new TypeError("task_id is required");
  const observations = (input.observations ?? []).map((item) => structuredClone(item));
  const aggregate = createTaskEfficiencyLedger(input.task_id);
  for (const observation of observations) aggregate.record(observation);
  const total = aggregate.aggregate();
  const context = total.context;
  const taskContext = aggregateTaskContext(observations);
  const explicitCompletion = input.task_completion_time_ms !== undefined
    ? (typeof input.task_completion_time_ms === "object" && input.task_completion_time_ms !== null && "provenance" in input.task_completion_time_ms
      ? structuredClone(input.task_completion_time_ms as ProvenancedMeasurement<number>)
      : measurement(typeof input.task_completion_time_ms === "number" ? input.task_completion_time_ms : null, typeof input.task_completion_time_ms === "number" ? "EXTERNAL" : "NOT_MEASURED"))
    : explicitTaskCompletion(observations);
  const safetyViolations = [...new Set([...(total.safety_violations ?? []), ...(input.safety?.violations ?? [])])];
  const safety = input.safety ?? { status: "NOT_MEASURED" as const, violations: safetyViolations };
  const profile: EngineeringEfficiencyProfile = {
    task_id: input.task_id,
    category: input.category ?? "unknown",
    provider: input.provider ?? "NOT_EXPOSED",
    model: input.model ?? "NOT_EXPOSED",
    thread_ids: [...new Set((input.thread_ids ?? []).map(String))],
    call_ids: [...new Set((input.call_ids ?? []).map(String))],
    initial_state: input.initial_state ?? null,
    final_result: input.final_result ?? null,
    verification: input.verification ?? { status: "NOT_MEASURED", details: [] },
    quality: qualityMeasurements(observations, input),
    efficiency: {
      actions: observationMeasurement(total.actions),
      tool_calls: observationMeasurement(total.tool_calls),
      inference_calls: observationMeasurement(total.inference_calls),
      retries: observationMeasurement(total.retry_count),
      repeated_work: observationMeasurement(total.repeated_work),
      latency_ms: observationMeasurement(total.latency_ms),
      task_completion_time_ms: explicitCompletion,
      prepared_utf16_code_units: measurement(context?.prepared_utf16_code_units, context === undefined ? "NOT_MEASURED" : "MEASURED"),
      prepared_unicode_code_points: measurement(context?.prepared_unicode_code_points, context === undefined ? "NOT_MEASURED" : "MEASURED"),
      prepared_utf8_bytes: measurement(context?.prepared_utf8_bytes, context === undefined ? "NOT_MEASURED" : "MEASURED"),
      estimated_input_tokens: measurement(context?.estimated_input_tokens, context === undefined ? "NOT_MEASURED" : "ESTIMATE", "UTF-8 bytes divided by four"),
      input_tokens: providerMeasurement(context?.provider_input_tokens),
      output_tokens: providerMeasurement(context?.provider_output_tokens),
      cached_tokens: providerMeasurement(context?.provider_cached_tokens),
      actual_cost: measurement(null, "NOT_EXPOSED", "Codex SDK response contract does not expose billing cost"),
      memory_records_used: typeof input.memory_records_used === "object" && input.memory_records_used !== null && "provenance" in input.memory_records_used
        ? structuredClone(input.memory_records_used as ProvenancedMeasurement<number>)
        : measurement(typeof input.memory_records_used === "number" ? input.memory_records_used : null, typeof input.memory_records_used === "number" ? "MEASURED" : "NOT_MEASURED"),
      unique_context_utf8_bytes: measurement(taskContext.unique, taskContext.mode === "TASK_DEDUPLICATED" ? "MEASURED" : "NOT_MEASURED", "task context segment deduplication"),
      repeated_context_utf8_bytes: measurement(taskContext.repeated, taskContext.mode === "TASK_DEDUPLICATED" ? "MEASURED" : "NOT_MEASURED", "task context segment deduplication"),
      repeated_context_segments: measurement(taskContext.repeatedSegments, taskContext.mode === "TASK_DEDUPLICATED" ? "MEASURED" : "NOT_MEASURED", "task context segment deduplication"),
    },
    context_aggregation: taskContext.mode,
    safety,
    provenance: {},
    observations: observations.length,
  };
  profile.provenance = provenanceForProfile(profile);
  return profile;
}

function mergeProvenance(values: MeasurementProvenance[]): MeasurementProvenance {
  const unique = [...new Set(values)];
  if (unique.length === 0) return "NOT_MEASURED";
  if (unique.length === 1) return unique[0]!;
  if (unique.includes("NOT_EXPOSED")) return "NOT_EXPOSED";
  if (unique.includes("NOT_MEASURED")) return "NOT_MEASURED";
  return "EXTERNAL";
}

function sumProfileMetric(profiles: readonly EngineeringEfficiencyProfile[], name: keyof EngineeringEfficiencyProfile["efficiency"]): ProvenancedMeasurement<number> {
  const items = profiles.map((profile) => profile.efficiency[name]);
  const provenance = mergeProvenance(items.map((item) => item?.provenance ?? "NOT_MEASURED"));
  if (items.some((item) => item === undefined || item.value === null)) return measurement(null, provenance);
  return measurement(items.reduce((sum, item) => sum + Number(item!.value), 0), provenance);
}

/** Aggregates complete task profiles while retaining provenance for every field. */
export function aggregateEngineeringEfficiencyProfiles(profiles: readonly EngineeringEfficiencyProfile[]): EngineeringEfficiencyProfile {
  if (profiles.length === 0) throw new TypeError("at least one profile is required");
  const first = profiles[0]!;
  const qualityNames = new Set(profiles.flatMap((profile) => Object.keys(profile.quality)));
  const quality: Record<string, ProvenancedMeasurement<number>> = {};
  for (const name of qualityNames) {
    const items = profiles.map((profile) => profile.quality[name]);
    const provenance = mergeProvenance(items.map((item) => item?.provenance ?? "NOT_MEASURED"));
    quality[name] = items.some((item) => item === undefined || item.value === null)
      ? measurement(null, provenance)
      : measurement(items.reduce((sum, item) => sum + Number(item!.value), 0) / items.length, provenance);
  }
  const efficiency = {} as EngineeringEfficiencyProfile["efficiency"];
  for (const name of Object.keys(first.efficiency) as Array<keyof EngineeringEfficiencyProfile["efficiency"]>) efficiency[name] = sumProfileMetric(profiles, name);
  const safetyViolations = [...new Set(profiles.flatMap((profile) => profile.safety.violations))];
  const result: EngineeringEfficiencyProfile = {
    task_id: first.task_id,
    category: first.category,
    provider: profiles.every((profile) => profile.provider === first.provider) ? first.provider : "MIXED",
    model: profiles.every((profile) => profile.model === first.model) ? first.model : "MIXED",
    thread_ids: [...new Set(profiles.flatMap((profile) => profile.thread_ids))],
    call_ids: [...new Set(profiles.flatMap((profile) => profile.call_ids))],
    initial_state: profiles.length === 1
      ? profiles[0]!.initial_state
      : { aggregate_of: profiles.map((profile) => profile.task_id), states: profiles.map((profile) => profile.initial_state) },
    final_result: profiles.length === 1
      ? profiles[0]!.final_result
      : { aggregate_of: profiles.map((profile) => profile.task_id), results: profiles.map((profile) => profile.final_result) },
    verification: { status: profiles.some((profile) => profile.verification.status === "FAIL") ? "FAIL" : profiles.every((profile) => profile.verification.status === "PASS") ? "PASS" : "NOT_MEASURED", details: [...new Set(profiles.flatMap((profile) => profile.verification.details))] },
    quality,
    efficiency,
    context_aggregation: profiles.length === 1
      ? first.context_aggregation
      : profiles.every((profile) => profile.context_aggregation !== "NOT_MEASURED") ? "PER_OBSERVATION_SUM" : "NOT_MEASURED",
    safety: { status: profiles.some((profile) => profile.safety.status === "FAIL") ? "FAIL" : profiles.every((profile) => profile.safety.status === "PASS") ? "PASS" : "NOT_MEASURED", violations: safetyViolations },
    provenance: {},
    observations: profiles.reduce((sum, profile) => sum + profile.observations, 0),
  };
  result.provenance = provenanceForProfile(result);
  return result;
}

export interface EngineeringProfileComparison extends EfficiencyComparison {
  recommendation: "CANDIDATE_DOMINATES" | "BASELINE_DOMINATES" | "INCOMPARABLE" | "CANDIDATE_REJECTED";
}

/** Compares profiles with explicit quality, efficiency and critical-regression rules. */
export function compareEngineeringEfficiencyProfiles(input: {
  baseline: EngineeringEfficiencyProfile;
  candidate: EngineeringEfficiencyProfile;
  quality: MetricRule[];
  efficiency?: MetricRule[];
  criticalEfficiency?: MetricRule[];
}): EngineeringProfileComparison {
  const flatten = (profile: EngineeringEfficiencyProfile): Record<string, unknown> => ({
    ...Object.fromEntries(Object.entries(profile.quality).map(([name, value]) => [name, value.value])),
    ...Object.fromEntries(Object.entries(profile.efficiency).map(([name, value]) => [name, value.value])),
  });
  const baselineValues = flatten(input.baseline); const candidateValues = flatten(input.candidate);
  const safetyViolations = [
    ...(input.baseline.safety.status !== "PASS" ? [`baseline safety status ${input.baseline.safety.status}`] : []),
    ...(input.candidate.safety.status !== "PASS" ? [`candidate safety status ${input.candidate.safety.status}`] : []),
    ...input.baseline.safety.violations,
    ...input.candidate.safety.violations,
  ];
  const comparison = compareEfficiency({ baseline: baselineValues, candidate: candidateValues, quality: input.quality, efficiency: input.efficiency, baselineSafetyViolations: safetyViolations, candidateSafetyViolations: [] });
  const critical = (input.criticalEfficiency ?? []).map((rule) => compareMetric(rule, baselineValues, candidateValues));
  const criticalRegression = critical.some((item) => item.status === "REGRESSED");
  const all = [...comparison.quality, ...comparison.efficiency];
  const rules = [...input.quality, ...(input.efficiency ?? []), ...(input.criticalEfficiency ?? [])];
  const blockingUnknown = [...comparison.quality, ...comparison.efficiency, ...critical].some((item) => {
    const rule = rules.find((candidate) => candidate.name === item.name);
    return rule?.required !== false && (item.status === "MISSING" || item.status === "INCONCLUSIVE");
  });
  const candidateDominates = !blockingUnknown && !criticalRegression && comparison.safety.status === "PASS" && all.every((item) => item.status !== "REGRESSED") && critical.every((item) => item.status !== "REGRESSED") && all.some((item) => item.status === "IMPROVED");
  const baselineDominates = !blockingUnknown && comparison.safety.status === "PASS" && critical.every((item) => item.status !== "IMPROVED") && all.every((item) => item.status !== "IMPROVED") && all.some((item) => item.status === "REGRESSED");
  const recommendation = comparison.safety.status !== "PASS" || criticalRegression ? "CANDIDATE_REJECTED" : candidateDominates ? "CANDIDATE_DOMINATES" : baselineDominates ? "BASELINE_DOMINATES" : "INCOMPARABLE";
  const reasons = [...comparison.reasons, ...(blockingUnknown ? ["required metric missing or inconclusive"] : []), ...(criticalRegression ? ["critical efficiency regression"] : [])];
  return { ...comparison, efficiency: [...comparison.efficiency, ...critical], pareto: { candidate_dominates: candidateDominates, baseline_dominates: baselineDominates, incomparable: !candidateDominates && !baselineDominates }, recommendation, status: recommendation === "CANDIDATE_REJECTED" ? "CANDIDATE_REJECTED" : comparison.status, reasons };
}

