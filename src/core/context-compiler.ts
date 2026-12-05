/** Deterministic, revision-bound context packages for AI Panic tasks. */
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";

import { expandCodebaseMap, getCodebaseMapStats, resolveCodebaseMapRoot } from "./codebase-map.ts";
import { currentInvariantContext } from "./engineering-invariants.ts";
import { BlackBirdError } from "./store.ts";
import { canonicalJson, sha256Hex } from "./text.ts";
import { hasTemporalKnowledgeSchema, queryTemporalKnowledge, RELATION_TYPES, type TemporalRelationType } from "./temporal-knowledge.ts";
import type { ObservabilityRuntime } from "./observability-runtime.ts";

export const CONTEXT_COMPILER_SCHEMA_VERSION = 2;
export const CONTEXT_PACKAGE_STATUSES = ["CURRENT", "STALE", "UNVERIFIED"] as const;
export type ContextPackageStatus = (typeof CONTEXT_PACKAGE_STATUSES)[number];

export interface ContextCompilerInput {
  project: string;
  plan_id: string;
  task: Record<string, unknown>;
  plan_revision: number;
  analysis: Record<string, unknown>;
  root?: string;
  max_bytes?: number;
  /** Internal/local tuning; MCP callers configure this in context_sources.codebase_map. */
  graph_expansion?: Record<string, unknown>;
  /** Optional, explicitly supplied Temporal Knowledge rows. Never queried implicitly. */
  temporal_facts?: Array<Record<string, unknown>>;
  temporal_relations?: Array<Record<string, unknown>>;
  /** A caller supplied temporal source/handle. It is only considered when the schema is declared available. */
  temporal_db?: DatabaseSyncType;
  temporal_schema_available?: boolean;
  /** Optional fail-open instrumentation; never required for compilation. */
  observability?: ObservabilityRuntime;
}

export interface ContextPackage {
  schema_version: number;
  context_id: string;
  project_id: string;
  plan_id: string;
  task_id: string;
  root_key: string | null;
  plan_revision: number;
  source_revision: string;
  created_at: string;
  freshness: ContextPackageStatus;
  task_summary: string;
  acceptance_criteria: string[];
  relevant_files: Array<Record<string, unknown>>;
  relevant_symbols: Array<Record<string, unknown>>;
  related_tests: Array<Record<string, unknown>>;
  applicable_invariants: Array<Record<string, unknown>>;
  error_precedents: Array<Record<string, unknown>>;
  code_precedents: Array<Record<string, unknown>>;
  verified_skills: Array<Record<string, unknown>>;
  dependencies: string[];
  constraints: string[];
  verification_plan: string[];
  token_budget_estimate: { method: string; estimated_tokens: number; payload_bytes: number };
  included_sources: Array<Record<string, unknown>>;
  omitted_sources: Array<Record<string, unknown>>;
  graph_expansion: Record<string, unknown>;
  temporal_knowledge: {
    status: "OMITTED" | "INCLUDED" | "UNAVAILABLE" | "INVALID";
    facts: Array<Record<string, unknown>>;
    relations: Array<Record<string, unknown>>;
    dependency_ids: string[];
    revision: string | null;
    traversal: Record<string, unknown> | null;
  };
  warnings: string[];
}

function invalid(message: string, details: Record<string, unknown> = {}): never {
  throw new BlackBirdError("AI_PANIC_ARGUMENT_INVALID", message, details);
}

function text(value: unknown, field: string, required = false, max = 4000): string {
  if (typeof value !== "string" || value.trim() === "") {
    if (required) invalid(`${field} is required`, { field });
    return "";
  }
  const result = value.trim();
  if (Array.from(result).length > max) invalid(`${field} exceeds ${max} characters`, { field, max });
  return result;
}

function list(value: unknown, field: string, max = 32): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > max) invalid(`${field} must be an array of at most ${max} items`, { field, max });
  return [...new Set(value.map((item, index) => text(item, `${field}[${index}]`, true, 4000)))];
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid(`${field} must be an object`, { field });
  return value as Record<string, unknown>;
}

function json(value: unknown): string {
  try { return canonicalJson(value); } catch { invalid("context package contains non-serializable data"); }
}

function parse<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string") return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

function nowIso(): string { return new Date().toISOString(); }

function sourceMap(analysis: Record<string, unknown>): Record<string, unknown> {
  const sources = analysis.context_sources;
  if (sources === null || typeof sources !== "object" || Array.isArray(sources)) return {};
  return sources as Record<string, unknown>;
}

function scopeMatches(path: string, scope: string): boolean {
  const normalizedPath = path.replace(/\\/g, "/");
  const normalizedScope = scope.replace(/\\/g, "/");
  if (normalizedScope === "" || normalizedScope === "**") return true;
  if (!normalizedScope.includes("*")) return normalizedPath === normalizedScope || normalizedPath.startsWith(`${normalizedScope.replace(/\/$/u, "")}/`);
  const escaped = normalizedScope.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp(`^${escaped}$`, "u").test(normalizedPath);
}

function asRows(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter((row): row is Record<string, unknown> => row !== null && typeof row === "object" && !Array.isArray(row)) : [];
}

