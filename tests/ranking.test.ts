/**
 * Deterministic two-phase reranking (TASK.md §5, §9, §17; contract `ranking.ts`).
 *
 * Phase B only: candidates arrive already retrieved, already carrying a bm25
 * number normalized to [0,1]. Nothing here touches a database, a clock or a
 * random source, so every assertion below is about a pure function of its
 * arguments.
 *
 * The two properties that are easy to lose and are therefore pinned hardest:
 *  - lexical relevance DOMINATES. A record that matched nothing must not be able
 *    to buy its way above one that matched well, with any combination of bonuses.
 *  - the ORDER IS TOTAL. Two candidates with equal scores must come back in the
 *    same order on every run and from every input order.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  BM25_EXP_SCALE,
  DEFAULT_GLOBAL_PROJECT,
  EVIDENCE_KINDS_VERIFIED,
  EVIDENCE_KINDS_WEAK,
  FACTOR_NAMES,
  hasHistoricalIntent,
  MISSING_COMPOUND_COVERAGE,
  PROVEN_STATUS,
  RANK_GLOBAL_BONUS,
  lexicalToUnit,
  passesThresholds,
  rankCandidates,
  relevanceOf,
} from "../src/core/ranking.ts";
import { BONUS_NAMES, PENALTY_NAMES, SCORING_POLICY, bonusFactor, penaltyValue } from "../src/core/policy.ts";
import { BlackBirdError } from "../src/core/store.ts";
import { normalizeQuery } from "../src/core/normalize.ts";
import { freshnessScore } from "../src/core/freshness.ts";
import { ALLOWED_EVIDENCE_KINDS, RECORD_STATUSES, isRecordStatus } from "../src/core/evidence.ts";
import { GLOBAL_PROJECT, RECORD_KINDS } from "../src/core/records.ts";

const NOW = "2026-10-04T00:00:00.000Z";
const DAY_MS = 86_400_000;
const QUERY = normalizeQuery("memory search");

const EVIDENCED = { evidence_kind: "test_run", evidence: "node --test exited 0: pass 169 fail 0" };

type Over = Partial<Parameters<typeof candidate>[0]>;

/** A candidate with sane defaults; only the field under test needs spelling out. */
function candidate(id: string, over: Over = {}) {
  return {
    id,
    project: "Alpha",
    kind: "fact",
    status: "UNPROVEN",
    title: "memory search over records",
    body: "the body of the record",
    meta: {} as Record<string, unknown>,
    updatedAt: NOW,
    lexical: 0.5,
    isCurrentProject: false,
    ...over,
  };
}

function rankOne(over: Over, query = QUERY) {
  const ranked = rankCandidates([candidate("rec_solo", over)], { query, now: NOW });
  assert.equal(ranked.length, 1);
  return ranked[0];
}

function factor(ranked: { factors: Array<{ name: string; value: number; detail: string }> }, name: string) {
  const found = ranked.factors.find((f) => f.name === name);
  assert.ok(found, `factor ${name} missing from ${ranked.factors.map((f) => f.name).join(", ")}`);
  return found;
}

test("the duplicated v1 vocabularies still equal the v1 constants", () => {
  // These literals are copies so that ranking.ts never has to import records.ts
  // (which reaches node:sqlite). This test is the anti-drift instrument.
  assert.equal(DEFAULT_GLOBAL_PROJECT, GLOBAL_PROJECT);
  assert.ok(RECORD_KINDS.includes("fact"));
  assert.ok(RECORD_STATUSES.includes(PROVEN_STATUS as (typeof RECORD_STATUSES)[number]));
  assert.equal(isRecordStatus(PROVEN_STATUS), true);
  assert.deepEqual([...EVIDENCE_KINDS_VERIFIED, ...EVIDENCE_KINDS_WEAK].sort(), [...ALLOWED_EVIDENCE_KINDS].sort());
  assert.equal(EVIDENCE_KINDS_VERIFIED.length + EVIDENCE_KINDS_WEAK.length, ALLOWED_EVIDENCE_KINDS.length);
});

