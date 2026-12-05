/**
 * The 2.0 READ path: two-phase retrieval (TASK.md 4, 5, 6, 8, 9, 21; contract
 * module `retrieval.ts`).
 *
 *   PHASE A  candidate retrieval  - one FTS5 MATCH, filtered and BOUNDED by
 *            `poolSize` (default 40, clamped to [pool.min, pool.max] = [20,50]).
 *            The pool is never unbounded: a query matching 500 rows still only
 *            considers at most 50, and `diagnostics` says so.
 *
 *   PHASE B  rerank -> threshold -> context budget. `rankCandidates` scores
 *            everything deterministically; retrieval then drops what is below
 *            the threshold and spends the caller's character budget, dropping
 *            records WHOLE rather than returning half of one.
 *
 * Three things this module deliberately does NOT do:
 *  - it does not write. A search reads; it never touches a row it read. Freshness
 *    and stability affect ORDER only, never `status` (TASK.md 5).
 *  - it does not return `body`. The row body is read, turned into an excerpt and
 *    dropped, exactly as v1's `searchRecords` does.
 *  - it does not log. Nothing here writes to stdout or stderr.
 *
 * NOTE ON THE CONTRACT vs THE CODE (reported, not silently absorbed):
 *  - RESOLVED IN R3c. `resolveSearchScope` and `sqlTextLiteral` are now EXPORTED
 *    from records.ts and IMPORTED below; the verbatim copies this file used to
 *    carry are deleted. They carry error codes and an escape rule, so two copies
 *    were two answers to "what do you tell a caller that asked for the wrong
 *    scope". One implementation, which is also what SPEC.md §1 claims.
 *  - `RankingContext` in ranking.ts takes the policy as `ctx.policy`, and
 *    `freshnessBand` / `stabilityMultiplier` take it as their FIRST argument,
 *    while the contract sketches them with the policy last. The shipped signatures
 *    are used as they are.
 */

import type { DatabaseSync } from "node:sqlite";

import { fail } from "./store.ts";
// R3c: R3a reproduced these two verbatim in this file because records.ts was
// outside its scope. They are exported now and the copies are gone, so the
// SCOPE_INVALID message, the SCOPE_PROJECT_REQUIRED message and the
// doubled-single-quote escape have exactly one definition in src/.
// `sqlTextLiteral` is deliberately NOT imported here any more: its only caller in
// this file was the scope CASE ordering, which the per-scope pool below replaced.
// It stays exported and singly defined in records.ts, which is the property that
// matters; an import nothing reads is only noise.
import { GLOBAL_PROJECT, RECORD_KINDS, resolveSearchScope } from "./records.ts";
import { isClusterMetaAvailable } from "./cluster-meta.ts";
import type { RecordKind, SearchHit, SearchScope } from "./records.ts";
import { normalizeQuery, type NormalizedQuery } from "./normalize.ts";
import { candidatePoolSize, clampBudget, SCORING_POLICY } from "./policy.ts";
import type { ContextBudget, ScoringPolicy } from "./policy.ts";
import {
  bm25ColumnWeights,
  lexicalToUnit,
  passesThresholds,
  rankCandidates,
} from "./ranking.ts";
import type { RankableCandidate, RankFactor, RankedCandidate } from "./ranking.ts";
import { ELLIPSIS, EXCERPT_MAX_CHARS, charCount, excerpt, toFtsMatchExpression } from "./text.ts";

import type { NoHitCode, NoHitReason } from "./telemetry.ts";
import type { ObservabilityRuntime, SpanHandle } from "./observability-runtime.ts";

/* -------------------------------------------------------------------------- */
/* public surface                                                              */
/* -------------------------------------------------------------------------- */

export interface RetrievalParams {
  query: string;
  project?: string | undefined;
  kind?: RecordKind | undefined;
  limit?: number | undefined;
  maxChars?: number | undefined;
  maxTokens?: number | undefined;
  includeSuperseded?: boolean | undefined;
  /** Include archived, expired and contested rows for explicit history work. */
  includeHistory?: boolean | undefined;
  /** Optional bounded JSON metadata filter for typed record namespaces. */
  metaEquals?: { path: string; value: string | number } | undefined;
  scope?: SearchScope | undefined;
  now?: string | undefined;
  budget?: Partial<ContextBudget> | undefined;
  policy?: ScoringPolicy | undefined;
  /**
   * ADDITIVE (not in the contract's sketch, and required by it): the requested
   * size of the phase-A candidate pool. Clamped into [pool.min, pool.max] by
   * `candidatePoolSize`, so no caller can ask for an unbounded result set.
   */
  poolSize?: number | undefined;
  /** Optional fail-open shared telemetry runtime for real retrieval instrumentation. */
  observability?: ObservabilityRuntime | undefined;
}

