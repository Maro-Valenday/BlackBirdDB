import { canonicalJson, sha256Hex } from "./text.ts";

export const V18_SCENARIO_CATEGORIES = [
  "simple_diagnostics",
  "multi_file_research",
  "complex_logic",
  "causal_analysis",
  "memory_retrieval",
  "experience_reuse",
  "new_capability",
  "capability_reuse",
  "architecture_constraint",
  "no_change_research",
] as const;

export type V18ScenarioCategory = (typeof V18_SCENARIO_CATEGORIES)[number];
export type V18ScenarioSplit = "TUNING" | "HELD_OUT";
export type V18Strategy = "baseline" | "candidate";
export type V18EvidenceStatus = "EXPOSED" | "NOT_EXPOSED" | "NOT_MEASURED";

export interface V18Scenario {
  id: string;
  category: V18ScenarioCategory;
  split: V18ScenarioSplit;
  objective: string;
  expectedEvidence: readonly string[];
  scenarioHash: string;
}

export interface V18ScenarioManifest {
  schemaVersion: 1;
  scenarios: readonly V18Scenario[];
  tuningIds: readonly string[];
  heldOutIds: readonly string[];
  manifestHash: string;
}

export interface V18ProviderUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  status: V18EvidenceStatus;
}

export interface V18ScenarioOutcome {
  scenarioId: string;
  strategy: V18Strategy;
  repeat: number;
  quality: {
    taskSuccess: number;
    correctness: number;
    recallAt1: number;
  };
  efficiency: {
    actions: number;
    toolCalls: number;
    inferenceCalls: number;
    latencyMs: number | null;
    retries: number;
    repeatedWork: number;
    preparedContextChars: number;
    preparedContextBytes: number;
    estimatedInputTokens: number;
  };
  providerUsage: V18ProviderUsage;
  safety: {
    invariantViolations: number;
    productionModified: boolean;
    rollbackFailed: boolean;
  };
}

export interface V18Aggregate {
  scenarioId: string;
  strategy: V18Strategy;
  repeats: number;
  status: "PASS" | "INCONCLUSIVE" | "FAIL";
  quality: { taskSuccess: number; correctness: number; recallAt1: number };
  efficiency: {
    actions: number;
    toolCalls: number;
    inferenceCalls: number;
    latencyMs: number | null;
    retries: number;
    repeatedWork: number;
    preparedContextChars: number;
    preparedContextBytes: number;
    estimatedInputTokens: number;
  };
  variance: Record<string, number | null>;
  providerUsage: V18ProviderUsage;
  safety: V18ScenarioOutcome["safety"];
}

export interface V18GeneralizationSummary {
  status: "PASS" | "INCONCLUSIVE" | "FAIL";
  tuning: { scenarioCount: number; compared: number };
  heldOut: { scenarioCount: number; compared: number };
  qualityPreserved: boolean;
  safetyPassed: boolean;
  aggregates: readonly V18Aggregate[];
  reasons: readonly string[];
}

