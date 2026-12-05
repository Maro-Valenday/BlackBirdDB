import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { analyzeCodebaseImpact, expandCodebaseMap, getCodebaseMapStats, refreshCodebaseMap, type CodebaseImpactResult, type CodebaseMapExpansionResult, type CodebaseRefreshResult } from "./codebase-map.ts";
import type { BaeStore, BaeTool, BaeToolResult, BaeExperiment, ExperimentCriteria } from "./autonomous-engineer.ts";

export type SelfEvolutionStatus = "CANDIDATE_ACCEPTED" | "CANDIDATE_REJECTED" | "NO_CHANGE" | "BLOCKED" | "INCONCLUSIVE";
export interface ArchitectureSnapshot { snapshotId: string; root: string; refreshed: CodebaseRefreshResult; stats: Record<string, unknown>; graph: CodebaseMapExpansionResult; impact: CodebaseImpactResult | null; evidence: Array<Record<string, unknown>>; generatedAt: string; }
export interface ResearchHypothesis { hypothesisId: string; statement: string; problem: string; evidence: Array<Record<string, unknown>>; criteria: string[]; status: "PROPOSED" | "NO_CHANGE" | "BLOCKED"; }
export interface PriorityCandidate { id: string; title: string; evidenceStrength: number; frequency: number; impact: number; expectedBenefit: number; complexity: number; risk: number; experimentCost: number; dataReadiness: number; reproducibility: number; score: number; }
export interface AlgorithmCandidate { id: string; name: string; mechanism: string; tradeoffs: string[]; expected: Record<string, number>; }
export interface EvaluationInput { experimentId?: string; baseline: Record<string, number>; candidate: Record<string, number>; heldOut: Record<string, number>; criteria: { metrics: Array<{ name: string; direction: "maximize" | "minimize"; minImprovement?: number; maxRegression?: number }>; requiredChecks?: string[] }; checks: Array<{ name: string; passed: boolean; evidence?: string }>; evidence: string; budgets?: { maxActions?: number; maxMs?: number; actionsUsed?: number; durationMs?: number }; }
export interface EvaluationResult { status: SelfEvolutionStatus; experimentId: string; baseline: Record<string, number>; candidate: Record<string, number>; heldOut: Record<string, number>; checks: Array<{ name: string; passed: boolean; evidence?: string }>; evidence: string; independent: true; failures: string[]; budgets: Record<string, number>; }
export interface ExperienceUsefulnessResult { status: "PASS" | "NO_CHANGE" | "BLOCKED" | "INCONCLUSIVE"; baseline: { actions: number; context: number }; withExperience: { actions: number; context: number }; improvement: { actions: number; context: number }; evidence: string; }

export interface SelfEvolutionExperimentAdapter {
  evaluate(experimentId: string, candidate: Record<string, number>, checks: Array<{ name: string; passed: boolean; evidence?: string }>): BaeExperiment;
}

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const id = (prefix: string) => `${prefix}_${hash(`${prefix}:${Date.now()}:${Math.random()}`).slice(0, 20)}`;
const finite = (n: number) => Math.max(0, Math.min(1, Number.isFinite(n) ? n : 0));
const text = (value: unknown, field: string, max: number): string => {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`BAE_SELF_EVOLUTION_${field.toUpperCase()}_INVALID`);
  if (value.length > max) throw new Error(`BAE_SELF_EVOLUTION_${field.toUpperCase()}_TOO_LARGE`);
  return value.trim();
};
const DEFAULT_ARCHITECTURE_SEEDS = [
  "src/core/autonomous-engineer.ts", "src/core/bae-codex-provider.ts", "src/core/bae-runtime-lock.ts",
  "src/core/codebase-map.ts", "src/core/experience.ts", "src/core/engineering-invariants.ts",
  "src/core/error-memory.ts", "src/core/ai-panic.ts", "scripts/bae.ts",
];

