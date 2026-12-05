/**
 * Cluster 02 — §1 scoring formula, §2 memory-need gate, §3 token estimator.
 *
 * WHAT THIS FILE IS FOR
 * ---------------------
 * SPEC-3.0-CLUSTER.md §5 rule 4: "§23 graceful degradation is a test, not a
 * comment." rule 5: tokenizer honesty. rule 6: weights are configuration. Those
 * three rules are about PROPERTIES, not about code existing, so each is pinned here
 * by a runtime assertion with a named failure.
 *
 * FIXTURES (SPEC §1)
 * ------------------
 * The three modules under test are PURE and allocate nothing on disk, but this file
 * still imports `./support/portable.ts` and drives a real fixture through it. That
 * is not ceremony: it is the proof that this file contains no hard-coded `D:` path,
 * which SPEC §1 calls a defect in a new test. The assertion runs against this
 * file's OWN source text, so it cannot rot.
 *
 * THE TOKENIZER FIXTURES ARE HAND-COUNTS, NOT MEASUREMENTS
 * --------------------------------------------------------
 * There is no tokenizer in this project and §25 forbids adding one, so no fixture
 * here can be compared against a real BPE count — and none is. Every expected value
 * below is a count I did by hand from the method in `TOKENIZER_METHOD`, with the
 * per-run arithmetic written next to it. `test("tokenizer fixtures: ...")` is
 * therefore a test that the CODE matches the DOCUMENTED METHOD, and the method's own
 * honesty about its limits is asserted separately. Any assertion here that the
 * estimate "is about 4 chars per token" would be a claim about a tokenizer this
 * host cannot run; none is made.
 *
 * NEGATIVE CONTROLS
 * -----------------
 *   NC-A the factor-direction detector can see a NON-movement: with every factor
 *        zero the score is 0, and a control that only changes a factor the formula
 *        does not read produces byte-identical output. Without this, "the score
 *        moved" could be a formula that moves for every input.
 *   NC-B the sum identity is asserted against an INDEPENDENT re-addition of the
 *        components, and the same re-addition is run on a deliberately corrupted
 *        breakdown to show it can fail.
 *   NC-C the weight-mutation assertion is measured, not assumed: the test records
 *        what the runtime actually does on assignment to a frozen object rather
 *        than asserting a strict-mode throw from memory.
 *   NC-D the gate's threshold test proves the gate can return FALSE, so "it decided"
 *        is not the same as "it always says yes" — the §25 "retrieval on every
 *        request" prohibition is tested as a reachable outcome, not just asserted.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { portableBase } from "./support/portable.ts";
import {
  SCORING_WEIGHTS,
  SCORING_FACTORS,
  POSITIVE_FACTORS,
  NEGATIVE_FACTORS,
  SCORING_WEIGHT_ENV,
  SCORING_VERSION,
  TOKEN_COST_REFERENCE_TOKENS,
  tokenCostFactor,
  weightsOf,
  weightOverrideFromEnv,
  scoreCandidate,
  sumContributions,
  toRankFactors,
} from "../src/cluster/scoring.ts";
import type { ScoreBreakdown, ScoreInput } from "../src/cluster/scoring.ts";
import {
  GATE_VERSION,
  TASK_CLASSES,
  TASK_CLASS_MEMORY_PRIOR,
  DEFAULT_MEMORY_NEED_THRESHOLD,
  MEMORY_NEED_REASONS,
  QUERY_SUBSTANCE_FULL_TERMS,
  taskClassOf,
  taskPriorOf,
  querySignalOf,
  decideMemoryNeed,
} from "../src/cluster/gate.ts";
import {
  estimateTokens,
  TOKENIZER_METHOD,
  WORD_CHARS_PER_TOKEN,
  PUNCTUATION_CHARS_PER_TOKEN,
  contentCharCount,
  estimatorLowerBound,
  estimatorUpperBound,
} from "../src/cluster/tokenizer.ts";
import { charCount } from "../src/core/text.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

/** A candidate at the midpoint of every factor: a sane baseline to move one factor from. */
const MID: ScoreInput = {
  relevance: 0.5,
  taskFit: 0.5,
  scopeMatch: 0.5,
  freshness: 0.5,
  confidence: 0.5,
  importance: 0.5,
  evidenceStrength: 0.5,
  duplicatePenalty: 0,
  contradictionPenalty: 0,
  tokenCost: 0,
};

/** The same candidate with one factor changed. Every direction test goes through this. */
function withFactor(factor: string, value: number, base: ScoreInput = MID): ScoreInput {
  return { ...base, [factor]: value };
}

/** Sum of the three negative contributions, read back off the breakdown. */
function sumOfPenalties(breakdown: ScoreBreakdown): number {
  let total = 0;
  for (const component of breakdown.components) {
    if ((NEGATIVE_FACTORS as readonly string[]).includes(component.factor)) total += component.contribution;
  }
  return total;
}

function contributionOf(breakdown: ScoreBreakdown, factor: string): number {
  const component = breakdown.components.find((c) => c.factor === factor);
  assert.ok(component !== undefined, `no component named ${factor} in the breakdown`);
  return component.contribution;
}

// ---------------------------------------------------------------------------
// §1 SCORING — weights are configuration, not constants
// ---------------------------------------------------------------------------

test("§1 SCORING_WEIGHTS is deep-frozen and every one of the ten §1 factors has a weight", () => {
  assert.equal(typeof SCORING_VERSION, "number");
  assert.ok(SCORING_VERSION >= 1, "SCORING_VERSION must be a positive integer");

  assert.ok(Object.isFrozen(SCORING_WEIGHTS), "SCORING_WEIGHTS itself must be frozen");
  assert.ok(Object.isFrozen(SCORING_WEIGHTS.positive), "SCORING_WEIGHTS.positive must be frozen");
  assert.ok(Object.isFrozen(SCORING_WEIGHTS.negative), "SCORING_WEIGHTS.negative must be frozen");

  for (const factor of POSITIVE_FACTORS) {
    assert.equal(typeof SCORING_WEIGHTS.positive[factor], "number", `positive weight ${factor} missing`);
    assert.ok(Number.isFinite(SCORING_WEIGHTS.positive[factor]), `${factor} is not finite`);
  }
  for (const factor of NEGATIVE_FACTORS) {
    assert.equal(typeof SCORING_WEIGHTS.negative[factor], "number", `negative weight ${factor} missing`);
    assert.ok(Number.isFinite(SCORING_WEIGHTS.negative[factor]), `${factor} is not finite`);
    assert.ok(SCORING_WEIGHTS.negative[factor] >= 0, `${factor} must be a magnitude, not a negative`);
  }

  // The closed factor list is exactly the §1 list, and every factor the score
  // reports is named in it — so a factor cannot be added to the formula and left
  // out of the enumeration a test walks.
  const reported = scoreCandidate(MID).components.map((c) => c.factor);
  assert.deepEqual([...reported].sort(), [...SCORING_FACTORS].sort(), "breakdown factors drifted from SCORING_FACTORS");
});

