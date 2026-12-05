/**
 * Stability classification and deterministic freshness decay (TASK.md §3, §17,
 * contract module `freshness.ts`).
 *
 * Two rules are load-bearing here and each has a counter-test: the three
 * half-lives are STRICTLY ORDERED (so a volatile record really does decay
 * faster than a durable one), and the classifier is a TABLE (so its behaviour
 * can be enumerated from the table itself instead of being trusted as prose).
 *
 * Freshness affects ranking ONLY. Nothing in this module can produce a status:
 * `freshnessScore` returns a number and `classifyStability` returns one of three
 * closed strings, and the test below asserts that explicitly by checking the
 * return types and the absence of any status-shaped value.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_STABILITY,
  FRESHNESS_BANDS,
  FRESHNESS_HALF_LIFE_DAYS,
  FRESHNESS_UNKNOWN_SCORE,
  STABILITY_KEYWORDS,
  STABILITY_PRECEDENCE,
  STABILITY_VALUES,
  classifyStability,
  freshnessBand,
  freshnessScore,
  isStability,
} from "../src/core/freshness.ts";
import { SCORING_POLICY } from "../src/core/policy.ts";

const NOW = "2026-10-04T00:00:00.000Z";
const DAY_MS = 86_400_000;

/** `daysAgo` as an ISO stamp relative to NOW, on exact day boundaries. */
function daysAgo(days: number): string {
  return new Date(Date.parse(NOW) - days * DAY_MS).toISOString();
}

test("the vocabulary is exactly the three closed values, default normal", () => {
  assert.deepEqual([...STABILITY_VALUES], ["durable", "normal", "volatile"]);
  assert.equal(DEFAULT_STABILITY, "normal");
  assert.ok(STABILITY_VALUES.includes(DEFAULT_STABILITY));
  assert.deepEqual([...FRESHNESS_BANDS], ["recent", "aging", "stale"]);

  for (const value of ["durable", "normal", "volatile"]) {
    assert.equal(isStability(value), true);
  }
  for (const value of ["durable ", "", null, undefined, 3, {}, "DURABLE"]) {
    assert.equal(isStability(value), false);
  }
});

test("half-lives are strictly ordered volatile << normal << durable", () => {
  const { volatile, normal, durable } = FRESHNESS_HALF_LIFE_DAYS;
  assert.ok(volatile < normal, `volatile ${volatile} must decay faster than normal ${normal}`);
  assert.ok(normal < durable, `normal ${normal} must decay faster than durable ${durable}`);
  // "Much smaller" for durable (TASK §3), not merely "smaller".
  assert.ok(durable / normal >= 10, `durable half-life is only ${durable / normal}x normal`);
  assert.ok(normal / volatile >= 5, `normal half-life is only ${normal / volatile}x volatile`);
  for (const [name, value] of Object.entries(FRESHNESS_HALF_LIFE_DAYS)) {
    assert.ok(Number.isFinite(value) && value > 0, `${name} half-life must be a positive number`);
  }
});

test("the score is 1 at age 0, exactly 0.5 at one half-life and halves again after", () => {
  for (const stability of STABILITY_VALUES) {
    const half = FRESHNESS_HALF_LIFE_DAYS[stability];
    const at = (days: number) => freshnessScore(daysAgo(days), stability, NOW);
    assert.equal(at(0), 1, `${stability}: brand new record is not 1`);
    assert.ok(Math.abs(at(half) - 0.5) < 1e-12, `${stability}: not 0.5 at one half-life (${at(half)})`);
    assert.ok(Math.abs(at(half * 2) - 0.25) < 1e-12, `${stability}: not 0.25 at two half-lives (${at(half * 2)})`);
  }
});

test("the score is always finite and inside [0,1], and strictly decreases with age", () => {
  for (const stability of STABILITY_VALUES) {
    const half = FRESHNESS_HALF_LIFE_DAYS[stability];
    let previous = 1.0000001;
    for (let day = 0; day <= half * 12; day += Math.max(1, half / 8)) {
      const score = freshnessScore(daysAgo(day), stability, NOW);
      assert.ok(Number.isFinite(score), `${stability}: non-finite at ${day}d`);
      assert.ok(score >= 0 && score <= 1, `${stability}: ${score} outside [0,1] at ${day}d`);
      assert.ok(score < previous, `${stability}: not strictly decreasing at ${day}d`);
      previous = score;
    }
    // Far past any half-life the score stays a legal number, never NaN.
    const ancient = freshnessScore(daysAgo(half * 1000), stability, NOW);
    assert.ok(Number.isFinite(ancient) && ancient >= 0 && ancient <= 1);
  }
});