/** Keep temporal rows opaque but enforce the compiler's trust boundary. */
function boundedTemporalRows(value: unknown, field: string, scope: { project: string; root: string | undefined; session?: string }): { rows: Array<Record<string, unknown>>; invalid: number } {
  const rows = asRows(value);
  const accepted: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  let invalidCount = Array.isArray(value) ? Math.max(0, value.length - rows.length) : (value === undefined ? 0 : 1);
  for (const row of rows.slice(0, 128)) {
    const rowProject = row.project ?? row.project_id;
    const rowRoot = row.root ?? row.root_key;
    const rowSession = row.session ?? row.session_id;
    if (typeof rowProject !== "string" || rowProject !== scope.project) { invalidCount += 1; continue; }
    if (scope.root !== undefined && rowRoot !== undefined && String(rowRoot) !== scope.root) { invalidCount += 1; continue; }
    if (scope.session !== undefined && rowSession !== undefined && String(rowSession) !== scope.session) { invalidCount += 1; continue; }
    // Temporal rows must carry an identity and at least one temporal marker.
    const id = row.id ?? row.fact_id ?? row.relation_id ?? row.event_id;
    const hasTime = row.valid_at !== undefined || row.valid_from !== undefined || row.valid_until !== undefined || row.observed_at !== undefined || row.recorded_at !== undefined;
    if (typeof id !== "string" || id.trim() === "" || !hasTime) { invalidCount += 1; continue; }
    if (seen.has(id)) { invalidCount += 1; continue; }
    seen.add(id);
    accepted.push({ ...row, temporal_state: row.temporal_state ?? (row.valid_until === undefined ? "CURRENT" : "HISTORICAL") });
  }
  if (rows.length > 128) invalidCount += rows.length - 128;
  return { rows: accepted, invalid: invalidCount };
}

function temporalQueryOptions(configured: Record<string, unknown>): {
  entityId?: string;
  relationType?: TemporalRelationType;
  asOf?: string;
  observedAsOf?: string;
  includeHistory: boolean;
  maxRows: number;
  maxDepth: number;
} {
  const optionalText = (key: string, max: number): string | undefined => {
    if (configured[key] === undefined) return undefined;
    return text(configured[key], `context_sources.temporal_knowledge.${key}`, true, max);
  };
  const optionalTimestamp = (key: string): string | undefined => {
    const value = optionalText(key, 100);
    if (value === undefined) return undefined;
    if (!Number.isFinite(Date.parse(value))) invalid(`context_sources.temporal_knowledge.${key} must be a valid timestamp`, { field: `context_sources.temporal_knowledge.${key}` });
    return new Date(value).toISOString();
  };
  const entityId = optionalText("entity_id", 2048);
  const relationValue = optionalText("relation_type", 40);
  if (relationValue !== undefined && !(RELATION_TYPES as readonly string[]).includes(relationValue)) {
    invalid("context_sources.temporal_knowledge.relation_type is unsupported", { field: "context_sources.temporal_knowledge.relation_type", allowed: [...RELATION_TYPES] });
  }
  const includeHistory = configured["include_history"];
  if (includeHistory !== undefined && typeof includeHistory !== "boolean") {
    invalid("context_sources.temporal_knowledge.include_history must be a boolean", { field: "context_sources.temporal_knowledge.include_history" });
  }
  const maxRows = configured["max_rows"];
  if (maxRows !== undefined && (typeof maxRows !== "number" || !Number.isInteger(maxRows) || maxRows < 1 || maxRows > 128)) {
    invalid("context_sources.temporal_knowledge.max_rows must be an integer from 1 through 128", { field: "context_sources.temporal_knowledge.max_rows", min: 1, max: 128 });
  }
  const maxDepth = configured["max_depth"];
  if (maxDepth !== undefined && (typeof maxDepth !== "number" || !Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > 3)) {
    invalid("context_sources.temporal_knowledge.max_depth must be an integer from 1 through 3", { field: "context_sources.temporal_knowledge.max_depth", min: 1, max: 3 });
  }
  if ((maxDepth ?? 1) > 1 && entityId === undefined) {
    invalid("context_sources.temporal_knowledge.max_depth greater than 1 requires entity_id", { field: "context_sources.temporal_knowledge.entity_id" });
  }
  const asOf = optionalTimestamp("as_of");
  const observedAsOf = optionalTimestamp("observed_as_of");
  return {
    ...(entityId === undefined ? {} : { entityId }),
    ...(relationValue === undefined ? {} : { relationType: relationValue as TemporalRelationType }),
    ...(asOf === undefined ? {} : { asOf }),
    ...(observedAsOf === undefined ? {} : { observedAsOf }),
    includeHistory: includeHistory === undefined ? true : includeHistory,
    maxRows: maxRows === undefined ? 128 : maxRows,
    maxDepth: maxDepth === undefined ? 1 : maxDepth,
  };
}

