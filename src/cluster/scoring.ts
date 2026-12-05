/**
 * §1 CONFIGURABLE SCORING FORMULA (TASK.md §1; SPEC-3.0-CLUSTER.md §4 order 1).
 *
 * WHAT §1 ASKS FOR, VERBATIM IN EFFECT
 * ------------------------------------
 * Nine factors: relevance scoring, task-fit scoring, project/scope matching,
 * freshness, confidence, importance, evidence strength, duplicate penalty,
 * contradiction penalty, token cost - and a scoring formula that is
 * CONFIGURABLE, so weights can be changed WITHOUT REWRITING THE CORE
 * (SPEC §5 rule 6).
 *
 * HOW THAT REQUIREMENT IS HONOURED, MECHANICALLY
 * ----------------------------------------------
 * There is exactly one place a weight is written down: `SCORING_WEIGHTS`, a
 * deep-frozen object. `scoreCandidate` READS it at call time through `weightsOf()`,
 * which merges an optional override and returns a frozen snapshot. There is no
 * baked-in constant anywhere in the arithmetic: a test overrides one weight and
 * watches the score move, which is the only honest proof that the weight is
 * configuration rather than decoration.
 *
 * WHY THE FORMULA IS ADDITIVE AND CLAMPED, NOT MULTIPLICATIVE
 * -----------------------------------------------------------
 * `core/ranking.ts` uses multiplicative bonuses on purpose: it scores ONE lexical
 * signal and wants bonuses to reinforce it without ever manufacturing it. §1 asks
 * for something different - NINETΘ independent factors that must each be visible
 * and each be tunable. Under a product, four factors at 0.5 score 0.0625 and a
 * change to any one of them is invisible; under a sum, the same four score 2.0 and
 * every weight has a linear, separately measurable effect. So:
 *
 *   raw   = (Σ w_i · x_i  /  Σ w_i)  −  Σ penalty_j · d_j  −  w_cost · costFactor
 *   score = clamp(raw, 0, 1)
 *
 * The positive term is NORMALISED by the sum of the positive weights. That is what
 * keeps `score` on a 0..1 scale no matter how the weights are retuned: doubling
 * every weight cannot change a single ranking, so a weight change always expresses
 * a change in RELATIVE importance, which is the only thing a weight is for.
 * Penalties and the token-cost term are NOT normalised - they are absolute, because
 * "this record is a duplicate" must be able to subtract a fixed amount regardless
 * of how the positives were scaled.
 *
 * CONFIDENCE IS DERIVED, NOT STORED (SPEC §3)
 * -------------------------------------------
 * §1 lists `confidence` as an input. §3 of the design contract says retrieval
 * confidence is derived at query time in `ranking.ts` and is NEVER stored, and that
 * `record_meta.declared_confidence` is a DIFFERENT number that must never be read as
 * retrieval confidence. So this module consumes `confidence` as a caller-supplied
 * derived value and does not import, infer or recompute it; it also cannot be fed
 * `declared_confidence` by accident because it is not a field of `ScoreInput`. The
 * two vocabularies are kept apart by TYPE, which is what §3 asks for.
 *
 * Pure: no database, no clock, no randomness, no module-level mutable state. Reads
 * `core/ranking.ts`'s `relevanceOf` so the cluster layer cannot invent a second
 * definition of "relevant" - SPEC §5 rule 1 is a one-way dependency (cluster may
 * read core; core must never import cluster).
 */

import { relevanceOf } from "../core/ranking.ts";
import type { RankFactor } from "../core/ranking.ts";
import type { ScoringPolicy } from "../core/policy.ts";
import { SCORING_POLICY } from "../core/policy.ts";

/** Bumped whenever any number in SCORING_WEIGHTS changes, so a re-rank is attributable. */
export const SCORING_VERSION = 1;

/** The nine §1 factor names, closed, so a test can enumerate what must be covered. */
export const SCORING_FACTORS = [
  "relevance",
  "taskFit",
  "scopeMatch",
  "freshness",
  "confidence",
  "importance",
  "evidenceStrength",
  "duplicatePenalty",
  "contradictionPenalty",
  "tokenCost",
] as const;
export type ScoringFactor = (typeof SCORING_FACTORS)[number];

/** The seven factors that can RAISE a score, in report order. */
export const POSITIVE_FACTORS = [
  "relevance",
  "taskFit",
  "scopeMatch",
  "freshness",
  "confidence",
  "importance",
  "evidenceStrength",
] as const;
export type PositiveFactor = (typeof POSITIVE_FACTORS)[number];