test("a durable record decays far slower than a volatile one of the same age", () => {
  const old = daysAgo(90);
  const durable = freshnessScore(old, "durable", NOW);
  const normal = freshnessScore(old, "normal", NOW);
  const volatile = freshnessScore(old, "volatile", NOW);
  assert.ok(volatile < normal, `volatile ${volatile} must be below normal ${normal} at 90d`);
  assert.ok(normal < durable, `normal ${normal} must be below durable ${durable} at 90d`);
  assert.ok(durable / volatile >= 100, `durable is only ${durable / volatile}x volatile at 90d`);
  // The volatile record has effectively fallen out of the fresh band while the
  // durable one has barely moved: that is TASK §3's whole point.
  assert.equal(freshnessBand(durable), "recent");
  assert.equal(freshnessBand(volatile), "stale");
});

test("an unparseable or absent timestamp returns the documented neutral value", () => {
  // Measured on this host (node v24.20.0): V8's legacy date parser accepts some
  // strings that look like junk. Only strings that REALLY parse to NaN belong in
  // this list, and the precondition is asserted so the fixture cannot rot.
  const junk = ["", "   ", "not-a-date", "2026-13-45T99:99:99Z", "yesterday", "0x10", "1e999", "null"];
  for (const value of junk) {
    assert.ok(Number.isNaN(Date.parse(value)), `fixture ${JSON.stringify(value)} is actually parseable by V8`);
    for (const stability of STABILITY_VALUES) {
      const score = freshnessScore(value, stability, NOW);
      assert.ok(Number.isFinite(score), `${JSON.stringify(value)} produced ${score}`);
      assert.equal(score, FRESHNESS_UNKNOWN_SCORE, `${JSON.stringify(value)} is not the neutral value`);
    }
  }
  // Neutral means "no opinion": the band cut points put it in `aging`.
  assert.equal(FRESHNESS_UNKNOWN_SCORE, 0.5);
  assert.equal(freshnessBand(FRESHNESS_UNKNOWN_SCORE), "aging");
  // A non-string is contained too.
  assert.equal(freshnessScore(undefined as unknown as string, "normal", NOW), FRESHNESS_UNKNOWN_SCORE);
});

test("a leniently-parsed timestamp decays like any other, it does not become neutral", () => {
  // V8 reads "0" as 2000-01-01 and rolls "2026-02-30" over to 2026-03-02, which
  // is ~216 days before NOW. Both must DECAY, not fall back to the neutral value:
  // the neutral value exists for an UNREADABLE stamp, and using it for a stamp
  // that was read would hide a real age.
  assert.equal(Number.isNaN(Date.parse("0")), false);
  const zero = freshnessScore("0", "normal", NOW);
  assert.ok(zero > 0 && zero < FRESHNESS_UNKNOWN_SCORE, `"0" produced ${zero}`);
  const parsedRoll = Date.parse("2026-02-30");
  const expected = Math.pow(0.5, (Date.parse(NOW) - parsedRoll) / 86_400_000 / FRESHNESS_HALF_LIFE_DAYS.normal);
  assert.equal(freshnessScore("2026-02-30", "normal", NOW), expected, "the decay formula was not applied as documented");
  assert.notEqual(freshnessScore("2026-02-30", "normal", NOW), FRESHNESS_UNKNOWN_SCORE);
});

test("a timestamp in the future scores 1, and a string `now` equals a Date `now`", () => {
  assert.equal(freshnessScore(daysAgo(-5), "normal", NOW), 1);
  assert.equal(freshnessScore(daysAgo(-5), "volatile", NOW), 1);
  assert.equal(freshnessScore(NOW, "normal", new Date(NOW)), 1);
  assert.equal(
    freshnessScore(daysAgo(3), "normal", NOW),
    freshnessScore(daysAgo(3), "normal", new Date(Date.parse(NOW))),
  );
});

test("the keyword table is exported, and every keyword classifies its own class", () => {
  for (const stability of ["durable", "volatile"] as const) {
    const vocabulary = STABILITY_KEYWORDS[stability];
    assert.ok(Array.isArray(vocabulary) && vocabulary.length > 0, `${stability} vocabulary is empty`);
    for (const keyword of vocabulary) {
      assert.equal(typeof keyword, "string");
      assert.notEqual(keyword.trim(), "", "empty keyword in the table");
      // The table is the classifier's whole vocabulary: each entry must classify
      // a synthetic title of that keyword, on its own.
      const classified = classifyStability({ title: `this record is about ${keyword} only` });
      assert.equal(classified, stability, `keyword ${JSON.stringify(keyword)} did not classify as ${stability}`);
    }
  }
});

