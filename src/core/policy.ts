/**
 * THE scoring policy (TASK.md §5, §8; contract module `policy.ts`).
 *
 * One rule governs this file: every bonus, penalty, threshold and budget number
 * in BlackBirdDB 2.0 lives here and nowhere else. If a weight is needed
 * elsewhere, it is imported from here, not retyped — a weight that exists in two
 * places is a weight that will be tuned in one of them.
 *
 * Every number below carries the reason it is that number, because TASK.md §5
 * says "конкретные веса НЕ выдумывать вслепую" (do not invent weights blindly).
 *
 * Pure: no database, no filesystem, no clock, no randomness. The single
 * non-pure-looking dependency is `./store.ts` for the error channel, which the
 * package conventions mandate.
 */

import { fail } from "./store.ts";
import { EXCERPT_MAX_CHARS, SEARCH_LIMIT_MAX, TITLE_MAX_CHARS } from "./text.ts";

export interface ContextBudget {
  /** How many records the caller may receive (TASK §8 `limit`). */
  limit: number;
  /** How many characters of context may be spent (TASK §8 `max_chars`). */
  maxChars: number;
  /** Optional token ceiling; null means "no tokenizer, use chars" (TASK §8). */
  maxTokens: number | null;
}

/**
 * Environment variables that override the budget at runtime. Documented here
 * because the names are part of the public behaviour of the MCP tools:
 *   BLACKBIRD_LIMIT        -> budget.limit
 *   BLACKBIRD_MAX_CHARS    -> budget.maxChars
 *   BLACKBIRD_MAX_TOKENS   -> budget.maxTokens (nullable)
 */
export const BLACKBIRD_LIMIT_ENV = "BLACKBIRD_LIMIT";
export const BLACKBIRD_MAX_CHARS_ENV = "BLACKBIRD_MAX_CHARS";
export const BLACKBIRD_MAX_TOKENS_ENV = "BLACKBIRD_MAX_TOKENS";

/** Environment bag shape, injectable so tests never read process.env. */
export type EnvBag = Record<string, string | undefined>;

/**
 * The three stability classes, named here so the interpolation below does not
 * have to import freshness.ts (which already imports this module).
 */
export type StabilityClass = "durable" | "normal" | "volatile";

/** Query-coverage semantics used by the retrieval policy. */
export type QueryCoverageMode = "terms" | "concepts";

/** Bonus keys, as a closed list so the invariant test can enumerate them. */
export const BONUS_NAMES = [
  "exact_term",
  "title_exact",
  "title_match",
  "current_project",
  "global",
  "proven_status",
  "evidence_quality",
  "stability",
] as const;
export type BonusName = (typeof BONUS_NAMES)[number];

/** Penalty keys, likewise closed. */
export const PENALTY_NAMES = ["near_duplicate", "stale", "stale_current_query", "narrow_title"] as const;
export type PenaltyName = (typeof PENALTY_NAMES)[number];

/**
 * The smallest context one record can possibly need: its title (v1 caps it at
 * TITLE_MAX_CHARS) plus its excerpt (v1 caps it at EXCERPT_MAX_CHARS). Derived
 * from v1's constants rather than retyped, so a change to either v1 cap moves
 * this floor instead of leaving it stale.
 */
export const MIN_CONTEXT_CHARS_PER_RECORD = TITLE_MAX_CHARS + EXCERPT_MAX_CHARS;

export interface ScoringPolicy {
  /** Version of THIS policy structure; bump when any number below changes. */
  version: number;
  /** Whether compound technical identifiers count as one coverage concept. */
  queryCoverageMode: QueryCoverageMode;
  pool: { default: number; min: number; max: number };
  lexical: { titleWeight: number; bodyWeight: number };
  bonus: Readonly<Record<string, number>>;
  penalty: Readonly<Record<string, number>>;
  bonusBand: { min: number; max: number };
  threshold: { minLexical: number; minFinal: number };
  relevance: { high: number; medium: number };
  freshness: { recent: number; stale: number };
  budget: ContextBudget;
  /**
   * Shape of the stability multiplier. Kept beside the bonus table because the
   * multiplier is INTERPOLATED from it at runtime, while `bonus.stability` is
   * its ceiling.
   */
  stabilityShape: {
    /** Baseline attractiveness of each class when perfectly fresh. */
    anchor: Readonly<Record<StabilityClass, number>>;
    /** How much of the anchor a fully decayed record loses. */
    decay: Readonly<Record<StabilityClass, number>>;
  };
  /** Upper guards for a caller-supplied budget. */
  budgetCeiling: { maxCharsFactor: number };
}