/** The factors that can only LOWER a score, in report order. */
export const NEGATIVE_FACTORS = ["duplicatePenalty", "contradictionPenalty", "tokenCost"] as const;
export type NegativeFactor = (typeof NEGATIVE_FACTORS)[number];

export interface ScoringWeightsShape {
  positive: Readonly<Record<PositiveFactor, number>>;
  negative: Readonly<Record<NegativeFactor, number>>;
}

function deepFreeze<T extends object>(value: T): T {
  for (const inner of Object.values(value as Record<string, unknown>)) {
    if (typeof inner === "object" && inner !== null && !Object.isFrozen(inner)) deepFreeze(inner);
  }
  return Object.freeze(value);
}

/**
 * THE weights. One deep-frozen object, the only place a weight is written
 * (SPEC §5 rule 6). Every number carries the reason it is that number, because
 * TASK.md §1 says "конкретные веса НЕ выдумывать вслепую".
 *
 * The seven positive weights sum to 2.0 and are then normalised, so their ABSOLUTE
 * magnitudes are meaningless on their own - only their RATIOS are. What the ratios
 * encode is the ordering the contract implies, stated explicitly:
 *
 *   relevance 1.0  >  taskFit 0.6   The §1 pipeline puts ranking before everything,
 *                                  and a record nobody asked for is worth nothing
 *                                  however well it fits some other task.
 *   taskFit 0.6                     §1's own pipeline step; a memory that answers a
 *                                  different question is cost without benefit.
 *   scopeMatch 0.5                  Project/global matching. Below task-fit because
 *                                  being in the right PROJECT is context, not
 *                                  subject matter - the same judgement
 *                                  SCORING_POLICY makes when it puts
 *                                  `current_project` (1.08) below `title_match` (1.1).
 *   evidenceStrength 0.45           §5 provenance. Strong, but it qualifies how well
 *                                  we know a claim, not whether it is the claim
 *                                  wanted.
 *   confidence 0.4                  DERIVED (§3), so it is a soft signal and must
 *                                  never outweigh a measured one.
 *   importance 0.35                 §4 author-declared importance. Genuinely useful,
 *                                  but it is a PRIOR the writer asserted, so it
 *                                  ranks below anything derived from the query.
 *   freshness 0.3                   §4 freshness. Present and weighted, but the
 *                                  smallest positive on purpose: TASK.md §4 forbids
 *                                  deleting old information, so age must never be
 *                                  strong enough to bury a correct durable fact.
 *
 * The three negative weights are ABSOLUTE, in score points, so they are directly
 * readable:
 *
 *   duplicatePenalty 0.15           One duplicate of a fact already in context buys
 *                                  ~nothing while costing full price, so it must
 *                                  lose to the original. 0.15 not 1.0: a duplicate
 *                                  is still true, and §7's canonicalisation - not
 *                                  this score - decides which copy survives.
 *   contradictionPenalty 0.35       Stronger than the duplicate penalty on purpose:
 *                                  a contradicted fact is actively misleading, which
 *                                  is worse than a redundant one. Still bounded well
 *                                  below 1.0 so the CONTEXT stays orderable and §6's
 *                                  resolver - not a score - decides what is retired.
 *   tokenCost 0.2                   Applied to `costFactor`, not to raw tokens, so
 *                                  the penalty is scale-free: a 10 000-token record
 *                                  and a 10-token record cannot differ by 2000
 *                                  points. See `tokenCostFactor`.
 */
export const SCORING_WEIGHTS: ScoringWeightsShape = deepFreeze({
  positive: {
    relevance: 1.0,
    taskFit: 0.6,
    scopeMatch: 0.5,
    freshness: 0.3,
    confidence: 0.4,
    importance: 0.35,
    evidenceStrength: 0.45,
  },
  negative: {
    duplicatePenalty: 0.15,
    contradictionPenalty: 0.35,
    tokenCost: 0.2,
  },
});

/** Tokens at which the cost factor saturates to 1.0 (see `tokenCostFactor`). */
export const TOKEN_COST_REFERENCE_TOKENS = 4000;

/**
 * Environment overrides for the weights, in the `BLACKBIRD_*` style already
 * established by `core/policy.ts`. One variable per weight, named after the factor,
 * so a weight can be retuned in a deployment without a rebuild.
 */