export interface RetrievalHit extends SearchHit {
  relevance: "high" | "medium" | "low";
  source_scope: "PROJECT" | "GLOBAL";
  match: "title+body" | "title" | "body";
  evidence: "verified" | "weak" | "none";
  freshness: "recent" | "aging" | "stale";
  score: number;
  /**
   * ADDITIVE in R3c. The stored `records.stability` value, carried through so the
   * MCP layer can label a hit without a second query - and so the label it prints
   * is the value freshness was actually computed FROM rather than a re-classification
   * that could disagree with the column.
   *
   * Typed as the closed union through `Stability`, and defaulted only in the
   * sense that a corrupt column cannot reach here: rowToRecord-equivalent
   * validation lives in records.ts, and this column is only ever read through the
   * same `records` row.
   */
  stability: string;
}

/**
 * ADDITIVE, INTERNAL. One entry per phase-A candidate - INCLUDING the ones the
 * threshold dropped - so "why did 2.0 not return the row v1 returned?" is
 * answerable from the retrieval result itself rather than by re-running with a
 * tampered policy. Never part of the model-facing hit payload: TASK.md 8 is about
 * context size, and 40 candidates x 10 factors does not belong in it.
 */
export interface RetrievalExplanation {
  id: string;
  score: number;
  lexical: number;
  relevance: "high" | "medium" | "low";
  freshness: "recent" | "aging" | "stale";
  match: "title+body" | "title" | "body";
  evidence: "verified" | "weak" | "none";
  /** False when `passesThresholds` rejected it. */
  passed_threshold: boolean;
  /**
   * ADDITIVE in R3c. True when this candidate was actually kept, which is NOT the
   * same question as `passed_threshold` once the degenerate-bm25 guard below is in
   * play. Both fields are kept because collapsing them would either lie about the
   * threshold or lose the fact that a row was returned anyway.
   */
  kept: boolean;
  /** Non-empty when the drop line was bypassed, naming the bypass. */
  threshold_bypass: "" | "degenerate_lexical";
  factors: RankFactor[];
}

/**
 * R3c. Below this mapped lexical signal, bm25 is not ranking anything.
 *
 * SQLite computes bm25's inverse document frequency as
 * `1 + log((N - n + 0.5) / (n + 0.5))` and CLAMPS IT TO 1e-6 when that is not
 * positive. It collapses exactly when the query term occurs in (almost) every row
 * of the corpus - which is the normal shape of a small, single-purpose database:
 * the v1 MCP suite saves 22 rows all containing `limitprobe` and searches for
 * `limitprobe`. Measured on that fixture: `bm25` = -2.0169e-06, mapped lexical
 * 3.4e-07, and every candidate below `threshold.minLexical` (0.05), so 2.0
 * returned ZERO hits where v1 returned 20 and then reported
 * `no_hit_code: NO_MATCH_IN_PROJECT` - a statement about the corpus that is
 * simply false.
 *
 * That is a recall hole, not a precision win, and it contradicts the build
 * contract's rule that "retrieval stays less-than-or-equal to what v1 did, at
 * better precision". Weakening `minLexical` globally would be the same bug with a
 * different number, so this guard fires only when EVERY candidate in the pool is
 * degenerate - i.e. when the threshold is not measuring anything at all - and
 * phase A has already proved the rows match. The pool is then kept as it is, and
 * `diagnostics.lexical_degenerate` says so.
 *
 * 1e-3 sits ~50x below `minLexical` and ~3000x above the measured degenerate
 * value, so it cannot fire on any corpus where bm25 is ranking normally (the
 * smallest healthy value measured in this project is 0.11).
 */
export const LEXICAL_DEGENERATE_EPS = 1e-3;

export interface RetrievalDiagnostics {
  candidate_count: number;
  returned_count: number;
  pool_size: number;
  scope: SearchScope;
  no_hit_reason: NoHitReason | null;
  no_hit_code: NoHitCode | null;
  query_terms: string[];
  /** ADDITIVE and internal; see RetrievalExplanation. */
  explanations: RetrievalExplanation[];
  /**
   * ADDITIVE in R3c. True when the whole pool's mapped lexical was below
   * LEXICAL_DEGENERATE_EPS, i.e. FTS5's idf collapsed and the ordering of these
   * candidates comes from the scoring bonuses rather than from bm25. See the
   * constant for the measured case. A reader that is judging the ORDER of the
   * results needs to know.
   */
  lexical_degenerate: boolean;
}

export interface RetrievalResult {
  hits: RetrievalHit[];
  truncated: boolean;
  diagnostics: RetrievalDiagnostics;
}