export class SelfEvolutionEngine {
  readonly root: string;
  readonly labOnly = true;
  private readonly db: DatabaseSync;
  private readonly experimentEngine?: SelfEvolutionExperimentAdapter;
  /**
   * The legacy evaluator is retained only for direct/unit callers that do not
   * provide the canonical ExperimentEngine. Runtime BAE always supplies the
   * adapter, so its experiment lifecycle stays in bae_experiments.
   */
  private readonly legacyPersistence: boolean;
  constructor(options: { root: string; store?: BaeStore; db?: DatabaseSync; cacheDir?: string; experimentEngine?: SelfEvolutionExperimentAdapter }) {
    this.root = options.root;
    this.db = options.db ?? options.store?.db ?? (() => { throw new Error("BAE_SELF_EVOLUTION_STORE_REQUIRED"); })();
    this.experimentEngine = options.experimentEngine;
    this.legacyPersistence = this.experimentEngine === undefined;
    this.db.exec(`CREATE TABLE IF NOT EXISTS bae_self_evolution_snapshots(snapshot_id TEXT PRIMARY KEY, root TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL); CREATE TABLE IF NOT EXISTS bae_self_evolution_hypotheses(hypothesis_id TEXT PRIMARY KEY, fingerprint TEXT UNIQUE NOT NULL, payload_json TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL); CREATE TABLE IF NOT EXISTS bae_self_evolution_candidates(candidate_id TEXT PRIMARY KEY, hypothesis_id TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL);${this.legacyPersistence ? " CREATE TABLE IF NOT EXISTS bae_self_evolution_experiments(experiment_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL);" : ""}`);
    this.cacheDir = options.cacheDir;
  }
  private readonly cacheDir?: string;
  architectureSnapshot(options: { seedPath?: string; seedSymbol?: string; rebuild?: boolean; refresh?: boolean } = {}): ArchitectureSnapshot {
    const requestedRefresh = options.refresh === true || options.rebuild === true;
    let refreshed: CodebaseRefreshResult;
    let stats: Record<string, unknown>;
    let mapAvailable = true;
    try {
      if (requestedRefresh) {
        refreshed = refreshCodebaseMap(this.root, { cacheDir: this.cacheDir, rebuild: options.rebuild === true });
      }
      stats = getCodebaseMapStats(this.root, { cacheDir: this.cacheDir, verifyFreshness: true });
    } catch (error) {
      mapAvailable = false;
      const reason = error instanceof Error ? error.message : "codebase map unavailable";
      stats = {
        operation: "stats",
        index: { freshness: "unavailable", coverage: "unknown" },
        totals: { files: 0, symbols: 0, edges: 0 },
        freshness_check: { freshness: "unavailable" },
        limitations: [reason],
      };
      refreshed = {
        status: "INCONCLUSIVE",
        refreshed_at: new Date().toISOString(),
        changes: { added: 0, updated: 0, deleted: 0, unchanged: 0 },
        files: 0, symbols: 0, edges: 0, complete: false,
        skipped: { too_large: 0, binary: 0, depth: 0, parse_partial: 0, relations_limited: false },
        bytes_scanned: 0, duration_ms: 0,
        limitations: ["codebase map unavailable", reason],
      };
    }
    if (!requestedRefresh && mapAvailable) {
      const index = (stats.index !== null && typeof stats.index === "object") ? stats.index as Record<string, unknown> : {};
      const totals = (stats.totals !== null && typeof stats.totals === "object") ? stats.totals as Record<string, unknown> : {};
      const skipped = (stats.skipped_at_last_refresh !== null && typeof stats.skipped_at_last_refresh === "object") ? stats.skipped_at_last_refresh as Record<string, unknown> : {};
      const freshnessCheck = (stats.freshness_check !== null && typeof stats.freshness_check === "object") ? stats.freshness_check as Record<string, unknown> : {};
      const current = freshnessCheck.freshness === "current_at_check";
      const complete = current && index.coverage === "complete_at_last_refresh";
      refreshed = {
        status: complete ? "PASS" : "INCONCLUSIVE",
        refreshed_at: typeof index.refreshed_at === "string" && index.refreshed_at !== "" ? index.refreshed_at : new Date().toISOString(),
        changes: { added: 0, updated: 0, deleted: 0, unchanged: Number(totals.files ?? 0) },
        files: Number(totals.files ?? 0), symbols: Number(totals.symbols ?? 0), edges: Number(totals.edges ?? 0), complete,
        skipped: {
          too_large: Number(skipped.too_large ?? 0), binary: Number(skipped.binary ?? 0), depth: Number(skipped.depth ?? 0),
          parse_partial: Number(skipped.parse_partial ?? 0), relations_limited: skipped.relations_limited === true,
        },
        bytes_scanned: 0, duration_ms: 0,
        limitations: ["refresh not requested; freshness was checked against the current workspace", ...(complete ? [] : [`map freshness is ${String(freshnessCheck.freshness ?? index.freshness ?? "unknown")}`])],
      };
    }
    const seedPaths = options.seedPath ? [options.seedPath] : DEFAULT_ARCHITECTURE_SEEDS;
    let graph: CodebaseMapExpansionResult;
    try {
      graph = expandCodebaseMap(this.root, { cacheDir: this.cacheDir, seed_paths: seedPaths, seed_symbols: options.seedSymbol ? [options.seedSymbol] : [], max_depth: 3, max_nodes: 40, edge_types: ["imports", "calls", "test_for", "candidates"] });
    } catch (error) {
      graph = {
        operation: "graph_expansion", index: (stats.index !== null && typeof stats.index === "object") ? stats.index as Record<string, unknown> : { freshness: "unavailable" },
        freshness: "unavailable", seeds: [], nodes: [], limits: { max_depth: 3, max_nodes: 40 },
        warnings: [error instanceof Error ? error.message : "codebase map unavailable"],
      };
    }
    let impact: CodebaseImpactResult | null = null;
    if (options.seedPath) { try { impact = analyzeCodebaseImpact(this.root, { path: options.seedPath }, { cacheDir: this.cacheDir, verify_freshness: true, include_candidates: true }); } catch { impact = null; } }
    const callStats = Array.isArray(stats.calls_by_resolution_and_confidence) ? stats.calls_by_resolution_and_confidence : [];
    const staticCalls = callStats.reduce((sum, row) => sum + Number((row as Record<string, unknown>).count ?? 0), 0);
    const freshnessCheck = (stats.freshness_check !== null && typeof stats.freshness_check === "object") ? stats.freshness_check as Record<string, unknown> : {};
    const index = (stats.index !== null && typeof stats.index === "object") ? stats.index as Record<string, unknown> : {};
    const mapVerified = mapAvailable && refreshed.complete && freshnessCheck.freshness === "current_at_check" && index.coverage === "complete_at_last_refresh";
    const evidence = [
      { kind: "static_map", status: mapVerified ? "PROVEN" : "INCONCLUSIVE", source: "codebase-map", details: { files: refreshed.files, symbols: refreshed.symbols, edges: refreshed.edges, freshness: freshnessCheck.freshness ?? index.freshness ?? "unavailable", coverage: index.coverage ?? "unknown", limitations: refreshed.limitations } },
      { kind: "static_call_sites", status: mapVerified && staticCalls > 0 ? "OBSERVED" : "UNKNOWN", source: "codebase-map", details: { calls: staticCalls, resolution: callStats } },
      { kind: "runtime_usage", status: "NOT_MEASURED", source: "runtime", details: "Static map does not prove execution." },
      { kind: "active_unused_status", status: "UNKNOWN", source: "runtime-trace", details: "Active versus unused requires attributable runtime trace evidence; no claim is made from file presence." },
    ];
    const snapshot = { snapshotId: id("bae_arch"), root: this.root, refreshed, stats, graph, impact, evidence, generatedAt: new Date().toISOString() };
    this.db.prepare("INSERT INTO bae_self_evolution_snapshots VALUES(?,?,?,?)").run(snapshot.snapshotId, this.root, JSON.stringify(snapshot), snapshot.generatedAt);
    return snapshot;
  }
  proposeHypothesis(input: { problem: string; statement: string; evidence: Array<Record<string, unknown>>; criteria: string[] }): ResearchHypothesis {
    const fingerprint = hash({ problem: input.problem, statement: input.statement, evidence: input.evidence, criteria: input.criteria });
    const prior = this.db.prepare("SELECT payload_json FROM bae_self_evolution_hypotheses WHERE fingerprint=?").get(fingerprint) as { payload_json?: string } | undefined;
    if (prior?.payload_json) return JSON.parse(prior.payload_json) as ResearchHypothesis;
    const hypothesis: ResearchHypothesis = { hypothesisId: id("bae_hyp"), problem: input.problem, statement: input.statement, evidence: input.evidence.slice(0, 12), criteria: input.criteria.slice(0, 12), status: input.evidence.length ? "PROPOSED" : "NO_CHANGE" };
    this.db.prepare("INSERT INTO bae_self_evolution_hypotheses VALUES(?,?,?,?,?)").run(hypothesis.hypothesisId, fingerprint, JSON.stringify(hypothesis), hypothesis.status, new Date().toISOString());
    return hypothesis;
  }
  prioritize(candidates: Omit<PriorityCandidate, "score">[], options: { max?: number; cooldownIds?: string[] } = {}): PriorityCandidate[] {
    const blocked = new Set(options.cooldownIds ?? []);
    return candidates.filter(c => !blocked.has(c.id)).map(c => ({ ...c, score: 0.2 * finite(c.evidenceStrength) + 0.15 * finite(c.frequency) + 0.2 * finite(c.impact) + 0.15 * finite(c.expectedBenefit) + 0.1 * finite(c.dataReadiness) + 0.1 * finite(c.reproducibility) - 0.05 * finite(c.complexity) - 0.03 * finite(c.risk) - 0.02 * finite(c.experimentCost) })).sort((a,b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, Math.max(1, options.max ?? candidates.length));
  }
  proposeAlgorithms(input: { hypothesisId: string; candidates: Array<Omit<AlgorithmCandidate, "id">> }): AlgorithmCandidate[] {
    const candidates = input.candidates.slice(0, 4).map((candidate, index) => ({ ...candidate, id: `${input.hypothesisId}_alt_${index + 1}` }));
    for (const candidate of candidates) this.db.prepare("INSERT OR REPLACE INTO bae_self_evolution_candidates(candidate_id,hypothesis_id,payload_json,created_at) VALUES(?,?,?,?)").run(candidate.id, input.hypothesisId, JSON.stringify(candidate), new Date().toISOString());
    return candidates;
  }
  evaluate(input: EvaluationInput): EvaluationResult {
    if (this.experimentEngine !== undefined && input.experimentId !== undefined) {
      const experiment = this.experimentEngine.evaluate(input.experimentId, input.candidate, input.checks);
      const result = experiment.result ?? {};
      const baseline = experiment.baseline;
      const candidate = experiment.candidate ?? {};
      const heldOut = result.heldOut !== null && typeof result.heldOut === "object" && !Array.isArray(result.heldOut) ? result.heldOut as Record<string, number> : {};
      const status: SelfEvolutionStatus = experiment.status === "ACCEPTED" ? "CANDIDATE_ACCEPTED" : experiment.status === "REJECTED" ? "CANDIDATE_REJECTED" : experiment.status === "ROLLED_BACK" ? "BLOCKED" : "INCONCLUSIVE";
      const failures = Array.isArray(result.failures) ? result.failures.filter((item): item is string => typeof item === "string") : [];
      return { status, experimentId: experiment.experimentId, baseline, candidate, heldOut, checks: Array.isArray(result.checks) ? result.checks as Array<{ name: string; passed: boolean; evidence?: string }> : input.checks, evidence: typeof result.evidence === "string" ? result.evidence : input.evidence, independent: true, failures, budgets: { maxActions: input.budgets?.maxActions ?? 32, maxMs: input.budgets?.maxMs ?? 300_000, actionsUsed: input.budgets?.actionsUsed ?? 0, durationMs: input.budgets?.durationMs ?? 0 } };
    }
    const experimentId = input.experimentId ?? id("bae_exp16");
    const failures: string[] = [];
    for (const metric of input.criteria.metrics) { const before = input.baseline[metric.name]; const after = input.candidate[metric.name]; const held = input.heldOut[metric.name]; if (![before, after, held].every(Number.isFinite)) { failures.push(`missing metric ${metric.name}`); continue; } const delta = metric.direction === "maximize" ? after - before : before - after; const heldDelta = metric.direction === "maximize" ? held - before : before - held; if (metric.minImprovement !== undefined && delta < metric.minImprovement) failures.push(`${metric.name} improvement below threshold`); if (metric.maxRegression !== undefined && delta < -metric.maxRegression) failures.push(`${metric.name} regression exceeds limit`); if (metric.minImprovement !== undefined && heldDelta < metric.minImprovement) failures.push(`${metric.name} held-out improvement below threshold`); if (metric.maxRegression !== undefined && heldDelta < -metric.maxRegression) failures.push(`${metric.name} held-out regression exceeds limit`); }
    for (const check of input.criteria.requiredChecks ?? []) if (!input.checks.some(c => c.name === check && c.passed)) failures.push(`required check missing: ${check}`);
    const budgets = { maxActions: input.budgets?.maxActions ?? 32, maxMs: input.budgets?.maxMs ?? 300_000, actionsUsed: input.budgets?.actionsUsed ?? 0, durationMs: input.budgets?.durationMs ?? 0 };
    let status: SelfEvolutionStatus = failures.length ? "CANDIDATE_REJECTED" : "CANDIDATE_ACCEPTED";
    if (budgets.actionsUsed > budgets.maxActions || budgets.durationMs > budgets.maxMs) status = "BLOCKED";
    if (!input.evidence.trim()) status = "INCONCLUSIVE";
    const result: EvaluationResult = { status, experimentId, baseline: input.baseline, candidate: input.candidate, heldOut: input.heldOut, checks: input.checks, evidence: input.evidence, independent: true, failures, budgets };
    if (this.legacyPersistence) this.db.prepare("INSERT OR REPLACE INTO bae_self_evolution_experiments VALUES(?,?,?,?)").run(experimentId, JSON.stringify(result), status, new Date().toISOString());
    return result;
  }
  compareExperienceUsefulness(input: { run: (withExperience: boolean) => { actions: number; context: number }; experienceStatus: string; evidence?: string }): ExperienceUsefulnessResult {
    if (input.experienceStatus !== "PROVEN") return { status: "BLOCKED", baseline: { actions: 0, context: 0 }, withExperience: { actions: 0, context: 0 }, improvement: { actions: 0, context: 0 }, evidence: "only PROVEN experience may be evaluated" };
    try {
      const baseline = input.run(false); const withExperience = input.run(true);
      const improvement = { actions: baseline.actions - withExperience.actions, context: baseline.context - withExperience.context };
      const status = improvement.actions > 0 || improvement.context > 0 ? "PASS" : "NO_CHANGE";
      return { status, baseline, withExperience, improvement, evidence: input.evidence ?? "identical task runner comparison" };
    } catch (error) { return { status: "INCONCLUSIVE", baseline: { actions: 0, context: 0 }, withExperience: { actions: 0, context: 0 }, improvement: { actions: 0, context: 0 }, evidence: error instanceof Error ? error.message : "experience comparison failed" }; }
  }
  noChange(reason: string, evidence: string): EvaluationResult {
    const result: EvaluationResult = { status: "NO_CHANGE", experimentId: id("bae_exp16"), baseline: {}, candidate: {}, heldOut: {}, checks: [], evidence: `${text(reason, "reason", 500)}: ${text(evidence, "evidence", 2_000)}`, independent: true, failures: [], budgets: { maxActions: 32, maxMs: 300_000, actionsUsed: 0, durationMs: 0 } };
    if (this.legacyPersistence) this.db.prepare("INSERT OR REPLACE INTO bae_self_evolution_experiments VALUES(?,?,?,?)").run(result.experimentId, JSON.stringify(result), result.status, new Date().toISOString());
    return result;
  }
}

/** Planner-facing read-only research tools. Candidate evaluation remains host-controlled. */
export function createSelfEvolutionTools(engine: SelfEvolutionEngine, project: string): BaeTool[] {
  const success = (summary: string, data: unknown, verified = true): BaeToolResult => ({ status: "SUCCESS", summary, data, verified, verificationKind: "api_response" });
  return [
    {
      id: "bae.architecture_snapshot", name: "Inspect BAE architecture", description: "Built-in unbound read-only tool. Read the existing Codebase Map and return bounded static relationships, freshness, impact and runtime-usage limitations; omit capabilityId and capabilityVersion.",
      inputSchema: { type: "object", properties: { seedPath: { type: "string", maxLength: 300 }, seedSymbol: { type: "string", maxLength: 300 }, refresh: { type: "boolean" }, rebuild: { type: "boolean" } }, additionalProperties: false }, resultSchema: { type: "object" }, risk: "READ_ONLY", permissions: ["bae.read"], timeoutMs: 120_000, version: "1",
      async execute(args) { const snapshot = engine.architectureSnapshot({ ...(typeof args.seedPath === "string" ? { seedPath: args.seedPath } : {}), ...(typeof args.seedSymbol === "string" ? { seedSymbol: args.seedSymbol } : {}), refresh: args.refresh === true, rebuild: args.rebuild === true }); return success(`architecture snapshot ${snapshot.snapshotId} for ${project}`, snapshot); },
    },
    {
      id: "bae.research_hypothesis", name: "Record research hypothesis", description: "Built-in unbound lab tool. Persist an evidence-backed, bounded hypothesis for later independent evaluation. Arguments are exactly problem, statement, evidence array, and criteria string array; omit capabilityId and capabilityVersion.",
      inputSchema: { type: "object", required: ["problem", "statement", "evidence", "criteria"], properties: { problem: { type: "string", maxLength: 1_000 }, statement: { type: "string", maxLength: 2_000 }, evidence: { type: "array" }, criteria: { type: "array" } }, additionalProperties: false }, resultSchema: { type: "object" }, risk: "ISOLATED_WRITE", permissions: ["bae.write.lab"], timeoutMs: 5_000, version: "1",
      async execute(args) { const hypothesis = engine.proposeHypothesis({ problem: text(args.problem, "problem", 1_000), statement: text(args.statement, "statement", 2_000), evidence: Array.isArray(args.evidence) ? args.evidence.filter((item): item is Record<string, unknown> => item !== null && typeof item === "object" && !Array.isArray(item)).slice(0, 12) : [], criteria: Array.isArray(args.criteria) ? args.criteria.filter((item): item is string => typeof item === "string").slice(0, 12) : [] }); return success(`${hypothesis.status.toLowerCase()} hypothesis ${hypothesis.hypothesisId}`, hypothesis, hypothesis.status !== "PROPOSED"); },
    },
    {
      id: "bae.research_priority", name: "Prioritize self-improvement research", description: "Built-in unbound read-only tool. Rank bounded research candidates using deterministic evidence, impact, risk and experiment-cost weights; omit capabilityId and capabilityVersion.",
      inputSchema: { type: "object", required: ["candidates"], properties: { candidates: { type: "array" }, max: { type: "number" }, cooldownIds: { type: "array" } }, additionalProperties: false }, resultSchema: { type: "object" }, risk: "READ_ONLY", permissions: ["bae.read"], timeoutMs: 5_000, version: "1",
      async execute(args) { const candidates = Array.isArray(args.candidates) ? args.candidates as Array<Omit<PriorityCandidate, "score">> : []; const ranked = engine.prioritize(candidates, { max: typeof args.max === "number" ? args.max : undefined, cooldownIds: Array.isArray(args.cooldownIds) ? args.cooldownIds.filter((item): item is string => typeof item === "string") : [] }); return success(`ranked ${ranked.length} research candidate(s) for ${project}`, ranked); },
    },
  ];
}