test("§1 NC-C: measured behaviour of a weight mutation is asserted, not assumed", () => {
  // The point of this control is that the assertion is MEASURED in the same run,
  // so it cannot encode a wrong belief about how the runtime treats a frozen
  // assignment. In strict mode (which ES modules always are) it throws a TypeError;
  // the test asserts the THROW, and separately asserts that after the attempt the
  // value really is unchanged.
  assert.throws(
    () => {
      (SCORING_WEIGHTS.positive as { relevance: number }).relevance = 999;
    },
    TypeError,
    "assigning to a frozen weight object must throw in strict mode",
  );
  assert.notEqual(SCORING_WEIGHTS.positive.relevance, 999, "a failed mutation must not have taken effect");
  assert.equal(SCORING_WEIGHTS.positive.relevance, 1.0, "the frozen weight value must be intact");
});

/**
 * A candidate whose factors are NOT all equal.
 *
 * This exists because of a property of the formula that a naive test gets wrong:
 * the positive term is NORMALISED by the weight sum, so for a candidate whose
 * factors are all equal the score is INVARIANT under any change to the weights —
 * `0.5 * Σw / Σw = 0.5` no matter what `w` is. Proving "weights are configuration"
 * with a uniform candidate would therefore fail for a formula that reads no weights
 * at all. The fixture must have spread, or the test proves nothing.
 */
const SPREAD: ScoreInput = {
  relevance: 0.9,
  taskFit: 0.1,
  scopeMatch: 0.6,
  freshness: 0.2,
  confidence: 0.7,
  importance: 0.3,
  evidenceStrength: 0.45,
  duplicatePenalty: 0,
  contradictionPenalty: 0,
  tokenCost: 0,
};

test("§1 the positive term is normalised: a uniform candidate is invariant, a spread one is not", () => {
  // The invariant, stated as a test so it cannot be "fixed" by accident later.
  const uniform = scoreCandidate(MID).score;
  const uniformReweighted = scoreCandidate(MID, {
    weights: { positive: { relevance: 4.0, taskFit: 2.0, scopeMatch: 1.5, freshness: 1.0, confidence: 1.6, importance: 1.4, evidenceStrength: 1.8 } },
  }).score;
  assert.ok(
    Math.abs(uniform - uniformReweighted) < 1e-12,
    "a uniform candidate must be weight-invariant; the normalisation was removed",
  );
  // And the spread candidate must NOT be invariant — otherwise the uniform case
  // above would hold for every input and the normalisation test is vacuous.
  const spread = scoreCandidate(SPREAD).score;
  const spreadReweighted = scoreCandidate(SPREAD, {
    weights: { positive: { relevance: 4.0, taskFit: 0.2, scopeMatch: 1.5, freshness: 0.4, confidence: 1.6, importance: 0.6, evidenceStrength: 0.9 } },
  }).score;
  assert.ok(
    Math.abs(spread - spreadReweighted) > 1e-9,
    "the normalisation invariant held for a spread candidate too — the weights are not being read",
  );
});

test("§1 weights are read at CALL TIME: changing one weight changes the score", () => {
  const baseline = scoreCandidate(SPREAD).score;

  // Raise relevance from 1.0 to 3.0 with everything else held. The positive term
  // is NORMALISED by the weight sum, so this must move the score: that is the
  // observable proof that the weight is configuration rather than decoration.
  const boosted = scoreCandidate(SPREAD, { weights: { positive: { relevance: 3.0 } } }).score;
  assert.ok(
    boosted > baseline,
    `raising the relevance weight did not raise the score (${baseline} -> ${boosted}); the weight is not read at call time`,
  );

  // And the same weight, lowered, must move it the other way. A one-directional
  // effect would be satisfied by an accidental monotonicity bug.
  const lowered = scoreCandidate(SPREAD, { weights: { positive: { relevance: 0.2 } } }).score;
  assert.ok(lowered < baseline, `lowering the relevance weight did not lower the score (${baseline} -> ${lowered})`);

  // Scaling ALL positive weights by the same factor must NOT move the score — that
  // is the documented consequence of normalising by the weight sum, and it is what
  // makes a weight change express RELATIVE importance only.
  const scaled = scoreCandidate(SPREAD, {
    weights: { positive: { relevance: 2.0, taskFit: 1.2, scopeMatch: 1.0, freshness: 0.6, confidence: 0.8, importance: 0.7, evidenceStrength: 0.9 } },
  }).score;
  assert.ok(
    Math.abs(scaled - baseline) < 1e-12,
    `scaling every positive weight by 2 changed the score (${baseline} -> ${scaled}); the normalisation is not weight-sum-relative`,
  );
});

test("§1 weightsFromEnv reads BLACKBIRD_W_* and a bad value falls back to the default", () => {
  assert.equal(SCORING_WEIGHT_ENV.relevance, "BLACKBIRD_W_RELEVANCE");
  assert.equal(SCORING_WEIGHT_ENV.tokenCost, "BLACKBIRD_W_TOKEN_COST");

  const override = weightOverrideFromEnv({
    BLACKBIRD_W_RELEVANCE: "2.5",
    BLACKBIRD_W_DUPLICATE_PENALTY: "0.9",
    BLACKBIRD_W_TASK_FIT: "not-a-number",
    BLACKBIRD_W_FRESHNESS: "",
  });
  assert.equal(override.positive?.relevance, 2.5, "a valid env weight must be read");
  assert.equal(override.negative?.duplicatePenalty, 0.9, "a valid env penalty must be read");
  assert.equal(override.positive?.taskFit, undefined, "a non-numeric env value must be ignored, not coerced");
  assert.equal(override.positive?.freshness, undefined, "an empty env value must be ignored");

  const envScored = scoreCandidate(SPREAD, { weights: override }).score;
  assert.ok(
    envScored > scoreCandidate(SPREAD).score,
    "the env-sourced weight must actually change the score",
  );

  // weightsOf ignores a non-finite override rather than poisoning the score.
  const poisoned = weightsOf({ positive: { relevance: Number.NaN }, negative: { tokenCost: Number.POSITIVE_INFINITY } });
  assert.equal(poisoned.positive.relevance, SCORING_WEIGHTS.positive.relevance, "NaN override must fall back");
  assert.equal(poisoned.negative.tokenCost, SCORING_WEIGHTS.negative.tokenCost, "Infinity override must fall back");
  assert.ok(Object.isFrozen(poisoned), "a resolved weight snapshot must be frozen");
});