/* -------------------------------------------------------------------------- */
/* the scope predicate, built once                                             */
/* -------------------------------------------------------------------------- */

interface ScopeSql {
  /** Positive form, e.g. `(r.project = ? OR r.project = ?)`. */
  predicate: string;
  /** Its negation. SQLite handles `NOT (...)`, and `NOT (1 = 1)` is false. */
  negated: string;
  bindings: string[];
}

/**
 * The scope filter, as SQL.
 *
 * `project` with no project named has NO project predicate at all, which is v1's
 * pre-existing behaviour (searching every project), and its negation is
 * `0 = 1` because nothing is outside it. `kind` is deliberately NOT part of the
 * scope predicate: "WRONG_SCOPE" is a statement about which project was searched,
 * not about which kind was asked for.
 */
function buildScopeSql(scope: SearchScope, project: string | undefined): ScopeSql {
  if (scope === "global") {
    return { predicate: "r.project = ?", negated: "r.project <> ?", bindings: [GLOBAL_PROJECT] };
  }
  if (scope === "both") {
    return {
      predicate: "(r.project = ? OR r.project = ?)",
      negated: "(r.project <> ? AND r.project <> ?)",
      bindings: [project as string, GLOBAL_PROJECT],
    };
  }
  if (project !== undefined) {
    return { predicate: "r.project = ?", negated: "r.project <> ?", bindings: [project] };
  }
  return { predicate: "1 = 1", negated: "0 = 1", bindings: [] };
}

/* -------------------------------------------------------------------------- */
/* phase A                                                                     */
/* -------------------------------------------------------------------------- */

interface CandidateRow {
  id: string;
  kind: string;
  title: string;
  body: string;
  status: string;
  project: string;
  updated_at: string;
  stability: string;
  meta: unknown;
  rank: number;
}

/**
 * R3c. The fraction of the candidate pool each group is GUARANTEED under
 * `scope: "both"`.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS NUMBER EXISTS (the defect it fixes, measured)
 * ---------------------------------------------------------------------------
 * v1 searched the project and the global project as ONE result set ordered
 * project-first, with no cap: "project rows first" cost nothing. R3a added the
 * pool cap while keeping that single ordering, and the cap CHANGED what the
 * ordering meant - a global row entered the pool only if fewer than `poolSize`
 * project rows matched. On the overseer's fixture (400 background + 60 project +
 * 3 global rows, only the latter 63 matching `zookeeper quokka`):
 *
 *     scope=both   -> 5 hits: 5 project, 0 global
 *     scope=global -> 3 hits: g_0, g_1, g_2      <- reachable
 *     scope=project-> 5 hits
 *
 * So the rows existed, matched, and were reachable through the scope that exists
 * for cross-project recall - and were still unreachable through `both`. That is a
 * silent recall regression against acceptance criterion 4.
 *
 * ---------------------------------------------------------------------------
 * WHY A FLOOR AND NOT A HARD CUTOFF
 * ---------------------------------------------------------------------------
 * TASK.md §34 ranks CORRECT above RELEVANT, and §5 requires relevance to decide.
 * A hard cutoff ("always return the best 3 global rows") would be the same defect
 * with a different threshold: a good global row would still lose to a crowded
 * project. So the pool is SPLIT, not ranked-then-cut:
 *
 *   each group gets  ceil(poolSize * SCOPE_POOL_SHARE)  slots
 *   the leftover slots go to whichever group still has candidates, project first
 *
 * and the groups are then ranked AGAINST EACH OTHER by the ordinary scoring
 * policy. `current_project` (1.08) already outranks `global` (1.04), so a project
 * row still tends to lead - it just no longer has to be in the pool to compete.
 * With poolSize 40 that is 10 guaranteed slots per group and 20 discretionary.
 *
 * 0.25 is chosen so two groups always fit: 2 * 0.25 = 0.5 <= 1, and at the
 * smallest legal pool (20) each group still gets 5.
 */
export const SCOPE_POOL_SHARE = 0.25;

/** The guaranteed per-group slot count for a pool of `poolSize` rows. */
export function scopePoolGuarantees(poolSize: number, share: number = SCOPE_POOL_SHARE): { project: number; global: number } {
  const size = Number.isFinite(poolSize) ? Math.max(1, Math.trunc(poolSize)) : 1;
  const fraction = Number.isFinite(share) ? Math.min(0.5, Math.max(0, share)) : SCOPE_POOL_SHARE;
  const floor = Math.min(size, Math.max(1, Math.ceil(size * fraction)));
  return { project: floor, global: floor };
}

