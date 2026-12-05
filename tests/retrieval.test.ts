/**
 * Phase A/B of the 2.0 READ path (TASK.md 4, 5, 6, 8, 9, 21, 27).
 *
 * Scope of this file: `src/core/retrieval.ts` only. It is the engine another
 * engineer will wire into `memory_search`; nothing here imports or asserts
 * `src/mcp/tools.ts`, and no pre-existing file is modified by it.
 *
 * FOUR rules govern every test below. The first two exist because two measured
 * properties of this engine would otherwise make the factor tests pass for the
 * wrong reason.
 *
 *  1. NO LIVE DATABASE. Every test opens its own throwaway file under
 *     portableBase() rather than the project runtime data directory. The live
 *     `data/blackbird.db` is held open by a running MCP server and is growing,
 *     so a "before/after count" against it would measure nothing.
 *
 *  2. NO CLAMPING, NO idf COLLAPSE. ranking.ts clamps the final score to 1, so
 *     two candidates that both clamp to 1.0 tie and fall back to `id ASC` - an
 *     "X must rank above Y" test would then be asserting a fact about random id
 *     order. Separately, SQLite clamps a non-positive idf to ~1e-6, so a term
 *     present in EVERY row of a small table produces a lexical score of ~0. The
 *     two calibration corpora below (`crowd` and `background`) pull a pair's
 *     scores into the middle of [0,1], and `assertNotClamped` proves it rather
 *     than assuming it. MEASURED calibration (crowd=20, background=150):
 *     lexical ~0.42, scores 0.46-0.64, none at the 1.0 clamp.
 *
 *  3. BM25 IS CONTROLLED, NOT ASSUMED. The two members of a pair get the same
 *     token count, the same title length and the same query-term frequencies;
 *     only the filler words differ. Every pair test asserts the two `lexical`
 *     values are EQUAL, so "the only difference is the factor" is checked.
 *
 *  4. AN INSTRUMENT MUST BE ABLE TO FAIL. `rawScore` re-derives a candidate's
 *     arithmetic from its own reported factors, and the first test proves it
 *     changes when a factor is mutilated and does NOT change for a factor the
 *     engine reported as neutral.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { BlackBirdError, withTransaction, type Store } from "../src/core/store.ts";
import { openMigratedStore } from "./support/migrated-store.ts";
import { portableBase } from "./support/portable.ts";
import { GLOBAL_PROJECT, searchRecords } from "../src/core/records.ts";
import { SCORING_POLICY } from "../src/core/policy.ts";
import { EXCERPT_MAX_CHARS, charCount, excerpt } from "../src/core/text.ts";

import {
  retrieve,
  scopePoolGuarantees,
  type RetrievalExplanation,
  type RetrievalHit,
  type RetrievalParams,
  type RetrievalResult,
} from "../src/core/retrieval.ts";

/** Fixed clock, so freshness-derived ordering cannot drift between runs. */
const NOW = "2026-10-04T00:00:00.000Z";

/** Multiplicative factors, in the order policy.ts declares them. */
const MULTIPLICATIVE = [
  "query_coverage",
  "exact_term",
  "title_exact",
  "title_match",
  "current_project",
  "global",
  "proven_status",
  "evidence_quality",
  "stability",
] as const;
/** Additive penalties. */
const ADDITIVE = ["stale", "stale_current_query", "narrow_title", "near_duplicate"] as const;

const NEUTRAL = SCORING_POLICY.bonusBand.min;

/* -------------------------------------------------------------------------- */
/* fixture                                                                    */
/* -------------------------------------------------------------------------- */

interface Fixture {
  dir: string;
  path: string;
  store: Store;
  cleanup(): void;
}