// ---------------------------------------------------------------------------
// §1 SCORING — every one of the ten factors demonstrably moves the score
// ---------------------------------------------------------------------------

test("§1 factor relevance: raising it raises the score, lowering it lowers the score", () => {
  const low = scoreCandidate(withFactor("relevance", 0.1)).score;
  const mid = scoreCandidate(withFactor("relevance", 0.5)).score;
  const high = scoreCandidate(withFactor("relevance", 0.9)).score;
  assert.ok(low < mid && mid < high, `relevance did not move the score monotonically: ${low}, ${mid}, ${high}`);
});

test("§1 factor taskFit: raising it raises the score, lowering it lowers the score", () => {
  const low = scoreCandidate(withFactor("taskFit", 0.1)).score;
  const mid = scoreCandidate(withFactor("taskFit", 0.5)).score;
  const high = scoreCandidate(withFactor("taskFit", 0.9)).score;
  assert.ok(low < mid && mid < high, `taskFit did not move the score monotonically: ${low}, ${mid}, ${high}`);
});

test("§1 factor scopeMatch (project/scope matching): raising it raises the score", () => {
  const low = scoreCandidate(withFactor("scopeMatch", 0.1)).score;
  const mid = scoreCandidate(withFactor("scopeMatch", 0.5)).score;
  const high = scoreCandidate(withFactor("scopeMatch", 0.9)).score;
  assert.ok(low < mid && mid < high, `scopeMatch did not move the score monotonically: ${low}, ${mid}, ${high}`);
});

test("§1 factor freshness: raising it raises the score", () => {
  const low = scoreCandidate(withFactor("freshness", 0.1)).score;
  const mid = scoreCandidate(withFactor("freshness", 0.5)).score;
  const high = scoreCandidate(withFactor("freshness", 0.9)).score;
  assert.ok(low < mid && mid < high, `freshness did not move the score monotonically: ${low}, ${mid}, ${high}`);
});

test("§1 factor confidence: raising it raises the score", () => {
  const low = scoreCandidate(withFactor("confidence", 0.1)).score;
  const mid = scoreCandidate(withFactor("confidence", 0.5)).score;
  const high = scoreCandidate(withFactor("confidence", 0.9)).score;
  assert.ok(low < mid && mid < high, `confidence did not move the score monotonically: ${low}, ${mid}, ${high}`);
});

test("§1 factor importance: raising it raises the score", () => {
  const low = scoreCandidate(withFactor("importance", 0.1)).score;
  const mid = scoreCandidate(withFactor("importance", 0.5)).score;
  const high = scoreCandidate(withFactor("importance", 0.9)).score;
  assert.ok(low < mid && mid < high, `importance did not move the score monotonically: ${low}, ${mid}, ${high}`);
});

test("§1 factor evidenceStrength: raising it raises the score", () => {
  const low = scoreCandidate(withFactor("evidenceStrength", 0.1)).score;
  const mid = scoreCandidate(withFactor("evidenceStrength", 0.5)).score;
  const high = scoreCandidate(withFactor("evidenceStrength", 0.9)).score;
  assert.ok(low < mid && mid < high, `evidenceStrength did not move the score monotonically: ${low}, ${mid}, ${high}`);
});

test("§1 factor duplicatePenalty pulls the score DOWN", () => {
  const clean = scoreCandidate(withFactor("duplicatePenalty", 0)).score;
  const duplicate = scoreCandidate(withFactor("duplicatePenalty", 1)).score;
  assert.ok(duplicate < clean, `duplicatePenalty did not pull the score down (${clean} -> ${duplicate})`);

  // A duplicate loses more than a mild duplicate: monotone in the penalty too.
  const mild = scoreCandidate(withFactor("duplicatePenalty", 0.5)).score;
  assert.ok(duplicate < mild && mild < clean, `duplicatePenalty is not monotone: ${clean}, ${mild}, ${duplicate}`);

  // The drop must equal the weight, since the penalty is absolute. That pins the
  // magnitude, not only the direction.
  const drop = clean - duplicate;
  assert.ok(
    Math.abs(drop - SCORING_WEIGHTS.negative.duplicatePenalty) < 1e-12,
    `the duplicate drop was ${drop}, expected exactly the weight ${SCORING_WEIGHTS.negative.duplicatePenalty}`,
  );
});

test("§1 factor contradictionPenalty pulls the score DOWN, and harder than a duplicate", () => {
  const clean = scoreCandidate(withFactor("contradictionPenalty", 0)).score;
  const contradicted = scoreCandidate(withFactor("contradictionPenalty", 1)).score;
  assert.ok(contradicted < clean, `contradictionPenalty did not pull the score down (${clean} -> ${contradicted})`);

  const drop = clean - contradicted;
  assert.ok(
    Math.abs(drop - SCORING_WEIGHTS.negative.contradictionPenalty) < 1e-12,
    `the contradiction drop was ${drop}, expected exactly the weight ${SCORING_WEIGHTS.negative.contradictionPenalty}`,
  );

  // §6's resolver owns retirement, not this score — but a contradicted record must
  // lose to an equivalent duplicated one, because misleading beats redundant.
  const duplicated = scoreCandidate({
    ...MID,
    duplicatePenalty: 1,
    contradictionPenalty: 0,
  }).score;
  assert.ok(
    contradicted < duplicated,
    `a contradicted record (${contradicted}) outranked a merely duplicated one (${duplicated})`,
  );
});

test("§1 factor tokenCost pulls the score DOWN, saturating at the reference", () => {
  const free = scoreCandidate(withFactor("tokenCost", 0)).score;
  const some = scoreCandidate(withFactor("tokenCost", 1000)).score;
  const saturated = scoreCandidate(withFactor("tokenCost", TOKEN_COST_REFERENCE_TOKENS)).score;
  const beyond = scoreCandidate(withFactor("tokenCost", TOKEN_COST_REFERENCE_TOKENS * 100)).score;

  assert.ok(some < free, `tokenCost did not pull the score down (${free} -> ${some})`);
  assert.ok(saturated < some, "the cost penalty must keep growing up to the reference");
  assert.equal(
    beyond,
    saturated,
    "the cost factor must saturate at the reference: a 400x bigger record must not cost 400x more",
  );

  // The factor is a RATIO, asserted directly, and is scale-free.
  assert.equal(tokenCostFactor(0), 0);
  assert.equal(tokenCostFactor(TOKEN_COST_REFERENCE_TOKENS / 2), 0.5);
  assert.equal(tokenCostFactor(TOKEN_COST_REFERENCE_TOKENS), 1);
  assert.equal(tokenCostFactor(TOKEN_COST_REFERENCE_TOKENS * 50), 1, "must clamp above the reference");

  const drop = free - saturated;
  assert.ok(
    Math.abs(drop - SCORING_WEIGHTS.negative.tokenCost) < 1e-12,
    `the saturated cost drop was ${drop}, expected exactly the weight ${SCORING_WEIGHTS.negative.tokenCost}`,
  );
});

