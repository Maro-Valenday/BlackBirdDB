/**
 * Opt-in hybrid retrieval adapter.
 *
 * The canonical `retrieve()` function remains the FTS5 + Ranking V3 baseline.
 * This adapter fuses that read-only result with an independently maintained
 * VectorIndex. It is intentionally a caller supplied seam (ContextBridge's
 * `retrieveFn` accepts the same shape), so the default runtime cannot change
 * ranking or perform vector schema writes.
 */
import type { DatabaseSync } from "node:sqlite";

import { excerpt } from "./text.ts";
import { GLOBAL_PROJECT, getRecord, type SearchScope, type StoredRecord } from "./records.ts";
import { freshnessBand, freshnessScore } from "./freshness.ts";
import { normalizeQuery } from "./normalize.ts";
import { passesThresholds, rankCandidates, type RankedCandidate } from "./ranking.ts";
import { reciprocalRankFusion, type RrfCandidate, type RrfChannel } from "./experience-rrf-experiment.ts";
import { retrieve, type RetrievalHit, type RetrievalParams, type RetrievalResult } from "./retrieval.ts";
import { safeVectorSearch, type VectorCandidate, type VectorIndex } from "./vector-retrieval.ts";

export const HYBRID_ENABLED_ENV = "BBDB_HYBRID_RETRIEVAL";
export const HYBRID_SHADOW_ENV = "BBDB_HYBRID_SHADOW";
export const HYBRID_FORCE_FTS5_ENV = "BBDB_HYBRID_FORCE_FTS5";
export const HYBRID_VECTOR_LIMIT_ENV = "BBDB_HYBRID_VECTOR_LIMIT";
export const HYBRID_RRF_K_ENV = "BBDB_HYBRID_RRF_K";

export interface HybridConfig {
  enabled: boolean;
  shadow: boolean;
  forceFts5: boolean;
  vectorLimit: number;
  rrfK: number;
}

export interface HybridOptions {
  index?: VectorIndex;
  config?: Partial<HybridConfig>;
  /** Optional session fence for callers that maintain session-scoped indexes. */
  sessionId?: string | null;
}

export interface HybridDiagnostics {
  enabled: boolean;
  shadow: boolean;
  fallback: boolean;
  fallbackReason: string | null;
  ftsCandidateCount: number;
  vectorCandidateCount: number;
  fusedCandidateCount: number;
  vectorModel: string | null;
  vectorModelVersion: string | null;
  vectorSemantic: boolean | null;
  vectorProvenance: Array<{ id: string; refs: string[] }>;
  rejectedVectorCount: number;
  rejectedVectorReasons: string[];
  channels: { fts5: number; vector: number };
}

export interface HybridRetrievalResult extends RetrievalResult {
  diagnostics: RetrievalResult["diagnostics"] & { hybrid: HybridDiagnostics };
}

function readBool(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const token = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(token)) return true;
  if (["0", "false", "no", "off"].includes(token)) return false;
  return undefined;
}

function readPositive(value: string | undefined, fallback: number, max: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? Math.min(max, n) : fallback;
}

/** Feature flags are opt-in and invalid values never enable the channel. */
export function resolveHybridConfig(env: Record<string, string | undefined> = process.env): HybridConfig {
  return {
    enabled: readBool(env[HYBRID_ENABLED_ENV]) ?? false,
    shadow: readBool(env[HYBRID_SHADOW_ENV]) ?? false,
    forceFts5: readBool(env[HYBRID_FORCE_FTS5_ENV]) ?? false,
    vectorLimit: readPositive(env[HYBRID_VECTOR_LIMIT_ENV], 20, 100),
    rrfK: readPositive(env[HYBRID_RRF_K_ENV], 60, 1_000),
  };
}