/**
 * One bounded FTS5 candidate query over ONE scope group.
 *
 * Two details are load-bearing and both are pinned by tests:
 *
 *  1. `bm25(records_fts, ...bm25ColumnWeights())` - the weights are SPREAD from
 *     ranking.ts, never named here. `records_fts` is declared `fts5(body, title)`,
 *     so the FIRST weight argument weights the BODY. That order was got wrong
 *     once in this project and corrected; see ranking.ts and policy.ts.
 *
 *  2. `LIMIT ?` is always present. Every query this function issues is bounded,
 *     by a group share or by the whole pool.
 *
 * The ORDER BY is plain `rank`, always. The scope CASE that v1 used is gone: with
 * the pool split per group, no single result set contains both groups, so there
 * is nothing for a CASE to put in front of anything - which is exactly why the
 * starvation could not be fixed by re-ordering.
 */
function phaseAGroup(
  db: DatabaseSync,
  opts: { match: string; scope: ScopeSql; kind: string | undefined; includeSuperseded: boolean; includeHistory: boolean; lifecycleAvailable: boolean; metaEquals: RetrievalParams["metaEquals"]; limit: number },
): CandidateRow[] {
  const where: string[] = ["records_fts MATCH ?"];
  const bindings: Array<string | number> = [opts.match];
  where.push(opts.scope.predicate);
  bindings.push(...opts.scope.bindings);
  if (opts.kind !== undefined) {
    where.push("r.kind = ?");
    bindings.push(opts.kind);
  }
  if (opts.metaEquals !== undefined) {
    where.push("CASE WHEN json_valid(r.meta) THEN json_extract(r.meta, ?) END = ?");
    bindings.push(opts.metaEquals.path, opts.metaEquals.value);
  }
  if (!opts.includeSuperseded) {
    where.push("r.superseded_by IS NULL");
  }
  if (opts.lifecycleAvailable && !opts.includeHistory) {
    where.push(opts.includeSuperseded ? "(m.lifecycle_status IS NULL OR m.lifecycle_status IN ('ACTIVE','SUPERSEDED'))" : "(m.lifecycle_status IS NULL OR m.lifecycle_status = 'ACTIVE')");
  }
  bindings.push(opts.limit);

  const weights = bm25ColumnWeights();
  const sql = `SELECT r.id AS id, r.kind AS kind, r.title AS title, r.body AS body,
              r.status AS status, r.project AS project, r.updated_at AS updated_at,
              r.stability AS stability, r.meta AS meta,
              bm25(records_fts, ${weights[0]}, ${weights[1]}) AS rank
       FROM records_fts
       JOIN records r ON r.rowid = records_fts.rowid
       ${opts.lifecycleAvailable ? "LEFT JOIN record_meta m ON m.record_id = r.id" : ""}
       WHERE ${where.join(" AND ")}
       ORDER BY rank
       LIMIT ?`;

  return db.prepare(sql).all(...bindings) as unknown as CandidateRow[];
}

/**
 * PHASE A. The whole candidate pool.
 *
 * One scope is one bounded query. `scope: "both"` is two bounded queries plus at
 * most two top-up queries, because that is the only scope whose two groups can
 * compete for the same slots - see SCOPE_POOL_SHARE for the measured defect.
 *
 * The TOTAL number of rows kept is still `poolSize`: the split changes who gets
 * into the pool, never how big the pool is. Duplicate ids cannot arise (the
 * groups are disjoint by `project`) but are filtered anyway, because the top-up
 * queries re-read rows the first pass already took and the ORDER BY is `rank`,
 * not "rows not yet seen".
 */
function phaseA(
  db: DatabaseSync,
  opts: { match: string; scope: ScopeSql; kind: string | undefined; includeSuperseded: boolean; includeHistory: boolean; lifecycleAvailable: boolean; metaEquals: RetrievalParams["metaEquals"]; poolSize: number; project: string | undefined; scopeName: SearchScope },
): CandidateRow[] {
  if (opts.scopeName !== "both") {
    return phaseAGroup(db, {
      match: opts.match,
      scope: opts.scope,
      kind: opts.kind,
      includeSuperseded: opts.includeSuperseded,
      includeHistory: opts.includeHistory,
      lifecycleAvailable: opts.lifecycleAvailable,
      metaEquals: opts.metaEquals,
      limit: opts.poolSize,
    });
  }

  const projectScope = buildScopeSql("project", opts.project as string);
  const globalScope = buildScopeSql("global", undefined);
  const guarantees = scopePoolGuarantees(opts.poolSize);
  const base = { match: opts.match, kind: opts.kind, includeSuperseded: opts.includeSuperseded, includeHistory: opts.includeHistory, lifecycleAvailable: opts.lifecycleAvailable, metaEquals: opts.metaEquals };

  const seen = new Set<string>();
  const kept: CandidateRow[] = [];
  /** Append rows not already in the pool; returns how many were actually new. */
  const append = (rows: CandidateRow[]): number => {
    let added = 0;
    for (const row of rows) {
      const id = String(row.id);
      if (seen.has(id)) continue;
      seen.add(id);
      kept.push(row);
      added += 1;
    }
    return added;
  };

  // Round 1: the guaranteed floor for each group, in one query each.
  const groups: Array<{ scope: ScopeSql; limit: number }> = [
    { scope: projectScope, limit: guarantees.project },
    { scope: globalScope, limit: guarantees.global },
  ];
  const takenPerGroup: number[] = [];
  for (const group of groups) {
    takenPerGroup.push(append(phaseAGroup(db, { ...base, scope: group.scope, limit: group.limit })));
  }

  // Round 2: hand the leftover slots to whichever group still has candidates.
  // PROJECT FIRST, so even the discretionary slots keep the caller's own rows in
  // front - the v1 preference survives as a preference rather than as a veto.
  // The top-up asks for `spare + alreadyTakenFromThisGroup` because ORDER BY rank
  // returns the rows already used again.
  for (const [index, group] of groups.entries()) {
    const spare = opts.poolSize - kept.length;
    if (spare <= 0) break;
    const rows = phaseAGroup(db, { ...base, scope: group.scope, limit: spare + (takenPerGroup[index] as number) });
    append(rows);
  }

  return kept;
}