export const SCORING_WEIGHT_ENV = {
  relevance: "BLACKBIRD_W_RELEVANCE",
  taskFit: "BLACKBIRD_W_TASK_FIT",
  scopeMatch: "BLACKBIRD_W_SCOPE_MATCH",
  freshness: "BLACKBIRD_W_FRESHNESS",
  confidence: "BLACKBIRD_W_CONFIDENCE",
  importance: "BLACKBIRD_W_IMPORTANCE",
  evidenceStrength: "BLACKBIRD_W_EVIDENCE_STRENGTH",
  duplicatePenalty: "BLACKBIRD_W_DUPLICATE_PENALTY",
  contradictionPenalty: "BLACKBIRD_W_CONTRADICTION_PENALTY",
  tokenCost: "BLACKBIRD_W_TOKEN_COST",
  tokenCostReference: "BLACKBIRD_W_TOKEN_COST_REF",
} as const;

/** Environment bag shape, injectable so tests never read `process.env`. */
export type EnvBag = Record<string, string | undefined>;

/**
 * Read one finite number out of an env bag. Absent, blank, non-numeric and
 * Infinity all mean "no override" - a broken environment must never be able to
 * poison the ranking, and must never throw inside a scoring call.
 */
function readEnvNumber(env: EnvBag, name: string): number | undefined {
  const raw = env[name];
  if (typeof raw !== "string") return undefined;
  const text = raw.trim();
  if (text === "") return undefined;
  const value = Number(text);
  return Number.isFinite(value) ? value : undefined;
}

export interface WeightOverride {
  positive?: Partial<Record<PositiveFactor, number>>;
  negative?: Partial<Record<NegativeFactor, number>>;
}

/** Keep a weight only when it is a finite number; anything else falls back. */
function finiteOr(base: number, candidate: unknown): number {
  return typeof candidate === "number" && Number.isFinite(candidate) ? candidate : base;
}

/**
 * Resolve the effective weights for one call.
 *
 * Reads `SCORING_WEIGHTS` at CALL TIME, every call. That is the whole point of the
 * module: it is the seam through which "weights are configuration, not constants"
 * becomes an observable fact rather than a comment. The result is a frozen
 * snapshot, so a caller cannot mutate the global by holding on to it.
 */
export function weightsOf(override?: WeightOverride | null): ScoringWeightsShape {
  if (override === undefined || override === null) return SCORING_WEIGHTS;
  const posIn = override.positive ?? {};
  const negIn = override.negative ?? {};
  const positive = {} as Record<PositiveFactor, number>;
  for (const key of POSITIVE_FACTORS) {
    positive[key] = finiteOr(SCORING_WEIGHTS.positive[key], posIn[key]);
  }
  const negative = {} as Record<NegativeFactor, number>;
  for (const key of NEGATIVE_FACTORS) {
    negative[key] = finiteOr(SCORING_WEIGHTS.negative[key], negIn[key]);
  }
  return deepFreeze({ positive, negative } as ScoringWeightsShape);
}

/**
 * The weight table as an environment override object, ready to hand to
 * `weightsOf`. A broken value is simply absent from the result, which `weightsOf`
 * reads as "use the default" - the same "junk falls back" rule as
 * `core/policy.ts contextBudgetFromEnv`.
 */
export function weightOverrideFromEnv(env: EnvBag = {}): WeightOverride {
  const positive: Partial<Record<PositiveFactor, number>> = {};
  const negative: Partial<Record<NegativeFactor, number>> = {};
  for (const key of POSITIVE_FACTORS) {
    const value = readEnvNumber(env, SCORING_WEIGHT_ENV[key]);
    if (value !== undefined) positive[key] = value;
  }
  for (const key of NEGATIVE_FACTORS) {
    const value = readEnvNumber(env, SCORING_WEIGHT_ENV[key]);
    if (value !== undefined) negative[key] = value;
  }
  return { positive, negative };
}

/**
 * The nine inputs, all already normalised to [0,1] by whoever produced them.
 *
 * Every field is OPTIONAL. §23 requires graceful degradation and a missing field
 * must not be a crash; `scoreCandidate` substitutes the documented neutral value
 * (0 for a factor, i.e. "this factor said nothing") rather than inventing a score.
 *
 * `confidence` is the DERIVED retrieval confidence (SPEC §3). It is intentionally
 * not named `declared_confidence`, so the v3 author-declared number cannot be
 * passed here by accident; keeping them apart by type is exactly what §3 demands.
 */
export interface ScoreInput {
  relevance?: number | undefined;
  taskFit?: number | undefined;
  scopeMatch?: number | undefined;
  freshness?: number | undefined;
  confidence?: number | undefined;
  importance?: number | undefined;
  evidenceStrength?: number | undefined;
  /** 0 = unique, 1 = a pure duplicate of something already chosen. */
  duplicatePenalty?: number | undefined;
  /** 0 = uncontradicted, 1 = fully contradicted. */
  contradictionPenalty?: number | undefined;
  /** ESTIMATED tokens (see `cluster/tokenizer.ts`), NOT a tokenizer count. */
  tokenCost?: number | undefined;
}