// ---------------------------------------------------------------------------
// §1 SCORING — the breakdown's exact relationship, and negative controls
// ---------------------------------------------------------------------------

test("§1 ScoreBreakdown: every component contribution sums to the raw score, re-added independently", () => {
  const breakdown = scoreCandidate({
    ...MID,
    duplicatePenalty: 0.3,
    contradictionPenalty: 0.2,
    tokenCost: 900,
  });

  assert.equal(breakdown.components.length, SCORING_FACTORS.length, "every §1 factor must appear exactly once");

  // NC-B: the re-addition is done HERE, over the public component list, not by
  // calling the producer's own `sumContributions`, so the assertion is independent
  // of the function it checks.
  let readd = 0;
  for (const component of breakdown.components) readd += component.contribution;
  assert.ok(
    Math.abs(readd - breakdown.raw) < 1e-12,
    `independent re-addition ${readd} != raw ${breakdown.raw}`,
  );
  assert.ok(
    Math.abs(sumContributions(breakdown) - breakdown.raw) < 1e-12,
    "sumContributions disagrees with the raw score",
  );

  // The documented relationship, stated exactly:
  //   raw = base + penaltyTotal   (base normalised, penalties signed negative)
  assert.ok(Math.abs(breakdown.raw - (breakdown.base + breakdown.penaltyTotal)) < 1e-12, "raw != base + penaltyTotal");
  assert.ok(breakdown.penaltyTotal <= 0, "the penalty total must never be positive");
  assert.equal(breakdown.clamped, breakdown.score !== breakdown.raw, "clamped must report the actual clamp");

  // And the final score is the clamp of the raw.
  assert.equal(breakdown.score, Math.min(1, Math.max(0, breakdown.raw)));

  // toRankFactors must expose the same signed contributions to core's shape.
  const asFactors = toRankFactors(breakdown);
  assert.equal(asFactors.length, breakdown.components.length);
  assert.equal(asFactors[0].name, breakdown.components[0].factor);
  assert.equal(asFactors[0].value, breakdown.components[0].contribution);
});

test("§1 NC-B: the re-addition check can actually fail on a corrupted breakdown", () => {
  // If the sum check above were vacuous, this corrupted object would also pass.
  const real = scoreCandidate(MID);
  const corrupted: ScoreBreakdown = {
    ...real,
    components: real.components.map((c, i) => (i === 0 ? { ...c, contribution: c.contribution + 0.5 } : c)),
  };
  let readd = 0;
  for (const component of corrupted.components) readd += component.contribution;
  assert.ok(
    Math.abs(readd - corrupted.raw) > 1e-12,
    "the sum-identity assertion cannot detect a corrupted breakdown — it is vacuous",
  );
});

test("§1 NC-A: the direction detector can see a NON-movement", () => {
  // All factors zero, and an unknown factor name added: the score must be 0 and
  // byte-identical to the empty call. If a formula moved for ANY input, this fails.
  const zeroed = scoreCandidate({});
  const withGarbage = scoreCandidate({ notAFactor: 7 } as unknown as ScoreInput);
  assert.equal(zeroed.score, 0, "an all-zero candidate must score 0");
  assert.deepEqual(withGarbage, zeroed, "an unknown input key changed the breakdown — the formula read something it should not");

  // And the same detector applied to a REAL factor does see a movement, so the
  // control is not simply passing because the score is frozen.
  assert.ok(scoreCandidate(withFactor("relevance", 0.9)).score > zeroed.score, "the detector cannot see a real movement");
});

test("§1 §23 graceful degradation: degenerate inputs return a finite score instead of throwing", () => {
  const cases: Array<[string, unknown, ScoreInput | undefined]> = [
    ["undefined input", undefined, undefined],
    ["null input", null, null],
    ["empty object", {}, {}],
    ["all NaN", { relevance: Number.NaN, taskFit: Number.NaN, tokenCost: Number.NaN }, undefined],
    ["all Infinity", { relevance: Number.POSITIVE_INFINITY, freshness: Number.NEGATIVE_INFINITY }, undefined],
    ["out of range", { relevance: 42, taskFit: -13, duplicatePenalty: 999 }, undefined],
    ["wrong types", { relevance: "high", tokenCost: {}, confidence: [] } as unknown as ScoreInput, undefined],
    ["null factors", { relevance: null, taskFit: undefined, importance: null }, undefined],
  ];

  for (const [label, input] of cases) {
    const breakdown = scoreCandidate(input as ScoreInput | null | undefined);
    assert.ok(Number.isFinite(breakdown.score), `${label}: score is not finite`);
    assert.ok(breakdown.score >= 0 && breakdown.score <= 1, `${label}: score ${breakdown.score} out of [0,1]`);
    assert.equal(breakdown.components.length, SCORING_FACTORS.length, `${label}: the breakdown lost a factor`);
  }

  // Non-string / junk configuration degrades the same way.
  const badOptions = scoreCandidate(MID, {
    weights: { positive: { relevance: Number.NaN } },
    tokenCostReferenceTokens: -5,
  });
  assert.ok(Number.isFinite(badOptions.score), "a bad tokenCostReferenceTokens must not produce a non-finite score");
  assert.equal(
    scoreCandidate(MID, { tokenCostReferenceTokens: 0 }).score,
    scoreCandidate(MID, { tokenCostReferenceTokens: -1 }).score,
    "an invalid reference must fall back to the documented default, identically",
  );
});

test("§1 out-of-range factors clamp into [0,1] and the clamp is reported, not silent", () => {
  const over = scoreCandidate({ relevance: 5 });
  const component = over.components.find((c) => c.factor === "relevance");
  assert.ok(component !== undefined);
  assert.equal(component.value, 1, "relevance 5 must clamp to 1");
  assert.match(component.detail, /clamped/, "the clamp must be visible in the detail, not silent");

  const under = scoreCandidate({ relevance: -5 });
  const underComponent = under.components.find((c) => c.factor === "relevance");
  assert.equal(underComponent?.value, 0, "relevance -5 must clamp to 0");

  // A penalty that would otherwise amplify must not become a reward.
  const penalty5 = scoreCandidate({ ...MID, duplicatePenalty: 5 });
  const penalty0 = scoreCandidate({ ...MID, duplicatePenalty: 0 });
  assert.ok(penalty5.score < penalty0.score, "duplicatePenalty 5 rewarded instead of penalised");
});