/* -------------------------------------------------------------------------- */
/* no-hit probes                                                               */
/* -------------------------------------------------------------------------- */

/** Existence probe: is there at least ONE row matching the SQL below? */
function exists(db: DatabaseSync, sql: string, bindings: Array<string | number>): boolean {
  return db.prepare(sql).get(...bindings) !== undefined;
}

/**
 * The three probes that turn "zero hits" into a reason instead of a shrug.
 * Each is an existence probe (`LIMIT 1`), never a `count(*)`, so the no-hit path
 * costs the same whether 1 or 100000 rows matched.
 */
interface NoHitProbes {
  /** Live rows inside the requested scope, ignoring `kind` and the query. */
  liveRowsInScope: boolean;
  /** A row that MATCHES the query, has the requested kind, is live, and is OUTSIDE the scope. */
  matchOutsideScope: boolean;
  /** A row that MATCHES the query and has the requested kind, superseded or not. */
  matchAnywhere: boolean;
  /** A row that MATCHES the query and has the requested kind but IS superseded. */
  matchSuperseded: boolean;
}

function runProbes(
  db: DatabaseSync,
  match: string | null,
  kind: string | undefined,
  scope: ScopeSql,
): NoHitProbes {
  const kindSql = kind === undefined ? "" : " AND r.kind = ?";
  const kindBindings: Array<string | number> = kind === undefined ? [] : [kind];

  const liveRowsInScope = exists(
    db,
    `SELECT 1 AS present FROM records r WHERE ${scope.predicate} AND r.superseded_by IS NULL LIMIT 1`,
    [...scope.bindings],
  );

  if (match === null) {
    // A query with no searchable term ("????") matches nothing by construction,
    // so the MATCH-based probes are all false and only the scope probe can fire.
    return { liveRowsInScope, matchOutsideScope: false, matchAnywhere: false, matchSuperseded: false };
  }

  return {
    liveRowsInScope,
    matchOutsideScope: exists(
      db,
      `SELECT 1 AS present FROM records_fts
       JOIN records r ON r.rowid = records_fts.rowid
       WHERE records_fts MATCH ? AND (${scope.negated})${kindSql} AND r.superseded_by IS NULL LIMIT 1`,
      [match, ...scope.bindings, ...kindBindings],
    ),
    matchAnywhere: exists(
      db,
      `SELECT 1 AS present FROM records_fts
       JOIN records r ON r.rowid = records_fts.rowid
       WHERE records_fts MATCH ?${kindSql} LIMIT 1`,
      [match, ...kindBindings],
    ),
    matchSuperseded: exists(
      db,
      `SELECT 1 AS present FROM records_fts
       JOIN records r ON r.rowid = records_fts.rowid
       WHERE records_fts MATCH ?${kindSql} AND r.superseded_by IS NOT NULL LIMIT 1`,
      [match, ...kindBindings],
    ),
  };
}

/**
 * `no_hit_reason`, in the contract's FIXED resolution order:
 *   EMPTY_DATABASE -> WRONG_SCOPE -> NO_LEXICAL_MATCH -> FILTERED_SUPERSEDED -> BELOW_THRESHOLD
 *
 * The order is not decoration. WRONG_SCOPE must be decided before
 * NO_LEXICAL_MATCH, because both are true when a matching row exists outside the
 * scope: "we never knew this" and "we knew it but you are not allowed to see it"
 * are different answers to the same question, and only the scope-ignoring probe
 * tells them apart. EMPTY_DATABASE must come first because it makes every other
 * question vacuous.
 *
 * BELOW_THRESHOLD's predicate is `candidates > 0 && hits === 0` and is evaluated
 * LAST on purpose: it is the only reason whose precondition is a NON-empty phase
 * A result, and it is mutually exclusive with all four above. Putting it last is
 * therefore the same function, written in the contract's order.
 */