export interface ScoreOptions {
  /** Per-call weight override; merged over `SCORING_WEIGHTS`. */
  weights?: WeightOverride | null;
  /** Where `tokenCost` saturates. Defaults to `TOKEN_COST_REFERENCE_TOKENS`. */
  tokenCostReferenceTokens?: number | undefined;
  /**
   * Optional policy, only so `relevanceOf` in the breakdown uses the SAME cut
   * points the core uses. `SCORING_POLICY` by default.
   */
  policy?: ScoringPolicy | undefined;
}

/**
 * One factor as it was applied: the value AFTER clamping to [0,1], the weight it
 * was multiplied by, and the resulting signed contribution in score points.
 *
 * `contribution` is signed for the negative factors, which is what makes the sum
 * identity in `ScoreBreakdown` hold exactly rather than approximately.
 */
export interface ScoreComponent {
  factor: ScoringFactor;
  /** The value actually used, after clamping. */
  value: number;
  /** The weight actually used. */
  weight: number;
  /**
   * The signed effect on the final score, in score units. For a positive factor
   * this is `value * weight / Σ positive weights` (already normalised, so the ten
   * contributions sum exactly to `raw`); for a negative factor it is
   * `-factor * weight`, un-normalised, because a penalty is an absolute amount.
   */
  contribution: number;
  /** One short human sentence; says `not applied: ...` when the factor was absent. */
  detail: string;
}

export interface ScoreBreakdown {
  /** Final score, clamped to [0,1]. */
  score: number;
  /**
   * Before the clamp. EXACTLY the sum of every `component[].contribution`:
   * the positive contributions are already normalised, so this identity holds
   * rather than approximately holding. `raw === base + penaltyTotal`.
   */
  raw: number;
  /** True when the clamp actually moved the value - i.e. the raw was out of range. */
  clamped: boolean;
  /** Normalised positive term, before penalties. In [0,1] when weights are sane. */
  base: number;
  /** Sum of the negative contributions, always <= 0. */
  penaltyTotal: number;
  /** Every one of the nine factors, positives then negatives, in a fixed order. */
  components: ScoreComponent[];
  /** Total positive weight after merging; the normaliser of `base`. */
  positiveWeightTotal: number;
  /** The scale-free cost factor that `tokenCost` was reduced to. */
  costFactor: number;
  /** `core/ranking.ts`'s own band, so the cluster layer has one definition of it. */
  relevance: "high" | "medium" | "low";
  /** The weight table actually used - a snapshot, not the global reference. */
  weights: ScoringWeightsShape;
  /** Bumped on any weight change; see `SCORING_VERSION`. */
  version: number;
}