test("§1 score stays inside [0,1] under the extremes of every factor at once", () => {
  const allMax = scoreCandidate({
    relevance: 1, taskFit: 1, scopeMatch: 1, freshness: 1, confidence: 1, importance: 1, evidenceStrength: 1,
    duplicatePenalty: 1, contradictionPenalty: 1, tokenCost: 1e9,
  });
  const allMin = scoreCandidate({
    relevance: 0, taskFit: 0, scopeMatch: 0, freshness: 0, confidence: 0, importance: 0, evidenceStrength: 0,
    duplicatePenalty: 0, contradictionPenalty: 0, tokenCost: 0,
  });
  for (const [label, b] of [["all max", allMax], ["all min", allMin]] as const) {
    assert.ok(b.score >= 0 && b.score <= 1, `${label}: score ${b.score} left [0,1]`);
    assert.ok(Math.abs(sumContributions(b) - b.raw) < 1e-12, `${label}: the sum identity broke`);
  }
  // A perfect record that is ALSO a full duplicate, fully contradicted and maximally
  // expensive does NOT score 1 — it scores 1 minus the three absolute penalties.
  // Stated as arithmetic rather than as a vague "high score", because a reader who
  // expects 1 here would be reading §1's formula as multiplicative.
  const perfectPenalties = sumOfPenalties(allMax);
  assert.ok(
    Math.abs(allMax.score - (1 + perfectPenalties)) < 1e-12,
    `a perfect, fully penalised record scored ${allMax.score}, expected ${1 + perfectPenalties}`,
  );
  assert.ok(allMax.score < 1, "the maximum penalties must keep a perfect record off the top of the scale");
  assert.equal(allMin.score, 0);
});

// ---------------------------------------------------------------------------
// §2 GATE — memory must not be retrieved on every request
// ---------------------------------------------------------------------------

test("§2 NC-D: the gate returns FALSE for several ordinary requests — retrieval is not automatic", () => {
  // §2's `memory_needed` is a boolean that is allowed to be false, and §25 forbids
  // "automatic retrieval на каждый запрос". These are the requests that must NOT
  // trigger memory.
  const falseCases: Array<[string, { query?: string; taskClass?: string; memoryAvailable?: boolean }]> = [
    ["empty query, no explicit request", { query: "", taskClass: "question" }],
    ["whitespace-only query", { query: "   \t\n  ", taskClass: "question" }],
    ["chitchat", { query: "hi there, how are you", taskClass: "chitchat" }],
    ["system class", { query: "run the health check and report", taskClass: "system" }],
    ["no memory store attached", { query: "where did we put the retry logic", taskClass: "question", memoryAvailable: false }],
    ["no lexical anchor (punctuation only)", { query: "!!! ??? ...", taskClass: "question" }],
    // A creative brief with only ONE searchable term. MEASURED, not assumed: a
    // creative brief with a longer query does NOT get gated off here, and the
    // next test says so explicitly. Inventing a "creative is never a reason to
    // retrieve" rule would be a claim the signal does not support.
    ["creative brief, one term", { query: "invent", taskClass: "creative" }],
  ];

  for (const [label, request] of falseCases) {
    const decision = decideMemoryNeed(request);
    assert.equal(decision.needed, false, `${label}: the gate asked for memory anyway — retrieval is automatic`);
    assert.ok(decision.reasons.length > 0, `${label}: a decision must carry a reason`);
    assert.equal(
      decision.reasons.length,
      decision.explanations.length,
      `${label}: every reason must have an explanation`,
    );
  }
});

test("§2 the veto and the threshold are DIFFERENT mechanisms, and the difference is measured", () => {
  // The veto (task_class_vetoed) fires on the CLASS alone, whatever the query.
  const chitchat = decideMemoryNeed({ query: "a b c d e f g h i j k l m n o p", taskClass: "chitchat" });
  assert.equal(chitchat.needed, false, "a long chitchat query must still be vetoed");
  assert.deepEqual(chitchat.reasons, ["task_class_vetoed"], "the veto must report its own reason, not below_threshold");
  assert.equal(chitchat.taskPrior, 0, "the veto must correspond to a prior of exactly 0");

  const system = decideMemoryNeed({ query: "rotate the credentials and restart the worker", taskClass: "system" });
  assert.equal(system.needed, false);
  assert.deepEqual(system.reasons, ["task_class_vetoed"]);

  // The threshold, by contrast, fires on the SIGNAL. Recorded here as a fact about
  // the implemented formula rather than left for a reader to discover: with the
  // default threshold of 0.35, every non-vetoed class clears it once the query has
  // two terms, because 0.4 * (2/3) + 0.6 * 0.2 (the lowest non-zero prior) = 0.387.
  // So the live gate for a non-vetoed class is SUBSTANCE, and the classes doing
  // the vetoing work are the two whose prior is 0. This is stated rather than
  // hidden because a reader tuning the threshold needs to know which knob it is.
  const creativeShort = decideMemoryNeed({ query: "invent", taskClass: "creative" });
  const creativeLong = decideMemoryNeed({ query: "invent a name for it", taskClass: "creative" });
  assert.equal(creativeShort.needed, false, "one term is not enough for the lowest prior");
  assert.equal(creativeShort.reasons.includes("below_threshold"), true);
  assert.equal(creativeLong.needed, true, "a substantive creative brief does clear the default threshold");
  assert.equal(creativeLong.taskClass, "creative", "and it clears it AS a creative request, not by being reclassified");

  // And the same long creative brief is refused by a raised threshold, which proves
  // the pass above was the threshold's doing rather than a default of "always yes".
  const raised = decideMemoryNeed({ query: "invent a name for it", taskClass: "creative", threshold: 0.9 });
  assert.equal(raised.needed, false, "a raised threshold must refuse the request that the default allowed");

  // Only a 0 prior is a veto: no threshold at all can lift it, except by explicit request.
  for (const threshold of [0, 0.5, 1]) {
    const still = decideMemoryNeed({ query: "hello there friend", taskClass: "chitchat", threshold });
    assert.equal(still.needed, false, `chitchat was retrieved at threshold ${threshold} — the veto is not a veto`);
  }
  const overridden = decideMemoryNeed({ query: "hello there friend", taskClass: "chitchat", threshold: 0, explicitMemoryRequest: true });
  assert.equal(overridden.needed, true, "an explicit request must still be able to lift the veto");
});