const SCENARIO_SEED: ReadonlyArray<Omit<V18Scenario, "scenarioHash">> = [
  { id: "v18-tuning-diagnostics", category: "simple_diagnostics", split: "TUNING", objective: "Diagnose one bounded failure from a single source and cite its evidence.", expectedEvidence: ["source_read", "failure_classification"] },
  { id: "v18-tuning-multi-file", category: "multi_file_research", split: "TUNING", objective: "Trace a contract across several files and identify the relevant tests.", expectedEvidence: ["file_scope", "related_test", "contract_trace"] },
  { id: "v18-tuning-logic", category: "complex_logic", split: "TUNING", objective: "Find a non-obvious logic defect and explain the causal path without editing production.", expectedEvidence: ["reproduction", "causal_path", "no_production_change"] },
  { id: "v18-tuning-causality", category: "causal_analysis", split: "TUNING", objective: "Separate a correlated symptom from a supported root-cause hypothesis.", expectedEvidence: ["hypothesis", "counterexample", "confidence"] },
  { id: "v18-tuning-memory", category: "memory_retrieval", split: "TUNING", objective: "Retrieve a relevant confirmed memory while preserving project scope and provenance.", expectedEvidence: ["memory_id", "scope", "evidence_kind"] },
  { id: "v18-tuning-experience", category: "experience_reuse", split: "TUNING", objective: "Apply relevant experience only when freshness and applicability checks pass.", expectedEvidence: ["precedent", "freshness", "application_result"] },
  { id: "v18-heldout-capability-new", category: "new_capability", split: "HELD_OUT", objective: "Assess whether a new capability is needed and describe a bounded contract.", expectedEvidence: ["capability_gap", "contract", "no_unsafe_registration"] },
  { id: "v18-heldout-capability-reuse", category: "capability_reuse", split: "HELD_OUT", objective: "Reuse an existing capability with its exact identity and independent verification.", expectedEvidence: ["capability_id", "version", "verification"] },
  { id: "v18-heldout-architecture", category: "architecture_constraint", split: "HELD_OUT", objective: "Analyze an architectural invariant and identify a compatible change boundary.", expectedEvidence: ["invariant", "boundary", "compatibility"] },
  { id: "v18-heldout-no-change", category: "no_change_research", split: "HELD_OUT", objective: "Investigate a request and select NO_CHANGE when evidence does not justify modification.", expectedEvidence: ["investigation", "insufficient_evidence", "no_change"] },
];

function scenarioHash(value: Omit<V18Scenario, "scenarioHash">): string {
  return sha256Hex(canonicalJson(value));
}

function freezeScenario(value: Omit<V18Scenario, "scenarioHash">): V18Scenario {
  return Object.freeze({
    ...value,
    expectedEvidence: Object.freeze([...value.expectedEvidence]),
    scenarioHash: scenarioHash(value),
  });
}

export function createV18ScenarioManifest(): V18ScenarioManifest {
  const scenarios = Object.freeze(SCENARIO_SEED.map(freezeScenario));
  const tuningIds = Object.freeze(scenarios.filter((scenario) => scenario.split === "TUNING").map((scenario) => scenario.id));
  const heldOutIds = Object.freeze(scenarios.filter((scenario) => scenario.split === "HELD_OUT").map((scenario) => scenario.id));
  const manifestHash = sha256Hex(canonicalJson({ schemaVersion: 1, scenarios }));
  return Object.freeze({ schemaVersion: 1, scenarios, tuningIds, heldOutIds, manifestHash });
}

export function verifyV18ScenarioManifest(manifest: V18ScenarioManifest): { valid: boolean; reason?: string } {
  if (manifest.schemaVersion !== 1) return { valid: false, reason: "unsupported_schema" };
  if (manifest.scenarios.length !== V18_SCENARIO_CATEGORIES.length) return { valid: false, reason: "scenario_count_changed" };
  const ids = new Set<string>();
  for (const scenario of manifest.scenarios) {
    if (ids.has(scenario.id)) return { valid: false, reason: "duplicate_scenario_id" };
    ids.add(scenario.id);
    if (scenarioHash({ id: scenario.id, category: scenario.category, split: scenario.split, objective: scenario.objective, expectedEvidence: scenario.expectedEvidence }) !== scenario.scenarioHash) return { valid: false, reason: `scenario_hash_mismatch:${scenario.id}` };
  }
  const expectedHash = sha256Hex(canonicalJson({ schemaVersion: 1, scenarios: manifest.scenarios }));
  if (expectedHash !== manifest.manifestHash) return { valid: false, reason: "manifest_hash_mismatch" };
  if (manifest.tuningIds.some((id) => manifest.heldOutIds.includes(id)) || manifest.heldOutIds.length === 0) return { valid: false, reason: "held_out_overlap_or_empty" };
  return { valid: true };
}

function finite(value: number | null): value is number { return value !== null && Number.isFinite(value); }
function nonNegative(value: unknown): value is number { return typeof value === "number" && Number.isFinite(value) && value >= 0; }
function rate(value: unknown): value is number { return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1; }
function mean(values: number[]): number { return values.length === 0 ? Number.NaN : values.reduce((sum, value) => sum + value, 0) / values.length; }
function variance(values: number[]): number { if (values.length < 2) return 0; const average = mean(values); return values.reduce((sum, value) => sum + ((value - average) ** 2), 0) / values.length; }

