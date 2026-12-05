/**
 * The single scoring-policy constant structure and the context budget
 * (TASK.md §5, §8; contract module `policy.ts`).
 *
 * This file is where the safety claim lives. TASK §5 forbids a bonus that
 * destroys lexical relevance, and the way that is kept honest here is NOT a
 * comment: `bonusFactor` refuses to return a number outside the declared band,
 * and the band itself is arithmetically tight enough that a bonus set cannot
 * span the lexical term. Both are asserted below from the exported numbers, so
 * a later edit to any single weight has to keep passing these tests.
 *
 * `Reachability` is checked against the SOURCE TEXT of the two modules that
 * consume the policy. A policy number nothing reads is a number that will drift
 * silently, which is the same failure as a weight that lives in two places.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  BLACKBIRD_LIMIT_ENV,
  BLACKBIRD_MAX_CHARS_ENV,
  BLACKBIRD_MAX_TOKENS_ENV,
  BONUS_NAMES,
  MIN_CONTEXT_CHARS_PER_RECORD,
  PENALTY_NAMES,
  DEFAULT_CONTEXT_BUDGET,
  SCORING_POLICY,
  bonusFactor,
  clampBudget,
  contextBudgetFromEnv,
  isBonusInBand,
  penaltyValue,
  stabilityMultiplier,
  candidatePoolSize,
} from "../src/core/policy.ts";
import { BlackBirdError } from "../src/core/store.ts";
import { EXCERPT_MAX_CHARS, SEARCH_LIMIT_MAX, TITLE_MAX_CHARS } from "../src/core/text.ts";
import { bm25ColumnWeights } from "../src/core/ranking.ts";

/** One record's worth of context: title + excerpt, from the v1 constants. */
const MIN_CHARS_PER_RECORD = TITLE_MAX_CHARS + EXCERPT_MAX_CHARS;

