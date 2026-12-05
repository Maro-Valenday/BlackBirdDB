/**
 * Read-only codebase preflight for AI Panic.
 *
 * This module deliberately consumes the existing Codebase Map API.  It does
 * not refresh source files, call a model, write memory, or broaden the task
 * file scope.  The result is a bounded planning observation, not execution
 * evidence.
 */
import { isAbsolute, relative, resolve } from "node:path";
import {
  CODEBASE_MAP_ANALYZER_VERSION,
  CODEBASE_MAP_SCHEMA_VERSION,
  analyzeCodebaseImpact,
  getCodebaseMapStats,
  resolveCodebaseMapRoot,
  type CodebaseImpactResult,
} from "./codebase-map.ts";
import { canonicalJson, sha256Hex } from "./text.ts";

export const AI_PANIC_PREFLIGHT_SCHEMA_VERSION = 1;
export const AI_PANIC_PREFLIGHT_DEFAULT_DEPTH = 3;
export const AI_PANIC_PREFLIGHT_DEFAULT_RESULTS = 30;
export const AI_PANIC_PREFLIGHT_MAX_TARGETS = 32;

export const AI_PANIC_PREFLIGHT_STATUSES = ["READY", "PARTIAL", "INSUFFICIENT_TARGETS", "UNAVAILABLE"] as const;
export type AiPanicPreflightStatus = (typeof AI_PANIC_PREFLIGHT_STATUSES)[number];

export interface AiPanicPreflightInput {
  plan_id: string;
  task_id: string;
  revision: number;
  project: string;
  root: string;
  target_symbols?: readonly string[];
  target_paths?: readonly string[];
  authorized_scope: readonly string[];
  max_depth?: number;
  max_results?: number;
  cache_dir?: string;
}

export interface AiPanicPreflightResult {
  schema_version: number;
  preflight_id: string;
  input_hash: string;
  plan_id: string;
  task_id: string;
  revision: number;
  project: string;
  root: string;
  analyzed_at: string;
  status: AiPanicPreflightStatus;
  map: {
    schema_version: number;
    analyzer_version: string;
    freshness: string;
    coverage: string;
    refreshed_at: string | null;
    freshness_check: Record<string, unknown> | null;
  };
  targets: {
    symbols: string[];
    paths: string[];
    source: "explicit" | "authorized_scope_exact" | "none";
    truncated: boolean;
  };
  analyses: Array<Record<string, unknown>>;
  confirmed_impact: Array<Record<string, unknown>>;
  related_modules: Array<Record<string, unknown>>;
  impact_candidates: Array<Record<string, unknown>>;
  verification_candidates: Array<Record<string, unknown>>;
  unresolved: Array<Record<string, unknown>>;
  authorized_scope: string[];
  limitations: string[];
  warnings: string[];
  limits: { max_depth: number; max_results: number; target_limit: number };
  evidence: {
    source: "codebase_map";
    analyzer_version: string;
    map_schema_version: number;
    read_only: true;
    complete: boolean;
  };
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function records(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter((item): item is Record<string, unknown> => item !== null && typeof item === "object" && !Array.isArray(item)) : [];
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.trim() !== "") : [];
}

function boundedList(value: readonly string[] | undefined, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > AI_PANIC_PREFLIGHT_MAX_TARGETS) throw new Error(`${field} exceeds ${AI_PANIC_PREFLIGHT_MAX_TARGETS} entries`);
  return [...new Set(value.map((item) => {
    if (typeof item !== "string" || item.trim() === "") throw new Error(`${field} must contain non-empty strings`);
    if (item.length > 300) throw new Error(`${field} entries are too long`);
    return item.trim();
  }))];
}