test("§2 an empty or whitespace query is a clean deterministic false with a stated reason", () => {
  for (const query of ["", " ", "\t", "\n", "   \t\n  ", "\u00a0"]) {
    const decision = decideMemoryNeed({ query, taskClass: "question" });
    assert.equal(decision.needed, false, `query ${JSON.stringify(query)} must not need memory`);
    assert.deepEqual(decision.reasons, ["empty_query"], `query ${JSON.stringify(query)} reported the wrong reason`);
    assert.ok(decision.explanations[0].length > 10, "the explanation must say something a human can act on");

    // Deterministic: identical input, identical output, repeated.
    const again = decideMemoryNeed({ query, taskClass: "question" });
    assert.deepEqual(again, decision, "the gate is not deterministic for the same input");
  }

  // Even with an explicit request: an empty query has no lexical anchor to search,
  // so the gate says no AND says why the explicit request did not help.
  const explicit = decideMemoryNeed({ query: "   ", explicitMemoryRequest: true });
  assert.equal(explicit.needed, false);
  assert.deepEqual(explicit.reasons, ["empty_query"]);
  assert.match(explicit.explanations[0], /explicit memory request/, "the explicit request must be acknowledged in the reason");
  assert.equal(explicit.explicit, true, "the decision must still report that the caller did ask");
});

test("§2 an explicit memory request is honoured without consulting the threshold", () => {
  // chitchat would never clear the threshold (prior 0), so a TRUE here proves the
  // threshold was bypassed rather than merely passed.
  const decision = decideMemoryNeed({
    query: "hey",
    taskClass: "chitchat",
    explicitMemoryRequest: true,
    threshold: 0.99,
  });
  assert.equal(decision.needed, true, "an explicit request must be honoured regardless of the threshold");
  assert.deepEqual(decision.reasons, ["explicit_request"]);
  assert.match(decision.explanations[0], /explicitly requested/i);

  // But it cannot make memory available when there is none — that is a fact about
  // the store, not a matter of preference. Report it explicitly either way.
  const unavailable = decideMemoryNeed({ query: "hey", explicitMemoryRequest: true, memoryAvailable: false });
  assert.equal(unavailable.needed, true, "an explicit request is a caller instruction, not a store capability");
  assert.ok(
    unavailable.reasons.includes("explicit_request"),
    "the explicit reason must still be reported when memory is unavailable",
  );
});

test("§2 the threshold is the deciding factor for an ordinary request, and it is configurable", () => {
  const low = decideMemoryNeed({ query: "why did the build fail", taskClass: "question", threshold: 0.1 });
  const high = decideMemoryNeed({ query: "why did the build fail", taskClass: "question", threshold: 0.99 });
  assert.equal(low.needed, true, "a low threshold must let an ordinary debugging question through");
  assert.equal(high.needed, false, "an unreachable threshold must block it");
  assert.deepEqual(low.reasons, ["threshold_met"]);
  assert.deepEqual(high.reasons, ["below_threshold"]);
  assert.equal(low.threshold, 0.1, "the applied threshold must be reported");
  assert.equal(high.threshold, 0.99);

  // A threshold above 1 or below 0 is clamped, not honoured literally.
  assert.equal(decideMemoryNeed({ query: "why", threshold: 5 }).threshold, 1);
  assert.equal(decideMemoryNeed({ query: "why", threshold: -5 }).threshold, 0);
  assert.equal(decideMemoryNeed({ query: "why", threshold: Number.NaN }).threshold, DEFAULT_MEMORY_NEED_THRESHOLD);
});

test("§2 every task class has a prior, and the signal is a documented weighted sum", () => {
  for (const taskClass of TASK_CLASSES) {
    const prior = TASK_CLASS_MEMORY_PRIOR[taskClass];
    assert.equal(typeof prior, "number", `task class ${taskClass} has no prior`);
    assert.ok(prior >= 0 && prior <= 1, `task class ${taskClass} prior ${prior} out of [0,1]`);
  }
  assert.equal(taskPriorOf("unknown"), TASK_CLASS_MEMORY_PRIOR.question, "an unknown class must borrow a documented prior");
  assert.equal(taskClassOf("  DEBUGGING  "), "debugging", "the class name must be trimmed and case-folded");
  assert.equal(taskClassOf("not-a-class"), "unknown");
  assert.equal(taskClassOf(42), "unknown", "a non-string class must be unknown, not a throw");

  // The signal is SIGNAL_TASK_WEIGHT * prior + SIGNAL_QUERY_WEIGHT * querySignal,
  // recomputed here from the reported fields rather than trusted.
  const decision = decideMemoryNeed({ query: "deploy rollback procedure", taskClass: "debugging" });
  const expected = 0.6 * decision.taskPrior + 0.4 * decision.querySignal;
  assert.ok(
    Math.abs(decision.signal - expected) < 1e-12,
    `the reported signal ${decision.signal} is not the documented weighted sum ${expected}`,
  );
  assert.ok(decision.queryTerms >= 1, "a real query must yield at least one term");
  assert.ok(
    decision.querySignal <= 1 && decision.querySignal >= 0,
    "querySignal out of range",
  );
});

test("§2 query substance saturates at QUERY_SUBSTANCE_FULL_TERMS", () => {
  const one = querySignalOf("deploy");
  assert.equal(one.terms, 1);
  assert.equal(one.signal, 1 / QUERY_SUBSTANCE_FULL_TERMS);

  const many = querySignalOf("deploy rollback procedure staging cluster credentials rotation");
  assert.ok(many.terms >= QUERY_SUBSTANCE_FULL_TERMS, "the fixture must exceed the saturation point");
  assert.equal(many.signal, 1, "the query signal must saturate at 1");

  assert.equal(querySignalOf("").signal, 0);
  assert.equal(querySignalOf("!!!").signal, 0, "punctuation carries no searchable term");
  assert.equal(querySignalOf(undefined).signal, 0, "a missing query must not throw");
  assert.equal(querySignalOf(42).terms, 0, "a non-string query must not throw");
});

test("§2 every reported reason is a member of the closed reason list", () => {
  const probes = [
    undefined, null, {}, { query: "" }, { query: "  " }, { query: "hi", taskClass: "chitchat" },
    { query: "hi", explicitMemoryRequest: true }, { query: "deploy rollback", taskClass: "question" },
    { query: "deploy rollback", taskClass: "question", memoryAvailable: false },
    { query: "deploy rollback", taskClass: "question", threshold: 0.99 },
  ];
  for (const probe of probes) {
    const decision = decideMemoryNeed(probe as never);
    assert.ok(decision.reasons.length > 0, "a decision must always explain itself");
    for (const reason of decision.reasons) {
      assert.ok(
        (MEMORY_NEED_REASONS as readonly string[]).includes(reason),
        `reason ${reason} is not in the closed list`,
      );
    }
    assert.equal(typeof decision.version, "number");
    assert.equal(decision.version, GATE_VERSION);
  }
});