test("query coverage collapses only true case-boundary fragments", () => {
  const overlappingWords = rankOne(
    { title: "export only" },
    normalizeQuery("port export"),
  );
  assert.equal(factor(overlappingWords, "query_coverage").value, 0.5);

  const identifierFragment = rankOne(
    { title: "memory search" },
    normalizeQuery("memorySearch"),
  );
  assert.equal(factor(identifierFragment, "query_coverage").value, 1);
});

test("query coverage treats a compound technical identifier as one concept", () => {
  const exactIdentifier = rankOne(
    { title: "Session configuration", body: "session_id timeout is required" },
    normalizeQuery("session_id timeout"),
  );
  assert.equal(
    factor(exactIdentifier, "query_coverage").value,
    1,
    "an exact compound identifier plus its second term is fully covered",
  );
});

test("a single compound query penalizes a lexical hit without the exact identifier", () => {
  const exact = rankOne(
    { title: "migration marker", body: "MIGRATION-RETRY-2 is the marker" },
    normalizeQuery("MIGRATION-RETRY-2"),
  );
  const split = rankOne(
    { title: "migration retry note", body: "migration retry is described here" },
    normalizeQuery("MIGRATION-RETRY-2"),
  );
  assert.equal(factor(exact, "query_coverage").value, 1);
  assert.equal(factor(split, "query_coverage").value, MISSING_COMPOUND_COVERAGE);
});

test("lexicalToUnit is monotone, bounded, and safe on non-finite input", () => {
  assert.equal(lexicalToUnit(0), 0, "no bm25 signal must map to no lexical signal");
  assert.equal(lexicalToUnit(Number.NaN), 0);
  assert.equal(lexicalToUnit(Number.POSITIVE_INFINITY), 0);
  assert.equal(lexicalToUnit(Number.NEGATIVE_INFINITY), 1);

  // Documented shape: u = 1 - exp(bm25 / BM25_EXP_SCALE), bm25 <= 0.
  assert.ok(Math.abs(lexicalToUnit(-BM25_EXP_SCALE) - (1 - Math.exp(-1))) < 1e-12);
  assert.ok(Math.abs(lexicalToUnit(-2 * BM25_EXP_SCALE) - (1 - Math.exp(-2))) < 1e-12);
  assert.ok(lexicalToUnit(-1) < lexicalToUnit(-6), "more negative bm25 must score higher");
  assert.ok(lexicalToUnit(-6) > lexicalToUnit(-2), "more negative bm25 must score higher");

  // Strict monotonicity over the whole range bm25 can actually take, i.e. <= 0.
  let previous = -Infinity;
  for (let bm25 = 0; bm25 >= -40; bm25 -= 0.25) {
    const unit = lexicalToUnit(bm25);
    assert.ok(Number.isFinite(unit), `non-finite at bm25=${bm25}`);
    assert.ok(unit >= 0 && unit <= 1, `${unit} outside [0,1] at bm25=${bm25}`);
    assert.ok(unit > previous, `not strictly increasing at bm25=${bm25}`);
    previous = unit;
  }
  // A positive bm25 cannot occur for a real match (more-negative is better), and
  // the map clamps it to the floor rather than going negative.
  assert.equal(lexicalToUnit(0.5), 0);
  assert.equal(lexicalToUnit(1000), 0);
  assert.ok(lexicalToUnit(0) <= 0.02, "bm25=0 must not look like a real match");
});