function mergedConfig(config?: Partial<HybridConfig>): HybridConfig {
  const base = resolveHybridConfig({});
  return {
    enabled: config?.enabled ?? base.enabled,
    shadow: config?.shadow ?? base.shadow,
    forceFts5: config?.forceFts5 ?? base.forceFts5,
    vectorLimit: Number.isInteger(config?.vectorLimit) && (config.vectorLimit as number) > 0 ? Math.min(100, config.vectorLimit as number) : base.vectorLimit,
    rrfK: Number.isInteger(config?.rrfK) && (config.rrfK as number) > 0 ? Math.min(1_000, config.rrfK as number) : base.rrfK,
  };
}

function scopeProjects(params: RetrievalParams): string[] | null {
  const scope = (params.scope ?? "project") as SearchScope;
  if (scope === "global") return [GLOBAL_PROJECT];
  if (scope === "both") return typeof params.project === "string" && params.project.trim() !== "" ? [params.project, GLOBAL_PROJECT] : null;
  return typeof params.project === "string" && params.project.trim() !== "" ? [params.project] : null;
}

function allowed(record: StoredRecord, params: RetrievalParams, projects: readonly string[]): boolean {
  if (!projects.includes(record.project)) return false;
  if (params.kind !== undefined && record.kind !== params.kind) return false;
  if (!(params.includeSuperseded === true || params.includeHistory === true)
    && (record.superseded_by !== null || record.status === "SUPERSEDED")) return false;
  // A metadata filter that cannot be evaluated through the canonical query must
  // fail closed instead of letting vector retrieval bypass it.
  if (params.metaEquals !== undefined) return false;
  return true;
}

/**
 * Vector similarity is a discovery signal. A vector-only row must still meet
 * the minimum trust boundary used by Ranking V3: current PROVEN evidence and a
 * non-stale freshness band. Baseline FTS5 hits are left untouched so the
 * canonical retriever remains byte-compatible when hybrid is disabled.
 */
function vectorEligible(record: StoredRecord, params: RetrievalParams): boolean {
  if (record.status !== "PROVEN") return false;
  if (evidence(record) !== "verified") return false;
  return freshnessBand(freshnessScore(record.updated_at, record.stability, params.now ?? new Date())) !== "stale";
}