test("the four pure modules declare no direct node:sqlite import", () => {
  const modules = ["normalize.ts", "freshness.ts", "policy.ts", "ranking.ts"];
  for (const name of modules) {
    const source = readFileSync(new URL(`../src/core/${name}`, import.meta.url), "utf8");
    const specifiers = [...source.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    assert.ok(specifiers.length > 0, `${name} has no imports at all: cannot be checking the right thing`);
    assert.equal(
      specifiers.includes("node:sqlite"),
      false,
      `${name} imports node:sqlite directly: ${specifiers.join(", ")}`,
    );
    for (const specifier of specifiers) {
      const allowed = specifier.startsWith("node:") || specifier.startsWith(".");
      assert.ok(allowed, `${name} imports ${specifier}: only node:* builtins and project-relative paths are allowed`);
    }
  }
});

test("BONUS / PENALTY name tables match the policy tables exactly", () => {
  assert.deepEqual([...Object.keys(SCORING_POLICY.bonus)].sort(), [...BONUS_NAMES].sort());
  assert.deepEqual([...Object.keys(SCORING_POLICY.penalty)].sort(), [...PENALTY_NAMES].sort());
  assert.equal(BONUS_NAMES.length, 8, "the eight declared bonuses must stay explicit");
  assert.equal(PENALTY_NAMES.length, 4);
  assert.equal(new Set(BONUS_NAMES).size, BONUS_NAMES.length, "duplicate bonus name");
  assert.equal(new Set(PENALTY_NAMES).size, PENALTY_NAMES.length, "duplicate penalty name");
});

test("INVARIANT: every bonus is inside the band and no bonus is a disguised penalty", () => {
  const band = SCORING_POLICY.bonusBand;
  for (const name of BONUS_NAMES) {
    const value = bonusFactor(SCORING_POLICY, name);
    assert.ok(Number.isFinite(value), `${name} is not a finite number`);
    assert.ok(value >= band.min && value <= band.max, `${name}=${value} is outside [${band.min}, ${band.max}]`);
    // 1.0 is the neutral multiplier ("factor does not apply"), so a bonus below
    // it would be a penalty wearing a bonus's name.
    assert.ok(value >= 1, `${name}=${value} is below the neutral multiplier 1`);
    assert.ok(isBonusInBand(SCORING_POLICY, value), `${name}=${value} failed the band predicate`);
  }
  // The contract's ratio bound, asserted literally.
  const values = BONUS_NAMES.map((n) => bonusFactor(SCORING_POLICY, n));
  const ratio = Math.max(...values) / Math.min(...values);
  assert.ok(
    ratio <= band.max / band.min,
    `bonus ratio ${ratio} exceeds the documented band ratio ${band.max / band.min}`,
  );
  // The band must be able to express "not applicable".
  assert.ok(band.min <= 1, `band.min=${band.min} cannot express the neutral multiplier 1`);
});

test("the band bounds what a whole bonus set can do to the lexical term", () => {
  const band = SCORING_POLICY.bonusBand;
  // Worst case the band permits: every bonus at its maximum.
  const worstCase = Math.pow(band.max / band.min, BONUS_NAMES.length);
  assert.ok(
    worstCase <= 2.25,
    `the band allows a ${worstCase}x spread over ${BONUS_NAMES.length} bonuses; lexical must dominate more than that`,
  );
  // The real spread, and the number a ranking must survive.
  const values = BONUS_NAMES.map((n) => bonusFactor(SCORING_POLICY, n));
  const real = Math.max(...values) ** BONUS_NAMES.length / Math.min(...values) ** BONUS_NAMES.length;
  assert.ok(real <= worstCase, "the real spread cannot exceed the band spread");
  assert.ok(real > 1.4, `spread ${real} is too small for the bonuses to matter`);
  // Penalties are additive and negative, so they can never amplify a lexical
  // term; only their magnitude matters.
  const penalties = PENALTY_NAMES.map((n) => penaltyValue(SCORING_POLICY, n));
  for (const [i, penalty] of penalties.entries()) {
    assert.ok(penalty <= 0, `${PENALTY_NAMES[i]}=${penalty} is not a penalty`);
  }
  assert.ok(Math.abs(penalties.reduce((a, b) => a + b, 0)) < 0.5, "the total penalty can flip the lexical order");
});

test("the policy structure is complete, internally ordered and frozen", () => {
  for (const key of [
    "version",
    "pool",
    "lexical",
    "bonus",
    "penalty",
    "bonusBand",
    "threshold",
    "relevance",
    "freshness",
    "budget",
    "stabilityShape",
    "budgetCeiling",
  ]) {
    assert.ok(key in SCORING_POLICY, `SCORING_POLICY is missing ${key}`);
  }
  assert.ok(Number.isInteger(SCORING_POLICY.version) && SCORING_POLICY.version > 0);
  assert.ok(SCORING_POLICY.pool.min <= SCORING_POLICY.pool.default);
  assert.ok(SCORING_POLICY.pool.default <= SCORING_POLICY.pool.max);
  assert.ok(SCORING_POLICY.lexical.titleWeight > SCORING_POLICY.lexical.bodyWeight);
  assert.ok(SCORING_POLICY.lexical.bodyWeight > 0);
  assert.ok(SCORING_POLICY.threshold.minLexical <= SCORING_POLICY.threshold.minFinal);
  assert.ok(SCORING_POLICY.relevance.high > SCORING_POLICY.relevance.medium);
  assert.ok(SCORING_POLICY.relevance.medium > 0);
  assert.ok(SCORING_POLICY.freshness.recent > SCORING_POLICY.freshness.stale);
  assert.ok(SCORING_POLICY.freshness.stale > 0);
  for (const stability of ["durable", "normal", "volatile"] as const) {
    const anchor = SCORING_POLICY.stabilityShape.anchor[stability];
    const decay = SCORING_POLICY.stabilityShape.decay[stability];
    assert.ok(anchor > 0 && anchor <= 1, `${stability} anchor ${anchor}`);
    assert.ok(decay >= 0 && decay <= 1, `${stability} decay ${decay}`);
  }
  // Order: a durable record is worth more fresh than a volatile one, and loses
  // less as it ages (TASK §3).
  const { anchor, decay } = SCORING_POLICY.stabilityShape;
  assert.ok(anchor.durable > anchor.normal && anchor.normal > anchor.volatile);
  assert.ok(decay.volatile > decay.normal && decay.normal > decay.durable);
  // Frozen: a consumer cannot mutate the shared policy at runtime.
  assert.equal(Object.isFrozen(SCORING_POLICY), true);
  assert.equal(Object.isFrozen(SCORING_POLICY.bonus), true);
  assert.equal(Object.isFrozen(SCORING_POLICY.penalty), true);
});

test("every policy number is reachable: the consumer modules read them all", () => {
  const policySource = readFileSync(new URL("../src/core/policy.ts", import.meta.url), "utf8");
  const ranking = readFileSync(new URL("../src/core/ranking.ts", import.meta.url), "utf8");
  const freshness = readFileSync(new URL("../src/core/freshness.ts", import.meta.url), "utf8");
  const read = (source: string, path: string) => source.includes(path);
  for (const path of [
    "lexical.bodyWeight",
    "lexical.titleWeight",
    "threshold.minLexical",
    "threshold.minFinal",
    "relevance.high",
    "relevance.medium",
    "freshness.recent",
    "freshness.stale",
    "bonusFactor",
    "penaltyValue",
    "stabilityMultiplier",
  ]) {
    assert.ok(read(ranking, path), `ranking.ts never reads ${path}`);
  }
  for (const path of ["policy.stabilityShape", "anchor[stability]", "decay[stability]"]) {
    assert.ok(read(policySource, path), `policy.ts never reads ${path}`);
  }
  assert.ok(read(freshness, "freshness.recent"), "freshness.ts never reads freshness.recent");
  assert.ok(read(freshness, "freshness.stale"), "freshness.ts never reads freshness.stale");
  for (const name of BONUS_NAMES) assert.ok(read(ranking, name), `ranking.ts never mentions bonus ${name}`);
  for (const name of PENALTY_NAMES) assert.ok(read(ranking, name), `ranking.ts never mentions penalty ${name}`);
  // pool and the budget guards are clamped by policy.ts itself, beside the
  // numbers, so nothing has to reach across a module to find them.
  for (const path of [
    "candidatePoolSize",
    "pool.min",
    "pool.max",
    "pool.default",
    "MIN_CONTEXT_CHARS_PER_RECORD",
    "budgetCeiling.maxCharsFactor",
    "budget.limit",
    "budget.maxChars",
    "SEARCH_LIMIT_MAX",
  ]) {
    assert.ok(read(policySource, path), `policy.ts never reads ${path}`);
  }
  // ...and the pool resolver really is what clamps them.
  assert.equal(candidatePoolSize(undefined), SCORING_POLICY.pool.default);
  assert.equal(candidatePoolSize(0), SCORING_POLICY.pool.min);
  assert.equal(candidatePoolSize(10_000), SCORING_POLICY.pool.max);
  assert.equal(candidatePoolSize(Number.NaN), SCORING_POLICY.pool.default);
  assert.equal(bm25ColumnWeights()[0], SCORING_POLICY.lexical.bodyWeight);
  assert.equal(bm25ColumnWeights()[1], SCORING_POLICY.lexical.titleWeight);
});

test("bonusFactor refuses an unknown or out-of-band name, penaltyValue refuses an unknown one", () => {
  assert.throws(
    () => bonusFactor(SCORING_POLICY, "not_a_factor"),
    (error: unknown) => error instanceof BlackBirdError && error.code === "POLICY_BONUS_UNKNOWN",
  );
  // A bonus that escaped the band is refused AT ACCESS TIME, not merely by review.
  const greedy = {
    ...SCORING_POLICY,
    bonus: { ...SCORING_POLICY.bonus, title_match: 5 },
  };
  assert.equal(isBonusInBand(greedy, 5), false);
  assert.throws(
    () => bonusFactor(greedy, "title_match"),
    (error: unknown) => error instanceof BlackBirdError && error.code === "POLICY_BONUS_OUT_OF_BAND",
  );
  assert.equal(isBonusInBand(greedy, Number.NaN), false);
  assert.equal(isBonusInBand(SCORING_POLICY, Number.POSITIVE_INFINITY), false);

  assert.throws(
    () => penaltyValue(SCORING_POLICY, "not_a_penalty"),
    (error: unknown) => error instanceof BlackBirdError && error.code === "POLICY_PENALTY_UNKNOWN",
  );
  const inverted = { ...SCORING_POLICY, penalty: { ...SCORING_POLICY.penalty, stale: 0.2 } };
  assert.throws(
    () => penaltyValue(inverted, "stale"),
    (error: unknown) => error instanceof BlackBirdError && error.code === "POLICY_PENALTY_NOT_NEGATIVE",
  );
  // The same good numbers come back out of a valid policy.
  for (const name of BONUS_NAMES) assert.equal(bonusFactor(SCORING_POLICY, name), SCORING_POLICY.bonus[name]);
  for (const name of PENALTY_NAMES) assert.equal(penaltyValue(SCORING_POLICY, name), SCORING_POLICY.penalty[name]);
});

test("the stability multiplier is bounded, monotone in freshness and ordered by class", () => {
  const m = (stability: "durable" | "normal" | "volatile", freshness: number) =>
    stabilityMultiplier(SCORING_POLICY, stability, freshness);
  // Bounded by the same band as every other bonus.
  for (const stability of ["durable", "normal", "volatile"] as const) {
    for (const freshness of [0, 0.25, 0.5, 0.75, 1]) {
      const value = m(stability, freshness);
      assert.ok(value >= SCORING_POLICY.bonusBand.min, `${stability}@${freshness}=${value} below the band`);
      assert.ok(value <= SCORING_POLICY.bonusBand.max, `${stability}@${freshness}=${value} above the band`);
    }
  }
  // A brand new durable record is the ceiling; a fully decayed volatile one is
  // the floor, i.e. no bonus at all.
  assert.equal(m("durable", 1), bonusFactor(SCORING_POLICY, "stability"));
  assert.equal(m("volatile", 0), SCORING_POLICY.bonusBand.min);
  // Freshness moves volatile knowledge MORE than durable knowledge (TASK §3).
  const swingVolatile = m("volatile", 1) - m("volatile", 0);
  const swingDurable = m("durable", 1) - m("durable", 0);
  assert.ok(swingVolatile > swingDurable, `volatile swing ${swingVolatile} must exceed durable ${swingDurable}`);
  // Full ordering at equal freshness, and monotone decreasing with age.
  assert.ok(m("durable", 0.5) > m("normal", 0.5));
  assert.ok(m("normal", 0.5) > m("volatile", 0.5));
  // Never rises with age, everywhere, INCLUDING the floored region: a fully
  // decayed volatile record earns exactly the band floor, and stays there until
  // it is fresh enough to earn anything at all.
  for (const stability of ["durable", "normal", "volatile"] as const) {
    for (let f = 0; f <= 1; f += 0.05) {
      assert.ok(m(stability, f) <= m(stability, f + 0.05), `${stability} rises with age at f=${f}`);
    }
    // Strictly increasing above the floor: freshness must keep mattering there.
    // The floor is where anchor - decay*(1-f) first turns positive.
    const shape = SCORING_POLICY.stabilityShape;
    const floor = Math.max(0, Math.ceil((1 - shape.anchor[stability] / shape.decay[stability]) * 20) / 20);
    for (let f = Math.ceil(floor * 20) / 20; f <= 0.9; f += 0.05) {
      assert.ok(m(stability, f) < m(stability, f + 0.05), `${stability} not monotone above its floor at f=${f}`);
    }
    assert.equal(m(stability, 1 - Number.EPSILON), m(stability, 1), `${stability} should saturate at its ceiling`);
  }
  // Junk is contained, and the neutral score means "no opinion".
  assert.ok(Number.isFinite(stabilityMultiplier(SCORING_POLICY, "volatile", Number.NaN)));
});

test("DEFAULT_CONTEXT_BUDGET is TASK §8's default and equals the policy budget", () => {
  assert.deepEqual(DEFAULT_CONTEXT_BUDGET, SCORING_POLICY.budget);
  assert.equal(DEFAULT_CONTEXT_BUDGET.limit, 5, "TASK §8: limit ≈ 5");
  assert.equal(DEFAULT_CONTEXT_BUDGET.maxChars, 4000, "TASK §8: max_chars ≈ 4000");
  assert.equal(DEFAULT_CONTEXT_BUDGET.maxTokens, null, "TASK §8: max_tokens is optional");
  assert.equal(typeof DEFAULT_CONTEXT_BUDGET.limit, "number");
  assert.equal(typeof DEFAULT_CONTEXT_BUDGET.maxChars, "number");
});

test("clampBudget clamps the limit, floors maxChars at one record and leaves maxTokens nullable", () => {
  const b = clampBudget(SCORING_POLICY);
  assert.deepEqual(b, DEFAULT_CONTEXT_BUDGET, "no argument means the policy budget");

  const max = Math.min(SCORING_POLICY.pool.max, SEARCH_LIMIT_MAX);
  assert.equal(clampBudget(SCORING_POLICY, { limit: 0 }).limit, 1);
  assert.equal(clampBudget(SCORING_POLICY, { limit: -5 }).limit, 1);
  assert.equal(clampBudget(SCORING_POLICY, { limit: 1 }).limit, 1);
  assert.equal(clampBudget(SCORING_POLICY, { limit: max + 1 }).limit, max);
  assert.equal(clampBudget(SCORING_POLICY, { limit: 10_000 }).limit, max);
  assert.equal(clampBudget(SCORING_POLICY, { limit: 3.7 }).limit, 3, "a fractional limit is truncated, not rounded up");
  assert.equal(clampBudget(SCORING_POLICY, { limit: Number.NaN }).limit, DEFAULT_CONTEXT_BUDGET.limit);
  assert.equal(clampBudget(SCORING_POLICY, { limit: "7" as unknown as number }).limit, DEFAULT_CONTEXT_BUDGET.limit);

  // maxChars may never be so small that not even one record fits.
  assert.equal(MIN_CONTEXT_CHARS_PER_RECORD, MIN_CHARS_PER_RECORD, "the floor must be derived from the v1 caps");
  for (const requested of [0, -1, 1, MIN_CHARS_PER_RECORD - 1]) {
    assert.equal(clampBudget(SCORING_POLICY, { maxChars: requested }).maxChars, MIN_CHARS_PER_RECORD);
  }
  assert.equal(clampBudget(SCORING_POLICY, { maxChars: MIN_CHARS_PER_RECORD }).maxChars, MIN_CHARS_PER_RECORD);
  assert.equal(clampBudget(SCORING_POLICY, { maxChars: 10_000 }).maxChars, 10_000);
  assert.equal(
    clampBudget(SCORING_POLICY, { maxChars: Number.MAX_SAFE_INTEGER }).maxChars,
    SCORING_POLICY.budget.maxChars * SCORING_POLICY.budgetCeiling.maxCharsFactor,
  );
  assert.equal(clampBudget(SCORING_POLICY, { maxChars: Number.NaN }).maxChars, DEFAULT_CONTEXT_BUDGET.maxChars);

  // maxTokens stays nullable and only accepts a positive integer.
  assert.equal(clampBudget(SCORING_POLICY, {}).maxTokens, null);
  assert.equal(clampBudget(SCORING_POLICY, { maxTokens: null }).maxTokens, null);
  assert.equal(clampBudget(SCORING_POLICY, { maxTokens: undefined }).maxTokens, null);
  assert.equal(clampBudget(SCORING_POLICY, { maxTokens: 1500 }).maxTokens, 1500);
  assert.equal(clampBudget(SCORING_POLICY, { maxTokens: 1500.9 }).maxTokens, 1500);
  for (const junk of [0, -1, Number.NaN, "900", {} as unknown as number]) {
    assert.equal(clampBudget(SCORING_POLICY, { maxTokens: junk as number }).maxTokens, null, `maxTokens ${String(junk)}`);
  }
  // A partial request inherits every unspecified field from the policy.
  const partial = clampBudget(SCORING_POLICY, { limit: 2 });
  assert.equal(partial.limit, 2);
  assert.equal(partial.maxChars, DEFAULT_CONTEXT_BUDGET.maxChars);
  assert.equal(partial.maxTokens, null);
});

test("contextBudgetFromEnv reads the three documented names and ignores junk", () => {
  assert.equal(BLACKBIRD_LIMIT_ENV, "BLACKBIRD_LIMIT");
  assert.equal(BLACKBIRD_MAX_CHARS_ENV, "BLACKBIRD_MAX_CHARS");
  assert.equal(BLACKBIRD_MAX_TOKENS_ENV, "BLACKBIRD_MAX_TOKENS");

  const all = contextBudgetFromEnv(
    { BLACKBIRD_LIMIT: "8", BLACKBIRD_MAX_CHARS: "6000", BLACKBIRD_MAX_TOKENS: "2000" },
    SCORING_POLICY,
  );
  assert.deepEqual(all, { limit: 8, maxChars: 6000, maxTokens: 2000 });

  // Every value is still clamped: the env cannot widen the policy past its range.
  assert.equal(contextBudgetFromEnv({ BLACKBIRD_LIMIT: "9999" }, SCORING_POLICY).limit, SEARCH_LIMIT_MAX);
  assert.equal(contextBudgetFromEnv({ BLACKBIRD_MAX_CHARS: "1" }, SCORING_POLICY).maxChars, MIN_CHARS_PER_RECORD);
  assert.equal(contextBudgetFromEnv({ BLACKBIRD_MAX_TOKENS: "-4" }, SCORING_POLICY).maxTokens, null);

  // Absent, empty or unparseable means "use the default", never "fail the search".
  assert.deepEqual(contextBudgetFromEnv({}, SCORING_POLICY), DEFAULT_CONTEXT_BUDGET);
  assert.deepEqual(contextBudgetFromEnv(undefined, SCORING_POLICY), DEFAULT_CONTEXT_BUDGET);
  assert.deepEqual(contextBudgetFromEnv({ BLACKBIRD_LIMIT: "  " }, SCORING_POLICY), DEFAULT_CONTEXT_BUDGET);
  assert.deepEqual(contextBudgetFromEnv({ BLACKBIRD_LIMIT: "abc" }, SCORING_POLICY), DEFAULT_CONTEXT_BUDGET);
  assert.deepEqual(contextBudgetFromEnv({ BLACKBIRD_MAX_TOKENS: "" }, SCORING_POLICY), DEFAULT_CONTEXT_BUDGET);
  // Surrounding whitespace is tolerated, as it is on every other env read here.
  assert.equal(contextBudgetFromEnv({ BLACKBIRD_LIMIT: " 7 " }, SCORING_POLICY).limit, 7);
});