/**
 * THE policy. Every number's reasoning is inline; do not add one without one.
 */
export const SCORING_POLICY: ScoringPolicy = deepFreeze({
  // 3: compound technical identifiers are counted as one coverage concept in
  // addition to the v2 query coverage, title specificity and query-aware stale
  // handling. Bump on any change so
  // a re-rank can be attributed to a policy revision rather than to "vibes".
  version: 3,
  queryCoverageMode: "concepts",

  // Candidate pool size for phase A (TASK §4: 20-50 records). 40 sits above the
  // midpoint because a reranker that only sees 20 cannot recover a hit the pool
  // dropped, and the pool is bounded by an OR query, so 50 is still cheap.
  pool: { default: 40, min: 20, max: 50 },

  // FTS5 bm25 column weights, in COLUMN ORDER: records_fts is declared
  // `fts5(body, title)`, so retrieval MUST call
  //   bm25(records_fts, policy.lexical.bodyWeight, policy.lexical.titleWeight)
  // Passing them the other way round weights the body as if it were the title.
  // v1 used 1.0/1.0, which lets a hit buried in a long body outrank one in the
  // title; 10:1 is SQLite's own documented example ratio for a title column.
  lexical: { titleWeight: 10.0, bodyWeight: 1.0 },

  // MULTIPLICATIVE bonuses. Each is inside bonusBand, and 1.0 means "this factor
  // does not apply", so no bonus may sit below it.
  bonus: {
    // The whole query appears verbatim in the title or body: the cheapest and
    // strongest available proof that this row is what was asked for.
    exact_term: 1.08,
    // A concise title that is exactly the requested phrase is more specific
    // than a longer title that merely contains the same phrase. This is a
    // bounded tie-break for broad duplicate-like queries such as "retry budget".
    title_exact: 1.1,
    // A query term in the TITLE. The title is the writer's own statement of what
    // the record is about, so this is the largest single signal available.
    title_match: 1.1,
    // The caller's own project: more likely to apply than another project's.
    // Deliberately below title_match - being in the right project is context,
    // not subject matter.
    current_project: 1.08,
    // GLOBAL_PROJECT holds operational rules that recur on every host. Useful
    // everywhere, less specific than project knowledge, hence the smallest bonus.
    global: 1.04,
    // TASK §6/§7: PROVEN is the strongest status; UNPROVEN is allowed and is
    // never boosted. A record is never promoted by being found.
    proven_status: 1.1,
    // TASK §7: evidence quality counts. Kept BELOW proven_status because PROVEN
    // already carries the status bonus; this separates PROVEN from PROVEN.
    evidence_quality: 1.05,
    // CEILING of the interpolated stability/freshness multiplier, not its runtime
    // value. Read it with stabilityMultiplier(); the ceiling is what a brand new
    // durable record earns, and it equals the band maximum so the interpolation
    // cannot drift out of the band.
    stability: 1.1,
  },

  // ADDITIVE penalties, each <= 0. Additive and negative by construction, so a
  // penalty can never amplify the lexical term the way a large bonus could.
  penalty: {
    // Returning the same fact twice spends the context budget twice. One half of
    // a typical lexical gap is enough to order the two without hiding either.
    near_duplicate: -0.05,
    // The band already marks the record stale; the flat drop is what lets a
    // lexically STRONGER stale record still lose to a merely equal fresh one.
    stale: -0.1,
    // A stale hit in an ordinary current-state query must not occupy early
    // context when a fresh alternative exists. This is deliberately separate
    // from `stale`: historical-intent queries leave this extra penalty neutral,
    // and a strong stale lexical match can still survive the drop line.
    stale_current_query: -0.2,
    // A broad query should prefer the unqualified record over a title that
    // explicitly narrows it with a prepositional or exclusivity qualifier.
    narrow_title: -0.08,
  },

  // The safety invariant (TASK §5: one bonus must not destroy lexical relevance).
  // min is exactly 1.0 so "not applicable" is representable. The 1.10 ceiling
  // preserves the lexical-dominance proof after adding title specificity.
  bonusBand: { min: 1.0, max: 1.1 },

  // Drop lines for the retrieval phase; ranking itself drops nothing.
  threshold: {
    // Mapped lexical signal below which a match is incidental: the bm25 map
    // reaches 0.05 at bm25 = -0.31, i.e. essentially a one-character accident.
    minLexical: 0.05,
    // One tenth of the scale: no lexical signal survived AND no bonus survived,
    // so the record is noise that would only spend budget.
    minFinal: 0.1,
  },

  // Relevance cut points on the final score. A lexical hit around 0.4 that
  // collects the median bonus product lands near 0.6; an unhelped hit lands near
  // 0.2. So 0.6 is "strong and supported", 0.3 is "worth reading".
  relevance: { high: 0.6, medium: 0.3 },

  // Freshness band cut points, shared by ranking.ts and freshness.ts.
  // recent = still holds most of its freshness weight.
  // stale  = exactly TWO half-lives of a normal record (0.5^2 = 0.25): the point
  //          at which ordinary knowledge is half-expired, and older than that is
  //          not worth surfacing without a reason.
  freshness: { recent: 0.6, stale: 0.25 },

  // TASK §8 defaults. Not dogmatic: `clampBudget` and `contextBudgetFromEnv`
  // override them, within the guards above.
  budget: { limit: 5, maxChars: 4000, maxTokens: null },

  stabilityShape: {
    // Anchors: how much a class is worth when perfectly fresh.
    anchor: {
      // Architectural invariants outrank ordinary knowledge outright (TASK §3).
      durable: 1.0,
      // Ordinary project knowledge is the reference class.
      normal: 0.7,
      // Volatile knowledge is worth least even when brand new: it is a version,
      // a config or a workaround, which is exactly what stops being true.
      volatile: 0.4,
    },
    // Decay: how much of the anchor a FULLY decayed record loses. Ordered
    // volatile >> normal >> durable, which is TASK §3's requirement that
    // freshness weigh MORE on volatile knowledge and MUCH less on durable.
    decay: {
      // Strong decay: a fully decayed volatile record earns no bonus at all.
      volatile: 1.0,
      // Moderate: a fully decayed normal record keeps 0.2 of its anchor, the
      // midpoint between the two extremes.
      normal: 0.5,
      // Weak: an architectural invariant keeps 85% of its bonus however old it
      // is ("для durable знаний возраст должен иметь значительно меньший
      // штраф"). Nothing is ever deleted by age alone - TASK §3 forbids it - so
      // this only shapes ordering.
      durable: 0.15,
    },
  },

  // A caller may ask for a bigger budget than the default, but not without
  // bound: 25x the default is a legitimate deep dive, and a million characters
  // is a typo. Expressed as a factor so it tracks any change to the default.
  budgetCeiling: { maxCharsFactor: 25 },
});