function clamp01(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/** The seven positive inputs in the same order as `POSITIVE_FACTORS`. */
const POSITIVE_INPUT_KEYS: readonly PositiveFactor[] = POSITIVE_FACTORS;

/**
 * Scale-free token cost in [0,1]: `tokens / reference`, saturating at 1.
 *
 * Deliberately a RATIO. A raw token count would make the penalty scale with the
 * size of whatever the caller happened to be working on, and `maxTokens` is
 * `null` by default in `core/policy.ts` because this project has no tokenizer -
 * so there is no honest absolute token price to charge. Normalising by a fixed
 * reference keeps the term meaningful without pretending to know a real price.
 */
export function tokenCostFactor(tokenCost: unknown, referenceTokens: number = TOKEN_COST_REFERENCE_TOKENS): number {
  const tokens = typeof tokenCost === "number" && Number.isFinite(tokenCost) ? Math.max(0, tokenCost) : 0;
  const ref = typeof referenceTokens === "number" && Number.isFinite(referenceTokens) && referenceTokens > 0
    ? referenceTokens
    : TOKEN_COST_REFERENCE_TOKENS;
  return Math.min(1, tokens / ref);
}

/**
 * Score one candidate, explaining every factor.
 *
 * NEVER throws and NEVER returns a non-finite number. Degenerate inputs - an
 * empty object, all-zero factors, NaN, Infinity, a negative token cost, a zero or
 * negative `tokenCostReferenceTokens`, a null override - all take the documented
 * neutral path and produce a finite score in [0,1]. That is §23 and SPEC §5 rule 4
 * as a property of the code, not as a comment.
 */
export function scoreCandidate(input?: ScoreInput | null, options: ScoreOptions = {}): ScoreBreakdown {
  const src: ScoreInput = typeof input === "object" && input !== null ? input : {};
  const weights = weightsOf(options.weights);
  const policy = options.policy ?? SCORING_POLICY;
  const reference = options.tokenCostReferenceTokens ?? TOKEN_COST_REFERENCE_TOKENS;

  const components: ScoreComponent[] = [];

  // Positives first, in POSITIVE_FACTORS order, so the report order is data.
  // The weight total is computed FIRST because each contribution is reported in
  // NORMALISED score units (`value * weight / Σw`), which is what makes the sum
  // identity exact: the seven positive contributions then add up to `base`, the
  // three negative ones to `penaltyTotal`, and all ten to `raw`. Reporting the
  // UNnormalised `value * weight` would be readable but would not sum to the score.
  let positiveWeightTotal = 0;
  for (const key of POSITIVE_INPUT_KEYS) {
    positiveWeightTotal += weights.positive[key];
  }
  const normalise = positiveWeightTotal > 0 ? positiveWeightTotal : 0;

  let weightedSum = 0;
  for (const key of POSITIVE_INPUT_KEYS) {
    const raw = (src as Record<string, unknown>)[key];
    const absent = raw === undefined || raw === null;
    const value = clamp01(raw);
    const weight = weights.positive[key];
    // With every positive weight at 0 there is no scale to normalise against; the
    // contribution is then 0, and `base` is 0 too, so the identity still holds.
    const contribution = normalise > 0 ? (value * weight) / normalise : 0;
    weightedSum += contribution;
    components.push({
      factor: key,
      value,
      weight,
      contribution,
      detail: absent
        ? `not applied: ${key} was not supplied, treated as 0`
        : typeof raw === "number" && Number.isFinite(raw) && (raw < 0 || raw > 1)
          ? `clamped ${raw} into [0,1] -> ${value}`
          : `${key} ${value}`,
    });
  }

  // A zero weight total would divide by zero. Every positive weight is 0 only if
  // a caller explicitly asked for that; the honest answer is a base of 0 (no
  // factor earned anything) rather than NaN.
  const base = weightedSum;

  // Negatives: penalty terms are taken as given, the token cost is reduced to a
  // scale-free factor first. All three SUBTRACT, by construction - a negative
  // weight can only be introduced by an explicit override, and the clamp in
  // `clamp01` above keeps a fat-fingered `duplicatePenalty: 5` from turning a
  // penalty into a reward.
  let penaltyTotal = 0;
  let costFactor = 0;
  for (const key of NEGATIVE_FACTORS) {
    const raw = (src as Record<string, unknown>)[key];
    const absent = raw === undefined || raw === null;
    const factor = key === "tokenCost" ? tokenCostFactor(raw, reference) : clamp01(raw);
    if (key === "tokenCost") costFactor = factor;
    const weight = weights.negative[key];
    const contribution = -factor * weight;
    penaltyTotal += contribution;
    components.push({
      factor: key,
      value: factor,
      weight,
      contribution,
      detail:
        key === "tokenCost"
          ? absent
            ? "not applied: no token cost supplied, charged 0"
            : `estimated ${Math.max(0, typeof raw === "number" && Number.isFinite(raw) ? raw : 0)} tokens / reference ${reference} -> ${costFactor}`
          : absent
            ? `not applied: ${key} was not supplied, charged 0`
            : typeof raw === "number" && Number.isFinite(raw) && (raw < 0 || raw > 1)
              ? `clamped ${raw} into [0,1] -> ${factor}`
              : `${key} ${factor}`,
    });
  }

  const raw = base + penaltyTotal;
  const score = Math.min(1, Math.max(0, raw));
  const clamped = score !== raw;

  return {
    score,
    raw,
    clamped,
    base,
    penaltyTotal,
    components,
    positiveWeightTotal,
    costFactor,
    relevance: relevanceOf(score, policy),
    weights,
    version: SCORING_VERSION,
  };
}

/**
 * Sum of every component contribution. Exported so the sum identity can be
 * asserted against an INDEPENDENT re-addition of the same components, rather than
 * against a field the producer also wrote.
 */
export function sumContributions(breakdown: ScoreBreakdown): number {
  let total = 0;
  for (const component of breakdown.components) total += component.contribution;
  return total;
}

/** The positive and negative weights as `core/ranking.ts`'s `RankFactor[]` shape. */
export function toRankFactors(breakdown: ScoreBreakdown): RankFactor[] {
  return breakdown.components.map((component) => ({
    name: component.factor,
    value: component.contribution,
    detail: component.detail,
  }));
}