function relativeTargetPath(root: string, value: string): string {
  if (isAbsolute(value)) {
    const absolute = resolve(value);
    const rel = relative(root, absolute).replace(/\\/g, "/");
    if (rel === "" || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) throw new Error("target path must stay inside project root");
    return rel;
  }
  const normalized = value.replace(/\\/g, "/").replace(/^\.\//u, "");
  if (normalized === "" || normalized.split("/").some((part) => part === ".." || part === "")) throw new Error("target path must be a relative path inside project root");
  if (/[?*\[\]]/u.test(normalized)) throw new Error("preflight target paths must be concrete files, not globs");
  return normalized;
}

function exactScopePaths(root: string, scope: readonly string[]): string[] {
  return scope.filter((item) => typeof item === "string" && item.trim() !== "" && !/[?*\[\]]/u.test(item)).map((item) => relativeTargetPath(root, item.trim()));
}

function mapFreshness(stats: Record<string, unknown>): { freshness: string; check: Record<string, unknown> | null } {
  const index = record(stats.index);
  const check = record(stats.freshness_check);
  const value = typeof check.freshness === "string" ? check.freshness : String(index.freshness ?? "unknown");
  return { freshness: value, check: Object.keys(check).length === 0 ? null : check };
}

function targetDescriptor(result: CodebaseImpactResult): Array<Record<string, unknown>> {
  return records(result.analyses).map((analysis) => record(analysis.target));
}

function collectResultData(
  analyses: Array<Record<string, unknown>>,
  maxResults: number,
): { confirmed: Array<Record<string, unknown>>; modules: Array<Record<string, unknown>>; candidates: Array<Record<string, unknown>>; tests: Array<Record<string, unknown>>; unresolved: Array<Record<string, unknown>> } {
  const confirmed: Array<Record<string, unknown>> = [];
  const candidates: Array<Record<string, unknown>> = [];
  const tests: Array<Record<string, unknown>> = [];
  const unresolved: Array<Record<string, unknown>> = [];
  const modules: Array<Record<string, unknown>> = [];
  const seenConfirmed = new Set<string>();
  const seenCandidates = new Set<string>();
  const seenTests = new Set<string>();
  const seenModules = new Set<string>();
  for (const analysis of analyses) {
    const target = record(analysis.target);
    const targetId = String(target.node_id ?? "");
    for (const relation of [...records(analysis.direct_callers), ...records(analysis.transitive_callers)]) {
      const key = `${targetId}|${String(relation.node_id ?? "")}|${String(relation.relation ?? "")}`;
      if (seenConfirmed.has(key)) continue;
      seenConfirmed.add(key);
      confirmed.push({ target_id: targetId, ...relation, source: "codebase_map.confirmed_call" });
    }
    for (const candidate of records(analysis.candidates)) {
      const resolution = String(candidate.resolution ?? "unresolved");
      const key = `${String(candidate.source_id ?? candidate.source_path ?? "")}|${String(candidate.callee_name ?? "")}|${String(candidate.call_line ?? "")}|${resolution}`;
      if (seenCandidates.has(key)) continue;
      seenCandidates.add(key);
      const item = { target_id: targetId, ...candidate, source: "codebase_map.call_observation", certainty: resolution === "candidate" ? "candidate" : "unresolved" };
      candidates.push(item);
      if (resolution !== "candidate") unresolved.push(item);
    }
    for (const test of records(analysis.related_tests)) {
      const path = typeof test.path === "string" ? test.path : typeof test.test_path === "string" ? test.test_path : undefined;
      if (path === undefined) continue;
      const key = `${String(test.source_path ?? target.path ?? "")}|${path}`;
      if (seenTests.has(key)) continue;
      seenTests.add(key);
      const confidence = String(test.confidence ?? "heuristic");
      tests.push({ target_id: targetId, test_path: path, source_path: test.source_path ?? target.path ?? null, evidence: test.evidence ?? "unknown", confidence, relation: confidence === "heuristic" ? "heuristic_test" : "static_test", source: "codebase_map.test_for" });
    }
    for (const module of records(analysis.related_modules)) {
      const key = `${targetId}|${String(module.path ?? "")}|${String(module.direction ?? "")}|${String(module.type ?? "")}`;
      if (seenModules.has(key)) continue;
      seenModules.add(key);
      modules.push({ target_id: targetId, ...module, source: "codebase_map.module_edge" });
    }
  }
  return { confirmed: confirmed.slice(0, maxResults), modules: modules.slice(0, maxResults), candidates: candidates.slice(0, maxResults), tests: tests.slice(0, maxResults), unresolved: unresolved.slice(0, maxResults) };
}

/** Run a bounded, read-only Codebase Map analysis for one AI Panic task. */
export function runAiPanicPreflight(input: AiPanicPreflightInput): AiPanicPreflightResult {
  if (!Number.isInteger(input.revision) || input.revision < 1) throw new Error("preflight revision must be a positive integer");
  const root = resolveCodebaseMapRoot(input.root);
  const requestedSymbols = boundedList(input.target_symbols, "target_symbols");
  const requestedExplicitPaths = boundedList(input.target_paths, "target_paths").map((item) => relativeTargetPath(root, item));
  const authorizedScope = boundedList(input.authorized_scope, "authorized_scope");
  const scopePaths = requestedExplicitPaths.length === 0 && requestedSymbols.length === 0 ? exactScopePaths(root, authorizedScope) : [];
  const pathCandidates = [...new Set(requestedExplicitPaths.length > 0 ? requestedExplicitPaths : scopePaths)];
  // The target limit is total across symbols and paths.  Keeping one shared
  // budget prevents a caller from multiplying the bounded analysis fan-out by
  // filling both input arrays to their individual maxima.
  const symbols = requestedSymbols.slice(0, AI_PANIC_PREFLIGHT_MAX_TARGETS);
  const paths = pathCandidates.slice(0, Math.max(0, AI_PANIC_PREFLIGHT_MAX_TARGETS - symbols.length));
  const targetSource = requestedSymbols.length > 0 || requestedExplicitPaths.length > 0 ? "explicit" : paths.length > 0 ? "authorized_scope_exact" : "none";
  const targetTruncated = requestedSymbols.length > symbols.length || pathCandidates.length > paths.length;
  const maxDepth = input.max_depth ?? AI_PANIC_PREFLIGHT_DEFAULT_DEPTH;
  const maxResults = input.max_results ?? AI_PANIC_PREFLIGHT_DEFAULT_RESULTS;
  if (!Number.isInteger(maxDepth) || maxDepth < 0 || maxDepth > 8) throw new Error("max_depth must be an integer from 0 through 8");
  if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 100) throw new Error("max_results must be an integer from 1 through 100");
  const analyzedAt = new Date().toISOString();
  const baseIdentity = { plan_id: input.plan_id, task_id: input.task_id, revision: input.revision, project: input.project, root, symbols, paths, authorized_scope: authorizedScope, max_depth: maxDepth, max_results: maxResults };
  const inputHash = sha256Hex(canonicalJson(baseIdentity));
  if (targetSource === "none") {
    const preflight: Omit<AiPanicPreflightResult, "preflight_id"> = {
      schema_version: AI_PANIC_PREFLIGHT_SCHEMA_VERSION, input_hash: inputHash, plan_id: input.plan_id, task_id: input.task_id, revision: input.revision, project: input.project, root, analyzed_at: analyzedAt,
      status: "INSUFFICIENT_TARGETS", map: { schema_version: CODEBASE_MAP_SCHEMA_VERSION, analyzer_version: CODEBASE_MAP_ANALYZER_VERSION, freshness: "unknown", coverage: "unknown", refreshed_at: null, freshness_check: null },
      targets: { symbols, paths, source: "none", truncated: false }, analyses: [], confirmed_impact: [], related_modules: [], impact_candidates: [], verification_candidates: [], unresolved: [], authorized_scope: authorizedScope,
      limitations: ["No explicit symbol or concrete file target was supplied; impact was not inferred from free-form task text."], warnings: ["Provide target_symbols or concrete target_paths to run codebase preflight."], limits: { max_depth: maxDepth, max_results: maxResults, target_limit: AI_PANIC_PREFLIGHT_MAX_TARGETS },
      evidence: { source: "codebase_map", analyzer_version: CODEBASE_MAP_ANALYZER_VERSION, map_schema_version: CODEBASE_MAP_SCHEMA_VERSION, read_only: true, complete: false },
    };
    return { ...preflight, preflight_id: `preflight_${sha256Hex(canonicalJson(preflight)).slice(0, 24)}` };
  }
  let stats: Record<string, unknown>;
  try { stats = getCodebaseMapStats(root, { cacheDir: input.cache_dir, verifyFreshness: true }); }
  catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const unavailable: Omit<AiPanicPreflightResult, "preflight_id"> = {
      schema_version: AI_PANIC_PREFLIGHT_SCHEMA_VERSION, input_hash: inputHash, plan_id: input.plan_id, task_id: input.task_id, revision: input.revision, project: input.project, root, analyzed_at: analyzedAt,
      status: "UNAVAILABLE", map: { schema_version: CODEBASE_MAP_SCHEMA_VERSION, analyzer_version: CODEBASE_MAP_ANALYZER_VERSION, freshness: "unavailable", coverage: "unknown", refreshed_at: null, freshness_check: null },
      targets: { symbols, paths, source: targetSource, truncated: targetTruncated }, analyses: [], confirmed_impact: [], related_modules: [], impact_candidates: [], verification_candidates: [], unresolved: [], authorized_scope: authorizedScope,
      limitations: ["The existing Codebase Map could not be read; no impact claim is made."], warnings: [reason], limits: { max_depth: maxDepth, max_results: maxResults, target_limit: AI_PANIC_PREFLIGHT_MAX_TARGETS },
      evidence: { source: "codebase_map", analyzer_version: CODEBASE_MAP_ANALYZER_VERSION, map_schema_version: CODEBASE_MAP_SCHEMA_VERSION, read_only: true, complete: false },
    };
    return { ...unavailable, preflight_id: `preflight_${sha256Hex(canonicalJson(unavailable)).slice(0, 24)}` };
  }
  const freshness = mapFreshness(stats);
  const analyses: Array<Record<string, unknown>> = [];
  const warnings: string[] = [];
  const limitations = ["Impact is bounded static analysis; dynamic dispatch, reflection, runtime registration, generated code and unindexed files are not complete.", "Impact candidates and unresolved calls are observations and never drive confirmed traversal.", "Verification candidates are recommendations; they do not prove that a test ran."];
  const targets = [...symbols.map((symbol) => ({ symbol })), ...paths.map((path) => ({ path }))];
  let targetFailures = 0;
  for (const target of targets) {
    try {
      const result = analyzeCodebaseImpact(root, target, { cacheDir: input.cache_dir, verify_freshness: true, max_depth: maxDepth, max_results: maxResults, include_candidates: true });
      analyses.push(...records(result.analyses));
      warnings.push(...strings(result.warnings));
    } catch (error) {
      targetFailures += 1;
      warnings.push(`${JSON.stringify(target)}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const data = collectResultData(analyses, maxResults);
  const stale = freshness.freshness !== "current_at_check";
  const failedTarget = targets.length > 0 && targetFailures === targets.length;
  const mapIndex = record(stats.index);
  const incompleteAnalysis = analyses.some((analysis) => String(analysis.completeness ?? "inconclusive") !== "bounded_static");
  const status: AiPanicPreflightStatus = failedTarget ? "UNAVAILABLE" : stale || targetTruncated || targetFailures > 0 || analyses.length === 0 || incompleteAnalysis || String(mapIndex.coverage ?? "unknown") !== "complete_at_last_refresh" ? "PARTIAL" : "READY";
  if (stale) warnings.push(`Index freshness is ${freshness.freshness}; dispatch requires a fresh map.`);
  const resultWithoutId: Omit<AiPanicPreflightResult, "preflight_id"> = {
    schema_version: AI_PANIC_PREFLIGHT_SCHEMA_VERSION, input_hash: inputHash, plan_id: input.plan_id, task_id: input.task_id, revision: input.revision, project: input.project, root, analyzed_at: analyzedAt, status,
    map: { schema_version: Number(mapIndex.schema_version ?? CODEBASE_MAP_SCHEMA_VERSION), analyzer_version: String(mapIndex.analyzer_version ?? CODEBASE_MAP_ANALYZER_VERSION), freshness: freshness.freshness, coverage: String(mapIndex.coverage ?? "unknown"), refreshed_at: typeof mapIndex.refreshed_at === "string" ? mapIndex.refreshed_at : null, freshness_check: freshness.check },
    targets: { symbols, paths, source: targetSource, truncated: targetTruncated }, analyses, confirmed_impact: data.confirmed, related_modules: data.modules, impact_candidates: data.candidates, verification_candidates: data.tests, unresolved: data.unresolved, authorized_scope: authorizedScope,
    limitations, warnings: [...new Set(warnings)], limits: { max_depth: maxDepth, max_results: maxResults, target_limit: AI_PANIC_PREFLIGHT_MAX_TARGETS },
    evidence: { source: "codebase_map", analyzer_version: String(mapIndex.analyzer_version ?? CODEBASE_MAP_ANALYZER_VERSION), map_schema_version: Number(mapIndex.schema_version ?? CODEBASE_MAP_SCHEMA_VERSION), read_only: true, complete: status === "READY" },
  };
  return { ...resultWithoutId, preflight_id: `preflight_${sha256Hex(canonicalJson(resultWithoutId)).slice(0, 24)}` };
}

/** Convert an input or map failure into an explicit, non-success snapshot. */
export function unavailableAiPanicPreflight(input: Partial<AiPanicPreflightInput>, reason: string): AiPanicPreflightResult {
  const planId = typeof input.plan_id === "string" ? input.plan_id : "unknown";
  const taskId = typeof input.task_id === "string" ? input.task_id : "unknown";
  const project = typeof input.project === "string" ? input.project : "unknown";
  const root = typeof input.root === "string" ? input.root : "unknown";
  const revision = Number.isInteger(input.revision) && (input.revision as number) > 0 ? input.revision as number : 0;
  const authorizedScope = Array.isArray(input.authorized_scope) ? input.authorized_scope.filter((item): item is string => typeof item === "string").slice(0, AI_PANIC_PREFLIGHT_MAX_TARGETS) : [];
  const snapshot: Omit<AiPanicPreflightResult, "preflight_id"> = {
    schema_version: AI_PANIC_PREFLIGHT_SCHEMA_VERSION,
    input_hash: sha256Hex(canonicalJson({ plan_id: planId, task_id: taskId, revision, project, root, authorized_scope: authorizedScope, reason })),
    plan_id: planId, task_id: taskId, revision, project, root, analyzed_at: new Date().toISOString(), status: "UNAVAILABLE",
    map: { schema_version: CODEBASE_MAP_SCHEMA_VERSION, analyzer_version: CODEBASE_MAP_ANALYZER_VERSION, freshness: "unavailable", coverage: "unknown", refreshed_at: null, freshness_check: null },
    targets: { symbols: [], paths: [], source: "none", truncated: false }, analyses: [], confirmed_impact: [], related_modules: [], impact_candidates: [], verification_candidates: [], unresolved: [], authorized_scope: authorizedScope,
    limitations: ["The preflight input or Codebase Map could not be processed; no impact claim is made."], warnings: [reason.slice(0, 1000)],
    limits: { max_depth: input.max_depth ?? AI_PANIC_PREFLIGHT_DEFAULT_DEPTH, max_results: input.max_results ?? AI_PANIC_PREFLIGHT_DEFAULT_RESULTS, target_limit: AI_PANIC_PREFLIGHT_MAX_TARGETS },
    evidence: { source: "codebase_map", analyzer_version: CODEBASE_MAP_ANALYZER_VERSION, map_schema_version: CODEBASE_MAP_SCHEMA_VERSION, read_only: true, complete: false },
  };
  return { ...snapshot, preflight_id: `preflight_${sha256Hex(canonicalJson(snapshot)).slice(0, 24)}` };
}

export const runCodebasePreflight = runAiPanicPreflight;