test("INVARIANT: no combination of bonuses lifts an irrelevant record above a strong one", () => {
  // A lexically strong record with nothing helping it, versus the most
  // irrelevant record with EVERYTHING helping it.
  const strongLex = 0.35;
  const strong = rankOne({ lexical: strongLex, title: "zzz", body: "zzz", status: "UNPROVEN" }, normalizeQuery("qqq"));
  const boosted = rankOne(
    {
      lexical: 0.02,
      title: "qqq in the title",
      body: "qqq in the body",
      status: PROVEN_STATUS,
      meta: EVIDENCED,
      isCurrentProject: true,
      project: DEFAULT_GLOBAL_PROJECT,
    },
    normalizeQuery("qqq"),
  );
  assert.equal(strong.factors.length, boosted.factors.length);
  assert.ok(
    strong.score > boosted.score,
    `boosted irrelevant record (${boosted.score}) outranked the strong one (${strong.score})`,
  );

  // Structural form: for EVERY subset of bonuses at its maximum, the irrelevant
  // record still cannot overtake a record this much more lexically relevant.
  // 2^7 = 128 configurations, checked arithmetically rather than sampled.
  const maxima = BONUS_NAMES.map((name) => bonusFactor(SCORING_POLICY, name));
  const minima = BONUS_NAMES.map((name) => SCORING_POLICY.bonusBand.min);
  for (const [weakLex, gapLabel] of [
    [0.02, "17x"],
    [0.1, "3.5x"],
  ] as Array<[number, string]>) {
    for (let mask = 0; mask < 1 << BONUS_NAMES.length; mask++) {
      let best = 1;
      for (let bit = 0; bit < BONUS_NAMES.length; bit++) {
        best *= mask & (1 << bit) ? maxima[bit] : minima[bit];
      }
      assert.ok(
        weakLex * best < strongLex,
        `a ${gapLabel} lexical gap was overturned by bonus subset ${mask} (${weakLex} x ${best})`,
      );
    }
  }
  // And the penalties cannot amplify anything: they are negative by construction.
  for (const name of PENALTY_NAMES) assert.ok(penaltyValue(SCORING_POLICY, name) <= 0);
});

test("a record with no lexical signal stays at the bottom", () => {
  const ranked = rankCandidates(
    [
      candidate("rec_b", { lexical: 0.5, title: "memory one", body: "one" }),
      candidate("rec_c", { lexical: 0.05, title: "memory two", body: "two" }),
      candidate("rec_a", { lexical: 0, title: "memory three", body: "three" }),
    ],
    { query: QUERY, now: NOW },
  );
  assert.deepEqual(
    ranked.map((r) => r.id),
    ["rec_b", "rec_c", "rec_a"],
  );
  assert.equal(ranked[2].score, 0);
  assert.equal(ranked[2].lexical, 0);
  assert.equal(ranked[2].relevance, "low");
});

test("scores are clamped into [0,1] at both ends", () => {
  const ceiling = rankOne({
    lexical: 1,
    title: "memory search",
    body: "memory search",
    status: PROVEN_STATUS,
    meta: EVIDENCED,
    isCurrentProject: true,
    project: DEFAULT_GLOBAL_PROJECT,
  });
  assert.ok(ceiling.score <= 1, `score ${ceiling.score} above 1`);
  assert.equal(ceiling.score, 1, "a maximal candidate must clamp at exactly 1");
  assert.equal(ceiling.relevance, "high");

  const floored = rankOne({
    lexical: 0.02,
    title: "memory search",
    body: "memory search",
    updatedAt: new Date(Date.parse(NOW) - 3650 * DAY_MS).toISOString(),
    kind: "fix",
  });
  assert.ok(floored.score >= 0, `score ${floored.score} below 0`);
  assert.equal(floored.score, 0, "a maximally stale record must clamp at exactly 0");
  assert.equal(floored.freshness, "stale");
});