function deepFreeze<T extends object>(value: T): T {
  for (const inner of Object.values(value as Record<string, unknown>)) {
    if (typeof inner === "object" && inner !== null && !Object.isFrozen(inner)) deepFreeze(inner);
  }
  return Object.freeze(value);
}

/** TASK.md §8 default budget. Identical to SCORING_POLICY.budget by construction. */
export const DEFAULT_CONTEXT_BUDGET: ContextBudget = SCORING_POLICY.budget;

/**
 * Is `value` inside the declared bonus band? The predicate `bonusFactor` uses,
 * exported so a policy PROPOSAL can be validated before it is adopted rather
 * than being caught at read time in production.
 */
export function isBonusInBand(policy: ScoringPolicy, value: number): boolean {
  const { min, max } = policy.bonusBand;
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

/**
 * Read one bonus. Throws rather than returning an out-of-band number, so a
 * policy that escaped review cannot silently rewrite the ranking: the invariant
 * is enforced AT ACCESS TIME, not only by a test.
 */
export function bonusFactor(policy: ScoringPolicy = SCORING_POLICY, name: string): number {
  const value = policy.bonus[name];
  if (value === undefined) {
    fail("POLICY_BONUS_UNKNOWN", `unknown bonus factor ${JSON.stringify(name)}`, {
      name,
      known: Object.keys(policy.bonus),
    });
  }
  if (!isBonusInBand(policy, value)) {
    fail(
      "POLICY_BONUS_OUT_OF_BAND",
      `bonus ${JSON.stringify(name)}=${value} is outside the declared band [${policy.bonusBand.min}, ${policy.bonusBand.max}]; a single bonus must never be able to outweigh lexical relevance`,
      { name, value, band: policy.bonusBand },
    );
  }
  return value;
}

/** Read one penalty. A positive "penalty" would amplify the lexical term. */
export function penaltyValue(policy: ScoringPolicy = SCORING_POLICY, name: string): number {
  const value = policy.penalty[name];
  if (value === undefined) {
    fail("POLICY_PENALTY_UNKNOWN", `unknown penalty ${JSON.stringify(name)}`, {
      name,
      known: Object.keys(policy.penalty),
    });
  }
  if (!Number.isFinite(value) || value > 0) {
    fail("POLICY_PENALTY_NOT_NEGATIVE", `penalty ${JSON.stringify(name)}=${value} must be <= 0`, { name, value });
  }
  return value;
}

/**
 * The stability/freshness multiplier for one record.
 *
 *   multiplier = band.min + (bonus.stability - band.min) * clamp(anchor - decay*(1-freshness), 0, 1)
 *
 * The span is DERIVED from the two policy numbers rather than retyped, so the
 * interpolation cannot drift out of the band. At freshness 1 a durable record
 * earns exactly `bonus.stability`; at freshness 0 a volatile record earns
 * exactly `band.min`, i.e. no bonus at all.
 */
export function stabilityMultiplier(
  policy: ScoringPolicy,
  stability: StabilityClass,
  freshness: number,
): number {
  const { anchor, decay } = policy.stabilityShape;
  const base = anchor[stability] ?? anchor.normal;
  const loss = decay[stability] ?? decay.normal;
  const f = Number.isFinite(freshness) ? Math.min(1, Math.max(0, freshness)) : 0.5;
  const shape = Math.min(1, Math.max(0, base - loss * (1 - f)));
  const span = bonusFactor(policy, "stability") - policy.bonusBand.min;
  return policy.bonusBand.min + span * shape;
}

function clampInt(value: unknown, min: number, max: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/**
 * Size of the phase-A candidate pool (TASK.md §4: 20-50 records, never all
 * rows). Clamped into [pool.min, pool.max] with the policy default; junk falls
 * back to the default rather than failing the search.
 *
 * This lives beside the numbers it clamps so `pool` cannot become a number only
 * the retrieval phase remembers.
 */
export function candidatePoolSize(requested?: number, policy: ScoringPolicy = SCORING_POLICY): number {
  return clampInt(requested, policy.pool.min, policy.pool.max) ?? policy.pool.default;
}

/**
 * Clamp a requested budget into a range that can actually produce a result:
 *  - limit     [1, min(pool.max, v1 SEARCH_LIMIT_MAX)] - never above the pool
 *              that produced the candidates, and never above the v1 ceiling.
 *  - maxChars  [MIN_CONTEXT_CHARS_PER_RECORD, default * budgetCeiling] - never
 *              so small that one record cannot fit, never unbounded.
 *  - maxTokens null, or a positive integer. Junk is IGNORED rather than
 *              refused: TASK.md §8 says to fall back to the char budget when
 *              tokenization is unavailable, so a bad max_tokens must not fail a
 *              search.
 */
export function clampBudget(policy: ScoringPolicy = SCORING_POLICY, requested: Partial<ContextBudget> = {}): ContextBudget {
  const limitMax = Math.min(policy.pool.max, SEARCH_LIMIT_MAX);
  const limit = clampInt(requested.limit, 1, limitMax) ?? policy.budget.limit;
  const maxChars = clampInt(
    requested.maxChars,
    MIN_CONTEXT_CHARS_PER_RECORD,
    policy.budget.maxChars * policy.budgetCeiling.maxCharsFactor,
  ) ?? policy.budget.maxChars;
  const maxTokens =
    typeof requested.maxTokens === "number" &&
    Number.isFinite(requested.maxTokens) &&
    requested.maxTokens >= 1
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(requested.maxTokens))
      : null;
  return { limit, maxChars, maxTokens };
}

function readEnvNumber(env: EnvBag, name: string): number | undefined {
  const raw = env[name];
  if (typeof raw !== "string") return undefined;
  const text = raw.trim();
  if (text === "") return undefined;
  const value = Number(text);
  return Number.isFinite(value) ? value : undefined;
}

/**
 * Budget from the environment, clamped exactly like a caller's request.
 * BLACKBIRD_LIMIT / BLACKBIRD_MAX_CHARS / BLACKBIRD_MAX_TOKENS.
 * An absent, empty or unparseable value means "use the policy default" - a
 * broken environment must not fail a search.
 */
export function contextBudgetFromEnv(env: EnvBag = {}, policy: ScoringPolicy = SCORING_POLICY): ContextBudget {
  const requested: Partial<ContextBudget> = {};
  const limit = readEnvNumber(env, BLACKBIRD_LIMIT_ENV);
  if (limit !== undefined) requested.limit = limit;
  const maxChars = readEnvNumber(env, BLACKBIRD_MAX_CHARS_ENV);
  if (maxChars !== undefined) requested.maxChars = maxChars;
  const maxTokens = readEnvNumber(env, BLACKBIRD_MAX_TOKENS_ENV);
  if (maxTokens !== undefined) requested.maxTokens = maxTokens;
  return clampBudget(policy, requested);
}