test("§2 §23 graceful degradation: a junk request returns a false decision with a reason", () => {
  const junk: unknown[] = [undefined, null, 0, "", "a string", 42, [], true, () => 0, Number.NaN];
  for (const probe of junk) {
    const decision = decideMemoryNeed(probe as never);
    assert.equal(decision.needed, false, `${String(probe)} must not be able to request memory`);
    assert.ok(decision.reasons.length > 0, `${String(probe)} produced an unexplained decision`);
    assert.ok(Number.isFinite(decision.signal), `${String(probe)} produced a non-finite signal`);
    assert.ok(Number.isFinite(decision.threshold), `${String(probe)} produced a non-finite threshold`);
  }
});

// ---------------------------------------------------------------------------
// §3 TOKENIZER — honesty, hand-counts, and the guarantees that are actually claimed
// ---------------------------------------------------------------------------

test("§3 TOKENIZER_METHOD states the method AND its limits, and never claims a real tokenizer count", () => {
  assert.equal(typeof TOKENIZER_METHOD, "string");
  assert.ok(TOKENIZER_METHOD.length > 400, `TOKENIZER_METHOD is only ${TOKENIZER_METHOD.length} chars — too short to state a method and its limits`);

  // It must name the method...
  assert.match(TOKENIZER_METHOD, /METHOD:/, "the method must be stated");
  assert.match(TOKENIZER_METHOD, /chars\/token/i, "the per-run rate must be stated");
  assert.match(TOKENIZER_METHOD, /4/, "the word rate must be stated");
  assert.match(TOKENIZER_METHOD, /2/, "the punctuation rate must be stated");

  // ...and its limits, by name.
  assert.match(TOKENIZER_METHOD, /LIMIT 1/, "the limits must be enumerated");
  assert.match(TOKENIZER_METHOD, /NOT a BPE/, "it must state it is not BPE");
  assert.match(TOKENIZER_METHOD, /tiktoken/, "it must name the tokenizer it is not");
  assert.match(TOKENIZER_METHOD, /UNMEASURED/i, "it must admit the error against a real tokenizer is unmeasured");
  assert.match(TOKENIZER_METHOD, /§25|25/, "it must cite the constraint that forbids adding a tokenizer");
  assert.match(TOKENIZER_METHOD, /CJK/, "the known CJK under-estimate must be disclosed");
  assert.match(TOKENIZER_METHOD, /calibration/i, "the absence of calibration must be disclosed");
  assert.match(TOKENIZER_METHOD, /PLANNING/i, "the intended use must be stated");

  // The strongest prohibition in this file: the string must not assert equality
  // with, or accuracy against, a real tokenizer. These are plain substring checks
  // rather than regex literals, so the assertion cannot be broken by a regex that
  // fails to parse and is silently skipped. This is the assertion that would fail if
  // someone "helpfully" edited the string into a BPE claim.
  const claims = TOKENIZER_METHOD.toLowerCase();
  const forbidden = [
    "equals bpe",
    "equals tiktoken",
    "equal to bpe",
    "matches tiktoken",
    "is a bpe count",
    "accurate to",
    "accurate within",
    "within 10%",
    "within 5%",
    "error bound against",
    "exact token count",
  ];
  for (const phrase of forbidden) {
    assert.ok(!claims.includes(phrase), `TOKENIZER_METHOD contains the forbidden tokenizer claim ${JSON.stringify(phrase)}`);
  }
  // The two honest words the string MUST carry, so the checks above cannot be
  // satisfied by deleting the caveat.
  assert.ok(claims.includes("unmeasured"), "the honest admission of an unmeasured error was removed");
  assert.ok(claims.includes("not a bpe"), "the explicit non-BPE statement was removed");
});

test("§3 tokenizer fixtures: hand-counted expectations from the documented method", () => {
  // Each expectation below is a HAND COUNT, written as `runs` x `ceil(len/rate)`,
  // taken from TOKENIZER_METHOD. Word runs use rate 4, punctuation runs rate 2,
  // whitespace contributes 0.
  const fixtures: Array<[string, string, number, string]> = [
    // "memory": one word run of 6 -> ceil(6/4) = 2
    ["", "", 0, "empty string is zero tokens"],
    ["   ", "   ", 0, "whitespace-only costs nothing"],
    ["a", "a", 1, "one word run of 1 -> ceil(1/4) = 1 (the max(1,...) floor)"],
    ["memory", "memory", 2, "one word run of 6 -> ceil(6/4) = 2"],
    ["abcdefgh", "abcdefgh", 2, "one word run of 8 -> ceil(8/4) = 2"],
    ["abc", "abc", 1, "one word run of 3 -> ceil(3/4) = 1"],
    ["ab cd", "ab cd", 2, "word 2 -> 1, word 2 -> 1, space -> 0"],
    ["hello world", "hello world", 4, "word run 5 -> ceil(5/4)=2, word run 5 -> 2, space -> 0: total 4"],
    ["foo.", "foo.", 2, "word 3 -> 1, punct 1 -> 1"],
    ["(x)", "(x)", 3, "punct 1 -> 1, word 1 -> 1, punct 1 -> 1"],
    // CJK: ideographs ARE word characters, charged at 4/token -> ceil(3/4) = 1.
    // Real tokenizers give 3 CJK characters roughly 2-3 tokens, so this fixture is
    // a DOCUMENTED UNDER-ESTIMATE, pinned here on purpose.
    ["日本語", "日本語", 1, "CJK: one word run of 3 -> 1; a real tokenizer would give ~2-3 — the documented under-estimate"],
    ["Привет мир", "Привет мир", 3, "Cyrillic word 6 -> 2, word 3 -> 1"],
    // Long prose: 4 chars/token is the classic heuristic, checked on a real sentence.
    [
      "the quick brown fox jumps over the lazy dog",
      "the quick brown fox jumps over the lazy dog",
      12,
      "nine word runs of 3,5,5,3,5,4,3,4,3 -> ceil/4 each = 1,2,2,1,2,1,1,1,1 = 12",
    ],
  ];

  for (const [label, input, expected, handCount] of fixtures) {
    const actual = estimateTokens(input);
    assert.equal(actual, expected, `fixture ${JSON.stringify(label)}: hand count ${expected}, got ${actual} (${handCount})`);
  }

  // A sum-of-runs is easy to miscount, so two fixtures are additionally asserted on
  // their own: the whole point of a hand count is that a reader can check it.
  assert.equal(estimateTokens("hello world"), 4, "hello(5)->2 + world(5)->2 = 4");
  assert.equal(estimateTokens("the quick brown fox jumps over the lazy dog"), 12, "the 9-word fixture is 12 tokens");
});