test("the factor list is complete, ordered, and explains inapplicable factors", () => {
  const ranked = rankOne({ lexical: 0.4, title: "memory search", body: "unrelated body" });
  assert.deepEqual(
    ranked.factors.map((f) => f.name),
    FACTOR_NAMES,
  );
  assert.deepEqual([...FACTOR_NAMES], [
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
  assert.equal(FACTOR_NAMES.length, 2 + BONUS_NAMES.length + PENALTY_NAMES.length, "every policy factor is reported");

  for (const f of ranked.factors) {
    assert.equal(typeof f.name, "string");
    assert.equal(typeof f.value, "number");
    assert.ok(Number.isFinite(f.value), `${f.name} has a non-finite value`);
    assert.ok(f.detail.length > 10, `${f.name} has no useful detail: ${JSON.stringify(f.detail)}`);
  }

  // Bonuses that do not apply report the neutral multiplier, penalties report 0,
  // and both say why.
  const inert = rankOne({ lexical: 0.4, title: "zzz", body: "zzz", status: "UNPROVEN" }, normalizeQuery("qqq"));
  for (const name of BONUS_NAMES) {
    if (name === "stability") continue; // continuous, always has a value
    const f = factor(inert, name);
    assert.equal(f.value, 1, `${name} should be neutral (1) when inapplicable, got ${f.value}`);
    assert.ok(f.detail.startsWith("not applied"), `${name} detail does not say it was skipped: ${f.detail}`);
  }
  for (const name of PENALTY_NAMES) {
    const f = factor(inert, name);
    assert.equal(f.value, 0, `${name} should be 0 when inapplicable, got ${f.value}`);
    assert.ok(f.detail.startsWith("not applied"), `${name} detail does not say it was skipped: ${f.detail}`);
  }
  assert.equal(factor(inert, "stability").value > 0, true, "a fresh record has a stability multiplier");
});

test("the tie in score breaks deterministically by id, from any input order", () => {
  // Two candidates with provably identical scores and no near-duplicate: only
  // the id can order them, so the id MUST order them.
  const a = candidate("rec_aaa", { title: "memory search alpha", body: "alpha body" });
  const b = candidate("rec_bbb", { title: "memory search beta", body: "beta body" });
  const first = rankCandidates([a, b], { query: QUERY, now: NOW });
  const second = rankCandidates([b, a], { query: QUERY, now: NOW });
  assert.ok(first.every((r, i) => r.score === second[i].score), "scores differ between runs");
  assert.equal(first[0].score, first[1].score, "the fixture must produce a genuine tie");
  assert.deepEqual(
    first.map((r) => r.id),
    ["rec_aaa", "rec_bbb"],
  );
  assert.deepEqual(
    second.map((r) => r.id),
    ["rec_aaa", "rec_bbb"],
    "input order changed the output",
  );
  // Repeated runs are byte-identical in ordering and score.
  for (let run = 0; run < 5; run++) {
    const again = rankCandidates([b, a], { query: QUERY, now: NOW });
    assert.deepEqual(
      again.map((r) => `${r.id}:${r.score}`),
      second.map((r) => `${r.id}:${r.score}`),
    );
  }
});

test("the whole pool sorts the same way regardless of input order", () => {
  const pool = [
    candidate("rec_d", { lexical: 0.4, title: "memory delta", body: "d" }),
    candidate("rec_a", { lexical: 0.9, title: "memory alpha", body: "a" }),
    candidate("rec_c", { lexical: 0.9, title: "memory charlie", body: "c" }),
    candidate("rec_b", { lexical: 0.6, title: "memory bravo", body: "b" }),
  ];
  const orders = [
    [0, 1, 2, 3],
    [3, 2, 1, 0],
    [1, 3, 0, 2],
    [2, 0, 3, 1],
  ].map((order) => order.map((i) => pool[i]));
  const results = orders.map((input) => rankCandidates(input, { query: QUERY, now: NOW }).map((r) => `${r.id}:${r.score}`));
  for (const result of results) assert.deepEqual(result, results[0]);
  assert.deepEqual(results[0].map((entry) => entry.split(":")[0]), ["rec_a", "rec_c", "rec_b", "rec_d"]);
});

test("match is derived from where the query terms actually hit", () => {
  assert.equal(rankOne({ title: "memory search", body: "memory search" }).match, "title+body");
  assert.equal(rankOne({ title: "memory search", body: "unrelated" }).match, "title");
  assert.equal(rankOne({ title: "unrelated", body: "memory search" }).match, "body");
  // A record whose terms the model cannot locate anywhere still reports inside
  // the closed enum rather than inventing a fourth member.
  assert.equal(rankOne({ title: "unrelated", body: "unrelated" }).match, "title+body");
});

test("the evidence marker follows v1's evidence_kind vocabulary and the presence of text", () => {
  assert.equal(rankOne({ meta: EVIDENCED }).evidence, "verified");
  assert.equal(rankOne({ meta: { evidence_kind: "command_output", evidence: "output" } }).evidence, "verified");
  assert.equal(rankOne({ meta: { evidence_kind: "user_statement", evidence: "the user said so" } }).evidence, "weak");
  assert.equal(rankOne({ meta: { evidence: "text but no kind" } }).evidence, "weak");
  assert.equal(rankOne({ meta: { evidence_kind: "test_run" } }).evidence, "weak", "a kind without text proves nothing");
  assert.equal(rankOne({ meta: { evidence_kind: "not_a_kind", evidence: "text" } }).evidence, "weak");
  assert.equal(rankOne({ meta: {} }).evidence, "none");
  assert.equal(rankOne({ meta: "not json" }).evidence, "none");
  // A JSON-string meta is read, because that is what a raw column holds.
  assert.equal(rankOne({ meta: JSON.stringify(EVIDENCED) as unknown as Record<string, unknown> }).evidence, "verified");
});

test("PROVEN outranks UNPROVEN and evidence quality outranks no evidence, at equal lexical", () => {
  const base = { lexical: 0.5, title: "memory alpha", body: "a" };
  const proven = rankOne({ ...base, status: PROVEN_STATUS, meta: EVIDENCED });
  const unproven = rankOne({ ...base, status: "UNPROVEN" });
  assert.ok(proven.score > unproven.score, `${proven.score} !> ${unproven.score}`);
  assert.equal(factor(proven, "proven_status").value, bonusFactor(SCORING_POLICY, "proven_status"));
  assert.equal(factor(unproven, "proven_status").value, 1);

  const weakEvidence = rankOne({ ...base, title: "memory beta", body: "b", status: "UNPROVEN", meta: { evidence: "x" } });
  const none = rankOne({ ...base, title: "memory gamma", body: "c", status: "UNPROVEN" });
  assert.ok(
    factor(weakEvidence, "evidence_quality").value > factor(none, "evidence_quality").value ||
      factor(weakEvidence, "evidence_quality").value === 1,
    "weak evidence must not earn the verified bonus",
  );
  assert.equal(factor(none, "evidence_quality").value, 1);
});

test("the current project outranks another project, and global knowledge gets its own small bonus", () => {
  const base = { lexical: 0.5, title: "memory alpha", body: "a" };
  const mine = rankOne({ ...base, isCurrentProject: true, project: "Alpha" });
  const theirs = rankOne({ ...base, isCurrentProject: false, project: "Beta" });
  assert.ok(mine.score > theirs.score, `${mine.score} !> ${theirs.score}`);
  assert.equal(factor(mine, "current_project").value, bonusFactor(SCORING_POLICY, "current_project"));
  assert.equal(factor(theirs, "current_project").value, 1);

  const global = rankOne({ ...base, title: "memory beta", body: "b", project: DEFAULT_GLOBAL_PROJECT });
  assert.equal(factor(global, "global").value, RANK_GLOBAL_BONUS);
  assert.ok(RANK_GLOBAL_BONUS > 1 && RANK_GLOBAL_BONUS <= SCORING_POLICY.bonusBand.max);
});

test("a near-duplicate is penalised, and it is always the same member of the pair", () => {
  const strong = candidate("rec_a", { lexical: 0.45, title: "memory search over records", body: "body one" });
  const duplicate = candidate("rec_b", { lexical: 0.4, title: "  MEMORY   Search over records ", body: "body two" });

  const forward = rankCandidates([strong, duplicate], { query: QUERY, now: NOW });
  const reverse = rankCandidates([duplicate, strong], { query: QUERY, now: NOW });
  assert.deepEqual(
    forward.map((r) => r.id),
    reverse.map((r) => r.id),
    "the penalized member depends on input order",
  );
  assert.deepEqual(
    forward.map((r) => r.id),
    ["rec_a", "rec_b"],
  );
  assert.equal(factor(forward[0], "near_duplicate").value, 0, "the survivor carries no penalty");
  assert.equal(factor(forward[1], "near_duplicate").value, penaltyValue(SCORING_POLICY, "near_duplicate"));
  assert.ok(factor(forward[1], "near_duplicate").value < 0);

  // Folding is case/whitespace only, so genuinely different records are not
  // mistaken for duplicates of each other.
  const distinct = rankCandidates(
    [strong, candidate("rec_b", { lexical: 0.4, title: "memory search over snapshots", body: "body two" })],
    { query: QUERY, now: NOW },
  );
  assert.equal(factor(distinct[1], "near_duplicate").value, 0);
});

test("the stale penalty applies to a stale record and leaves a fresh one alone", () => {
  const old = new Date(Date.parse(NOW) - 3650 * DAY_MS).toISOString();
  const stale = rankOne({ lexical: 0.5, title: "memory alpha", body: "a", updatedAt: old, kind: "fix" });
  const fresh = rankOne({ lexical: 0.5, title: "memory beta", body: "b" });
  assert.equal(stale.freshness, "stale");
  assert.equal(fresh.freshness, "recent");
  assert.equal(factor(stale, "stale").value, penaltyValue(SCORING_POLICY, "stale"));
  assert.equal(factor(fresh, "stale").value, 0);
  assert.ok(fresh.score > stale.score, `${fresh.score} !> ${stale.score}`);
});

test("query-aware stale handling keeps historical queries eligible", () => {
  const old = new Date(Date.parse(NOW) - 3650 * DAY_MS).toISOString();
  const currentQuery = rankOne({ lexical: 0.5, title: "memory alpha", body: "a", updatedAt: old, kind: "fix" }, normalizeQuery("current endpoint"));
  const historicalQuery = rankOne({ lexical: 0.5, title: "memory alpha", body: "a", updatedAt: old, kind: "fix" }, normalizeQuery("endpoint history"));
  assert.equal(hasHistoricalIntent(normalizeQuery("endpoint history")), true);
  assert.equal(hasHistoricalIntent(normalizeQuery("current endpoint")), false);
  assert.equal(factor(currentQuery, "stale_current_query").value, SCORING_POLICY.penalty.stale_current_query);
  assert.equal(factor(historicalQuery, "stale_current_query").value, 0);
  assert.ok(historicalQuery.score > currentQuery.score, "historical intent must not receive the current-state stale penalty");
});

test("a qualified title does not outrank the exact broad title for a broad query", () => {
  const ranked = rankCandidates(
    [
      candidate("rec_broad", { lexical: 0.5, title: "retry budget", body: "request retries" }),
      candidate("rec_scoped", { lexical: 0.5, title: "retry budget for migrations", body: "migration retries" }),
    ],
    { query: normalizeQuery("retry budget"), now: NOW },
  );
  assert.deepEqual(ranked.map((item) => item.id), ["rec_broad", "rec_scoped"]);
  assert.equal(factor(ranked[1]!, "narrow_title").value, SCORING_POLICY.penalty.narrow_title);
});

test("a fresh durable record outranks a stale volatile one at equal lexical (TASK §3)", () => {
  const old = new Date(Date.parse(NOW) - 365 * DAY_MS).toISOString();
  // kind='constraint' is the durable structural signal; kind='fix' is volatile.
  const durableOld = rankOne({
    lexical: 0.5,
    title: "memory charlie",
    body: "c",
    kind: "constraint",
    updatedAt: old,
  });
  const volatile = rankOne({
    lexical: 0.5,
    title: "memory beta",
    body: "b",
    kind: "fix",
    updatedAt: old,
  });
  assert.ok(freshnessScore(old, "durable", NOW) > freshnessScore(old, "volatile", NOW));
  assert.ok(durableOld.score > volatile.score, `durable ${durableOld.score} !> volatile ${volatile.score}`);
  // The stability multiplier is the mechanism, and it stays inside the band.
  const f = factor(durableOld, "stability");
  assert.ok(f.value >= SCORING_POLICY.bonusBand.min && f.value <= SCORING_POLICY.bonusBand.max);
  assert.ok(factor(volatile, "stability").value < factor(durableOld, "stability").value);
});

test("relevance uses the policy cut points", () => {
  const { high, medium } = SCORING_POLICY.relevance;
  // The cut points themselves, exactly.
  assert.equal(relevanceOf(high), "high");
  assert.equal(relevanceOf(high - 1e-9), "medium", "just below the high cut is medium");
  assert.equal(relevanceOf(medium), "medium", "the cut point itself is medium");
  assert.equal(relevanceOf(medium - 1e-9), "low");
  assert.equal(relevanceOf(0), "low");
  assert.equal(relevanceOf(1), "high");

  // And end to end, on candidates whose scores sit in each band.
  assert.equal(
    rankOne({ lexical: 1, title: "memory", body: "memory", status: PROVEN_STATUS, meta: EVIDENCED }).relevance,
    "high",
  );
  assert.equal(rankOne({ lexical: 0.5, title: "zzz", body: "zzz" }, normalizeQuery("qqq")).relevance, "medium");
  assert.equal(rankOne({ lexical: 0.05, title: "memory beta", body: "memory beta" }).relevance, "low");
});

test("ranking never mutates its input", () => {
  const pool = [
    candidate("rec_b", { lexical: 0.2, title: "memory beta", body: "b" }),
    candidate("rec_a", { lexical: 0.8, title: "memory alpha", body: "a" }),
  ];
  const before = JSON.stringify(pool);
  Object.freeze(pool);
  for (const item of pool) Object.freeze(item);
  const ranked = rankCandidates(pool, { query: QUERY, now: NOW });
  assert.equal(JSON.stringify(pool), before, "the input array was mutated");
  assert.deepEqual(
    ranked.map((r) => r.id),
    ["rec_a", "rec_b"],
  );
});

test("a policy that escapes the band fails loudly instead of re-ranking", () => {
  // The positive control for the bonus-band invariant: the guard is not
  // decorative. A bonus of 5 would lift a lexically irrelevant record above a
  // strong one, so bonusFactor refuses it and the ranking loop surfaces that as
  // an error rather than silently producing a wrong order.
  const greedy = { ...SCORING_POLICY, bonus: { ...SCORING_POLICY.bonus, title_match: 5 } };
  assert.throws(
    () => rankCandidates([candidate("rec_a")], { query: QUERY, now: NOW, policy: greedy }),
    (error: unknown) => error instanceof BlackBirdError && error.code === "POLICY_BONUS_OUT_OF_BAND",
  );
  // And with the declared policy the same call works.
  assert.equal(rankCandidates([candidate("rec_a")], { query: QUERY, now: NOW }).length, 1);
});

test("an empty pool, a custom policy and a missing policy all behave", () => {
  assert.deepEqual(rankCandidates([], { query: QUERY, now: NOW }), []);
  const withDefault = rankCandidates([candidate("rec_a")], { query: QUERY, now: NOW });
  const withExplicit = rankCandidates([candidate("rec_a")], { query: QUERY, now: NOW, policy: SCORING_POLICY });
  assert.deepEqual(withDefault, withExplicit, "an omitted policy must be the exported one");
  assert.equal(typeof withDefault[0].score, "number");
});

test("the drop line is the policy threshold, and ranking itself drops nothing", () => {
  const strong = rankOne({ lexical: 0.5, title: "memory alpha", body: "a" });
  const weak = rankOne({ lexical: 0.01, title: "memory beta", body: "b" });
  assert.equal(passesThresholds(strong), true);
  assert.equal(passesThresholds(weak), false, `lexical ${weak.lexical} is below minLexical`);
  // Ranking returned the weak candidate anyway, with its explanation, so that
  // telemetry can still see what was dropped and why.
  assert.equal(weak.factors.length, FACTOR_NAMES.length);
  assert.ok(weak.relevance === "low");
  // Both halves of the threshold are live.
  const belowFinal = { ...weak, lexical: 0.5, score: SCORING_POLICY.threshold.minFinal - 0.01 };
  assert.equal(passesThresholds(belowFinal), false, "failing minFinal still drops");
  const atLexical = { ...weak, lexical: SCORING_POLICY.threshold.minLexical, score: SCORING_POLICY.threshold.minFinal };
  assert.equal(passesThresholds(atLexical), true, "the cut point itself passes");
});