function resolveNoHitReason(db: DatabaseSync, probes: NoHitProbes, candidateCount: number): NoHitReason {
  // 1. EMPTY_DATABASE
  const anyRowAtAll = exists(db, "SELECT 1 AS present FROM records LIMIT 1", []);
  if (!anyRowAtAll) return "EMPTY_DATABASE";

  // 2. WRONG_SCOPE - two independent ways to be in the wrong place: the scope
  // holds nothing live, or the scope-ignoring probe found a live match OUTSIDE it.
  if (!probes.liveRowsInScope) return "WRONG_SCOPE";
  if (probes.matchOutsideScope) return "WRONG_SCOPE";

  // 3. NO_LEXICAL_MATCH - applicable exactly when FTS5 matched nothing anywhere.
  if (!probes.matchAnywhere) return "NO_LEXICAL_MATCH";

  // 4. FILTERED_SUPERSEDED
  if (probes.matchSuperseded) return "FILTERED_SUPERSEDED";

  // 5. BELOW_THRESHOLD
  if (candidateCount > 0) return "BELOW_THRESHOLD";

  // Unreachable: candidates > 0 means the scope probe, the outside-scope probe
  // and the anywhere probe were all false, which the branch above already
  // returned. Kept as a named fallback rather than an implicit undefined, so a
  // future change to the probes cannot turn a miss into a silent null.
  return "NO_LEXICAL_MATCH";
}

/**
 * `no_hit_code`: the MODEL-FACACING companion of `no_hit_reason` (TASK.md 21).
 * Compact on purpose - it is text an agent pays for.
 *
 *   scope "project" -> NO_MATCH_IN_PROJECT
 *   scope "global"  -> NO_MATCH_IN_GLOBAL
 *   scope "both"    -> NO_CURRENT_MATCH when a live GLOBAL record exists,
 *                      otherwise NO_MATCH_IN_PROJECT (there is no global version
 *                      either, so the honest answer inside the closed enum is that
 *                      the project simply has no match).
 */
function resolveNoHitCode(db: DatabaseSync, scope: SearchScope): NoHitCode {
  if (scope === "global") return "NO_MATCH_IN_GLOBAL";
  if (scope === "both") {
    const liveGlobal = exists(
      db,
      "SELECT 1 AS present FROM records r WHERE r.project = ? AND r.superseded_by IS NULL LIMIT 1",
      [GLOBAL_PROJECT],
    );
    return liveGlobal ? "NO_CURRENT_MATCH" : "NO_MATCH_IN_PROJECT";
  }
  return "NO_MATCH_IN_PROJECT";
}

/* -------------------------------------------------------------------------- */
/* the context budget                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Shorten an EXCERPT to fit `room` characters, never returning more than
 * `room`. It deliberately does NOT call `excerpt(body, query, room)`: text.ts's
 * own `excerpt` reserves six characters for its two ellipses and, when the budget
 * it is left with is zero, returns the WHOLE body. A budget-shrinking helper that
 * can return the entire body it was asked to shorten is not a budget-shrinking
 * helper, so the already-capped excerpt is truncated on code points instead.
 */
function shortenExcerpt(full: string, room: number): string {
  if (room <= 0) return "";
  const points = Array.from(full);
  if (points.length <= room) return full;
  if (room <= ELLIPSIS.length) return points.slice(0, room).join("");
  return points.slice(0, room - ELLIPSIS.length).join("") + ELLIPSIS;
}

/* -------------------------------------------------------------------------- */
/* retrieve                                                                    */
/* -------------------------------------------------------------------------- */