function fixture(t: { after: (fn: () => void) => void }, label: string): Fixture {
  const base = portableBase();
  const dir = mkdtempSync(join(base, `bbdb-retrieval-${label}-`));
  const store = openMigratedStore({ path: join(dir, "blackbird.db") });
  const api: Fixture = {
    dir,
    path: store.path,
    store,
    cleanup() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  t.after(() => api.cleanup());
  return api;
}

let fx: Fixture | undefined;
function db(): DatabaseSync {
  return fx!.store.db;
}

let seedSeq = 0;

/**
 * Insert one row directly, bypassing saveRecord's write gate.
 *
 * Needed for two things saveRecord deliberately refuses to do: writing a title
 * longer than TITLE_MAX_CHARS (the column has no CHECK, so such a row IS
 * reachable in a migrated or hand-edited file and retrieval must cope with it),
 * and seeding a few thousand rows fast enough for a test suite.
 */
function seed(o: {
  title: string;
  body: string;
  project?: string;
  kind?: string;
  status?: string;
  updatedAt?: string;
  stability?: string;
  meta?: Record<string, unknown>;
}): string {
  const id = `rec_seed${(++seedSeq).toString(16).padStart(12, "0")}`;
  const at = o.updatedAt ?? NOW;
  db()
    .prepare(
      `INSERT INTO records
         (id, kind, project, session_id, title, body, meta, status, supersedes,
          superseded_by, content_hash, created_at, updated_at, stability, source)
       VALUES (?, ?, ?, NULL, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, NULL)`,
    )
    .run(
      id,
      o.kind ?? "fact",
      o.project ?? "demo",
      o.title,
      o.body,
      JSON.stringify(o.meta ?? {}),
      o.status ?? "UNPROVEN",
      `hash_${id}`,
      at,
      at,
      o.stability ?? "normal",
    );
  return id;
}

/** Matching rows: they pull the term's idf DOWN so bm25 does not saturate. */
function crowd(count: number, term: string): void {
  withTransaction(db(), () => {
    for (let i = 0; i < count; i++) {
      seed({ title: `${term} crowd ${i}`, body: `${term} filler filler filler filler filler` });
    }
  });
}

/** Non-matching rows: they keep the term's idf POSITIVE so bm25 has a signal. */
function background(count: number, label = "zebra"): void {
  withTransaction(db(), () => {
    for (let i = 0; i < count; i++) {
      seed({ title: `${label} row ${i}`, body: `${label} filler filler filler filler filler filler filler` });
    }
  });
}

/** The calibration corpus every pair test needs. See rule 2 in the header. */
function corpus(term: string): void {
  crowd(20, term);
  background(150);
}

function bodyOf(id: string): string {
  return String(db().prepare("SELECT body FROM records WHERE id = ?").get(id)?.["body"] ?? "");
}

/** Two bodies with the same token count and the same query-term frequencies. */
function pairBody(term: string, fillerA: string, fillerB: string): [string, string] {
  return [
    `${term} checkpoint ${fillerA} ${fillerA} ${fillerA} ${fillerA}`,
    `${term} checkpoint ${fillerB} ${fillerB} ${fillerB} ${fillerB}`,
  ];
}

function ids(hits: RetrievalHit[]): string[] {
  return hits.map((h) => h.id);
}

function explanationOf(result: RetrievalResult, id: string): RetrievalExplanation {
  const found = result.diagnostics.explanations.find((e) => e.id === id);
  assert.ok(found !== undefined, `no ranking explanation was reported for ${id}`);
  return found;
}

function factorOf(result: RetrievalResult, id: string, name: string): number {
  return factorOfExplanation(explanationOf(result, id), name);
}

function factorOfExplanation(e: RetrievalExplanation, name: string): number {
  const found = e.factors.find((f) => f.name === name);
  assert.ok(found !== undefined, `factor ${name} is not reported`);
  return found.value;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/**
 * The score arithmetic, UNCLAMPED, with `overrides` able to replace a factor.
 *
 * Unclamped on purpose: `score = clamp01(this)`, so comparing two clamped values
 * cannot tell "one candidate scored higher" from "both hit the ceiling".
 */
function rawScore(e: RetrievalExplanation, overrides: Record<string, number> = {}): number {
  const value = (name: string, fallback: number): number =>
    Object.prototype.hasOwnProperty.call(overrides, name) ? overrides[name]! : fallback;
  let score = e.lexical;
  for (const name of MULTIPLICATIVE) score *= value(name, factorOfExplanation(e, name));
  for (const name of ADDITIVE) score += value(name, factorOfExplanation(e, name));
  return score;
}

function recompute(e: RetrievalExplanation, overrides: Record<string, number> = {}): number {
  return clamp01(rawScore(e, overrides));
}

/** Rank position of a candidate, in the order retrieval produced. */
function rankOf(result: RetrievalResult, id: string): number {
  return result.diagnostics.explanations.findIndex((e) => e.id === id);
}

function assertRanksAbove(result: RetrievalResult, winner: string, loser: string): void {
  const w = rankOf(result, winner);
  const l = rankOf(result, loser);
  assert.ok(w >= 0, `${winner} is not even in the candidate pool`);
  assert.ok(l >= 0, `${loser} is not even in the candidate pool`);
  assert.ok(w < l, `${winner} must rank above ${loser}; indices were ${w} and ${l}`);
}

/** Rule 2: a clamped score cannot prove anything about a ranking factor. */
function assertNotClamped(result: RetrievalResult, ...candidates: string[]): void {
  for (const id of candidates) {
    const e = explanationOf(result, id);
    assert.ok(e.score < 1, `${id} scored ${e.score}: a score at the 1.0 clamp cannot discriminate a factor`);
  }
}

/** Rule 3: the pair really does share one lexical term. */
function assertSameLexical(result: RetrievalResult, a: string, b: string): void {
  assert.equal(
    explanationOf(result, a).lexical,
    explanationOf(result, b).lexical,
    "the two records must share one bm25 lexical term, or this test proves nothing about the factor",
  );
}

/**
 * Rule 4's strongest form: applying the LOSER's values for these factors to the
 * WINNER must reproduce the loser exactly.
 *
 * The loser's values, not the policy's neutral 1.0. Two factors make that
 * necessary and it is a measured property of this engine, not a convenience:
 *  - `stability` is a CONTINUOUS multiplier (durable 1.10, volatile 1.04), so
 *    neither end of that pair is neutral;
 *  - a record in GLOBAL_PROJECT is never the caller's project, so `global` and
 *    `current_project` move together and neutralising only one of them never
 *    reaches the other record.
 */
function assertSoleDifference(
  result: RetrievalResult,
  winner: string,
  loser: string,
  factors: string | readonly string[],
): void {
  const names = typeof factors === "string" ? [factors] : factors;
  const w = explanationOf(result, winner);
  const l = explanationOf(result, loser);
  const overrides: Record<string, number> = {};
  for (const name of names) overrides[name] = factorOfExplanation(l, name);
  const left = rawScore(w, overrides);
  assert.ok(
    Math.abs(left - rawScore(l)) < 1e-12,
    `${names.join("+")} must be the ONLY difference: applying ${loser}'s values to ${winner} must ` +
      `reproduce ${loser} exactly (${left} vs ${rawScore(l)})`,
  );
}

function go(params: RetrievalParams): RetrievalResult {
  return retrieve(db(), { now: NOW, ...params });
}

/* ========================================================================== */
/* the instrument self-test                                                    */
/* ========================================================================== */

test("retrieval instrument self-test: rawScore reacts to a mutilated factor and is inert for a neutral one", (t) => {
  fx = fixture(t, "instrument-selftest");
  corpus("ber");
  const demo = seed({
    title: "ber note",
    body: pairBody("ber", "aaaa", "bbbb")[0],
    status: "PROVEN",
    meta: { evidence: "node --test: pass 3 fail 0", evidence_kind: "test_run" },
  });
  const glob = seed({ title: "ber note", body: pairBody("ber", "cccc", "dddd")[0], project: GLOBAL_PROJECT });

  const result = go({ query: "ber", project: "demo", scope: "both", limit: 20 });
  const e = explanationOf(result, demo);
  const g = explanationOf(result, glob);

  assert.ok(Math.abs(recompute(e) - e.score) < 1e-12, "the honest recomputation must match the reported score");

  // For EVERY multiplicative factor: applied => removing it MUST move the score;
  // reported neutral => removing it MUST move nothing. This is what makes the
  // pair tests below non-vacuous.
  for (const e2 of [e, g]) {
    for (const name of MULTIPLICATIVE) {
      const applied = factorOfExplanation(e2, name) > NEUTRAL;
      const delta = Math.abs(rawScore(e2, { [name]: NEUTRAL }) - rawScore(e2));
      if (applied) {
        assert.ok(delta > 1e-9, `${e2.id}: removing the APPLIED ${name} multiplier must change the score`);
      } else {
        assert.ok(delta < 1e-12, `${e2.id}: ${name} is reported neutral, so removing it must change nothing`);
      }
    }
  }
  // And the factors must genuinely split across the two records, or the loop
  // above only ever exercised one branch.
  assert.ok(factorOfExplanation(e, "global") === NEUTRAL);
  assert.ok(factorOfExplanation(g, "global") > NEUTRAL);
  assert.ok(factorOfExplanation(e, "current_project") > NEUTRAL);
  assert.ok(factorOfExplanation(g, "current_project") === NEUTRAL);
});

/* ========================================================================== */
/* RETRIEVAL / BM25 AND WEIGHTED COLUMNS                                      */
/* ========================================================================== */

test("retrieval: bm25 orders by relevance, by descending score, and a record with no match is never returned", (t) => {
  fx = fixture(t, "bm25-order");
  corpus("rare");
  const strong = seed({ title: "rare one", body: "rare rare rare rare rare filler filler filler" });
  const medium = seed({ title: "rare two", body: "rare rare filler filler filler filler filler" });
  const weak = seed({ title: "rare three", body: "rare filler filler filler filler filler filler" });
  const absent = seed({ title: "other note", body: "quokka quokka quokka quokka quokka" });

  const result = go({ query: "rare", project: "demo", limit: 20 });

  assertRanksAbove(result, strong, medium);
  assertRanksAbove(result, medium, weak);
  assertNotClamped(result, strong, medium, weak);
  const scores = [strong, medium, weak].map((id) => explanationOf(result, id).score);
  assert.ok(scores[0]! > scores[1]! && scores[1]! > scores[2]!, `scores must strictly descend: ${scores}`);
  assert.ok(!ids(result.hits).includes(absent), "a record with no lexical match must never be returned");
  for (const hit of result.hits) {
    assert.ok(hit.excerpt.includes("rare") || hit.title.includes("rare"), "every returned hit must contain the term");
  }
});

test("retrieval: WEIGHTED COLUMNS - a title-only match outranks a body-only match of comparable strength", (t) => {
  fx = fixture(t, "weighted-columns");
  corpus("wal");
  const titleHit = seed({
    title: "wal checkpoint",
    body: "alpha bravo charlie delta echo foxtrot golf hotel india juliet",
  });
  const bodyHit = seed({
    title: "kilo lima mike",
    body: "wal checkpoint alpha bravo charlie delta echo foxtrot golf hotel",
  });

  const result = go({ query: "wal", project: "demo", limit: 20 });

  assertRanksAbove(result, titleHit, bodyHit);
  assertNotClamped(result, titleHit, bodyHit);
  assert.equal(explanationOf(result, titleHit).match, "title", "the term is in the TITLE only");
  assert.equal(explanationOf(result, bodyHit).match, "body", "the term is in the BODY only");
  assert.equal(factorOf(result, titleHit, "title_match"), SCORING_POLICY.bonus["title_match"]);
  assert.equal(factorOf(result, bodyHit, "title_match"), NEUTRAL);

  // THE COLUMN ORDER IS THE POINT, and this inequality is what proves it.
  // "wal" occurs in exactly ONE column of each record - title-only in one,
  // body-only in the other - and in each it occurs exactly once. So the only
  // thing that can make the title-only record's bm25 larger is the 10x weight
  // landing on the TITLE column. Pass the weights the other way round (10 on
  // body, 1 on title) and the title-only record is weighted on the column that
  // does NOT contain the term: this inequality INVERTS and the test fails. The
  // column order is asserted by its observable consequence, not by reading the
  // generated SQL back - which the phase-A test does separately, as a second,
  // independent instrument.
  assert.ok(
    explanationOf(result, titleHit).lexical > explanationOf(result, bodyHit).lexical,
    `the title-only record must carry the larger bm25 lexical term ` +
      `(${explanationOf(result, titleHit).lexical} vs ${explanationOf(result, bodyHit).lexical}); an ` +
      `inversion means bm25() received its column weights in the wrong order`,
  );

  // CONFOUNDED BY CONSTRUCTION - reported, not hidden. The title column weight and
  // the `title_match` ranking bonus are NOT independently isolatable by any
  // fixture: a record can only earn `title_match` by having the term in its title,
  // and a term in the title column is exactly what the 10x bm25 weight rewards. A
  // pair differing in one therefore differs in the other. `assertSameLexical` and
  // `assertSoleDifference` are deliberately NOT used here, and any claim that the
  // bonus alone moved the score would be false. What is asserted is the contract's
  // actual requirement, end to end: both mechanisms are applied, and a title match
  // outranks a body match.
  assert.ok(
    explanationOf(result, titleHit).score > explanationOf(result, bodyHit).score,
    "a title-only match must score above a body-only match",
  );
});

/* ========================================================================== */
/* RETRIEVAL / EXACT-TERM BONUS                                               */
/* ========================================================================== */

test("retrieval: exact-term bonus is observable on a pair differing ONLY in phrase order", (t) => {
  fx = fixture(t, "exact-term");
  corpus("wal");
  // Identical token multisets, identical lengths -> identical bm25. The ONLY
  // difference is that A carries the query "sqlite wal" verbatim.
  const a = seed({ title: "x1", body: "sqlite wal checkpoint runs nightly" });
  const b = seed({ title: "x2", body: "wal sqlite checkpoint runs nightly" });

  const result = go({ query: "sqlite wal", project: "demo", limit: 20 });

  assertSameLexical(result, a, b);
  assertNotClamped(result, a, b);
  assert.equal(factorOf(result, a, "exact_term"), SCORING_POLICY.bonus["exact_term"]);
  assert.equal(factorOf(result, b, "exact_term"), NEUTRAL);
  assertRanksAbove(result, a, b);
  assertSoleDifference(result, a, b, "exact_term");
});

/* ========================================================================== */
/* RETRIEVAL / TITLE BONUS                                                     */
/* ========================================================================== */

test("retrieval: title bonus is observable on a pair differing ONLY in whether the term is in the title", (t) => {
  fx = fixture(t, "title-bonus");
  corpus("ber");
  const [bodyA, bodyB] = pairBody("ber", "aaaa", "bbbb");
  const withTitle = seed({ title: "ber", body: bodyA });
  const withoutTitle = seed({ title: "cccc", body: bodyB });

  const result = go({ query: "ber", project: "demo", limit: 20 });

  assertNotClamped(result, withTitle, withoutTitle);
  assert.equal(factorOf(result, withTitle, "title_match"), SCORING_POLICY.bonus["title_match"]);
  assert.equal(factorOf(result, withoutTitle, "title_match"), NEUTRAL);
  assertRanksAbove(result, withTitle, withoutTitle);
  assert.equal(explanationOf(result, withTitle).match, "title+body");
  assert.equal(explanationOf(result, withoutTitle).match, "body");
  // The pair differs in the title COLUMN WEIGHT and in the title_match BONUS
  // together; see the note in the weighted-columns test for why no fixture can
  // separate them. Both are required by the contract and both are asserted above,
  // so no "sole difference" claim is made here - none would be honest.
  const withScore = explanationOf(result, withTitle).score;
  const withoutScore = explanationOf(result, withoutTitle).score;
  assert.ok(withoutScore > 0, "the loser must have a positive score for the ratio to mean anything");
  assert.ok(
    explanationOf(result, withTitle).lexical > explanationOf(result, withoutTitle).lexical,
    "the record carrying the term in its title must also carry the larger bm25 lexical term",
  );
  assert.ok(withScore / withoutScore > 1, `the title match must lift the score (ratio ${withScore / withoutScore})`);
});

/* ========================================================================== */
/* RETRIEVAL / CURRENT-PROJECT BONUS                                           */
/* ========================================================================== */

test("retrieval: current-project bonus is observable by toggling the CALLER's project on one fixed record set", (t) => {
  fx = fixture(t, "current-project");
  corpus("ber");
  // The scope filter admits at most {caller project, GLOBAL_PROJECT}, so a
  // second project-private record cannot be made visible beside the first. The
  // factor is therefore isolated by asking for the SAME records from a different
  // caller project: everything about the record is identical between the two
  // calls except the current_project factor.
  const [bodyA, bodyB] = pairBody("ber", "aaaa", "bbbb");
  seed({ title: "ber aaa", body: bodyA, project: "demo" });
  const globalId = seed({ title: "ber bbb", body: bodyB, project: GLOBAL_PROJECT });

  const asDemo = go({ query: "ber", project: "demo", scope: "both", limit: 20 });
  const asGlobal = go({ query: "ber", project: GLOBAL_PROJECT, scope: "both", limit: 20 });

  const before = explanationOf(asDemo, globalId);
  const after = explanationOf(asGlobal, globalId);

  assert.equal(before.lexical, after.lexical, "the lexical term must be identical: nothing but the factor changed");
  assertNotClamped(asDemo, globalId);
  assertNotClamped(asGlobal, globalId);
  assert.equal(factorOf(asDemo, globalId, "current_project"), NEUTRAL);
  assert.equal(factorOf(asGlobal, globalId, "current_project"), SCORING_POLICY.bonus["current_project"]);
  assert.equal(factorOf(asGlobal, globalId, "global"), SCORING_POLICY.bonus["global"], "the global bonus is unaffected");
  assert.ok(
    after.score > before.score,
    `the score must rise once the record IS the caller's project (${before.score} -> ${after.score})`,
  );
  assert.ok(
    Math.abs(rawScore(after, { current_project: NEUTRAL }) - rawScore(before)) < 1e-12,
    "current_project must be the ONLY difference between the two calls",
  );
});

/* ========================================================================== */
/* RETRIEVAL / GLOBAL BONUS                                                    */
/* ========================================================================== */

test("retrieval: global bonus is reported only for GLOBAL_PROJECT, and source_scope marks it", (t) => {
  fx = fixture(t, "global-bonus");
  corpus("ber");
  const [bodyA, bodyB] = pairBody("ber", "aaaa", "bbbb");
  const projectId = seed({ title: "ber aaa", body: bodyA, project: "demo" });
  const globalId = seed({ title: "ber bbb", body: bodyB, project: GLOBAL_PROJECT });

  const result = go({ query: "ber", project: "demo", scope: "both", limit: 20 });

  assertNotClamped(result, projectId, globalId);
  assert.equal(factorOf(result, globalId, "global"), SCORING_POLICY.bonus["global"]);
  assert.equal(factorOf(result, projectId, "global"), NEUTRAL);
  assertSameLexical(result, projectId, globalId);
  assertSoleDifference(result, globalId, projectId, ["global", "current_project"]);
  // NO order claim on this pair, and that is deliberate. The two factors point in
  // OPPOSITE directions for it: the project row earns current_project (1.08) and
  // the global row earns global (1.04), so on this fixture the project row wins
  // on score. Asserting either order would be a statement about the POLICY's two
  // constants, not about whether the global factor is applied - which is what
  // this test is for, and what the arithmetic above already proves exactly.
});

test("retrieval: a hit's source_scope is GLOBAL for GLOBAL_PROJECT and PROJECT for everything else", (t) => {
  fx = fixture(t, "source-scope");
  // Deliberately NOT `corpus()`: this test makes no ranking claim, so it needs no
  // calibration. Two matching rows only, so both are certainly inside the hits.
  background(150);
  seed({ title: "wal mine", body: "wal filler filler", project: "demo" });
  seed({ title: "wal glob", body: "wal filler filler", project: GLOBAL_PROJECT });

  const result = go({ query: "wal", project: "demo", scope: "both", limit: 20 });
  assert.equal(result.hits.length, 2);
  for (const hit of result.hits) {
    assert.equal(
      hit.source_scope,
      hit.project === GLOBAL_PROJECT ? "GLOBAL" : "PROJECT",
      `hit ${hit.id} in project ${hit.project}`,
    );
  }
});

/* ========================================================================== */
/* RETRIEVAL / PROVEN AND EVIDENCE BONUSES                                      */
/* ========================================================================== */

test("retrieval: proven-status bonus is observable on a pair differing ONLY in status", (t) => {
  fx = fixture(t, "proven");
  corpus("ber");
  const [bodyA, bodyB] = pairBody("ber", "aaaa", "bbbb");
  const unproven = seed({ title: "ber aaa", body: bodyA, status: "UNPROVEN" });
  const proven = seed({ title: "ber bbb", body: bodyB, status: "PROVEN" });

  const result = go({ query: "ber", project: "demo", limit: 20 });

  assertSameLexical(result, unproven, proven);
  assertNotClamped(result, unproven, proven);
  assert.equal(factorOf(result, proven, "proven_status"), SCORING_POLICY.bonus["proven_status"]);
  assert.equal(factorOf(result, unproven, "proven_status"), NEUTRAL);
  assertRanksAbove(result, proven, unproven);
  assertSoleDifference(result, proven, unproven, "proven_status");
});

test("retrieval: evidence bonus is observable on a pair differing ONLY in evidence kind", (t) => {
  fx = fixture(t, "evidence");
  corpus("ber");
  const [bodyA, bodyB] = pairBody("ber", "aaaa", "bbbb");
  const weak = seed({
    title: "ber aaa",
    body: bodyA,
    meta: { evidence: "a user said so", evidence_kind: "user_statement" },
  });
  const verified = seed({
    title: "ber bbb",
    body: bodyB,
    meta: { evidence: "node --test: pass 3 fail 0", evidence_kind: "test_run" },
  });

  const result = go({ query: "ber", project: "demo", limit: 20 });

  assertSameLexical(result, weak, verified);
  assertNotClamped(result, weak, verified);
  assert.equal(factorOf(result, verified, "evidence_quality"), SCORING_POLICY.bonus["evidence_quality"]);
  assert.equal(factorOf(result, weak, "evidence_quality"), NEUTRAL);
  assertRanksAbove(result, verified, weak);
  assertSoleDifference(result, verified, weak, "evidence_quality");
  assert.equal(explanationOf(result, verified).evidence, "verified");
  assert.equal(explanationOf(result, weak).evidence, "weak");
});

/* ========================================================================== */
/* RETRIEVAL / STABILITY AND FRESHNESS                                         */
/* ========================================================================== */

test("retrieval: stability is observable on a pair whose ONLY difference is the stability the classifier reads", (t) => {
  fx = fixture(t, "stability");
  corpus("ber");
  // ranking.ts derives stability from the record's TEXT through
  // classifyStability (the stored `stability` column is the WRITE-time value and
  // is deliberately not re-read at rank time), so the pair must differ in a
  // durable keyword versus a volatile one - at equal token count, so bm25 is
  // untouched. MEASURED: "invariant" classifies durable, "workaround" volatile.
  const durableId = seed({ title: "ber aaa", body: "ber checkpoint invariant aaaa aaaa aaaa aaaa" });
  const volatileId = seed({ title: "ber bbb", body: "ber checkpoint workaround bbbb bbbb bbbb bbbb" });

  const result = go({ query: "ber", project: "demo", limit: 20 });

  assertSameLexical(result, durableId, volatileId);
  assertNotClamped(result, durableId, volatileId);
  const durableFactor = factorOf(result, durableId, "stability");
  const volatileFactor = factorOf(result, volatileId, "stability");
  assert.ok(durableFactor > volatileFactor, `durable must carry the larger multiplier (${durableFactor} vs ${volatileFactor})`);
  assertRanksAbove(result, durableId, volatileId);
  assertSoleDifference(result, durableId, volatileId, "stability");
});

test("retrieval: freshness changes RANKING and never the stored status, updated_at or stability", (t) => {
  fx = fixture(t, "freshness-no-write");
  corpus("ber");
  const [bodyA, bodyB] = pairBody("ber", "aaaa", "bbbb");
  const fresh = seed({ title: "ber aaa", body: bodyA, stability: "normal", updatedAt: "2026-10-03T00:00:00.000Z" });
  const old = seed({ title: "ber bbb", body: bodyB, stability: "normal", updatedAt: "2020-01-01T00:00:00.000Z" });

  const row = db().prepare("SELECT status, updated_at, stability FROM records WHERE id = ?");
  const before = row.get(fresh);
  const result = go({ query: "ber", project: "demo", limit: 20 });
  const after = row.get(fresh);

  assert.deepEqual(after, before, "a search must not write to the records it reads");
  assertSameLexical(result, fresh, old);
  assertNotClamped(result, fresh, old);
  assertRanksAbove(result, fresh, old);
  assert.equal(explanationOf(result, fresh).freshness, "recent");
  assert.equal(explanationOf(result, old).freshness, "stale");
  // The budget can legitimately cut this record out of the hits, so the stored
  // value is compared against the ROW, not against the hit, and the hit is only
  // checked when it survived.
  const freshHit = result.hits.find((h) => h.id === fresh);
  if (freshHit !== undefined) {
    assert.equal(freshHit.status, before!["status"], "the stored status is reported verbatim, never rewritten");
  }
  assert.ok(factorOfExplanation(explanationOf(result, old), "stale") < 0, "a stale record earns the stale penalty");
  assert.ok(factorOfExplanation(explanationOf(result, old), "stability") < factorOfExplanation(explanationOf(result, fresh), "stability"));
});

/* ========================================================================== */
/* RETRIEVAL / STATUS FILTERING                                                */
/* ========================================================================== */

test("retrieval: a SUPERSEDED row is invisible by default and visible with includeSuperseded", (t) => {
  fx = fixture(t, "superseded");
  background(150);
  const oldId = seed({ title: "wal alpha", body: "wal checkpoint from the first release notes" });
  const newId = seed({ title: "wal beta", body: "wal checkpoint from the second release notes" });
  db().prepare("UPDATE records SET superseded_by = ?, status = 'SUPERSEDED' WHERE id = ?").run(newId, oldId);

  const hidden = go({ query: "wal", project: "demo", limit: 20 });
  assert.deepEqual(ids(hidden.hits), [newId], "the superseded row must not appear");
  assert.ok(!hidden.diagnostics.explanations.some((e) => e.id === oldId), "and it must not be a candidate at all");

  const shown = go({ query: "wal", project: "demo", limit: 20, includeSuperseded: true });
  assert.equal(shown.hits.length, 2, "both rows must appear with includeSuperseded");
  assert.equal(shown.hits.find((h) => h.id === oldId)!.status, "SUPERSEDED");
});

test("retrieval: lifecycle metadata hides retired rows and includeHistory exposes them", (t) => {
  fx = fixture(t, "lifecycle-statuses");
  background(30);
  const active = seed({ title: "statusprobe active", body: "statusprobe current fact" });
  const archived = seed({ title: "statusprobe archived", body: "statusprobe archived fact" });
  const contested = seed({ title: "statusprobe contested", body: "statusprobe contested fact" });
  const expired = seed({ title: "statusprobe expired", body: "statusprobe expired fact" });
  for (const [id, status] of [[archived, "ARCHIVED"], [contested, "CONTESTED"], [expired, "EXPIRED"]] as const) {
    db().prepare(
      `INSERT INTO record_meta
         (record_id,last_verified_at,valid_from,valid_until,importance,declared_confidence,lifecycle_status,tier,canonical_id,cluster_id)
       VALUES (?,NULL,NULL,NULL,0.5,0.5,?,'L1',?,?)`,
    ).run(id, status, id, id);
  }

  const current = retrieve(db(), { query: "statusprobe", project: "demo", limit: 20, now: NOW });
  assert.deepEqual(ids(current.hits), [active]);

  const history = retrieve(db(), { query: "statusprobe", project: "demo", limit: 20, includeHistory: true, now: NOW });
  assert.deepEqual(new Set(ids(history.hits)), new Set([active, archived, contested, expired]));
});

test("retrieval: includeSuperseded remains the narrow compatibility mode", (t) => {
  fx = fixture(t, "lifecycle-superseded");
  background(30);
  const oldId = seed({ title: "lifecycle chain old", body: "lifecycle chain marker old" });
  const newId = seed({ title: "lifecycle chain new", body: "lifecycle chain marker new" });
  db().prepare("UPDATE records SET superseded_by=?, status='SUPERSEDED' WHERE id=?").run(newId, oldId);
  db().prepare(
    `INSERT INTO record_meta
       (record_id,last_verified_at,valid_from,valid_until,importance,declared_confidence,lifecycle_status,tier,canonical_id,cluster_id)
     VALUES (?,NULL,NULL,NULL,0.5,0.5,'SUPERSEDED','L1',?,?)`,
  ).run(oldId, oldId, oldId);

  const defaultResult = retrieve(db(), { query: "lifecycle chain", project: "demo", limit: 20, now: NOW });
  assert.deepEqual(ids(defaultResult.hits), [newId]);
  const compatibility = retrieve(db(), { query: "lifecycle chain", project: "demo", limit: 20, includeSuperseded: true, now: NOW });
  assert.deepEqual(new Set(ids(compatibility.hits)), new Set([oldId, newId]));
});

/* ========================================================================== */
/* RETRIEVAL / POOL CAP                                                        */
/* ========================================================================== */

test("retrieval: the candidate pool is capped at pool.default even when 200 rows match", (t) => {
  fx = fixture(t, "pool-cap");
  background(800);
  withTransaction(db(), () => {
    for (let i = 0; i < 200; i++) {
      seed({ title: `wal row ${i}`, body: `wal filler filler filler filler filler filler filler` });
    }
  });

  const matched = db().prepare("SELECT count(*) AS c FROM records_fts WHERE records_fts MATCH ?").get('"wal"') as { c: number };
  assert.ok(matched.c >= 200, `the fixture must hold at least 200 matching rows, found ${matched.c}`);

  const result = retrieve(db(), { query: "wal", project: "demo", limit: 20, now: NOW });

  assert.equal(result.diagnostics.pool_size, SCORING_POLICY.pool.default);
  assert.equal(
    result.diagnostics.candidate_count,
    SCORING_POLICY.pool.default,
    `at most ${SCORING_POLICY.pool.default} candidates may be considered, but FTS5 matched ${matched.c}`,
  );
  assert.equal(result.diagnostics.explanations.length, SCORING_POLICY.pool.default);
  assert.equal(result.hits.length, 20, "the requested limit, not the policy default");
  assert.equal(result.truncated, true, "the retrieval must be honest that it did not see every matching row");
  console.log(
    `[pool-cap] rows matched by FTS5 = ${matched.c}; candidates considered = ${result.diagnostics.candidate_count}; pool_size = ${result.diagnostics.pool_size}`,
  );
});

test("retrieval: a requested pool size is clamped into [pool.min, pool.max] and is never unbounded", (t) => {
  fx = fixture(t, "pool-clamp");
  // 800, not 200: with 200 filler rows and 200 matching rows the term is in half
  // the table, idf goes to ~0, SQLite clamps it and every candidate's lexical
  // score is 0.0000 - which would make this test assert nothing about the pool.
  background(800);
  withTransaction(db(), () => {
    for (let i = 0; i < 200; i++) {
      seed({ title: `wal row ${i}`, body: `wal filler filler filler filler filler filler filler` });
    }
  });

  const huge = retrieve(db(), { query: "wal", project: "demo", limit: 20, poolSize: 100000, now: NOW });
  assert.equal(huge.diagnostics.pool_size, SCORING_POLICY.pool.max, "a huge request clamps to pool.max");
  assert.equal(huge.diagnostics.candidate_count, SCORING_POLICY.pool.max);

  const tiny = retrieve(db(), { query: "wal", project: "demo", limit: 5, poolSize: 1, now: NOW });
  assert.equal(tiny.diagnostics.pool_size, SCORING_POLICY.pool.min, "a tiny request clamps to pool.min");
  assert.equal(tiny.diagnostics.candidate_count, SCORING_POLICY.pool.min);
  assert.equal(tiny.hits.length, 5, "the smaller pool, spent on a budget of 5");
  assert.equal(tiny.truncated, true);
});

/* ========================================================================== */
/* RETRIEVAL / CONTEXT BUDGET                                                  */
/* ========================================================================== */

const LONG_BODY = `${"filler ".repeat(45)}wal ${"filler ".repeat(45)}`;

test("retrieval: budget.limit is respected", (t) => {
  fx = fixture(t, "budget-limit");
  background(200);
  for (let i = 0; i < 8; i++) {
    seed({ title: `wal note ${i}`, body: `wal ${"filler ".repeat(4)}${i}` });
  }
  const result = go({ query: "wal", project: "demo" });
  assert.equal(result.hits.length, SCORING_POLICY.budget.limit);
  assert.equal(result.truncated, true);

  const narrower = retrieve(db(), { query: "wal", project: "demo", limit: 3, now: NOW });
  assert.equal(narrower.hits.length, 3);
});

test("retrieval: budget.maxChars is respected and a record is dropped WHOLE, never truncated mid-record", (t) => {
  fx = fixture(t, "budget-maxchars");
  background(300);
  const seeded: string[] = [];
  for (let i = 0; i < 6; i++) {
    seeded.push(seed({ title: `wal note ${i}`, body: LONG_BODY }));
  }
  const result = go({ query: "wal", project: "demo", limit: 20, maxChars: 700 });

  const used = result.hits.reduce((sum, h) => sum + charCount(h.title) + charCount(h.excerpt), 0);
  assert.ok(used <= 700, `the returned context spent ${used} chars, the budget was 700`);
  assert.ok(result.hits.length < 6, "the budget must actually have dropped records");
  assert.equal(result.truncated, true);

  for (const hit of result.hits) {
    assert.equal(
      hit.excerpt,
      excerpt(bodyOf(hit.id), "wal"),
      `hit ${hit.id} came back with a shortened excerpt instead of being dropped whole`,
    );
    assert.ok(charCount(hit.excerpt) <= EXCERPT_MAX_CHARS);
  }
  assert.deepEqual(ids(result.hits), seeded.slice(0, result.hits.length), "the survivors must be the top-ranked prefix");
});

test("retrieval: the smallest sane budget still returns the top record", (t) => {
  fx = fixture(t, "budget-smallest");
  background(300);
  seed({ title: "wal note a", body: LONG_BODY });
  seed({ title: "wal note b", body: LONG_BODY });
  const result = retrieve(db(), { query: "wal", project: "demo", budget: { limit: 1, maxChars: 320 }, now: NOW });
  assert.equal(result.hits.length, 1, "320 chars is MIN_CONTEXT_CHARS_PER_RECORD and must fit one record");
  assert.equal(result.truncated, true);
});

test("retrieval: a record whose own title alone exceeds the budget is returned whole with a shortened excerpt", (t) => {
  fx = fixture(t, "budget-oversized-title");
  background(200);
  // `records` has no CHECK on title length, so a migrated or hand-edited file can
  // hold a title longer than TITLE_MAX_CHARS. saveRecord refuses to write one,
  // which is why this row is inserted directly.
  const hugeTitle = `wal ${"T".repeat(400)}`;
  const id = seed({ title: hugeTitle, body: LONG_BODY });

  const result = retrieve(db(), { query: "wal", project: "demo", budget: { limit: 1, maxChars: 320 }, now: NOW });

  assert.equal(result.hits.length, 1, "the top record is still returned");
  assert.equal(result.hits[0]!.id, id);
  assert.equal(result.hits[0]!.title, hugeTitle, "a v1 key is never truncated to satisfy the budget");
  assert.equal(result.hits[0]!.excerpt, "", "the excerpt is shortened to nothing: the title leaves no room");
});

/* ========================================================================== */
/* RETRIEVAL / SHAPE AND v1 COMPATIBILITY                                      */
/* ========================================================================== */

test("retrieval: every hit carries the 7 v1 keys, body is never present, excerpt stays <= 200", (t) => {
  fx = fixture(t, "shape");
  background(150);
  seed({
    title: "wal note",
    body: LONG_BODY,
    project: "demo",
    status: "PROVEN",
    meta: { evidence: "node --test: pass 3 fail 0", evidence_kind: "test_run" },
  });

  const result = go({ query: "wal", project: "demo" });
  assert.equal(result.hits.length, 1);
  const hit = result.hits[0]!;

  for (const key of ["id", "kind", "title", "status", "project", "updated_at", "excerpt"]) {
    assert.ok(key in hit, `the v1 key ${key} must be present on every 2.0 hit`);
  }
  for (const key of ["relevance", "source_scope", "match", "evidence", "freshness", "score"]) {
    assert.ok(key in hit, `the 2.0 key ${key} must be present`);
  }
  assert.equal(Object.prototype.hasOwnProperty.call(hit, "body"), false, "body is never returned from search");
  assert.ok(charCount(hit.excerpt) <= EXCERPT_MAX_CHARS, `excerpt was ${charCount(hit.excerpt)} chars`);
  assert.ok(["high", "medium", "low"].includes(hit.relevance));
  assert.ok(typeof hit.score === "number" && hit.score >= 0 && hit.score <= 1);

  // VALUES, not just key presence: stored fields are reported verbatim and are
  // never rewritten by the ranker (TASK.md 5 - freshness and stability affect
  // ORDER only, never the stored record).
  assert.equal(hit.kind, "fact");
  assert.equal(hit.status, "PROVEN", "the stored status, verbatim");
  assert.equal(hit.project, "demo");
  assert.equal(hit.source_scope, "PROJECT");
  assert.equal(hit.freshness, "recent", "updated_at is the fixed NOW, so the record is fresh");
  assert.equal(hit.match, "title+body", "the term is in both columns");
  assert.equal(hit.evidence, "verified", "meta.evidence_kind = test_run");
  assert.equal(hit.title, "wal note", "the title is reported verbatim");
});

test("retrieval: a hit reports the STORED status and evidence, never a rank-time rewrite", (t) => {
  fx = fixture(t, "hit-fields");
  background(150);
  const strongId = seed({
    title: "wal proven note",
    body: "wal filler filler filler",
    project: "demo",
    status: "PROVEN",
    meta: { evidence: "node --test: pass", evidence_kind: "test_run" },
  });
  const weakId = seed({
    title: "wal weak note",
    body: "wal bravo charlie delta",
    project: "demo",
    status: "UNPROVEN",
    meta: { evidence: "a user said so", evidence_kind: "user_statement" },
  });

  const result = go({ query: "wal", project: "demo", limit: 20 });
  const strong = result.hits.find((h) => h.id === strongId)!;
  const weak = result.hits.find((h) => h.id === weakId)!;
  assert.equal(strong.status, "PROVEN");
  assert.equal(strong.evidence, "verified");
  assert.equal(weak.status, "UNPROVEN", "the stored status is reported verbatim, never rewritten");
  assert.equal(weak.evidence, "weak");
});

test("retrieval: diagnostics report the pool, the candidate count, the scope and the normalized terms", (t) => {
  fx = fixture(t, "diagnostics");
  background(150);
  seed({ title: "wal note", body: "wal filler filler", project: "demo" });
  const result = go({ query: "Wal checkpoint", project: "demo", limit: 20 });

  assert.equal(result.diagnostics.scope, "project");
  assert.equal(result.diagnostics.pool_size, SCORING_POLICY.pool.default);
  assert.equal(result.diagnostics.candidate_count, 1);
  assert.equal(result.diagnostics.returned_count, result.hits.length);
  assert.equal(result.diagnostics.no_hit_reason, null, "hits were returned, so there is no no-hit reason");
  assert.equal(result.diagnostics.no_hit_code, null);
  assert.deepEqual(result.diagnostics.query_terms, ["wal", "checkpoint"]);
});

/* ========================================================================== */
/* RETRIEVAL / SCOPE                                                          */
/* ========================================================================== */

test("retrieval: scope=project returns only the caller's project", (t) => {
  fx = fixture(t, "scope-project");
  background(150);
  const mine = seed({ title: "wal mine", body: "wal filler filler", project: "demo" });
  const theirs = seed({ title: "wal theirs", body: "wal filler filler", project: "other" });
  seed({ title: "wal glob", body: "wal filler filler", project: GLOBAL_PROJECT });

  const result = go({ query: "wal", project: "demo", scope: "project", limit: 20 });
  assert.deepEqual(ids(result.hits), [mine]);
});

test("retrieval: scope=global returns only GLOBAL_PROJECT and ignores the caller's project", (t) => {
  fx = fixture(t, "scope-global");
  background(150);
  seed({ title: "wal mine", body: "wal filler filler", project: "demo" });
  const glob = seed({ title: "wal glob", body: "wal filler filler", project: GLOBAL_PROJECT });

  const result = go({ query: "wal", project: "demo", scope: "global", limit: 20 });
  assert.deepEqual(ids(result.hits), [glob]);
  assert.equal(result.hits[0]!.source_scope, "GLOBAL");
});

test("retrieval: scope=both reaches GLOBAL_PROJECT when the project does not fill the pool", (t) => {
  fx = fixture(t, "scope-both-fits");
  background(200);
  const projectIds: string[] = [];
  for (let i = 0; i < 12; i++) {
    projectIds.push(
      seed({ title: `wal row ${i}`, body: `wal filler filler filler filler filler filler filler`, project: "demo" }),
    );
  }
  const globalIds = [
    seed({
      title: "wal global one",
      body: "wal filler filler filler filler filler filler filler",
      project: GLOBAL_PROJECT,
    }),
    seed({
      title: "wal global two",
      body: "wal filler filler filler filler filler filler filler",
      project: GLOBAL_PROJECT,
    }),
  ];

  const result = retrieve(db(), { query: "wal", project: "demo", scope: "both", limit: 20, now: NOW });

  assert.equal(result.diagnostics.candidate_count, 14, "every matching row in both projects must be a candidate");
  for (const id of [...projectIds, ...globalIds]) {
    assert.ok(
      result.diagnostics.explanations.some((e) => e.id === id),
      `${id} must have entered the candidate pool`,
    );
  }
  for (const id of globalIds) {
    assert.ok(ids(result.hits).includes(id), `${id} must be reachable through scope=both`);
  }
});

test("retrieval: scope=both gives GLOBAL a guaranteed share of the pool instead of starving it", (t) => {
  fx = fixture(t, "scope-both-global-share");
  background(200);
  // 60 project rows outrank the 2 global rows on bm25 alone and the pool holds
  // 40, so with a plain `ORDER BY rank` the global rows would be ranks 61-62 and
  // would never enter the pool at all. v1 reached them only because v1 had no cap.
  //
  // THIS TEST CHANGED IN R3c, and the change is the defect fix rather than a
  // relaxation. R3a reproduced v1's single ordered pool
  // (`CASE WHEN r.project = ? THEN 0 ELSE 1 END, rank`) and asserted - correctly
  // for the code it had - that all 40 slots went to project rows. R3c SPLIT the
  // pool: each group is guaranteed ceil(poolSize * SCOPE_POOL_SHARE) slots and
  // the remainder is discretionary. The old assertion is the starvation this
  // phase exists to remove; keeping it would pin the bug.
  for (let i = 0; i < 60; i++) {
    seed({ title: `wal row ${i}`, body: `wal filler filler filler filler filler filler filler`, project: "demo" });
  }
  const g1 = seed({
    title: "wal global one",
    body: "wal filler filler filler filler filler filler filler",
    project: GLOBAL_PROJECT,
  });
  const g2 = seed({
    title: "wal global two",
    body: "wal filler filler filler filler filler filler filler",
    project: GLOBAL_PROJECT,
  });

  const result = retrieve(db(), { query: "wal", project: "demo", scope: "both", limit: 20, now: NOW });

  // The pool is STILL bounded: the split changed who is inside it, not its size.
  assert.equal(result.diagnostics.candidate_count, SCORING_POLICY.pool.default);
  const pooled = result.diagnostics.explanations.map((e) => e.id);
  assert.equal(pooled.length, SCORING_POLICY.pool.default);

  // THE FIX: the global rows are inside the pool.
  assert.ok(pooled.includes(g1) && pooled.includes(g2), "the global rows must hold their guaranteed share of the pool");

  // ... and they hold no more than their share: a group never takes slots the
  // other group can use. This is what keeps the fix from becoming "global first".
  const guarantees = scopePoolGuarantees(SCORING_POLICY.pool.default);
  const globalCount = pooled.filter((id) => id === g1 || id === g2).length;
  assert.equal(globalCount, 2, "only two global rows exist, so the group must take exactly two, not its whole floor");
  assert.ok(guarantees.global >= 2, `a pool of ${SCORING_POLICY.pool.default} must guarantee at least two slots to a group with two rows`);

  // ... and the project's own rows are still in, because the split is a floor,
  // not a reordering that favours one side.
  assert.ok(
    pooled.some((id) => id !== g1 && id !== g2),
    "the project rows must still be in the pool",
  );
});

test("retrieval: scope=both without a project is refused", (t) => {
  fx = fixture(t, "scope-both-no-project");
  seed({ title: "wal note", body: "wal filler", project: "demo" });
  assert.throws(
    () => retrieve(db(), { query: "wal", scope: "both" }),
    (error: unknown) => error instanceof BlackBirdError && error.code === "SCOPE_PROJECT_REQUIRED",
  );
});

test("retrieval: an unknown scope is refused rather than silently treated as project", (t) => {
  fx = fixture(t, "scope-invalid");
  seed({ title: "wal note", body: "wal filler", project: "demo" });
  assert.throws(
    () => retrieve(db(), { query: "wal", project: "demo", scope: "everything" as never }),
    (error: unknown) => error instanceof BlackBirdError && error.code === "SCOPE_INVALID",
  );
});

test("retrieval: an unknown kind is refused", (t) => {
  fx = fixture(t, "kind-invalid");
  seed({ title: "wal note", body: "wal filler", project: "demo" });
  assert.throws(
    () => retrieve(db(), { query: "wal", project: "demo", kind: "recipe" as never }),
    (error: unknown) => error instanceof BlackBirdError && error.code === "KIND_INVALID",
  );
});

test("retrieval: an empty query is refused", (t) => {
  fx = fixture(t, "query-required");
  seed({ title: "wal note", body: "wal filler", project: "demo" });
  assert.throws(
    () => retrieve(db(), { query: "   " }),
    (error: unknown) => error instanceof BlackBirdError && error.code === "QUERY_REQUIRED",
  );
});

test("retrieval: kind filters the candidate pool", (t) => {
  fx = fixture(t, "kind-filter");
  background(150);
  seed({ title: "wal note", body: "wal filler filler", project: "demo", kind: "fact" });
  seed({ title: "wal note", body: "wal filler filler", project: "demo", kind: "decision" });

  const result = go({ query: "wal", project: "demo", kind: "decision", limit: 20 });
  assert.equal(result.hits.length, 1);
  assert.equal(result.hits[0]!.kind, "decision");
});

/* ========================================================================== */
/* RETRIEVAL / NO-HIT REASON - one test per reason                            */
/* ========================================================================== */

test("no_hit_reason EMPTY_DATABASE: the records table holds zero rows", (t) => {
  fx = fixture(t, "reason-empty");
  const result = retrieve(db(), { query: "anything", project: "demo", limit: 20, now: NOW });
  assert.deepEqual(result.hits, []);
  assert.equal(result.diagnostics.no_hit_reason, "EMPTY_DATABASE");
  assert.equal(result.diagnostics.no_hit_code, "NO_MATCH_IN_PROJECT");
  assert.equal(result.truncated, false);
});

test("no_hit_reason WRONG_SCOPE: a matching row exists OUTSIDE the requested scope and the scope-ignoring probe finds it", (t) => {
  fx = fixture(t, "reason-wrong-scope");
  // The requested scope holds exactly ONE live record which does NOT match, so
  // "the scope is empty" cannot explain the miss on its own: the scope-ignoring
  // probe is what distinguishes WRONG_SCOPE from NO_LEXICAL_MATCH.
  seed({ title: "unrelated note", body: "alpha bravo charlie", project: "demo" });
  const elsewhere = seed({ title: "wal note", body: "wal filler filler filler", project: "other" });

  // PROOF that the row WOULD have been returned had the scope filter been absent.
  const withoutScope = searchRecords(db(), { query: "wal", limit: 20 });
  assert.deepEqual(
    withoutScope.hits.map((h) => h.id),
    [elsewhere],
    "the fixture is wrong: v1 must find the row when no project is named",
  );

  const result = retrieve(db(), { query: "wal", project: "demo", limit: 20, now: NOW });
  assert.deepEqual(result.hits, []);
  assert.equal(result.diagnostics.no_hit_reason, "WRONG_SCOPE");
  assert.equal(result.diagnostics.no_hit_code, "NO_MATCH_IN_PROJECT");
});

test("no_hit_reason WRONG_SCOPE: the requested scope holds zero live records at all", (t) => {
  fx = fixture(t, "reason-wrong-scope-empty-scope");
  seed({ title: "wal note", body: "wal filler filler filler", project: "other" });
  seed({ title: "wal glob", body: "wal filler filler filler", project: GLOBAL_PROJECT });

  const result = retrieve(db(), { query: "wal", project: "demo", limit: 20, now: NOW });
  assert.deepEqual(result.hits, []);
  assert.equal(result.diagnostics.no_hit_reason, "WRONG_SCOPE");
});

test("no_hit_reason NO_LEXICAL_MATCH: FTS5 matched nothing anywhere and the scope holds live records", (t) => {
  fx = fixture(t, "reason-no-lexical");
  seed({ title: "wal note", body: "wal filler filler filler", project: "demo" });
  seed({ title: "other note", body: "alpha bravo charlie", project: "demo" });

  const result = retrieve(db(), { query: "zzzznothinghere", project: "demo", limit: 20, now: NOW });
  assert.deepEqual(result.hits, []);
  assert.equal(result.diagnostics.no_hit_reason, "NO_LEXICAL_MATCH");
  assert.equal(result.diagnostics.no_hit_code, "NO_MATCH_IN_PROJECT");
});

test("no_hit_reason FILTERED_SUPERSEDED: FTS5 matched, but every match was superseded", (t) => {
  fx = fixture(t, "reason-superseded");
  const oldId = seed({ title: "wal note", body: "wal filler filler filler", project: "demo" });
  // R3c FIXTURE CORRECTION, and the reason matters. This row USED to be titled
  // "wal other" with the body "wal bravo charlie delta" - i.e. it MATCHED "wal",
  // was LIVE, and therefore should always have been returned (v1 returns it too:
  // searchRecords filters `superseded_by IS NULL`, not "contains the term"). The
  // test passed only because the 2.0 threshold dropped a live match for a
  // degenerate reason - see LEXICAL_DEGENERATE_EPS in retrieval.ts - so the
  // fixture never tested what its name claims. With the term removed from the
  // replacement's text, "the only row that matches is the superseded one" is
  // true of the fixture, and the assertion below is a real assertion.
  const newId = seed({ title: "other note", body: "bravo charlie delta echo", project: "demo" });
  db().prepare("UPDATE records SET superseded_by = ?, status = 'SUPERSEDED' WHERE id = ?").run(newId, oldId);
  // A live record keeps the scope non-empty, so EMPTY_DATABASE and WRONG_SCOPE
  // are both inapplicable.
  seed({ title: "unrelated", body: "alpha bravo charlie delta", project: "demo" });

  const result = retrieve(db(), { query: "wal", project: "demo", limit: 20, now: NOW });
  assert.deepEqual(result.hits, []);
  assert.equal(result.diagnostics.no_hit_reason, "FILTERED_SUPERSEDED");
  assert.equal(result.diagnostics.no_hit_code, "NO_MATCH_IN_PROJECT");
  // The negative control the corrected fixture buys: the LIVE row that does not
  // match proves the scope is non-empty for a reason other than the term.
  assert.equal(result.diagnostics.candidate_count, 0, "a superseded row is not a candidate at all");
});

test("no_hit_reason BELOW_THRESHOLD: candidates existed and survived the filters, but every one scored below minFinal", (t) => {
  fx = fixture(t, "reason-below-threshold");
  corpus("wal");
  const id = seed({ title: "wal note", body: "wal filler filler filler", project: "demo" });

  // Control: with the shipped policy this fixture DOES return its candidate, so
  // the reason below is about the threshold and about nothing else.
  const control = retrieve(db(), { query: "wal", project: "demo", limit: 20, now: NOW });
  assert.ok(control.hits.some((h) => h.id === id), "the control must return the candidate with the shipped policy");
  assert.equal(control.diagnostics.no_hit_reason, null);
  assert.ok(explanationOf(control, id).score < 1, "the control candidate must not sit at the clamp, or minFinal=0.999 could not bite");

  const strict: typeof SCORING_POLICY = {
    ...SCORING_POLICY,
    threshold: { minLexical: SCORING_POLICY.threshold.minLexical, minFinal: 0.999 },
  };
  const result = retrieve(db(), { query: "wal", project: "demo", limit: 20, policy: strict, now: NOW });
  assert.deepEqual(result.hits, []);
  assert.ok(
    result.diagnostics.candidate_count > 0,
    "phase A must have found candidates, or BELOW_THRESHOLD is not the first applicable reason",
  );
  assert.ok(
    result.diagnostics.explanations.every((e) => !e.passed_threshold),
    "every candidate must be reported as having failed the threshold",
  );
  assert.equal(result.diagnostics.no_hit_reason, "BELOW_THRESHOLD");
  assert.equal(result.diagnostics.no_hit_code, "NO_MATCH_IN_PROJECT");
});

/* ========================================================================== */
/* RETRIEVAL / NO-HIT CODE - the three model-facing codes                     */
/* ========================================================================== */

test("no_hit_code NO_MATCH_IN_PROJECT: project scope that did not match", (t) => {
  fx = fixture(t, "code-project");
  seed({ title: "wal note", body: "wal filler filler", project: "demo" });
  const result = retrieve(db(), { query: "zzzznothinghere", project: "demo", limit: 20, now: NOW });
  assert.equal(result.diagnostics.no_hit_code, "NO_MATCH_IN_PROJECT");
});

test("no_hit_code NO_MATCH_IN_GLOBAL: global scope that did not match", (t) => {
  fx = fixture(t, "code-global");
  seed({ title: "wal note", body: "wal filler filler", project: "demo" });
  const result = retrieve(db(), { query: "zzzznothinghere", project: "demo", scope: "global", limit: 20, now: NOW });
  assert.equal(result.diagnostics.no_hit_code, "NO_MATCH_IN_GLOBAL");
  assert.equal(result.diagnostics.no_hit_reason, "WRONG_SCOPE");
});

test("no_hit_code NO_CURRENT_MATCH: scope=both with at least one live GLOBAL record and no current match", (t) => {
  fx = fixture(t, "code-both");
  seed({ title: "unrelated global", body: "alpha bravo charlie", project: GLOBAL_PROJECT });
  seed({ title: "unrelated project", body: "alpha bravo charlie", project: "demo" });

  const result = retrieve(db(), { query: "zzzznothinghere", project: "demo", scope: "both", limit: 20, now: NOW });
  assert.equal(result.diagnostics.no_hit_code, "NO_CURRENT_MATCH");
});

test("no_hit_code fallback: scope=both with ZERO live GLOBAL records reports NO_MATCH_IN_PROJECT", (t) => {
  fx = fixture(t, "code-both-no-global");
  seed({ title: "unrelated project", body: "alpha bravo charlie", project: "demo" });

  const result = retrieve(db(), { query: "zzzznothinghere", project: "demo", scope: "both", limit: 20, now: NOW });
  assert.equal(result.diagnostics.no_hit_reason, "NO_LEXICAL_MATCH");
  // DOCUMENTED FALLBACK. `NO_CURRENT_MATCH` means "there is a global version but
  // it is not current". With no live GLOBAL record at all there is no global
  // version either, so NO_CURRENT_MATCH would be false - and the closed enum has
  // no fourth value. Inside NO_MATCH_IN_PROJECT the honest answer is that the
  // project simply has no match, which is true.
  assert.equal(
    result.diagnostics.no_hit_code,
    "NO_MATCH_IN_PROJECT",
    "with no live global record, NO_CURRENT_MATCH would be a lie",
  );

  // CONTROL: the same call WITH a live global record does report NO_CURRENT_MATCH,
  // so the branch above is a real branch and not the only value ever produced.
  const globalId = seed({ title: "unrelated global", body: "delta echo foxtrot", project: GLOBAL_PROJECT });
  const withGlobal = retrieve(db(), { query: "zzzznothinghere", project: "demo", scope: "both", limit: 20, now: NOW });
  assert.equal(
    withGlobal.diagnostics.no_hit_code,
    "NO_CURRENT_MATCH",
    `control: ${globalId} is a live GLOBAL record, so the code must differ from the fallback above`,
  );
});
/* ========================================================================== */
/* RETRIEVAL / v1 PARITY                                                      */
/* ========================================================================== */

test("retrieval: v1 parity - every id searchRecords returns is either returned by retrieve or provably below the threshold", (t) => {
  fx = fixture(t, "v1-parity");
  background(200);
  const corpusRows: Array<[string, string, string, string]> = [
    ["ber", "wal", "demo", "fact"],
    ["ber", "alfa", "demo", "fact"],
    ["ber", "bravo", GLOBAL_PROJECT, "decision"],
    ["charlie", "delta", "demo", "constraint"],
    ["ber", "echo", "demo", "failure"],
    ["ber", "foxtrot", "other", "fact"],
    ["ber", "golf", "demo", "fix"],
    ["bravo", "hotel", "demo", "fact"],
    ["ber", "india", "demo", "fact"],
    ["ber", "juliett", GLOBAL_PROJECT, "fact"],
  ];
  for (const [title, body, project, kind] of corpusRows) {
    seed({
      title: `${title} note`,
      body: `${body} filler filler filler filler`,
      project,
      kind,
      status: title === "charlie" ? "PROVEN" : "UNPROVEN",
    });
  }
  // One stale-but-live row, so the fixture contains a record freshness pushes down.
  seed({ title: "ber kilo", body: "lima filler filler filler", project: "demo", updatedAt: "2019-01-01T00:00:00.000Z" });

  const v1 = searchRecords(db(), { query: "ber", project: "demo", limit: 20 });
  const v2 = retrieve(db(), { query: "ber", project: "demo", limit: 20, now: NOW });

  const v1Ids = v1.hits.map((h) => h.id);
  const v2Ids = ids(v2.hits);
  const byId = new Map(v2.diagnostics.explanations.map((e) => [e.id, e]));

  const missing = v1Ids.filter((id) => !v2Ids.includes(id));
  for (const id of missing) {
    const e = byId.get(id);
    assert.ok(e !== undefined, `v1 returned ${id} but it never entered 2.0's candidate pool; the drop is NOT the threshold`);
    assert.equal(e.passed_threshold, false, `${id} was dropped, so the threshold must be the reason`);
    const belowMinFinal = e.score < SCORING_POLICY.threshold.minFinal;
    const belowMinLexical = e.lexical < SCORING_POLICY.threshold.minLexical;
    assert.ok(belowMinFinal || belowMinLexical, `${id} was dropped without being below either drop line`);
  }
  // Every v1 hit must at least have entered the pool: for the same query and
  // scope, 2.0 never retrieves LESS than v1 did.
  for (const id of v1Ids) {
    assert.ok(byId.has(id), `v1 returned ${id} but 2.0's candidate pool did not contain it`);
  }
  console.log(
    `[v1-parity] v1 returned ${v1Ids.length} ids; retrieve returned ${v2Ids.length}; ` +
      `${missing.length} of v1's ids are missing from 2.0 and all ${missing.length} are provably below ` +
      `minFinal=${SCORING_POLICY.threshold.minFinal} / minLexical=${SCORING_POLICY.threshold.minLexical}`,
  );
});

/* ========================================================================== */
/* RETRIEVAL / the exact Phase A statement                                     */
/* ========================================================================== */

test("retrieval: phase A issues bm25() weighted in the FTS5 COLUMN ORDER (body, title)", (t) => {
  fx = fixture(t, "phase-a-sql");
  background(150);
  seed({ title: "wal note", body: "wal filler filler", project: "demo" });

  // Read the statement the engine actually executed, off the live DatabaseSync:
  // a reversed weights tuple cannot survive this.
  const seen: string[] = [];
  const handle = db() as unknown as { prepare: DatabaseSync["prepare"] };
  const original = handle.prepare;
  handle.prepare = function (this: DatabaseSync, sql: string) {
    seen.push(sql);
    return original.call(this, sql) as unknown as ReturnType<DatabaseSync["prepare"]>;
  } as DatabaseSync["prepare"];
  let result: RetrievalResult;
  try {
    result = retrieve(db(), { query: "wal", project: "demo", limit: 20, now: NOW });
  } finally {
    handle.prepare = original;
  }

  assert.equal(result!.hits.length, 1, "the probe must not have changed the search");
  const phaseA = seen.find((sql) => sql.includes("bm25("));
  assert.ok(phaseA !== undefined, `no bm25() statement was issued; saw ${JSON.stringify(seen)}`);
  const sql = phaseA.replace(/\s+/g, " ").trim();
  assert.match(sql, /bm25\(records_fts,\s*1(?:\.0)?\s*,\s*10(?:\.0)?\s*\)/);
  assert.match(sql, /FROM records_fts/);
  assert.match(sql, /JOIN records r ON r\.rowid = records_fts\.rowid/);
  assert.match(sql, /WHERE records_fts MATCH \?/);
  assert.match(sql, /r\.superseded_by IS NULL/);
  assert.match(sql, /ORDER BY rank/);
  assert.match(sql, /LIMIT \?/);
  console.log(`[phase-a-sql] ${sql}`);
});