function temporalRowsFromInput(input: ContextCompilerInput, sources: Record<string, unknown>, project: string): { facts: Array<Record<string, unknown>>; relations: Array<Record<string, unknown>>; status: ContextPackage["temporal_knowledge"]["status"]; warning?: string; dependencyIds: string[]; revision: string | null; traversal: Record<string, unknown> | null } {
  const configured = sources.temporal_knowledge && typeof sources.temporal_knowledge === "object" && !Array.isArray(sources.temporal_knowledge)
    ? sources.temporal_knowledge as Record<string, unknown> : {};
  const explicit = input.temporal_db !== undefined || input.temporal_facts !== undefined || input.temporal_relations !== undefined || Object.keys(configured).length > 0;
  if (!explicit) return { facts: [], relations: [], status: "OMITTED", dependencyIds: [], revision: null, traversal: null };
  if (configured.schema_available === false || (configured.schema_available === undefined && input.temporal_schema_available === false)) {
    return { facts: [], relations: [], status: "UNAVAILABLE", warning: "Temporal Knowledge schema is unavailable; temporal context was omitted.", dependencyIds: [], revision: null, traversal: null };
  }
  const scope = { project, root: typeof configured.root === "string" ? configured.root : input.root, session: typeof configured.session_id === "string" ? configured.session_id : (typeof sources.session_id === "string" ? sources.session_id : undefined) };
  let suppliedFacts = input.temporal_facts ?? configured.facts;
  let suppliedRelations = input.temporal_relations ?? configured.relations;
  let traversal: Record<string, unknown> | null = null;
  if (input.temporal_db !== undefined && input.temporal_schema_available === true) {
    if (!hasTemporalKnowledgeSchema(input.temporal_db)) return { facts: [], relations: [], status: "UNAVAILABLE", warning: "Temporal Knowledge schema is unavailable; temporal context was omitted.", dependencyIds: [], revision: null, traversal: null };
    if (scope.root === undefined || scope.session === undefined) return { facts: [], relations: [], status: "INVALID", warning: "Temporal Knowledge query requires explicit root and session scope; temporal context was omitted.", dependencyIds: [], revision: null, traversal: null };
    const queryOptions = temporalQueryOptions(configured);
    try {
      const queried = queryTemporalKnowledge(input.temporal_db, { project, root: scope.root, session: scope.session, ...queryOptions });
      suppliedFacts = suppliedFacts ?? queried.events;
      suppliedRelations = suppliedRelations ?? queried.relations;
      traversal = queried.traversal;
    } catch (error) {
      return { facts: [], relations: [], status: "UNAVAILABLE", warning: `Temporal Knowledge query was unavailable: ${error instanceof Error ? error.message : String(error)}`, dependencyIds: [], revision: null, traversal: null };
    }
  }
  const factResult = boundedTemporalRows(suppliedFacts, "temporal_facts", scope);
  const relationResult = boundedTemporalRows(suppliedRelations, "temporal_relations", scope);
  const invalidCount = factResult.invalid + relationResult.invalid;
  const facts = factResult.rows;
  const relations = relationResult.rows;
  const dependencyIds = [...new Set([...facts, ...relations].flatMap((row) => {
    const values = [row.dependency_id, row.revision_id, row.event_id, row.fact_id, row.relation_id];
    return values.filter((value): value is string => typeof value === "string" && value.trim() !== "");
  }))].slice(0, 256);
  const revision = facts.length + relations.length > 0 || traversal !== null
    ? sha256Hex(json({ facts, relations, traversal, schema: configured.schema_version ?? null })).slice(0, 32)
    : null;
  const warnings: string[] = [];
  if (invalidCount > 0) warnings.push(`${invalidCount} temporal rows were omitted because they were out of scope or schema-invalid.`);
  if (traversal?.["relations_truncated"] === true || traversal?.["events_truncated"] === true) warnings.push("Temporal results were truncated by the configured row limit; additional related history may exist.");
  return { facts, relations, status: invalidCount > 0 && facts.length + relations.length === 0 ? "INVALID" : facts.length + relations.length > 0 ? "INCLUDED" : "OMITTED", warning: warnings.length > 0 ? warnings.join(" ") : undefined, dependencyIds, revision, traversal };
}

export function codebaseMapRevision(stats: Record<string, unknown>): string {
  const index = stats.index as Record<string, unknown> | undefined;
  const totals = stats.totals as Record<string, unknown> | undefined;
  const freshness = stats.freshness_check as Record<string, unknown> | undefined;
  return sha256Hex(json({
    refreshed_at: index?.refreshed_at ?? null,
    analyzer_version: index?.analyzer_version ?? null,
    totals: totals ?? null,
    changed_or_unindexed_files: freshness?.changed_or_unindexed_files ?? null,
  }));
}

export function codebaseMapRootKey(root: string): string {
  const canonical = resolveCodebaseMapRoot(root);
  return `root_${sha256Hex(canonical.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()).slice(0, 32)}`;
}

function safeRootKey(root: string): string | null {
  try { return codebaseMapRootKey(root); } catch { return null; }
}

export function currentCodebaseMapIdentity(root: string): { root_key: string; revision: string; freshness: ContextPackageStatus; changed_files: number | null } {
  const stats = getCodebaseMapStats(root, { verifyFreshness: true });
  const check = stats.freshness_check as Record<string, unknown> | undefined;
  const changed = Number(check?.changed_or_unindexed_files);
  const current = check?.freshness === "current_at_check" && Number.isFinite(changed) && changed === 0;
  return {
    root_key: codebaseMapRootKey(root),
    revision: codebaseMapRevision(stats),
    freshness: current ? "CURRENT" : "STALE",
    changed_files: Number.isFinite(changed) ? changed : null,
  };
}