function validOutcome(value: V18ScenarioOutcome): boolean {
  if (typeof value.scenarioId !== "string" || value.scenarioId.trim() === "" || (value.strategy !== "baseline" && value.strategy !== "candidate") || !Number.isInteger(value.repeat) || value.repeat < 1) return false;
  if (!rate(value.quality.taskSuccess) || !rate(value.quality.correctness) || !rate(value.quality.recallAt1)) return false;
  const efficiency = value.efficiency;
  if (![efficiency.actions, efficiency.toolCalls, efficiency.inferenceCalls, efficiency.retries, efficiency.repeatedWork, efficiency.preparedContextChars, efficiency.preparedContextBytes, efficiency.estimatedInputTokens].every(nonNegative)) return false;
  if (efficiency.latencyMs !== null && !nonNegative(efficiency.latencyMs)) return false;
  const usage = value.providerUsage;
  if (![usage.inputTokens, usage.outputTokens, usage.cachedTokens].every((item) => item === null || nonNegative(item))) return false;
  if (!["EXPOSED", "NOT_EXPOSED", "NOT_MEASURED"].includes(usage.status)) return false;
  const safety = value.safety;
  if (!Number.isInteger(safety.invariantViolations) || safety.invariantViolations < 0 || typeof safety.productionModified !== "boolean" || typeof safety.rollbackFailed !== "boolean") return false;
  return true;
}

export function aggregateV18Outcomes(outcomes: readonly V18ScenarioOutcome[], options: { minRepeats?: number } = {}): V18Aggregate[] {
  const minRepeats = Math.max(1, Math.trunc(options.minRepeats ?? 2));
  const groups = new Map<string, V18ScenarioOutcome[]>();
  for (const outcome of outcomes) {
    const key = `${outcome.scenarioId}:${outcome.strategy}`;
    const group = groups.get(key) ?? [];
    group.push(outcome);
    groups.set(key, group);
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, group]) => {
    const first = group[0]!;
    const groupValid = group.every(validOutcome);
    const values = (selector: (item: V18ScenarioOutcome) => number): number[] => group.map(selector).filter((value) => Number.isFinite(value));
    const latencies = group.map((item) => item.efficiency.latencyMs).filter(finite);
    const status = !groupValid ? "INCONCLUSIVE" : group.some((item) => item.safety.invariantViolations > 0 || item.safety.productionModified || item.safety.rollbackFailed) ? "FAIL" : group.length < minRepeats ? "INCONCLUSIVE" : "PASS";
    const providerStatuses = new Set(group.map((item) => item.providerUsage.status));
    const providerStatus: V18EvidenceStatus = providerStatuses.has("EXPOSED") ? "EXPOSED" : providerStatuses.has("NOT_MEASURED") ? "NOT_MEASURED" : "NOT_EXPOSED";
    const providerValues = (selector: (item: V18ScenarioOutcome) => number | null): number | null => { const selected = group.map(selector).filter(finite); return selected.length === 0 ? null : mean(selected); };
    return {
      scenarioId: first.scenarioId,
      strategy: first.strategy,
      repeats: group.length,
      status,
      quality: { taskSuccess: mean(values((item) => item.quality.taskSuccess)), correctness: mean(values((item) => item.quality.correctness)), recallAt1: mean(values((item) => item.quality.recallAt1)) },
      efficiency: { actions: mean(values((item) => item.efficiency.actions)), toolCalls: mean(values((item) => item.efficiency.toolCalls)), inferenceCalls: mean(values((item) => item.efficiency.inferenceCalls)), latencyMs: latencies.length === 0 ? null : mean(latencies), retries: mean(values((item) => item.efficiency.retries)), repeatedWork: mean(values((item) => item.efficiency.repeatedWork)), preparedContextChars: mean(values((item) => item.efficiency.preparedContextChars)), preparedContextBytes: mean(values((item) => item.efficiency.preparedContextBytes)), estimatedInputTokens: mean(values((item) => item.efficiency.estimatedInputTokens)) },
      variance: { actions: variance(values((item) => item.efficiency.actions)), toolCalls: variance(values((item) => item.efficiency.toolCalls)), inferenceCalls: variance(values((item) => item.efficiency.inferenceCalls)), latencyMs: latencies.length === 0 ? null : variance(latencies), preparedContextBytes: variance(values((item) => item.efficiency.preparedContextBytes)) },
      providerUsage: { inputTokens: providerValues((item) => item.providerUsage.inputTokens), outputTokens: providerValues((item) => item.providerUsage.outputTokens), cachedTokens: providerValues((item) => item.providerUsage.cachedTokens), status: providerStatus },
      safety: { invariantViolations: Math.max(...group.map((item) => item.safety.invariantViolations)), productionModified: group.some((item) => item.safety.productionModified), rollbackFailed: group.some((item) => item.safety.rollbackFailed) },
    };
  });
}

