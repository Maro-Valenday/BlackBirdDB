/**
 * Phase B: deterministic reranking (TASK.md §5, §9, §17; contract `ranking.ts`).
 *
 * Candidates arrive already retrieved with a bm25 number attached. This module
 * turns that into one ordered list plus an explanation of every factor, and does
 * nothing else. In particular it has no database handle, no clock of its own
 * (`now` is passed in), no randomness and no model call, so the same candidates
 * in the same order always produce the same list in the same order.
 *
 *   final = clamp(lexical * query_coverage * Π(all bonus multipliers) + Σ(penalties), 0, 1)
 *
 * Coverage and bonuses are MULTIPLICATIVE on purpose: they scale the lexical
 * signal rather than adding to it, so they can reinforce relevance but never manufacture it.
 * A candidate with lexical 0 scores 0 no matter how many bonuses it earns, and
 * the band in policy.ts bounds the whole product. The penalties are ADDITIVE and
 * negative for the same reason.
 */

import type { NormalizedQuery } from "./normalize.ts";
import { containsToken, foldText } from "./normalize.ts";
import { classifyStability, freshnessBand, freshnessScore } from "./freshness.ts";
import { bonusFactor, penaltyValue, SCORING_POLICY, stabilityMultiplier, type QueryCoverageMode } from "./policy.ts";
import type { ScoringPolicy } from "./policy.ts";

/**
 * Calibration of the bm25 -> [0,1] map `u = 1 - exp(bm25 / BM25_EXP_SCALE)`.
 *
 * SQLite's `bm25()` returns a NEGATIVE number where more-negative is better, and
 * it does not normalise by document count, so it must be mapped, not compared
 * directly. A scale of 6 puts a strong multi-term match in the useful middle of
 * the range: bm25 -1 -> 0.15, -3 -> 0.39, -6 -> 0.63, -12 -> 0.87. A smaller
 * scale saturates everything good at 1.0 and destroys the ordering between the
 * top three hits; a larger one crushes them all into the bottom decile.
 */
export const BM25_EXP_SCALE = 6;

/**
 * The project that holds global operational knowledge.
 *
 * This is a COPY of `records.GLOBAL_PROJECT` rather than an import, because
 * records.ts reaches node:sqlite and these four modules must stay free of the
 * database (contract C3). `tests/ranking.test.ts` pins the two against each
 * other, which is the anti-drift instrument for the copy.
 */
export const DEFAULT_GLOBAL_PROJECT = "OpenCode-Global";

/** Copy of evidence.ts's PROVEN, for the same no-import reason as above. */
export const PROVEN_STATUS = "PROVEN";

/**
 * The multiplier a GLOBAL_PROJECT record earns, read through the band-enforcing
 * accessor so the exported constant cannot drift from the policy table.
 */
export const RANK_GLOBAL_BONUS = bonusFactor(SCORING_POLICY, "global");

/**
 * Evidence kinds that record a MACHINE-OBSERVED proof (TASK.md §7 "verified
 * evidence"), and the one that records a human asserting something. Both are on
 * v1's allowlist, so both can carry PROVEN; only the first earns the evidence
 * bonus, and `user_statement` is reported as `weak` on purpose.
 */
export const EVIDENCE_KINDS_VERIFIED: readonly string[] = Object.freeze([
  "command_output",
  "test_run",
  "file_read",
  "api_response",
]);

export const EVIDENCE_KINDS_WEAK: readonly string[] = Object.freeze(["user_statement"]);

export type EvidenceMarker = "verified" | "weak" | "none";

export type MatchWhere = "title+body" | "title" | "body";

export interface RankFactor {
  /** Stable machine token; never reworded, never localized. */
  name: string;
  /**
   * For a bonus, the multiplier that was applied (1 when it did not apply). For a
   * penalty, the additive delta that was applied (0 when it did not apply).
   */
  value: number;
  /** One short human sentence. Inapplicable factors say `not applied: ...`. */
  detail: string;
}

/**
 * Every factor a ranked candidate reports, in report order. The list is complete
 * on purpose: a factor that is absent cannot be told apart from a factor that was
 * forgotten, so inapplicable ones are still reported with a neutral value.
 */
export const FACTOR_NAMES: readonly string[] = Object.freeze([
  "lexical",
  "query_coverage",
  "exact_term",
  "title_exact",
  "title_match",
  "current_project",
  "global",
  "proven_status",
  "evidence_quality",
  "stability",
  "stale",
  "stale_current_query",
  "narrow_title",
  "near_duplicate",
]);