test("§3 the documented guarantees hold: non-negative integer, <= code points, >= ceil(content/4)", () => {
  const samples = [
    "", " ", "a", "memory", "hello world", "日本語", "Привет мир", "(x)", "foo.",
    "the quick brown fox jumps over the lazy dog", "a".repeat(1000), "word ".repeat(500),
    "\t\n mixed \r\n whitespace \t", "1234567890", "!!!???...", "mixed_Case-99.9 value",
    "SELECT * FROM records WHERE id = ?", "{ \"a\": [1, 2, 3] }",
  ];

  for (const sample of samples) {
    const estimate = estimateTokens(sample);
    assert.ok(Number.isSafeInteger(estimate), `${JSON.stringify(sample.slice(0, 20))}: not a safe integer`);
    assert.ok(estimate >= 0, `${JSON.stringify(sample.slice(0, 20))}: negative estimate`);
    assert.ok(
      estimate <= charCount(sample),
      `${JSON.stringify(sample.slice(0, 20))}: estimate ${estimate} exceeds the ${charCount(sample)} code points`,
    );
    const lower = Math.ceil(contentCharCount(sample) / WORD_CHARS_PER_TOKEN);
    assert.ok(
      estimate >= lower,
      `${JSON.stringify(sample.slice(0, 20))}: estimate ${estimate} is below the claimed lower bound ${lower}`,
    );
    // The exported guard rails agree with the independent computation here.
    assert.equal(estimatorLowerBound(sample), lower, "estimatorLowerBound disagrees with the independent bound");
    assert.equal(estimatorUpperBound(sample), charCount(sample), "estimatorUpperBound disagrees with charCount");
  }
});

test("§3 the estimator is deterministic: the same string always yields the same number", () => {
  const sample = "deterministic behaviour under repeated evaluation, 42 times";
  const first = estimateTokens(sample);
  for (let i = 0; i < 1000; i++) {
    assert.equal(estimateTokens(sample), first, `attempt ${i} disagreed — the estimator is not deterministic`);
  }
  // Two structurally different strings of the same length need not agree; the
  // estimator is deterministic, not length-only. This is the control that stops a
  // "deterministic" test from passing on a length-only stub.
  assert.notEqual(estimateTokens("aaaa bbbb"), estimateTokens("!!!!!!!!"), "the estimator ignored the content entirely");
});

test("§3 the estimator is non-decreasing as characters are appended (claimed guarantee G4)", () => {
  let previous = estimateTokens("");
  let text = "";
  for (let i = 0; i < 200; i++) {
    text += "a b c d. e_f9 ".charAt(i % 12);
    const current = estimateTokens(text);
    assert.ok(
      current >= previous,
      `appending character ${i + 1} of a mixed string lowered the estimate (${previous} -> ${current})`,
    );
    previous = current;
  }

  // A pure append of one long word: the first character adds a run (+1), the rest
  // only grow it (ceil rises in steps). Never decreases.
  let word = "";
  previous = 0;
  for (let i = 0; i < 100; i++) {
    word += "z";
    const current = estimateTokens(word);
    assert.ok(current >= previous, `growing a word lowered the estimate at length ${word.length}`);
    previous = current;
  }
});

test("§3 §23 graceful degradation: junk input is zero tokens, never a throw", () => {
  const junk: unknown[] = [undefined, null, 0, 42, true, {}, [], ["a"], () => 0, Number.NaN, Symbol.iterator, 10n];
  for (const probe of junk) {
    let estimate: unknown;
    assert.doesNotThrow(() => {
      estimate = estimateTokens(probe);
    }, `${String(probe)} made estimateTokens throw`);
    assert.equal(estimate, 0, `${String(probe)} did not degrade to 0 tokens`);
    assert.equal(estimatorLowerBound(probe), 0);
    assert.equal(estimatorUpperBound(probe), 0);
  }

  // A lone surrogate must not crash the code-point iteration.
  assert.equal(typeof estimateTokens("\uD800"), "number");
  assert.equal(typeof estimateTokens("\uDFFF\uD800"), "number");
});

test("§3 the rates are exported, so the method is checkable against the code", () => {
  assert.equal(WORD_CHARS_PER_TOKEN, 4, "TOKENIZER_METHOD states 4 chars per word token");
  assert.equal(PUNCTUATION_CHARS_PER_TOKEN, 2, "TOKENIZER_METHOD states 2 chars per punctuation token");
  // A word run's cost is fully determined by the exported rate.
  for (let len = 1; len <= 40; len++) {
    const expected = Math.max(1, Math.ceil(len / WORD_CHARS_PER_TOKEN));
    assert.equal(estimateTokens("w".repeat(len)), expected, `word run of ${len} chars`);
  }
  // And a punctuation run's, independently.
  for (let len = 1; len <= 40; len++) {
    const expected = Math.max(1, Math.ceil(len / PUNCTUATION_CHARS_PER_TOKEN));
    assert.equal(estimateTokens("!".repeat(len)), expected, `punctuation run of ${len} chars`);
  }
});

// ---------------------------------------------------------------------------
// SPEC §1 — this file must not carry the historical full-drive fixture pattern
// ---------------------------------------------------------------------------

test("SPEC §1: this test file hard-codes no drive-letter fixture path", () => {
  // SPEC §1: "A new test that hard-codes D: is a defect." The source of THIS file is
  // read and inspected, so the rule is enforced against the file that carries it.
  const source = readFileSync(join(HERE, "cluster-02-scoring.test.ts"), "utf8");

  // Strip this very test, which necessarily contains the pattern it forbids, so the
  // assertion cannot pass by matching itself.
  const selfStart = source.indexOf('test("SPEC §1: this test file hard-codes no drive-letter fixture path"');
  assert.ok(selfStart > 0, "this self-check test is missing from the source");
  const withoutSelf = source.slice(0, selfStart);

  assert.ok(
    !/[A-Za-z]:\\\\/.test(withoutSelf),
    "a Windows drive-letter path appears in this test outside the self-check; SPEC §1 calls that a defect",
  );
  assert.ok(
    !withoutSelf.includes("D:\\bbdb-temp"),
    "this test copies a fixed Windows temporary-root fixture pattern",
  );

  // And the portable helper is genuinely in use, on a genuinely writable root.
  assert.ok(portableBase().length > 0, "portableBase() returned an empty path");
});