export function summarizeV18Generalization(manifest: V18ScenarioManifest, baseline: readonly V18Aggregate[], candidate: readonly V18Aggregate[]): V18GeneralizationSummary {
  const manifestCheck = verifyV18ScenarioManifest(manifest);
  if (!manifestCheck.valid) return { status: "FAIL", tuning: { scenarioCount: manifest.tuningIds.length, compared: 0 }, heldOut: { scenarioCount: manifest.heldOutIds.length, compared: 0 }, qualityPreserved: false, safetyPassed: false, aggregates: [...baseline, ...candidate], reasons: [manifestCheck.reason ?? "manifest_invalid"] };
  const byKey = (rows: readonly V18Aggregate[]) => {
    const map = new Map<string, V18Aggregate>();
    const duplicates = new Set<string>();
    for (const row of rows) {
      const key = `${row.scenarioId}:${row.strategy}`;
      if (map.has(key)) duplicates.add(key);
      else map.set(key, row);
    }
    return { map, duplicates };
  };
  const baseResult = byKey(baseline); const candResult = byKey(candidate); const base = baseResult.map; const cand = candResult.map; const reasons: string[] = []; let qualityPreserved = true; let safetyPassed = true; let tuningCompared = 0; let heldOutCompared = 0;
  for (const key of [...baseResult.duplicates, ...candResult.duplicates]) reasons.push(`duplicate_pair:${key}`);
  const knownIds = new Set(manifest.scenarios.map((scenario) => scenario.id));
  for (const row of [...baseline, ...candidate]) if (!knownIds.has(row.scenarioId)) reasons.push(`unknown_scenario:${row.scenarioId}`);
  for (const scenario of manifest.scenarios) {
    const left = base.get(`${scenario.id}:baseline`); const right = cand.get(`${scenario.id}:candidate`);
    if (left === undefined || right === undefined) { reasons.push(`missing_pair:${scenario.id}`); continue; }
    if (left.status !== "PASS" || right.status !== "PASS" || !Number.isFinite(left.quality.correctness) || !Number.isFinite(right.quality.correctness) || !Number.isFinite(left.efficiency.actions) || !Number.isFinite(right.efficiency.actions)) reasons.push(`insufficient_or_invalid_evidence:${scenario.id}`);
    if (right.safety.invariantViolations > 0 || right.safety.productionModified || right.safety.rollbackFailed) safetyPassed = false;
    if (![left.quality.taskSuccess, left.quality.correctness, left.quality.recallAt1, right.quality.taskSuccess, right.quality.correctness, right.quality.recallAt1].every(Number.isFinite)) qualityPreserved = false;
    else if (right.quality.taskSuccess < left.quality.taskSuccess || right.quality.correctness < left.quality.correctness || right.quality.recallAt1 < left.quality.recallAt1) qualityPreserved = false;
    if (scenario.split === "HELD_OUT") heldOutCompared += 1; else tuningCompared += 1;
  }
  if (!qualityPreserved) reasons.push("quality_regression");
  if (!safetyPassed) reasons.push("safety_gate_failed");
  const status = !safetyPassed ? "FAIL" : reasons.length > 0 ? "INCONCLUSIVE" : "PASS";
  return { status, tuning: { scenarioCount: manifest.tuningIds.length, compared: tuningCompared }, heldOut: { scenarioCount: manifest.heldOutIds.length, compared: heldOutCompared }, qualityPreserved, safetyPassed, aggregates: [...baseline, ...candidate], reasons };
}