export interface RankableCandidate {
  id: string;
  project: string;
  kind: string;
  status: string;
  title: string;
  body: string;
  meta: unknown;
  updatedAt: string;
  /** Normalized to [0,1], derived from bm25 by `lexicalToUnit`. */
  lexical: number;
  /** True when this record belongs to the calling session's project. */
  isCurrentProject: boolean;
}

export interface RankingContext {
  query: NormalizedQuery;
  now: string | Date;
  policy?: ScoringPolicy;
}

export interface RankedCandidate {
  id: string;
  score: number;
  lexical: number;
  relevance: "high" | "medium" | "low";
  freshness: "recent" | "aging" | "stale";
  match: MatchWhere;
  /**
   * Evidence marker. ADDITIVE to the contract's shape: `RetrievalHit` has to
   * report an evidence marker (TASK.md §9) and this is where it comes from, so
   * it is computed once here instead of being re-derived downstream.
   */
  evidence: EvidenceMarker;
  factors: RankFactor[];
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/** Read one JSON-ish meta bag. Never throws, whatever the column holds. */
function readMeta(meta: unknown): Record<string, unknown> {
  if (typeof meta === "string") {
    if (meta.trim() === "") return {};
    try {
      const parsed: unknown = JSON.parse(meta);
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return typeof meta === "object" && meta !== null && !Array.isArray(meta)
    ? (meta as Record<string, unknown>)
    : {};
}

/**
 * Evidence marker from v1's vocabulary: `verified` needs BOTH an allowed
 * machine-observed kind and actual evidence text (either half alone is `weak`,
 * because a kind with no text proves nothing and text with no kind cannot be
 * verified), `none` when there is neither.
 */
export function evidenceMarker(cand: { meta: unknown }): EvidenceMarker {
  const meta = readMeta(cand.meta);
  const text = typeof meta["evidence"] === "string" ? meta["evidence"].trim() : "";
  const kind = typeof meta["evidence_kind"] === "string" ? meta["evidence_kind"] : "";
  if (text !== "" && EVIDENCE_KINDS_VERIFIED.includes(kind)) return "verified";
  if (text !== "" || kind !== "") return "weak";
  return "none";
}

function readKindOf(cand: { meta: unknown }): string {
  const kind = readMeta(cand.meta)["evidence_kind"];
  return typeof kind === "string" ? kind : "";
}

/**
 * Keep case-boundary fragments from inflating the denominator. normalizeQuery
 * deliberately emits both the whole identifier and its pieces (for example,
 * `SQLite` -> `sqlite`, `sq`, `lite`) so FTS5 can match either representation.
 * The smaller piece is evidence for the same query concept when it is contained
 * in a longer emitted term, not an additional condition the record must satisfy.
 */
function caseBoundaryFragments(query: NormalizedQuery): Set<string> {
  const fragments = new Set<string>();
  const runs = query.original.match(/[\p{L}\p{N}_]+/gu) ?? [];
  for (const run of runs) {
    const chars = Array.from(run);
    let current = "";
    const parts: string[] = [];
    for (let index = 0; index < chars.length; index += 1) {
      const ch = chars[index]!;
      const previous = chars[index - 1] ?? "";
      const next = chars[index + 1] ?? "";
      const upper = ch !== ch.toLowerCase() && ch === ch.toUpperCase();
      const previousLower = previous !== previous.toLowerCase() || previous === previous.toUpperCase()
        ? false
        : previous !== "";
      const acronymBoundary =
        previous !== "" &&
        previous === previous.toUpperCase() &&
        previous !== previous.toLowerCase() &&
        upper &&
        next === next.toLowerCase() &&
        next !== next.toUpperCase();
      if (current !== "" && (previousLower && upper || acronymBoundary)) {
        parts.push(current);
        current = "";
      }
      current += ch;
    }
    if (parts.length === 0) continue;
    parts.push(current);
    for (const part of parts) fragments.add(part.toLowerCase());
  }
  return fragments;
}

function coverageTerms(query: NormalizedQuery): string[] {
  const fragments = caseBoundaryFragments(query);
  const terms = query.searchTerms ?? query.terms;
  return terms.filter((term, index, terms) =>
    !terms.some(
      (other, otherIndex) =>
        otherIndex !== index &&
        other.length > term.length &&
        other.includes(term) &&
        fragments.has(term),
    ),
  );
}

interface CoverageUnit {
  label: string;
  segments: string[];
  compound: boolean;
}

/**
 * FTS5 keeps separators such as `_`, `-`, `.`, `/`, and `:` inside the
 * technical token it indexes, while `normalizeQuery` also exposes the pieces
 * for prose. Treating every piece as an independent requirement makes a
 * precise identifier look only partially covered when the record contains the
 * identifier verbatim. A compound is therefore one concept, with its pieces
 * retained as a safe prose fallback.
 */
function coverageUnits(query: NormalizedQuery): CoverageUnit[] {
  const terms = coverageTerms(query);
  const consumed = new Set<string>();
  const units: CoverageUnit[] = [];
  for (const compound of query.compoundTerms) {
    const segments = compound.split(/[.\-_:\/\\]+/u).filter((part) => part !== "");
    const matching = terms.filter((term) => segments.includes(term));
    if (matching.length < 2) continue;
    for (const term of matching) consumed.add(term);
    units.push({ label: compound, segments: matching, compound: true });
  }
  for (const term of terms) {
    if (!consumed.has(term)) units.push({ label: term, segments: [term], compound: false });
  }
  return units;
}

function unitMatches(text: string, unit: CoverageUnit): boolean {
  if (containsToken(text, unit.label)) return true;
  // A prose record may mention ordinary query words separately, but that does
  // not prove it contains the requested technical identifier. Keep the split
  // segments for FTS recall; require the compound itself for rerank coverage.
  return !unit.compound && unit.segments.length > 1 && unit.segments.every((segment) => containsToken(text, segment));
}

/** One matching condition remains useful context; coverage is a ranking signal, not a filter. */
export const MIN_QUERY_COVERAGE = 0.5;

/** A missing exact compound is stronger evidence of a technical mismatch. */
export const MISSING_COMPOUND_COVERAGE = 0.25;

/** Query words that explicitly ask for prior or retired state. */
export const HISTORICAL_QUERY_TERMS: readonly string[] = Object.freeze([
  "archive",
  "archived",
  "before",
  "deprecated",
  "formerly",
  "history",
  "historical",
  "historic",
  "legacy",
  "old",
  "previous",
  "prior",
  "retired",
  "superseded",
]);

export function hasHistoricalIntent(query: NormalizedQuery): boolean {
  return query.terms.some((term) => HISTORICAL_QUERY_TERMS.includes(term.toLowerCase()));
}

/** Fraction of meaningful query concepts present in a candidate's text. */
function queryCoverage(cand: RankableCandidate, query: NormalizedQuery, mode: QueryCoverageMode = "concepts"): number {
  const units = mode === "terms"
    ? coverageTerms(query).map((term) => ({ label: term, segments: [term], compound: false }))
    : coverageUnits(query);
  if (units.length === 0 || (units.length === 1 && !units[0]!.compound)) return 1;
  const title = typeof cand.title === "string" ? cand.title : "";
  const body = typeof cand.body === "string" ? cand.body : "";
  const matched = units.filter((unit) => unitMatches(title, unit) || unitMatches(body, unit)).length;
  // A direct ranking caller can provide a candidate whose lexical score came
  // from an index tokenizer this module cannot model. Preserve that lexical
  // signal rather than manufacturing a zero from an unobservable match.
  if (matched === 0) return units.some((unit) => unit.compound) ? MISSING_COMPOUND_COVERAGE : 1;
  return Math.max(MIN_QUERY_COVERAGE, matched / units.length);
}

const NARROW_TITLE_WORDS = Object.freeze(["during", "for", "in", "only", "on", "separate", "under"]);

function hasNarrowTitleQualifier(title: string, foldedQuery: string): boolean {
  if (foldedQuery === "" || !title.startsWith(foldedQuery)) return false;
  const suffix = title.slice(foldedQuery.length).trim();
  if (suffix === "") return false;
  const first = suffix.split(/\s+/u)[0] ?? "";
  return NARROW_TITLE_WORDS.includes(first);
}

/**
 * Monotone bm25 -> [0,1]: more-negative bm25 (a better match) is a higher score.
 *
 * Non-finite input is contained rather than propagated: NaN and +Infinity are "no
 * usable signal" (0), -Infinity is "an arbitrarily good match" (1). Without that,
 * one bad row in a candidate pool would put NaN into a comparison function and
 * silently reorder or drop the entire result list.
 */
export function lexicalToUnit(bm25: number): number {
  if (typeof bm25 !== "number" || Number.isNaN(bm25)) return 0;
  if (bm25 === Number.POSITIVE_INFINITY) return 0;
  if (bm25 === Number.NEGATIVE_INFINITY) return 1;
  return clamp01(1 - Math.exp(bm25 / BM25_EXP_SCALE));
}

export function relevanceOf(score: number, policy: ScoringPolicy = SCORING_POLICY): "high" | "medium" | "low" {
  if (score >= policy.relevance.high) return "high";
  if (score >= policy.relevance.medium) return "medium";
  return "low";
}

/**
 * The drop line retrieval must apply after ranking. Ranking itself returns every
 * candidate with an explanation, so that the telemetry of §20/§21 can still see
 * what was dropped and why; dropping is the retrieval phase's decision.
 */
export function passesThresholds(ranked: RankedCandidate, policy: ScoringPolicy = SCORING_POLICY): boolean {
  return ranked.lexical >= policy.threshold.minLexical && ranked.score >= policy.threshold.minFinal;
}

/** Everything phase B needs about one candidate, computed once. */
interface Prepared {
  cand: RankableCandidate;
  lexical: number;
  foldedTitle: string;
  foldedBody: string;
  evidence: EvidenceMarker;
  match: MatchWhere;
  freshness: number;
  factors: RankFactor[];
  /** Score without the near-duplicate penalty, which needs the whole pool. */
  baseScore: number;
}

/**
 * Column weights for `bm25(records_fts, ...)`, IN THE FTS5 COLUMN ORDER.
 *
 * records_fts is declared `fts5(body, title)`, so the FIRST weight argument
 * weights the body. Returning them pre-ordered here means retrieval cannot
 * accidentally pass the title weight against the body column, which is a silent
 * recall bug rather than an error.
 */
export function bm25ColumnWeights(policy: ScoringPolicy = SCORING_POLICY): readonly [number, number] {
  return Object.freeze([policy.lexical.bodyWeight, policy.lexical.titleWeight]);
}

function prepare(cand: RankableCandidate, ctx: RankingContext, policy: ScoringPolicy): Prepared {
  const lexical = clamp01(cand.lexical);
  const title = typeof cand.title === "string" ? cand.title : "";
  const body = typeof cand.body === "string" ? cand.body : "";
  const terms = ctx.query.searchTerms ?? ctx.query.terms;
  const foldedQuery = foldText(ctx.query.original).toLowerCase();

  const inTitle = terms.some((term) => containsToken(title, term));
  const inBody = terms.some((term) => containsToken(body, term));
  // With no term locatable anywhere the record could only have been retrieved by
  // a tokenizer this module does not model, so the honest answer inside the
  // closed enum is "both places were searched", not a new member.
  const match: MatchWhere = inTitle && inBody ? "title+body" : inTitle ? "title" : inBody ? "body" : "title+body";
  const coverage = queryCoverage(cand, ctx.query, policy.queryCoverageMode);

  const exactTerm = foldedQuery !== "" && (title.toLowerCase().includes(foldedQuery) || body.toLowerCase().includes(foldedQuery));
  const exactTitle = foldedQuery !== "" && foldText(title) === foldedQuery;
  const narrowTitle = hasNarrowTitleQualifier(foldText(title), foldedQuery);
  const currentProject = cand.isCurrentProject === true;
  const global = cand.project === DEFAULT_GLOBAL_PROJECT;
  const proven = cand.status === PROVEN_STATUS;
  const evidence = evidenceMarker(cand);
  const verifiedEvidence = evidence === "verified";

  // classifyStability returns freshness.ts's `Stability` and stabilityMultiplier
  // takes policy.ts's `StabilityClass`. They are the same three values by design:
  // the two modules each name the vocabulary so that neither has to import the
  // other, and freshness.ts already depends on policy.ts. The join is pinned by
  // the tests, not by a cast.
  const stability = classifyStability({ kind: cand.kind, title, body });
  const freshness = freshnessScore(cand.updatedAt, stability, ctx.now);
  const band = freshnessBand(freshness, policy);
  const multiplier = stabilityMultiplier(policy, stability, freshness);

  const noTerms = terms.length === 0;
  // The neutral multiplier for an inapplicable factor is the band's minimum:
  // 1.0 is how this module says "this factor said nothing".
  const neutral = policy.bonusBand.min;
  const factors: RankFactor[] = [
    {
      name: "lexical",
      value: lexical,
      detail: `bm25 mapped by 1-exp(bm25/${BM25_EXP_SCALE}) to ${lexical.toFixed(4)}`,
    },
    {
      name: "query_coverage",
      value: coverage,
      detail:
        coverage === 1
          ? "all meaningful query terms are present, or the query has fewer than two terms"
          : `query coverage signal is ${coverage.toFixed(2)}; partial matches are floored at ${MIN_QUERY_COVERAGE.toFixed(2)} for ranking only`,
    },
    {
      name: "exact_term",
      value: exactTerm ? bonusFactor(policy, "exact_term") : neutral,
      detail: exactTerm
        ? `the whole query appears verbatim in ${inTitle && inBody ? "title and body" : inTitle ? "title" : "body"}`
        : noTerms
          ? "not applied: the query has no searchable term"
          : "not applied: the query does not appear verbatim",
    },
    {
      name: "title_exact",
      value: exactTitle ? bonusFactor(policy, "title_exact") : neutral,
      detail: exactTitle
        ? "the normalized query is the complete title"
        : noTerms
          ? "not applied: the query has no searchable term"
          : "not applied: the title contains extra or different wording",
    },
    {
      name: "title_match",
      value: inTitle ? bonusFactor(policy, "title_match") : neutral,
      detail: inTitle
        ? `${terms.filter((term) => containsToken(title, term)).length} of ${terms.length} query terms appear in the title`
        : noTerms
          ? "not applied: the query has no searchable term"
          : "not applied: no query term appears in the title",
    },
    {
      name: "current_project",
      value: currentProject ? bonusFactor(policy, "current_project") : neutral,
      detail: currentProject
        ? "record belongs to the calling session's project"
        : `not applied: record belongs to ${cand.project}, not the calling project`,
    },
    {
      name: "global",
      value: global ? bonusFactor(policy, "global") : neutral,
      detail: global
        ? `record is global operational knowledge (${DEFAULT_GLOBAL_PROJECT})`
        : `not applied: record is not in ${DEFAULT_GLOBAL_PROJECT}`,
    },
    {
      name: "proven_status",
      value: proven ? bonusFactor(policy, "proven_status") : neutral,
      detail: proven ? `status is ${PROVEN_STATUS}` : `not applied: status is ${cand.status}, not ${PROVEN_STATUS}`,
    },
    {
      name: "evidence_quality",
      value: verifiedEvidence ? bonusFactor(policy, "evidence_quality") : neutral,
      detail: verifiedEvidence
        ? `evidence is verified (${readKindOf(cand)})`
        : `not applied: evidence marker is ${evidence}`,
    },
    {
      name: "stability",
      value: multiplier,
      detail: `class ${stability}, freshness ${freshness.toFixed(4)} -> multiplier ${multiplier.toFixed(4)}`,
    },
  ];

  let baseScore = lexical * coverage * multiplier;
  if (exactTerm) baseScore *= bonusFactor(policy, "exact_term");
  if (exactTitle) baseScore *= bonusFactor(policy, "title_exact");
  if (inTitle) baseScore *= bonusFactor(policy, "title_match");
  if (currentProject) baseScore *= bonusFactor(policy, "current_project");
  if (global) baseScore *= bonusFactor(policy, "global");
  if (proven) baseScore *= bonusFactor(policy, "proven_status");
  if (verifiedEvidence) baseScore *= bonusFactor(policy, "evidence_quality");

  const stale = band === "stale";
  const historicalIntent = hasHistoricalIntent(ctx.query);
  if (stale) baseScore += penaltyValue(policy, "stale");
  factors.push({
    name: "stale",
    value: stale ? penaltyValue(policy, "stale") : 0,
    detail: stale
      ? `freshness ${freshness.toFixed(4)} is below the stale cut point ${policy.freshness.stale}`
      : `not applied: freshness ${freshness.toFixed(4)} is ${band} (recent cut ${policy.freshness.recent})`,
  });
  const currentQueryPenalty = stale && !historicalIntent ? penaltyValue(policy, "stale_current_query") : 0;
  if (currentQueryPenalty !== 0) baseScore += currentQueryPenalty;
  factors.push({
    name: "stale_current_query",
    value: currentQueryPenalty,
    detail: currentQueryPenalty !== 0
      ? "stale record is competing in a query without explicit historical intent"
      : stale
        ? "not applied: query explicitly asks for historical or retired state"
        : "not applied: record is not stale",
  });
  const narrowTitlePenalty = narrowTitle ? penaltyValue(policy, "narrow_title") : 0;
  if (narrowTitlePenalty !== 0) baseScore += narrowTitlePenalty;
  factors.push({
    name: "narrow_title",
    value: narrowTitlePenalty,
    detail: narrowTitlePenalty !== 0
      ? "title adds a qualifier that narrows the exact query phrase"
      : "not applied: title is not a qualified extension of the exact query phrase",
  });

  return {
    cand,
    lexical,
    foldedTitle: foldText(title),
    foldedBody: foldText(body),
    evidence,
    match,
    freshness,
    factors,
    baseScore: clamp01(baseScore),
  };
}

/** Score DESC, then id ASC. Total: two candidates never share an id. */
function byScoreThenId(a: { score: number; id: string }, b: { score: number; id: string }): number {
  if (a.score !== b.score) return b.score - a.score;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Rank the candidate pool.
 *
 * Two passes over the same data, in this order for a reason:
 *  1. score every candidate on its own merits, then sort;
 *  2. walk that sorted list and mark near-duplicates against the hits ALREADY
 *     accepted above them.
 *
 * The second pass can therefore never depend on input order: the member of a
 * duplicate pair that gets penalised is always the one that sorts lower by
 * (score, id), whichever order the caller passed them in. The final list is
 * re-sorted afterwards because the penalty can only push a record DOWN, but
 * re-sorting is what makes that a guarantee rather than an argument.
 */
export function rankCandidates(cands: RankableCandidate[], ctx: RankingContext): RankedCandidate[] {
  const policy = ctx.policy ?? SCORING_POLICY;
  const list = Array.isArray(cands) ? cands : [];
  const prepared = list.map((cand) => prepare(cand, ctx, policy));

  const ordered = [...prepared].sort((a, b) =>
    byScoreThenId({ score: a.baseScore, id: a.cand.id }, { score: b.baseScore, id: b.cand.id }),
  );

  const ranked: RankedCandidate[] = [];
  // Folding keys of the hits already accepted ABOVE the current one, so the
  // penalized member of a duplicate pair is decided by (score, id) and not by
  // the order the caller happened to pass the pool in.
  const acceptedTitles = new Map<string, string>();
  const acceptedBodies = new Map<string, string>();

  for (const item of ordered) {
    const titleTwin = item.foldedTitle !== "" ? acceptedTitles.get(item.foldedTitle) : undefined;
    const bodyTwin = item.foldedBody !== "" ? acceptedBodies.get(item.foldedBody) : undefined;
    const twinId = titleTwin ?? bodyTwin;
    const twinField = titleTwin !== undefined ? "title" : "body";

    const penalty = twinId !== undefined ? penaltyValue(policy, "near_duplicate") : 0;
    const score = clamp01(item.baseScore + penalty);
    const factors = [
      ...item.factors,
      {
        name: "near_duplicate",
        value: penalty,
        detail:
          twinId !== undefined
            ? `near-duplicate of ${twinId} by folded ${twinField}, which already ranks above it`
            : "not applied: no earlier hit shares this title or body",
      },
    ];
    ranked.push(finish(item, factors, score, policy));

    if (twinId === undefined) {
      if (item.foldedTitle !== "") acceptedTitles.set(item.foldedTitle, item.cand.id);
      if (item.foldedBody !== "") acceptedBodies.set(item.foldedBody, item.cand.id);
    }
  }

  // The penalty can only push a record down, but re-sorting is what makes the
  // returned order match the returned scores by construction instead of by
  // argument.
  return ranked.sort(byScoreThenId);
}

function finish(item: Prepared, factors: RankFactor[], score: number, policy: ScoringPolicy): RankedCandidate {
  return {
    id: item.cand.id,
    score,
    lexical: item.lexical,
    relevance: relevanceOf(score, policy),
    freshness: freshnessBand(item.freshness, policy),
    match: item.match,
    evidence: item.evidence,
    factors,
  };
}