function safeStats(root: string | undefined): { stats: Record<string, unknown> | null; revision: string | null; freshness: ContextPackageStatus; warning?: string } {
  if (root === undefined || root.trim() === "") return { stats: null, revision: null, freshness: "UNVERIFIED" };
  try {
    const stats = getCodebaseMapStats(root, { verifyFreshness: true });
    const check = (stats.freshness_check as Record<string, unknown> | undefined)?.freshness;
    const current = check === "current_at_check" && Number((stats.freshness_check as Record<string, unknown> | undefined)?.changed_or_unindexed_files ?? 1) === 0;
    return { stats, revision: codebaseMapRevision(stats), freshness: current ? "CURRENT" : "STALE", ...(current ? {} : { warning: "Codebase Map reported changed or unindexed files; refresh before relying on this package." }) };
  } catch (error) {
    return { stats: null, revision: null, freshness: "UNVERIFIED", warning: `Codebase Map was unavailable: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function taskId(task: Record<string, unknown>): string { return text(task.task_id ?? task.id, "task.task_id", true, 200); }

function trimOptional(packageValue: ContextPackage, maxBytes: number): ContextPackage {
  const candidate = structuredClone(packageValue) as ContextPackage;
  const optional = ["verified_skills", "code_precedents", "error_precedents", "related_tests", "relevant_symbols", "relevant_files"] as const;
  let size = Buffer.byteLength(json(candidate), "utf8");
  // Temporal context is advisory and is always the first source trimmed under
  // a byte budget. Preserve current/historical ordering while dropping tail rows.
  if (size > maxBytes) {
    const temporal = candidate.temporal_knowledge;
    let temporalTrimmed = false;
    for (const field of ["relations", "facts"] as const) {
      const rows = temporal[field];
      const before = rows.length;
      while (rows.length > 0 && Buffer.byteLength(json(candidate), "utf8") > maxBytes) rows.pop();
      if (rows.length !== before) {
        temporalTrimmed = true;
        if (temporal.traversal !== null) temporal.traversal[field === "relations" ? "relations_truncated" : "events_truncated"] = true;
        candidate.omitted_sources.push({ source: `temporal_knowledge.${field}`, reason: "context_budget", omitted_items: before - rows.length, required: false });
      }
    }
    if (temporalTrimmed) candidate.warnings.push("Temporal context was trimmed by the context byte budget; additional related history may exist.");
    size = Buffer.byteLength(json(candidate), "utf8");
  }
  for (const field of optional) {
    if (size <= maxBytes) break;
    const rows = candidate[field] as Array<Record<string, unknown>>;
    const removable = rows.filter((row) => row.required !== true).length;
    if (removable === 0) continue;
    const before = rows.length;
    // Remove lowest-priority rows first. All graph additions are appended in
    // deterministic rank order, so removing from the tail preserves direct
    // context and the best expansion candidates.
    while (rows.length > 0 && Buffer.byteLength(json(candidate), "utf8") > maxBytes) {
      const index = [...rows].map((row, position) => ({ row, position }))
        .reverse().find((item) => item.row.required !== true)?.position;
      if (index === undefined) break;
      rows.splice(index, 1);
    }
    candidate.omitted_sources.push({ source: field, reason: "context_budget", omitted_items: before - rows.length, required: false });
    size = Buffer.byteLength(json(candidate), "utf8");
  }
  const expansion = candidate.graph_expansion;
  if (size > maxBytes && Array.isArray(expansion.additional_nodes)) {
    const nodes = expansion.additional_nodes as Array<Record<string, unknown>>;
    const before = nodes.length;
    while (nodes.length > 0 && Buffer.byteLength(json(candidate), "utf8") > maxBytes) nodes.pop();
    if (nodes.length !== before) candidate.omitted_sources.push({ source: "graph_expansion", reason: "context_budget", omitted_items: before - nodes.length, required: false });
    size = Buffer.byteLength(json(candidate), "utf8");
  }
  if (size > maxBytes) candidate.warnings.push("Mandatory context exceeds the requested byte budget; the package is returned with an explicit budget warning.");
  return candidate;
}

function buildPackage(input: ContextCompilerInput): ContextPackage {
  const project = text(input.project, "project", true, 200);
  const planId = text(input.plan_id, "plan_id", true, 200);
  if (!Number.isInteger(input.plan_revision) || input.plan_revision < 1) invalid("plan_revision must be a positive integer", { field: "plan_revision" });
  const task = object(input.task, "task");
  const analysis = object(input.analysis, "analysis");
  const sources = sourceMap(analysis);
  const taskIdValue = taskId(task);
  const temporal = temporalRowsFromInput(input, sources, project);
  const fileScope = list(task.file_scope, "task.file_scope");
  const acceptance = list(task.acceptance ?? task.acceptance_ids, "task.acceptance");
  const dependencies = [...list(task.dependencies ?? task.depends_on, "task.dependencies"), ...(input.temporal_schema_available === true ? temporal.dependencyIds : [])];
  const constraints = list(analysis.constraints, "analysis.constraints");
  const verificationPlan = list(analysis.verification_plan, "analysis.verification_plan");
  const live = safeStats(input.root);
  const map = sources.codebase_map && typeof sources.codebase_map === "object" ? sources.codebase_map as Record<string, unknown> : {};
  const changedCandidates = asRows(map.changed_file_candidates);
  const searchCandidates = asRows((map.search as Record<string, unknown> | undefined)?.results);
  const candidates = [...new Map([...changedCandidates, ...searchCandidates].map((row, index) => [
    `${String(row.path ?? row.source_path ?? "")}|${String(row.name ?? row.symbol ?? "")}|${String(row.type ?? "")}|${index < changedCandidates.length ? "changed" : "search"}`,
    row,
  ])).values()];
  const mapTests = asRows(map.related_tests);
  const selectedFiles = candidates.filter((row) => {
    const path = typeof row.path === "string" ? row.path : typeof row.source_path === "string" ? row.source_path : "";
    return path !== "" && (fileScope.length === 0 || fileScope.some((scope) => scopeMatches(path, scope)));
  });
  let relevantFiles = [...new Map([...selectedFiles, ...fileScope.map((scope) => ({ path: scope, type: "scope", required: true }))].map((row) => [String(row.path ?? ""), row])).values()].slice(0, 24);
  const selectedPaths = new Set(relevantFiles.map((row) => String(row.path ?? "")));
  let symbols = candidates.filter((row) => selectedPaths.has(String(row.path ?? "")) && (row.name !== undefined || row.symbol !== undefined)).slice(0, 24);
  let relatedTests = mapTests.filter((row) => selectedPaths.size === 0 || selectedPaths.has(String(row.source_path ?? row.path ?? ""))).slice(0, 16);

  const graphConfig = (input.graph_expansion ?? (map.graph_expansion && typeof map.graph_expansion === "object" && !Array.isArray(map.graph_expansion) ? map.graph_expansion as Record<string, unknown> : {}));
  const directSeedPaths = [...new Set([
    ...selectedFiles.map((row) => typeof row.path === "string" ? row.path : typeof row.source_path === "string" ? row.source_path : ""),
    ...fileScope.filter((scope) => scope !== "" && !scope.includes("*")),
  ].filter(Boolean))];
  const directSeedSymbols: Array<string | { path?: string; name?: string; id?: string }> = candidates
    .filter((row) => typeof row.path === "string" && (typeof row.name === "string" || typeof row.symbol === "string"))
    .map((row) => ({ path: String(row.path), name: typeof row.name === "string" ? row.name : String(row.symbol) }));
  let graphExpansion: Record<string, unknown> = {
    enabled: graphConfig.enabled !== false,
    status: "SKIPPED",
    max_depth: graphConfig.max_depth ?? 2,
    max_nodes: graphConfig.max_nodes ?? 12,
    seed_count: 0,
    additional_nodes: [],
    limits: {},
    warnings: [],
  };
  if (graphConfig.enabled === false) {
    graphExpansion = { ...graphExpansion, status: "DISABLED", warnings: ["Graph expansion was disabled for this package by the local context source configuration."] };
  } else if (input.root !== undefined && input.root.trim() !== "" && (directSeedPaths.length > 0 || directSeedSymbols.length > 0)) {
    try {
      const expansionOptions: Parameters<typeof expandCodebaseMap>[1] = {
        seed_paths: directSeedPaths,
        seed_symbols: directSeedSymbols,
        ...(graphConfig.max_depth === undefined ? {} : { max_depth: graphConfig.max_depth as number }),
        ...(graphConfig.max_nodes === undefined ? {} : { max_nodes: graphConfig.max_nodes as number }),
        ...(Array.isArray(graphConfig.edge_types) ? { edge_types: graphConfig.edge_types.map((value) => String(value)) } : {}),
        ...(Array.isArray(graphConfig.directions) ? { directions: graphConfig.directions.filter((value): value is "outgoing" | "incoming" => value === "outgoing" || value === "incoming") } : {}),
        freshness: live.freshness,
      };
      const expansion = expandCodebaseMap(input.root, expansionOptions);
      const expansionRows = asRows(expansion.nodes);
      const directFilePaths = new Set(relevantFiles.map((row) => String(row.path ?? "")));
      const directSymbolKeys = new Set(symbols.map((row) => `${String(row.path ?? "")}|${String(row.name ?? row.symbol ?? "")}`));
      const additionalSummaries: Array<Record<string, unknown>> = [];
      for (const node of expansionRows) {
        const nodeType = String(node.node_type ?? "");
        const path = typeof node.path === "string" ? node.path : "";
        const provenance = node.provenance && typeof node.provenance === "object" ? node.provenance as Record<string, unknown> : {};
        additionalSummaries.push({ node_id: node.node_id, node_type: nodeType, path: path || undefined, name: node.name, depth: node.depth, score: node.score, provenance });
        if (nodeType === "file" && path !== "" && !directFilePaths.has(path)) {
          const row = { path, type: node.category ?? "source", graph_expansion: true, context_level: "additional", required: false, depth: node.depth, score: node.score, provenance };
          if (String(node.category) === "test") relatedTests.push({ ...row, source_path: null, relation: "graph_expansion" });
          else { relevantFiles.push(row); directFilePaths.add(path); }
        } else if (nodeType === "symbol" && path !== "") {
          const key = `${path}|${String(node.name ?? "")}`;
          if (!directSymbolKeys.has(key)) {
            symbols.push({ ...node, graph_expansion: true, context_level: "additional", required: false, provenance });
            directSymbolKeys.add(key);
          }
        }
      }
      graphExpansion = {
        enabled: true,
        status: live.freshness === "STALE" ? "STALE" : "APPLIED",
        max_depth: expansion.limits.max_depth,
        max_nodes: expansion.limits.max_nodes,
        seed_count: expansion.seeds.length,
        additional_nodes: additionalSummaries,
        limits: expansion.limits,
        warnings: expansion.warnings,
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      graphExpansion = { ...graphExpansion, enabled: true, status: "UNAVAILABLE", warnings: [reason] };
    }
  } else if (input.root !== undefined && input.root.trim() !== "") {
    graphExpansion = { ...graphExpansion, enabled: true, status: "NO_CONFIDENT_SEEDS", warnings: ["Graph expansion was skipped because no exact indexed file or symbol seed was available."] };
  } else {
    graphExpansion = { ...graphExpansion, enabled: false, status: "NO_ROOT", warnings: ["Graph expansion requires an explicit Codebase Map root; direct analysis context was retained."] };
  }
  const invariantSource = sources.engineering_invariants && typeof sources.engineering_invariants === "object" ? sources.engineering_invariants as Record<string, unknown> : {};
  const invariantIds = list(invariantSource.applicable, "engineering_invariants.applicable", 32);
  const applicableInvariants = currentInvariantContext(invariantIds).map((item) => ({ ...item, provenance: { source: "engineering_invariants", revision: String(invariantSource.catalog_version ?? "unknown"), freshness: "CURRENT" } }));
  const errorSource = sources.error_memory && typeof sources.error_memory === "object" ? sources.error_memory as Record<string, unknown> : {};
  const errorPrecedents = asRows(errorSource.results ?? errorSource.hits).slice(0, 8);
  const experienceSource = sources.experience && typeof sources.experience === "object" ? sources.experience as Record<string, unknown> : {};
  const experienceSearch = experienceSource.search && typeof experienceSource.search === "object" ? experienceSource.search as Record<string, unknown> : experienceSource;
  const codePrecedents = asRows(experienceSearch.candidates ?? experienceSearch.results ?? experienceSearch.recommendations).slice(0, 3);
  const verifiedSkillSource = experienceSearch.verified_skills && typeof experienceSearch.verified_skills === "object" ? experienceSearch.verified_skills as Record<string, unknown> : {};
  const verifiedSkills = asRows(verifiedSkillSource.results).slice(0, 2).map((row) => ({
    ...row,
    provenance: { source: "verified_experience_skill", revision: `${String(row.skill_id ?? "unknown")}:v${String(row.version ?? "unknown")}`, freshness: "CURRENT" },
  }));
  const graphWarnings = Array.isArray(graphExpansion.warnings) ? graphExpansion.warnings.map((value) => String(value)) : [];
  const warnings = [...(live.warning === undefined ? [] : [live.warning]), ...graphWarnings, ...(temporal.warning === undefined ? [] : [temporal.warning]), ...(temporal.status === "UNAVAILABLE" ? ["Temporal Knowledge was explicitly requested but its schema was unavailable; legacy context was preserved."] : [])];
  const freshness: ContextPackageStatus = live.freshness;
  const rootKey = input.root === undefined || input.root.trim() === "" ? null : safeRootKey(input.root);
  const mapRevision = live.revision ?? sha256Hex(json({ context_sources: sources, analysis_id: analysis.analysis_id ?? null }));
  const sourceRevision = `${mapRevision}:${rootKey ?? "no-root"}:${sha256Hex(json(graphConfig)).slice(0, 16)}:${temporal.revision ?? "no-temporal"}`;
  const mapProvenance = { source: "codebase_map", revision: live.revision ?? "analysis_snapshot", freshness: live.freshness };
  const analysisProvenance = { source: "analysis_snapshot", revision: String(analysis.analysis_id ?? "unknown"), freshness: "AS_OF_ANALYSIS" };
  const provenanceFor = (row: Record<string, unknown>): Record<string, unknown> => {
    const existing = row.provenance;
    return existing !== null && typeof existing === "object" && !Array.isArray(existing) ? existing as Record<string, unknown> : mapProvenance;
  };
  const filesWithProvenance = relevantFiles.map((row) => ({ ...row, context_level: row.context_level ?? "direct", required: row.required ?? true, provenance: provenanceFor(row) }));
  const symbolsWithProvenance = symbols.map((row) => ({ ...row, context_level: row.context_level ?? "direct", provenance: provenanceFor(row) }));
  const testsWithProvenance = relatedTests.map((row) => ({ ...row, context_level: row.context_level ?? "direct", provenance: provenanceFor(row) }));
  const errorsWithProvenance = errorPrecedents.map((row) => ({ ...row, provenance: { ...analysisProvenance, source: "error_memory" } }));
  const precedentsWithProvenance = codePrecedents.map((row) => ({ ...row, provenance: { ...analysisProvenance, source: "codebase_experience" } }));
  const sourceItems = [
    { source: "ai_panic", revision: String(analysis.analysis_id ?? "unknown"), freshness: "CURRENT", required: true },
    { source: "codebase_map", revision: live.revision ?? "analysis_snapshot", freshness, required: fileScope.length > 0 },
    { source: "error_memory", revision: "analysis_snapshot", freshness: "AS_OF_ANALYSIS", required: false },
    { source: "engineering_invariants", revision: String(invariantSource.catalog_version ?? "unknown"), freshness: "CURRENT", required: true },
    { source: "codebase_experience", revision: "analysis_snapshot", freshness: "AS_OF_ANALYSIS", required: false },
    { source: "codebase_experience.verified_skills", revision: "analysis_snapshot", freshness: "AS_OF_ANALYSIS", required: false },
    ...(graphExpansion.enabled ? [{ source: "codebase_map.graph_expansion", revision: live.revision ?? "analysis_snapshot", freshness: live.freshness, required: false }] : []),
    ...(temporal.status === "INCLUDED" ? [{ source: "temporal_knowledge", revision: temporal.revision, freshness: "CURRENT", required: false }] : []),
  ];
  const omittedSources: Array<Record<string, unknown>> = [];
  if (codePrecedents.length === 0) omittedSources.push({ source: "codebase_experience", reason: "no_matching_precedent", required: false });
  if (verifiedSkills.length === 0) omittedSources.push({ source: "codebase_experience.verified_skills", reason: String(verifiedSkillSource.status ?? "no_verified_match"), required: false });
  if (errorPrecedents.length === 0) omittedSources.push({ source: "error_memory", reason: "no_matching_error", required: false });
  if (temporal.status !== "INCLUDED") {
    const reason = temporal.status === "OMITTED"
      ? temporal.traversal === null ? "not_supplied" : "no_matching_records"
      : temporal.status === "UNAVAILABLE" ? "schema_unavailable" : "schema_invalid";
    omittedSources.push({ source: "temporal_knowledge", reason, required: false });
  }
  const payload: ContextPackage = {
    schema_version: CONTEXT_COMPILER_SCHEMA_VERSION,
    context_id: "",
    project_id: project,
    plan_id: planId,
    task_id: taskIdValue,
    root_key: rootKey,
    plan_revision: input.plan_revision,
    source_revision: sourceRevision,
    created_at: nowIso(),
    freshness,
    task_summary: text(task.description ?? task.title, "task.description", true, 4000),
    acceptance_criteria: acceptance,
    relevant_files: filesWithProvenance,
    relevant_symbols: symbolsWithProvenance,
    related_tests: testsWithProvenance,
    applicable_invariants: applicableInvariants,
    error_precedents: errorsWithProvenance,
    code_precedents: precedentsWithProvenance,
    verified_skills: verifiedSkills,
    dependencies,
    constraints,
    verification_plan: verificationPlan,
    token_budget_estimate: { method: "UTF-8 bytes divided by 4; estimate only", estimated_tokens: 0, payload_bytes: 0 },
    included_sources: sourceItems,
    omitted_sources: omittedSources,
    graph_expansion: graphExpansion,
    temporal_knowledge: {
      status: temporal.status,
      facts: temporal.facts,
      relations: temporal.relations,
      dependency_ids: temporal.dependencyIds,
      revision: temporal.revision,
      traversal: temporal.traversal,
    },
    warnings,
  };
  const budget = input.max_bytes === undefined ? 24_000 : input.max_bytes;
  if (!Number.isInteger(budget) || budget < 1_000 || budget > 100_000) invalid("max_bytes must be an integer from 1000 through 100000", { field: "max_bytes", max_bytes: budget });
  payload.context_id = `context_${sha256Hex(json({ project, planId, taskId: taskIdValue, plan_revision: input.plan_revision, sourceRevision, budget, graph_config: graphConfig })).slice(0, 24)}`;
  const bounded = trimOptional(payload, budget);
  let bytes = Buffer.byteLength(json(bounded), "utf8");
  for (let attempt = 0; attempt < 4; attempt += 1) {
    bounded.token_budget_estimate = { method: "UTF-8 bytes divided by 4; estimate only", estimated_tokens: Math.ceil(bytes / 4), payload_bytes: bytes };
    const nextBytes = Buffer.byteLength(json(bounded), "utf8");
    if (nextBytes === bytes) break;
    bytes = nextBytes;
  }
  bounded.token_budget_estimate = { method: "UTF-8 bytes divided by 4; estimate only", estimated_tokens: Math.ceil(bytes / 4), payload_bytes: bytes };
  return bounded;
}

export function ensureContextSchema(db: DatabaseSyncType): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ai_panic_context_packages (
      context_id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      plan_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      plan_revision INTEGER NOT NULL,
      source_revision TEXT NOT NULL,
      status TEXT NOT NULL,
      package_json TEXT NOT NULL,
      payload_bytes INTEGER NOT NULL,
      token_estimate INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(project, plan_id, task_id, plan_revision, source_revision)
    );
    CREATE INDEX IF NOT EXISTS ai_panic_context_project ON ai_panic_context_packages(project, updated_at);
  `);
}

export function compileContext(db: DatabaseSyncType, input: ContextCompilerInput): Record<string, unknown> {
  const span = input.observability?.startSpan("context.compile", { attributes: { component: "context.compiler", operation: "compile", project_id: input.project, plan_revision: input.plan_revision } });
  try {
    const packageValue = buildPackage(input);
    const existing = db.prepare("SELECT package_json FROM ai_panic_context_packages WHERE context_id=? AND project=?").get(packageValue.context_id, packageValue.project_id) as { package_json?: unknown } | undefined;
    if (existing?.package_json !== undefined) {
      const result = { ...parse<Record<string, unknown>>(existing.package_json, packageValue), cache_hit: true };
      span?.setAttributes({ cache_hit: true, output_bytes: packageValue.token_budget_estimate.payload_bytes, selected_sources: packageValue.included_sources.length });
      span?.end("OK");
      return result;
    }
    const encoded = json(packageValue);
    const now = nowIso();
    db.prepare("INSERT INTO ai_panic_context_packages(context_id,project,plan_id,task_id,plan_revision,source_revision,status,package_json,payload_bytes,token_estimate,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(packageValue.context_id, packageValue.project_id, packageValue.plan_id, packageValue.task_id, packageValue.plan_revision, packageValue.source_revision, packageValue.freshness, encoded, packageValue.token_budget_estimate.payload_bytes, packageValue.token_budget_estimate.estimated_tokens, packageValue.created_at, now);
    const result = { ...packageValue, cache_hit: false };
    span?.setAttributes({ cache_hit: false, output_bytes: packageValue.token_budget_estimate.payload_bytes, selected_sources: packageValue.included_sources.length });
    span?.end("OK");
    return result;
  } catch (error) {
    span?.recordError(error, "CONTEXT_COMPILE_FAILED");
    span?.end("ERROR");
    throw error;
  }
}

export function getContext(db: DatabaseSyncType, input: { context_id: string; project: string; root?: string; current_revision?: number; observability?: ObservabilityRuntime }): Record<string, unknown> {
  const span = input.observability?.startSpan("context.restore", { attributes: { component: "context.compiler", operation: "restore", project_id: input.project } });
  try {
    const row = db.prepare("SELECT package_json,status,source_revision FROM ai_panic_context_packages WHERE context_id=? AND project=?").get(input.context_id, input.project) as { package_json?: unknown; status?: unknown; source_revision?: unknown } | undefined;
    if (row === undefined) throw new BlackBirdError("AI_PANIC_ARGUMENT_INVALID", "context package was not found", { context_id: input.context_id, project: input.project });
  const packageValue = parse<Record<string, unknown>>(row.package_json, {});
  if (input.current_revision !== undefined && Number(packageValue.plan_revision ?? 0) < input.current_revision) {
    packageValue.freshness = "STALE";
    packageValue.warnings = [...(Array.isArray(packageValue.warnings) ? packageValue.warnings : []), "The plan revision changed after this package was compiled."];
  }
  if (input.root !== undefined) {
    const live = safeStats(input.root);
    const expectedRootKey = safeRootKey(input.root);
    const storedRootKey = typeof packageValue.root_key === "string" ? packageValue.root_key : null;
    const storedRevision = String((packageValue.source_revision ?? row.source_revision) ?? "");
    const storedMapRevision = storedRevision.split(":", 1)[0] ?? storedRevision;
    if (expectedRootKey === null || live.freshness === "UNVERIFIED") {
      packageValue.freshness = "UNVERIFIED";
      packageValue.warnings = [...(Array.isArray(packageValue.warnings) ? packageValue.warnings : []), live.warning ?? "The Codebase Map root could not be verified for this package."];
    } else if (storedRootKey !== expectedRootKey) {
      packageValue.freshness = "STALE";
      packageValue.warnings = [...(Array.isArray(packageValue.warnings) ? packageValue.warnings : []), "The context package is not bound to this Codebase Map root."];
    } else if (live.revision !== null && live.revision !== storedMapRevision) {
      packageValue.freshness = "STALE";
      packageValue.warnings = [...(Array.isArray(packageValue.warnings) ? packageValue.warnings : []), "The Codebase Map revision changed after this package was compiled."];
    } else if (live.freshness === "STALE") {
      packageValue.freshness = "STALE";
      packageValue.warnings = [...(Array.isArray(packageValue.warnings) ? packageValue.warnings : []), live.warning ?? "The Codebase Map is stale."];
    } else if (live.freshness === "UNVERIFIED") {
      packageValue.freshness = "UNVERIFIED";
      packageValue.warnings = [...(Array.isArray(packageValue.warnings) ? packageValue.warnings : []), live.warning ?? "The Codebase Map could not be verified for this package."];
    }
  }
  if (String(row.status ?? "") !== String(packageValue.freshness ?? "")) {
    db.prepare("UPDATE ai_panic_context_packages SET status=?,updated_at=? WHERE context_id=? AND project=?").run(String(packageValue.freshness), nowIso(), input.context_id, input.project);
  }
    const result = { ...packageValue, valid: packageValue.freshness === "CURRENT" };
    span?.setAttributes({ valid: result.valid, freshness: String(packageValue.freshness ?? "UNKNOWN"), output_bytes: Buffer.byteLength(json(packageValue), "utf8") });
    span?.end("OK");
    return result;
  } catch (error) {
    span?.recordError(error, "CONTEXT_RESTORE_FAILED");
    span?.end("ERROR");
    throw error;
  }
}

export function contextStats(db: DatabaseSyncType, project?: string, observability?: ObservabilityRuntime): Record<string, unknown> {
  const span = observability?.startSpan("context.stats", { attributes: { component: "context.compiler", operation: "stats", ...(project === undefined ? {} : { project_id: project }) } });
  try {
    const where = project === undefined ? "" : " WHERE project=?";
    const args = project === undefined ? [] : [project];
    const count = Number((db.prepare(`SELECT COUNT(*) AS n FROM ai_panic_context_packages${where}`).get(...args) as { n: number }).n);
    const bytes = Number((db.prepare(`SELECT COALESCE(SUM(payload_bytes),0) AS n FROM ai_panic_context_packages${where}`).get(...args) as { n: number }).n);
    const statuses = db.prepare(`SELECT status,COUNT(*) AS n FROM ai_panic_context_packages${where} GROUP BY status`).all(...args) as Array<{ status: string; n: number }>;
    const result = { schema_version: CONTEXT_COMPILER_SCHEMA_VERSION, project: project ?? null, packages: count, payload_bytes: bytes, statuses: Object.fromEntries(statuses.map((row) => [row.status, Number(row.n)])), token_estimate_method: "UTF-8 bytes divided by 4; estimate only", limitations: ["Packages are derived from the analysis snapshot unless a root is supplied for a live freshness check."] };
    span?.setAttributes({ package_count: count, payload_bytes: bytes });
    span?.end("OK");
    return result;
  } catch (error) {
    span?.recordError(error, "CONTEXT_STATS_FAILED");
    span?.end("ERROR");
    throw error;
  }
}