test("the classifier is deterministic and never throws, on junk included", () => {
  const samples: Array<Record<string, unknown>> = [
    {},
    { kind: "fact", title: "", body: "" },
    { kind: "constraint", title: "invariant: never auto-delete by age" },
    { kind: "fix", title: "workaround for the runtime version pin" },
    { kind: 7, title: null, body: undefined },
    { kind: "snapshot", title: "v2.0.22 runtime behaviour", body: "configuration of the api" },
  ];
  for (const sample of samples) {
    const first = classifyStability(sample as { kind?: string; title?: string; body?: string });
    const second = classifyStability(sample as { kind?: string; title?: string; body?: string });
    assert.equal(first, second, `not deterministic for ${JSON.stringify(sample)}`);
    assert.equal(isStability(first), true, `returned a non-stability: ${String(first)}`);
  }
  // JUNK never reaches the vocabulary and falls back to the default.
  assert.equal(classifyStability({}), DEFAULT_STABILITY);
  assert.equal(classifyStability({ title: "zzz qqq" }), DEFAULT_STABILITY);
});

test("the documented precedence is honoured: title first, then kind, then body", () => {
  // A durable marker in the writer's own label outranks a volatile marker:
  // the durable vocabulary names the KIND of knowledge, the volatile vocabulary
  // names an artefact mentioned inside it.
  assert.equal(STABILITY_PRECEDENCE[0], "durable");
  assert.equal(STABILITY_PRECEDENCE[1], "volatile");
  const both = classifyStability({ title: "architectural invariant recorded for runtime version v2.0.22" });
  assert.equal(both, "durable", `precedence broken, got ${both}`);

  // A volatile marker in the title beats a durable marker buried in the prose
  // body: the body is free text and is consulted only after the label is silent.
  const titleVolatile = classifyStability({
    title: "runtime workaround for version 2.0.22",
    body: "this is an architectural invariant, always true",
  });
  assert.equal(titleVolatile, "volatile", `precedence broken, got ${titleVolatile}`);

  // With a silent title, the body decides before the default.
  assert.equal(classifyStability({ title: "zzz", body: "temporary workaround for the runtime configuration" }), "volatile");
  assert.equal(classifyStability({ title: "zzz", body: "an invariant that always holds" }), "durable");

  // kind is consulted after the title but before the body.
  assert.equal(classifyStability({ kind: "constraint", title: "zzz" }), "durable");
  assert.equal(classifyStability({ kind: "fix", title: "zzz" }), "volatile");
  assert.equal(
    classifyStability({ kind: "constraint", title: "zzz", body: "temporary workaround that always fails" }),
    "durable",
    "kind outranks the body",
  );
});

test("the bands use the policy cut points and are contiguous and total", () => {
  assert.equal(SCORING_POLICY.freshness.recent, 0.6);
  assert.equal(SCORING_POLICY.freshness.stale, 0.25);
  assert.ok(SCORING_POLICY.freshness.recent > SCORING_POLICY.freshness.stale);
  assert.equal(freshnessBand(1), "recent");
  assert.equal(freshnessBand(SCORING_POLICY.freshness.recent), "recent", "the cut point itself counts as recent");
  assert.equal(freshnessBand(SCORING_POLICY.freshness.stale), "aging", "the stale cut point itself is still aging");
  assert.equal(freshnessBand(0.5), "aging");
  assert.equal(freshnessBand(0), "stale");
  // Out-of-range and junk inputs stay inside the closed enum.
  for (const value of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.ok(FRESHNESS_BANDS.includes(freshnessBand(value)), `${String(value)} left the enum`);
  }
});

test("freshness can only produce a number or a stability name: it cannot imply a status", () => {
  // Freshness affects ranking ONLY (TASK §17). The return surface is closed, so
  // no caller can read a status out of it, let alone write one.
  const scores = [freshnessScore(daysAgo(1), "normal", NOW), freshnessScore("junk", "normal", NOW)];
  for (const score of scores) assert.equal(typeof score, "number");
  const names = [classifyStability({ title: "invariant" }), classifyStability({ title: "version pin" })];
  for (const name of names) assert.equal(isStability(name), true);
  assert.equal(STABILITY_VALUES.some((s) => /PROVEN|UNPROVEN|BLOCKED|SUPERSEDED/.test(s)), false);
});