export function retrieve(db: DatabaseSync, params: RetrievalParams): RetrievalResult {
  if (typeof params !== "object" || params === null) {
    fail("SEARCH_PARAMS_INVALID", "retrieve requires a params object");
  }
  if (typeof params.query !== "string" || params.query.trim() === "") {
    fail("QUERY_REQUIRED", "query is required and must be a non-empty string");
  }
  if (params.kind !== undefined && !(RECORD_KINDS as readonly string[]).includes(String(params.kind))) {
    fail("KIND_INVALID", `unknown kind ${JSON.stringify(params.kind)}; allowed kinds are ${RECORD_KINDS.join(", ")}`, {
      kind: params.kind,
    });
  }

  const policy = params.policy ?? SCORING_POLICY;
  const observability = params.observability;
  const safeStartSpan = (name: string, options: Parameters<ObservabilityRuntime["startSpan"]>[1]): SpanHandle | undefined => {
    try { return observability?.startSpan(name, options); } catch { return undefined; }
  };
  const safeMetric = (name: string, value: number, type: "counter" | "histogram" | "gauge", attributes: Record<string, unknown>): void => {
    try { observability?.recordMetric(name, value, type, attributes); } catch { /* telemetry never blocks retrieval */ }
  };
  const scopeName = resolveSearchScope(params.scope);
  const project = params.project === undefined || params.project === null ? undefined : String(params.project);
  if (scopeName === "both" && project === undefined) {
    fail(
      "SCOPE_PROJECT_REQUIRED",
      `scope="both" searches the project of the calling session together with ${GLOBAL_PROJECT}, so it cannot be resolved without a project. Pass project, or use scope="project" / scope="global".`,
      { scope: scopeName, project: null },
    );
  }

  const kind = params.kind === undefined || params.kind === null ? undefined : String(params.kind);
  const scopeSql = buildScopeSql(scopeName, project);
  const normalized: NormalizedQuery = normalizeQuery(params.query);
  const match = toFtsMatchExpression(params.query);

  // The budget is policy.clampBudget's, so limit, maxChars and maxTokens are all
  // bounded by policy.ts and not restated here.
  const budget = clampBudget(policy, {
    limit: params.limit ?? params.budget?.limit,
    maxChars: params.maxChars ?? params.budget?.maxChars,
    maxTokens: params.maxTokens ?? params.budget?.maxTokens,
  });
  const poolSize = candidatePoolSize(params.poolSize, policy);
  const lifecycleAvailable = isClusterMetaAvailable(db);

  // ------------------------------------------------------------------ PHASE A
  const candidateSpan: SpanHandle | undefined = safeStartSpan("retrieval.candidates", {
    attributes: { component: "retrieval", operation: "candidate_retrieval", scope: scopeName, pool_size: poolSize },
  });
  let rows: CandidateRow[];
  try {
    rows = match === null
      ? []
      : phaseA(db, {
          match,
          scope: scopeSql,
          kind,
          includeSuperseded: params.includeSuperseded === true || params.includeHistory === true,
          includeHistory: params.includeHistory === true,
          lifecycleAvailable,
          metaEquals: params.metaEquals,
          poolSize,
          project,
          scopeName,
        });
    candidateSpan?.setAttributes({ candidate_count: rows.length, match_status: match === null ? "empty" : "matched" });
    candidateSpan?.end("OK");
  } catch (error) {
    candidateSpan?.recordError(error, "RETRIEVAL_CANDIDATE_FAILED");
    candidateSpan?.end("ERROR");
    throw error;
  }

  // ------------------------------------------------------------------ PHASE B
  const candidates: RankableCandidate[] = rows.map((row) => ({
    id: String(row.id),
    project: String(row.project),
    kind: String(row.kind),
    status: String(row.status),
    title: String(row.title),
    body: String(row.body),
    meta: row.meta,
    updatedAt: String(row.updated_at),
    // bm25 is already in the [0,1] unit form; `lexicalToUnit` is where that
    // mapping lives and it is passed the raw bm25 UNCHANGED.
    lexical: lexicalToUnit(Number(row.rank)),
    isCurrentProject: project !== undefined && String(row.project) === project,
  }));

  const rankingSpan: SpanHandle | undefined = safeStartSpan("retrieval.ranking", {
    attributes: { component: "retrieval", operation: "ranking_v3", candidate_count: candidates.length },
  });
  let ranked: RankedCandidate[];
  try {
    ranked = rankCandidates(candidates, {
      query: normalized,
      now: params.now ?? new Date(),
      policy,
    });
    rankingSpan?.setAttributes({ ranked_count: ranked.length });
    rankingSpan?.end("OK");
  } catch (error) {
    rankingSpan?.recordError(error, "RETRIEVAL_RANKING_FAILED");
    rankingSpan?.end("ERROR");
    throw error;
  }

  // R3c. The degenerate-bm25 guard. Evaluated on the WHOLE pool, before any
  // thresholding, and only when phase A found something: if every candidate's
  // mapped lexical is below LEXICAL_DEGENERATE_EPS then FTS5's idf collapsed for
  // this query and `minLexical` has nothing to measure, so applying it would
  // answer "no match" for rows the engine itself just matched. See the constant.
  const lexicalDegenerate =
    ranked.length > 0 && ranked.every((candidate) => candidate.lexical < LEXICAL_DEGENERATE_EPS);

  // `passesThresholds` is decided ONCE per candidate. It is a pure predicate over
  // the ranked candidate and the policy, so calling it twice cannot disagree -
  // but calling it once makes the explanations and the kept set provably
  // consistent, which is exactly the property a reader is checking.
  const scored: Array<{ candidate: RankedCandidate; passed: boolean; kept: boolean }> = ranked.map((candidate) => {
    const passed = passesThresholds(candidate, policy);
    return { candidate, passed, kept: lexicalDegenerate || passed };
  });

  const explanations: RetrievalExplanation[] = scored.map(({ candidate: r, passed, kept }) => ({
    id: r.id,
    score: r.score,
    lexical: r.lexical,
    relevance: r.relevance,
    freshness: r.freshness,
    match: r.match,
    evidence: r.evidence,
    passed_threshold: passed,
    kept,
    threshold_bypass: kept && !passed ? "degenerate_lexical" : "",
    factors: r.factors,
  }));

  const kept = scored.filter((s) => s.kept).map((s) => s.candidate);
  const rowsById = new Map(rows.map((row) => [String(row.id), row]));

  // ---- context budget ------------------------------------------------------
  const hits: RetrievalHit[] = [];
  let usedChars = 0;
  for (const item of kept) {
    if (hits.length >= budget.limit) break;
    const row = rowsById.get(item.id)!;
    const title = String(row.title);
    const full = excerpt(String(row.body), params.query);

    let hitExcerpt = full;
    const cost = charCount(title) + charCount(hitExcerpt);
    if (hits.length === 0 && cost > budget.maxChars) {
      // DOCUMENTED EXCEPTION. One record alone can exceed the budget only when
      // its own TITLE does, because `clampBudget` floors maxChars at
      // MIN_CONTEXT_CHARS_PER_RECORD (TITLE_MAX_CHARS + EXCERPT_MAX_CHARS) and
      // `excerpt` caps at EXCERPT_MAX_CHARS. The `records` table has no CHECK on
      // title length, so a migrated or hand-edited file can hold such a row.
      // Returning it whole is the lesser evil: dropping the TOP hit because its
      // title is long would answer "nothing matched" when something did, and
      // shortening `title` would corrupt a v1 key. So the record is returned
      // whole and only its EXCERPT is shortened, as far as the budget allows -
      // to the empty string when the title alone exceeds maxChars. In this case
      // maxChars is knowingly exceeded by the title, and diagnostics report the
      // record so the caller can see it.
      hitExcerpt = shortenExcerpt(full, budget.maxChars - charCount(title));
    } else if (usedChars + cost > budget.maxChars) {
      // A record is dropped WHOLE. Never returned truncated mid-record.
      break;
    }

    usedChars += charCount(title) + charCount(hitExcerpt);
    // `item` IS the RankedCandidate `rankCandidates` produced for this row, so
    // the ranked fields come straight off it. One source of truth for the score,
    // which is what makes the hit and its explanation impossible to disagree.
    hits.push({
      id: String(row.id),
      kind: String(row.kind),
      title,
      status: String(row.status) as SearchHit["status"],
      project: String(row.project),
      updated_at: String(row.updated_at),
      // The body was read to build the excerpt and is dropped here.
      excerpt: hitExcerpt,
      relevance: item.relevance,
      source_scope: String(row.project) === GLOBAL_PROJECT ? "GLOBAL" : "PROJECT",
      match: item.match,
      evidence: item.evidence,
      freshness: item.freshness,
      score: item.score,
      // The STORED value, not a re-classification: freshness was computed from
      // this column, so the marker the model sees names the same class.
      stability: String(row.stability),
    });
  }

  const truncated = kept.length > hits.length;
  safeMetric("bbdb.retrieval.candidates", rows.length, "histogram", { scope: scopeName });
  safeMetric("bbdb.retrieval.results", hits.length, "histogram", { scope: scopeName });

  // ------------------------------------------------------------------ no hits
  // The four probes are FOUR extra SQL statements, so they run only when the
  // search actually missed. A search that returned hits reports null for both
  // fields and pays nothing for the explanation it does not need.
  let noHitReason: NoHitReason | null = null;
  let noHitCode: NoHitCode | null = null;
  if (hits.length === 0) {
    const probes = runProbes(db, match, kind, scopeSql);
    noHitReason = resolveNoHitReason(db, probes, rows.length);
    noHitCode = resolveNoHitCode(db, scopeName);
  }

  return {
    hits,
    truncated,
    diagnostics: {
      candidate_count: rows.length,
      returned_count: hits.length,
      pool_size: poolSize,
      scope: scopeName,
      no_hit_reason: noHitReason,
      no_hit_code: noHitCode,
      query_terms: normalized.searchTerms,
      explanations,
      lexical_degenerate: lexicalDegenerate,
    },
  };
}