function candidateContentHash(candidate: VectorCandidate): string | null {
  const value = (candidate as VectorCandidate & { contentHash?: unknown }).contentHash;
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function evidence(record: StoredRecord): RetrievalHit["evidence"] {
  const value = record.meta?.evidence;
  const kind = record.meta?.evidence_kind;
  if (typeof value === "string" && value.trim() !== "" && ["command_output", "test_run", "file_read", "api_response"].includes(String(kind))) return "verified";
  if (typeof value === "string" && value.trim() !== "") return "weak";
  return "none";
}

function vectorHit(record: StoredRecord, candidate: RankedCandidate, params: RetrievalParams): RetrievalHit {
  return {
    id: record.id,
    kind: record.kind,
    title: record.title,
    status: record.status,
    project: record.project,
    updated_at: record.updated_at,
    excerpt: excerpt(record.body, params.query),
    relevance: candidate.relevance,
    source_scope: record.project === GLOBAL_PROJECT ? "GLOBAL" : "PROJECT",
    match: candidate.match,
    evidence: candidate.evidence,
    freshness: candidate.freshness,
    score: candidate.score,
    stability: record.stability,
  };
}

function rankVectorCandidate(record: StoredRecord, candidate: VectorCandidate, params: RetrievalParams): RankedCandidate | null {
  const lexical = Math.max(0, Math.min(1, (candidate.score + 1) / 2));
  const ranked = rankCandidates([{
    id: record.id,
    project: record.project,
    kind: record.kind,
    status: record.status,
    title: record.title,
    body: record.body,
    meta: record.meta,
    updatedAt: record.updated_at,
    lexical,
    isCurrentProject: params.project !== undefined && record.project === params.project,
  }], {
    query: normalizeQuery(params.query),
    now: params.now ?? new Date(),
    policy: params.policy,
  });
  const result = ranked[0] ?? null;
  return result !== null && passesThresholds(result, params.policy) ? result : null;
}

function budgetHits(hits: readonly RetrievalHit[], params: RetrievalParams): RetrievalHit[] {
  const limit = Math.max(1, Math.min(20, Math.trunc(params.limit ?? 5)));
  const maxChars = Number.isFinite(params.maxChars) ? Math.max(1, Math.trunc(params.maxChars as number)) : Number.POSITIVE_INFINITY;
  const kept: RetrievalHit[] = [];
  let used = 0;
  for (const hit of hits) {
    if (kept.length >= limit) break;
    const cost = Array.from(hit.title).length + Array.from(hit.excerpt).length;
    if (kept.length > 0 && used + cost > maxChars) break;
    kept.push(hit);
    used += cost;
  }
  return kept;
}

function withDiagnostics(base: RetrievalResult, hybrid: HybridDiagnostics): HybridRetrievalResult {
  return { ...base, diagnostics: { ...base.diagnostics, hybrid } };
}

/**
 * Run the optional channel. On every unavailable or unsafe path the exact
 * baseline result is returned and the reason is visible in diagnostics.
 */
export function retrieveHybrid(db: DatabaseSync, params: RetrievalParams, options: HybridOptions = {}): HybridRetrievalResult {
  const baseline = retrieve(db, params);
  const config = mergedConfig(options.config);
  // The canonical retriever's explanations include every phase-A candidate,
  // including rows rejected by Ranking V3. Only final baseline hits are an
  // approved lexical channel for RRF; rejected explanations must not consume
  // lexical ranks or enter the hybrid candidate pool.
  const ftsIds = baseline.hits.map((hit) => hit.id);
  const baseDiag: HybridDiagnostics = {
    enabled: config.enabled,
    shadow: config.shadow,
    fallback: true,
    fallbackReason: null,
    ftsCandidateCount: ftsIds.length,
    vectorCandidateCount: 0,
    fusedCandidateCount: 0,
    vectorModel: options.index?.status().model ?? null,
    vectorModelVersion: options.index?.status().modelVersion ?? null,
    vectorSemantic: options.index?.status().semantic ?? null,
    vectorProvenance: [],
    rejectedVectorCount: 0,
    rejectedVectorReasons: [],
    channels: { fts5: ftsIds.length, vector: 0 },
  };
  if (!config.enabled || config.forceFts5) {
    baseDiag.fallbackReason = config.forceFts5 ? "FORCED_FTS5" : "DISABLED";
    return withDiagnostics(baseline, baseDiag);
  }
  if (options.index === undefined) {
    baseDiag.fallbackReason = "VECTOR_INDEX_MISSING";
    return withDiagnostics(baseline, baseDiag);
  }
  const projects = scopeProjects(params);
  if (projects === null) {
    baseDiag.fallbackReason = "PROJECT_REQUIRED_FOR_VECTOR_SCOPE";
    return withDiagnostics(baseline, baseDiag);
  }
  const vectorCandidates: VectorCandidate[] = [];
  for (const project of projects) {
    const result = safeVectorSearch(options.index, params.query, { project, sessionId: options.sessionId, limit: config.vectorLimit });
    if (result.fallback) {
      baseDiag.fallbackReason = result.reason ?? "VECTOR_SEARCH_FAILED";
      return withDiagnostics(baseline, baseDiag);
    }
    vectorCandidates.push(...result.candidates);
  }
  const byId = new Map<string, VectorCandidate>();
  const rankedById = new Map<string, RankedCandidate>();
  const rejectedReasons = new Set<string>();
  for (const candidate of vectorCandidates) {
    const record = getRecord(db, candidate.id);
    const candidateHash = candidateContentHash(candidate);
    const hashMismatch = candidateHash !== null && candidateHash !== record?.content_hash;
    const sessionMismatch = options.sessionId !== undefined && candidate.sessionId !== (options.sessionId ?? null);
    let rejection: string | null = null;
    if (record === null) rejection = "RECORD_UNAVAILABLE";
    else if (sessionMismatch) rejection = "SESSION_SCOPE";
    else if (candidateHash === null) rejection = "CONTENT_HASH_MISSING";
    else if (hashMismatch) rejection = "CONTENT_HASH_MISMATCH";
    else if (!allowed(record, params, projects)) rejection = "TRUST_SCOPE";
    else if (!vectorEligible(record, params)) rejection = "TRUST_GATE";
    else if (rankVectorCandidate(record, candidate, params) === null) rejection = "RANKING_THRESHOLD";
    if (rejection !== null) {
      rejectedReasons.add(rejection);
      continue;
    }
    const previous = byId.get(candidate.id);
    const ranked = rankVectorCandidate(record, candidate, params)!;
    if (previous === undefined || candidate.score > previous.score) {
      byId.set(candidate.id, candidate);
      rankedById.set(candidate.id, ranked);
    }
  }
  const vectors = [...byId.values()].sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const union = new Map<string, RrfCandidate>();
  for (const id of [...ftsIds, ...vectors.map((item) => item.id)]) {
    const record = getRecord(db, id);
    if (record !== null && allowed(record, params, projects)) union.set(id, { id, stableKey: `${record.project}\u0000${record.id}` });
  }
  const channels: RrfChannel[] = [
    { name: "fts5", ids: ftsIds, source: "records_fts/bm25", independence: "lexical" },
    { name: "vector", ids: vectors.map((item) => item.id), source: `${options.index.embedder.model}/${options.index.embedder.version}`, independence: options.index.embedder.semantic ? "embedding" : "feature_hash_fixture" },
  ];
  const fused = reciprocalRankFusion([...union.values()], channels, config.rrfK);
  const baselineById = new Map(baseline.hits.map((hit) => [hit.id, hit]));
  const hits: RetrievalHit[] = [];
  for (const item of fused) {
    const existing = baselineById.get(item.id);
    if (existing !== undefined) hits.push(existing);
    else {
      const candidate = rankedById.get(item.id);
      const record = getRecord(db, item.id);
      if (candidate !== undefined && record !== null) hits.push(vectorHit(record, candidate, params));
    }
  }
  const hybrid = {
    ...baseDiag,
    fallback: false,
    fallbackReason: null,
    vectorCandidateCount: vectors.length,
    fusedCandidateCount: fused.length,
    vectorProvenance: vectors.map((candidate) => ({ id: candidate.id, refs: [...candidate.provenanceRefs] })),
    rejectedVectorCount: vectorCandidates.length - vectors.length,
    rejectedVectorReasons: [...rejectedReasons].sort(),
    channels: { fts5: ftsIds.length, vector: vectors.length },
  } satisfies HybridDiagnostics;
  if (config.shadow) return withDiagnostics(baseline, { ...hybrid, shadow: true });
  const bounded = budgetHits(hits, params);
  return {
    hits: bounded,
    truncated: bounded.length < hits.length || baseline.truncated,
    diagnostics: { ...baseline.diagnostics, returned_count: bounded.length, candidate_count: Math.max(baseline.diagnostics.candidate_count, fused.length), hybrid },
  };
}

/**
 * Build a ContextBridge-compatible retriever. Session scope is bound by the
 * caller because the legacy RetrievalParams/ContextBridge contract has no
 * session field; omitting it keeps the existing project-scoped behavior.
 */
export function hybridRetriever(
  index: VectorIndex | undefined,
  config: Partial<HybridConfig> = {},
  sessionId?: string | null,
): (db: DatabaseSync, params: RetrievalParams) => RetrievalResult {
  return (db, params) => retrieveHybrid(db, params, { index, config, sessionId });
}

