/**
 * ADVERSARIAL QA for TASK.md §6 (Contradiction Resolution) and §7
 * (Deduplication + Canonical Memory).
 *
 * ============================================================================
 * WHY THIS FILE EXISTS
 * ============================================================================
 * `tests/cluster-07-conflict.test.ts` (16 tests) and
 * `tests/cluster-08-canonical.test.ts` are another agent's record of its own
 * claim. §26 says a feature is not PASS merely because code exists, so this file
 * is the independent check on that record. It is written to FAIL, not to agree:
 * every row below names a way the two modules could be wrong, and where the
 * module turns out to be right the test says so with an instrument that can
 * detect the opposite.
 *
 * The six attack modes, one per block:
 *   §6-1  the silent pick      — an unresolvable conflict must yield CONFLICT
 *   §6-2  the priority ladder  — `model` must be last, and the ladder total
 *   §6-3  deletion             — §6 "never delete conflicting memories"
 *   §7-1  the three-tier ladder— exact / lexical / semantic, ORDERED
 *   §7-2  graceful degradation — §23: skip must be REPORTED, never silent
 *   §7-3  canonical identity   — deterministic, content-derived, one fact for N
 *
 * ============================================================================
 * NON-VACUITY
 * ============================================================================
 * Two techniques are used, and every test block names which one it relies on.
 *
 *  1. A NEGATIVE CONTROL in the same test: an input one step away from the
 *     asserted one, whose answer must DIFFER. If both give the same answer the
 *     assertion is measuring nothing, and the test fails rather than passing
 *     vacuously.
 *  2. A MUTATION CHECK (see the header of tests/cluster-12-mutations.md, run
 *     out-of-tree against copies of the modules). Three planted defects were
 *     caught by named tests here; those results are reported, not assumed.
 *
 * "All green" in this file is evidence that these assertions do not currently
 * detect a defect. It is NOT evidence the modules are correct, and the report
 * says which of the two was actually established for each row.
 *
 * ============================================================================
 * GROUND RULES OBSERVED HERE
 * ============================================================================
 *  - No file outside this one is modified. `src/core/conflict.ts`,
 *    `src/core/dedup.ts`, `tests/cluster-07-*` and `tests/cluster-08-*` are read
 *    as evidence and never written; a defect found in them is REPORTED with
 *    file:line and a reproducing test, not fixed.
 *  - Fixtures resolve through `tests/support/portable.ts`. No drive letter and no
 *    `a fixed workstation path is used, so the suite stays portable.
 *  - Zero new dependencies. Zero network. Zero spawned processes.
 *  - No `new Date()` anywhere: every timestamp this file asserts on is either a
 *    literal or injected. `node:test` measures its own duration_ms; that is the
 *    harness, not this suite.
 *  - Every SQLite handle is CLOSED inside the test body, before
 *    `withFreshDir` removes the directory. This is not a style preference: two
 *    tests in `tests/cluster-08-canonical.test.ts` currently fail with
 *    `EPERM, Permission denied` from exactly this leak (see the report).
 *  - Node 24 type-stripping PARSES TypeScript but does not type-check it, and
 *    `tsc` is not installed on this host, so the discriminated union
 *    `DecidedConflict | UndecidedConflict` is pinned by RUNTIME assertions only.
 *    Type safety is an unclosed gap, stated as such and not claimed.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

import {
  CONFLICT_OUTCOMES,
  EVIDENCE_STRENGTH_ELIGIBLE_RANKS,
  RECENCY_ELIGIBLE_RANKS,
  RELATIONS,
  RESOLUTION_REASONS,
  SOURCE_PRIORITY,
  describePriority,
  findConflicts,
  priorityFor,
  resolveConflict,
} from "../src/core/conflict.ts";
import {
  DEDUP_LEVELS,
  DEDUP_SEMANTIC_THRESHOLD,
  DEDUP_SKIP_REASONS,
  canonicalIdFor,
  clusterIdFor,
  clusterRecords,
  dedupReport,
  persistClusters,
} from "../src/core/dedup.ts";
import { LIFECYCLE_STATUSES, SOURCE_TYPES, isClusterMetaAvailable, readRecordMeta, setLifecycle, upsertRecordMeta } from "../src/core/cluster-meta.ts";
import { RECORD_STATUSES } from "../src/core/evidence.ts";
import { openStore } from "../src/core/store.ts";
import { openMigratedStore } from "./support/migrated-store.ts";
import { getRecord, saveRecord } from "../src/core/records.ts";
import { withFreshDir } from "./support/portable.ts";
import { PRUNE_DROP_REASONS, pruneContext } from "../src/cluster/prune.ts";

/* ========================================================================== */
/* fixtures                                                                    */
/* ========================================================================== */

/** A §6/§7-shaped record. No clock, no store, no randomness. */
function rec(id: string, title: string, body: string, extra: Record<string, unknown> = {}): any {
  return { id, title, body, kind: "fact", project: "BlackBirdDB", status: "ACTIVE", ...extra };
}

/** Every permutation of `items`, so order-independence is measured, not assumed. */
function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i++) {
    const rest = [...items.slice(0, i), ...items.slice(i + 1)];
    for (const tail of permutations(rest)) out.push([items[i]!, ...tail]);
  }
  return out;
}

/** Every ordered pair drawn from `sides`, excluding a record paired with itself. */
function orderedPairs<T>(sides: T[]): Array<[T, T]> {
  const out: Array<[T, T]> = [];
  for (const a of sides) for (const b of sides) if (a !== b) out.push([a, b]);
  return out;
}

/** One side of §6, with provenance chosen explicitly. */
function side(id: string, source_type: string | null, extra: Record<string, unknown> = {}): any {
  return { id, source_type, ...extra };
}

/**
 * Every NON-model side the §6-2 sweeps can pair a model side against: each source the
 * vocabulary knows, both verification states, six stored strengths and three
 * timestamps. Nothing is filtered by rank: the point of the §6-2-A sweep is that the
 * model side loses or is refused at EVERY rung, including the rank-5 rivals it used
 * to beat. (The sibling 288-pair test deliberately filters to ranks above 5; this one
 * must not, and the two are kept separate on purpose.)
 */
function allRivalSides(): any[] {
  const rivals: any[] = [];
  for (const source_type of SOURCE_TYPES) {
    if (source_type === "model") continue;
    for (const verified of [false, true]) {
      for (const evidence_strength of [null, 0.0, 0.3, 0.55, 0.95, 1.0]) {
        for (const verified_at of [null, "2026-10-01T00:00:00Z", "2026-10-04T00:00:00Z"]) {
          rivals.push(side(`rival_${rivals.length}`, source_type, { verified, evidence_strength, verified_at }));
        }
      }
    }
  }
  return rivals;
}

/* ========================================================================== */
/* §6-1  THE SILENT PICK                                                        */
/* ========================================================================== */
/*
 * TASK.md §6 line 248, quoted verbatim:
 *
 *   "Если конфликт невозможно надёжно разрешить — передавать модели явный
 *    `CONFLICT` вместо молчаливого выбора."
 *
 *   -> "If a conflict cannot be reliably resolved, hand the model an explicit
 *       CONFLICT instead of a silent choice."
 *
 * The attack: a resolver that ALWAYS returns a winner satisfies every test that
 * only ever looks for a winner. So this block asserts BOTH arms from fixtures
 * that differ ONLY in provenance, and asserts that the outcome actually flips.
 * A detector that cannot tell "decided" from "undecided" fails here.
 */

/** Pairs that are equal in every respect except that §6 can/cannot rank them. */
const RANKED = {
  decided: side("rec_user", "user", { verified: true }),
  decidedTwin: side("rec_test", "test", { verified: true }),
};
const UNRANKED = {
  twoEqualFiles: resolveConflict({ a: side("rec_f1", "file"), b: side("rec_f2", "file") }),
  twoModelClaims: resolveConflict({
    a: side("rec_m1", "model", { verified_at: "2026-10-04T00:00:00Z" }),
    b: side("rec_m2", "model", { verified_at: "2026-10-01T00:00:00Z" }),
  }),
};

test("§6-1 FIXTURE SANITY: these two record pairs are a real, detected contradiction", () => {
  // The block below asserts things about a CONFLICT. If findConflicts never
  // reports the fixture, "no winner was invented" would be trivially true and the
  // whole §6-3 deletion row would be measuring nothing. Assert the fixture first.
  const detected = findConflicts([
    { id: "rec_on", title: "Rate limiter is enabled", body: "the rate limiter flag is enabled for the public API", kind: "fact", project: "BlackBirdDB", status: "ACTIVE" },
    { id: "rec_off", title: "Rate limiter is disabled", body: "the rate limiter flag is disabled for the public API", kind: "fact", project: "BlackBirdDB", status: "ACTIVE" },
  ]);
  assert.equal(detected.length, 1, "the §6-3 fixture must actually contradict itself");
  assert.deepEqual([detected[0]!.a, detected[0]!.b], ["rec_off", "rec_on"]);
  assert.ok((RELATIONS as readonly string[]).includes("CONTRADICTS"));
});

test("§6-1 UNDECIDED ARM: an unrankable contradiction yields CONFLICT and NO winner", () => {
  // The six shapes §6 must refuse to guess on.
  const refusals = [
    UNRANKED.twoEqualFiles,
    UNRANKED.twoModelClaims,
    resolveConflict({ a: side("rec_p", "file"), b: side("rec_q", "user", { verified: true }), subject: { subject: "rl", predicate: "on", scope: "prod", validity_overlap: false } }),
    resolveConflict({ a: { id: "" }, b: side("rec_h", "file") }),
    resolveConflict({ a: side("rec_z", "file"), b: side("rec_z", "user", { verified: true }) }),
    resolveConflict(null as never),
    resolveConflict({ a: side("rec_x", "file"), b: undefined as never }),
  ];

  for (const outcome of refusals) {
    assert.equal(outcome.outcome, "CONFLICT", JSON.stringify(outcome));
    assert.equal(outcome.decided, false);
    assert.equal(outcome.winner, null, "a refusal must not name a winner");
    assert.equal(outcome.loser, null);
    assert.equal(outcome.tiebreak, null);
    assert.equal(outcome.relation, "CONTRADICTS", "a refusal records the disagreement, it does not supersede");
  }

  // The two refusals above must not be indistinguishable from each other: the
  // model case has its own reason token, which is what lets a caller treat
  // "two model claims" differently from "two equal config reads".
  assert.equal(UNRANKED.twoEqualFiles.reason, "equal_priority_equal_evidence");
  assert.equal(UNRANKED.twoModelClaims.reason, "model_inference_recency_refused");
  assert.notEqual(UNRANKED.twoEqualFiles.reason, UNRANKED.twoModelClaims.reason);
});

test("§6-1 DECIDED ARM: when the ladder separates them, a real winner is returned", () => {
  const outcome = resolveConflict({ a: RANKED.decided, b: RANKED.decidedTwin });
  assert.equal(outcome.outcome, "RESOLVED");
  assert.equal(outcome.decided, true);
  assert.equal(outcome.winner, "rec_user");
  assert.equal(outcome.loser, "rec_test");
  assert.equal(outcome.relation, "SUPERSEDES");
  assert.equal(outcome.reason, "priority_ladder");
  assert.ok(outcome.winner_rank !== null && outcome.winner_rank < (outcome.loser_rank as number), "the winner must sit on the stronger rung");
});

test("§6-1 THE DISCRIMINATOR: the SAME shape of input yields both arms, and the outcome tracks ONLY provenance", () => {
  // This is the test that gives §6-1 its value. Four cases, one template:
  // two records, same kind of input, and ONLY the provenance differs.
  const cases: Array<{ label: string; a: any; b: any; want: "RESOLVED" | "CONFLICT" }> = [
    { label: "user beats model", a: side("u", "user", { verified: true }), b: side("m", "model"), want: "RESOLVED" },
    { label: "two equal file reads", a: side("f1", "file"), b: side("f2", "file"), want: "CONFLICT" },
    { label: "verified test beats config", a: side("t", "test", { verified: true }), b: side("f", "file"), want: "RESOLVED" },
    { label: "two model claims", a: side("m1", "model"), b: side("m2", "model"), want: "CONFLICT" },
  ];

  const observed = new Map<string, string>();
  for (const testCase of cases) {
    const outcome = resolveConflict({ a: testCase.a, b: testCase.b });
    assert.equal(outcome.outcome, testCase.want, `${testCase.label}: ${JSON.stringify(outcome)}`);
    observed.set(testCase.label, outcome.outcome);
  }

  // Both arms really were exercised: a resolver that only ever answers one way
  // cannot produce this set. Asserted as a COUNT, not as a comment.
  const arms = new Set(observed.values());
  assert.deepEqual([...arms].sort(), ["CONFLICT", "RESOLVED"], "the fixture must exercise both arms");
  assert.equal(observed.get("user beats model"), "RESOLVED");
  assert.equal(observed.get("two equal file reads"), "CONFLICT");

  // The outcome vocabulary is CLOSED at two, so "undecided" cannot be spelled
  // some third way and silently read as "decided".
  assert.deepEqual([...CONFLICT_OUTCOMES].sort(), ["CONFLICT", "RESOLVED"]);

  // A decided outcome's winner is ALWAYS one of the two ids offered. This is what
  // makes "no id was invented" a checked property rather than a promise.
  for (const testCase of cases) {
    const outcome = resolveConflict({ a: testCase.a, b: testCase.b });
    if (outcome.outcome !== "RESOLVED") continue;
    assert.equal([testCase.a.id, testCase.b.id].includes(outcome.winner as string), true, "the winner must be one of the two sides");
  }
});

test("§6-1 EXHAUSTIVE SWEEP: over 300 provenance pairs both arms occur, and every RESOLVED winner is one of the two ids", () => {
  // Exhaustive rather than sampled: every combination of the six real sources,
  // both verification states, three strength settings and three timestamp
  // settings, paired in both orders. A sampled sweep can miss the shape that
  // breaks; this one cannot.
  const variants: any[] = [];
  for (const source_type of [...SOURCE_TYPES, null]) {
    for (const verified of [false, true]) {
      for (const evidence_strength of [null, 0.3, 0.95]) {
        for (const verified_at of [null, "2026-01-01T00:00:00Z", "2026-06-01T00:00:00Z"]) {
          variants.push({ id: `v${variants.length}`, source_type, verified, evidence_strength, verified_at });
        }
      }
    }
  }
  const pairs = orderedPairs(variants);
  assert.ok(pairs.length > 300, `the sweep must be exhaustive, got ${pairs.length} pairs`);

  const byOutcome = new Map<string, number>();
  for (const [a, b] of pairs) {
    const outcome = resolveConflict({ a, b });
    byOutcome.set(outcome.outcome, (byOutcome.get(outcome.outcome) ?? 0) + 1);
    assert.ok((CONFLICT_OUTCOMES as readonly string[]).includes(outcome.outcome));
    if (outcome.outcome === "RESOLVED") {
      assert.equal([a.id, b.id].includes(outcome.winner as string), true);
      assert.notEqual(outcome.winner, outcome.loser);
      // §6 line 234-246: the winner is always on a STRICTLY stronger rung OR the
      // ladder tied and a later rule separated it. A RESOLVED outcome whose
      // winner is on a WEAKER rung than the loser while claiming
      // reason="priority_ladder" would be a contradiction inside the result.
      if (outcome.reason === "priority_ladder") {
        assert.ok(
          (outcome.winner_rank as number) < (outcome.loser_rank as number),
          `priority_ladder must award the stronger rung: ${JSON.stringify(outcome)}`,
        );
      }
    } else {
      assert.equal(outcome.winner, null);
      assert.equal(outcome.loser, null);
    }
  }
  assert.ok((byOutcome.get("RESOLVED") ?? 0) > 0, "the sweep must produce winners");
  assert.ok((byOutcome.get("CONFLICT") ?? 0) > 0, "the sweep must produce refusals");
  assert.equal((byOutcome.get("RESOLVED") ?? 0) + (byOutcome.get("CONFLICT") ?? 0), pairs.length, "every pair must land on exactly one arm");
});

/* ========================================================================== */
/* §6-2  THE PRIORITY LADDER                                                    */
/* ========================================================================== */
/*
 * TASK.md §6 lines 234-246, quoted verbatim:
 *
 *   "Приоритет:
 *      explicit user statement
 *      > verified tool/test
 *      > project/config source
 *      > older verified fact
 *      > model inference"
 *
 * TASK.md §5 line 201: "Model-generated information без подтверждения не должна
 * автоматически считаться максимально надёжной."
 * TASK.md §25 forbids relying on it too.
 *
 * The attack: assert `model` can never WIN, in any configuration.
 */

/** Every §6 rung, as `priorityFor` actually computes it. */
const RANK = {
  user: priorityFor({ source_type: "user", verified: false }),
  testVerified: priorityFor({ source_type: "test", verified: true }),
  toolVerified: priorityFor({ source_type: "tool", verified: true }),
  file: priorityFor({ source_type: "file", verified: false }),
  system: priorityFor({ source_type: "system", verified: false }),
  model: priorityFor({ source_type: "model", verified: false }),
  noSourceVerified: priorityFor({ source_type: null, verified: true }),
};

test("§6-2 LADDER ORDER: user > verified tool/test > config > older verified > model", () => {
  assert.equal(RANK.user, 1, "explicit user statement");
  assert.equal(RANK.testVerified, 2, "verified tool/test");
  assert.equal(RANK.toolVerified, 2, "verified tool/test");
  assert.equal(RANK.file, 3, "project/config source");
  assert.equal(RANK.system, 3, "project/config source");
  assert.equal(RANK.noSourceVerified, 4, "older verified fact");
  assert.equal(RANK.model, 5, "model inference");

  // Strictly decreasing, asserted pairwise rather than by eyeballing the table.
  assert.ok(RANK.user < RANK.testVerified, "a user statement outranks a verified test");
  assert.ok(RANK.testVerified < RANK.file, "a verified test outranks a config source");
  assert.ok(RANK.file < RANK.noSourceVerified, "a config source outranks an older verified fact");
  assert.ok(RANK.noSourceVerified < RANK.model, "an older verified fact outranks model inference");

  // And the resolver honours the ladder, not just the table.
  const userBeatsTest = resolveConflict({ a: side("u", "user", { verified: true }), b: side("t", "test", { verified: true }) });
  assert.equal(userBeatsTest.winner, "u");
  assert.equal(userBeatsTest.reason, "priority_ladder");
  const testBeatsConfig = resolveConflict({ a: side("t", "test", { verified: true }), b: side("c", "file") });
  assert.equal(testBeatsConfig.winner, "t");
  assert.equal(testBeatsConfig.reason, "priority_ladder");
  const configBeatsModel = resolveConflict({ a: side("c", "file"), b: side("m", "model") });
  assert.equal(configBeatsModel.winner, "c");
  assert.equal(configBeatsModel.reason, "priority_ladder");
});

test("§6-2 MODEL IS PINNED LAST: no verification and no evidence strength promotes it", () => {
  // The strongest attack available on §5 line 201: hand the model record every
  // advantage a caller could hand it and check the rung does not move.
  for (const verified of [false, true]) {
    for (const evidence_strength of [null, 0.0, 0.5, 1.0]) {
      for (const verified_at of [null, "2026-06-01T00:00:00Z"]) {
        const rank = priorityFor({ source_type: "model", verified, evidence_strength, verified_at } as never);
        assert.equal(rank, 5, `model ${JSON.stringify({ verified, evidence_strength, verified_at })} must stay at rank 5`);
      }
    }
  }
  // §6 model inference is also excluded from the recency tie-break, so the newest
  // model claim cannot win by timestamp either.
  assert.equal((RECENCY_ELIGIBLE_RANKS as readonly number[]).includes(5), false);
});

test("§6-2 THE LADDER IS TOTAL over the real source vocabulary, and nothing else is ranked", () => {
  const ranked = SOURCE_PRIORITY.flatMap((rung) => [...rung.sources]);
  assert.deepEqual([...ranked].sort(), [...SOURCE_TYPES].sort(), "every real source_type reaches exactly one rung");
  assert.equal(new Set(ranked).size, ranked.length, "no source may sit in two rungs");

  // An unrecognised source is NEVER promoted into an authoritative rung. This is
  // the half of "not silently given a rung" that is a real safety property.
  for (const unknown of ["telepathy", "USER", "Model", "", " user", "user "]) {
    for (const verified of [false, true]) {
      const rank = priorityFor({ source_type: unknown, verified });
      assert.ok(rank === 4 || rank === 5, `unknown source ${JSON.stringify(unknown)} reached an authoritative rung ${rank}`);
      assert.ok(rank >= RANK.file, "an unknown source must never outrank a config source");
    }
  }
  // KNOWN LIMITATION, reported not asserted away: the module neither REFUSES an
  // unrecognised source nor REPORTS that it did not recognise it. `priorityFor`
  // returns a bare integer with no diagnostic channel, and no exported function
  // surfaces "this source_type was not in the vocabulary". Measured: verified
  // unknown -> 4, unverified unknown -> 5. See the report, §6-2 row.
  assert.equal(priorityFor({ source_type: "telepathy", verified: true }), 4);
  assert.equal(priorityFor({ source_type: "telepathy", verified: false }), 5);
});

test("§6-2-B FIXED: an UNRECOGNISED source is REPORTED explicitly, and its rank is unchanged", () => {
  // ---------------------------------------------------------------------------
  // FINDING §6-2-B. NOW FIXED IN src/core/conflict.ts.
  // ---------------------------------------------------------------------------
  // WHAT THE FINDING WAS. `priorityFor` returned a bare integer with no refusal and
  // no diagnostic, so an invented `source_type` — a hand-edited row, a typo, a value
  // from a future schema — was silently numbered exactly like a source the ladder
  // knows. MEASURED before the fix: priorityFor({source_type:"telepathy",verified:true})
  // returned 4 and the unverified form returned 5, with nothing recorded either way.
  //
  // The SAFETY half was already correct and is asserted unchanged by the sibling test
  // above: an unrecognised source is never promoted into an authoritative rung. What
  // was missing was the STATEMENT, and TASK.md §23 asks for exactly that.
  //
  // REQUIREMENT ASSERTED HERE: the unrecognised case is explicit and REPORTED, through
  // a SEPARATE diagnostic entry point rather than a throw — §23 says a new feature
  // must never become a single point of failure, and `priorityFor` is total by contract
  // (the sibling NEGATIVE CONTROL test feeds it null, 0, "", [], {source_type: 7}).
  // So `describePriority` is total too, and only a caller that asks for it pays.

  // (a) THE VERDICT for the invented sources, over both verification states.
  const invented = [
    { source_type: "telepathy", verified: true, rank: 4 },
    { source_type: "telepathy", verified: false, rank: 5 },
    { source_type: "bogus", verified: true, rank: 4 },
    { source_type: "bogus", verified: false, rank: 5 },
    { source_type: "USER", verified: true, rank: 4 },
  ];
  for (const row of invented) {
    const diagnostic = describePriority(row);
    assert.equal(diagnostic.status, "unrecognised", `${JSON.stringify(row)} must be reported as unrecognised`);
    assert.equal(diagnostic.rank, row.rank, `${JSON.stringify(row)} rank is UNCHANGED by the diagnostic`);
    assert.equal(diagnostic.rank, priorityFor(row), "the diagnostic and the integer must never disagree");
    assert.equal(diagnostic.note.length > 0, true, `${JSON.stringify(row)} must say what was not understood`);
    assert.ok(diagnostic.note.includes(JSON.stringify(row.source_type)), "the note must name the token it did not understand");
    assert.ok(["verified_without_recognised_source", "floor_unverified"].includes(diagnostic.basis), diagnostic.basis);
  }

  // (b) NON-VACUITY: the sweep must be able to answer "recognised" and "absent" too,
  //     or "everything is unrecognised" would satisfy (a) trivially.
  const recognisedRows: Array<[Record<string, unknown>, number]> = [
    [{ source_type: "user", verified: false }, 1],
    [{ source_type: "user", verified: true }, 1],
    [{ source_type: "test", verified: true }, 2],
    [{ source_type: "tool", verified: true }, 2],
    [{ source_type: "file", verified: false }, 3],
    [{ source_type: "system", verified: true }, 3],
    [{ source_type: "model", verified: true }, 5],
    [{ source_type: "model", verified: false }, 5],
  ];
  for (const [row, rank] of recognisedRows) {
    const diagnostic = describePriority(row);
    assert.equal(diagnostic.status, "recognised", `${JSON.stringify(row)} is a real source`);
    assert.equal(diagnostic.rank, rank, `${JSON.stringify(row)} rank must be unchanged`);
    assert.equal(diagnostic.basis, "declared_source");
    assert.equal(diagnostic.note, "", "a rung that claims the source needs no note");
  }
  // Every source the real vocabulary declares is recognised, in both states...
  for (const source_type of SOURCE_TYPES) {
    for (const verified of [false, true]) {
      assert.equal(describePriority({ source_type, verified }).status, "recognised", `${source_type}/${verified}`);
    }
  }
  // ...and things that are NOT in that vocabulary are not. Recognition is exact and
  // case-sensitive: "USER" and "user " are not "user".
  for (const source_type of ["telepathy", "bogus", "USER", "user ", "user\t", "tools"]) {
    for (const verified of [false, true]) {
      assert.equal(describePriority({ source_type, verified }).status, "unrecognised", JSON.stringify(source_type));
    }
  }
  // "Absent" is a THIRD verdict, distinct from both: nothing was declared at all.
  const absent = describePriority({ source_type: null, verified: true });
  assert.equal(absent.status, "absent");
  assert.equal(absent.rank, 4);
  assert.equal(absent.basis, "verified_without_recognised_source");
  assert.equal(absent.source_type, null);
  assert.equal(absent.note.length > 0, true, "an absent source is still worth stating");

  // (c) RECOGNITION IS ABOUT THE VOCABULARY, NOT ABOUT THE RUNG REACHED. An unverified
  //     `tool` claim failed rung 2's verified gate and fell to rung 5, but `tool` is a
  //     source this ladder KNOWS. Reporting that as "unrecognised" would send a caller
  //     hunting for a schema bug that does not exist.
  const gated = describePriority({ source_type: "tool", verified: false });
  assert.equal(gated.rank, 5);
  assert.equal(gated.status, "recognised", "a known source that failed a gate is not an unknown source");
  assert.equal(gated.rung, "model_inference");
  assert.equal(gated.basis, "floor_unverified");
  assert.ok(gated.note.includes("requires verified:true"), "the note must say WHICH gate failed");
  assert.equal(gated.rank, priorityFor({ source_type: "tool", verified: false }), "and the rank is unchanged");

  // (d) THE NOTE IS EXACTLY THE "NOT REACHED BY A RUNG THAT CLAIMS THE SOURCE" SET, and
  //     every field is populated on every row — no optional fields to trip over.
  const everyRow = [...invented, ...recognisedRows.map(([r]) => r), { source_type: null, verified: true }, { source_type: null, verified: false }];
  for (const row of everyRow) {
    const diagnostic = describePriority(row);
    assert.equal(diagnostic.note === "", diagnostic.basis === "declared_source", JSON.stringify(row));
    assert.ok(diagnostic.rung.length > 0, "the rung token is always present");
    assert.ok(diagnostic.rank >= 1 && diagnostic.rank <= 5, JSON.stringify(row));
    assert.equal(typeof diagnostic.source_type === "string" || diagnostic.source_type === null, true);
  }

  // (e) NEGATIVE CONTROL: total and never throwing on the hostile shapes the sibling
  //     `priorityFor` test already pins — and the two readers agree on all of them.
  for (const hostile of [null, undefined, 0, "", [], { source_type: 7 }, { verified: "yes" }, { source_type: { toString: () => "user" } }]) {
    const diagnostic = describePriority(hostile as never);
    assert.equal(Number.isInteger(diagnostic.rank) && diagnostic.rank >= 1 && diagnostic.rank <= 5, true, String(hostile));
    assert.equal(diagnostic.rank, priorityFor(hostile as never), "the two readers must agree on hostile input too");
    assert.ok(["recognised", "absent", "unrecognised"].includes(diagnostic.status), diagnostic.status);
  }

  // (f) NO SHARED STATE: the diagnostic is a fresh value per call, so nothing in it can
  //     be mutated by one caller and read stale by the next (SPEC §5 rule 3).
  const first = describePriority({ source_type: "telepathy", verified: true });
  const second = describePriority({ source_type: "telepathy", verified: true });
  assert.notEqual(first, second, "two calls must not share one object");
  assert.deepEqual(first, second, "and must still agree on content");
  assert.notEqual(first, describePriority({ source_type: "bogus", verified: true }));
});

test("§6-2-A / §25 FIXED: a MODEL CLAIM CANNOT win a conflict on the evidence-strength path", () => {
  // ---------------------------------------------------------------------------
  // FINDING §6-2-A (security-relevant). NOW FIXED IN src/core/conflict.ts.
  // ---------------------------------------------------------------------------
  // WHAT THE FINDING WAS. `addProvenance` (src/core/cluster-meta.ts) stores an
  // explicitly supplied `evidence_strength` of ANY value in [0,1] — the 0.30 default
  // for `model` applies only when the caller OMITS the field — so
  // `source_type='model', evidence_strength=1.0` is a storable row. The resolver's
  // step 3 then compared stored strengths with NO rank guard, so when a model claim
  // and its rival BOTH landed on rung 5 the stored strength decided and the model
  // claim was reported as the WINNER, carrying `winner_rank: 5` — §6's weakest rung.
  // The result contradicted itself, and it is TASK.md §5 line 201 ("model-generated
  // information must not automatically be treated as maximally reliable") and §25 in
  // practice: a number the claim supplied about itself was enough.
  //
  // MEASURED BEFORE THE FIX, verbatim:
  //   {"outcome":"RESOLVED","winner":"rec_model","reason":"evidence_strength",
  //    "tiebreak":"evidence_strength","winner_rank":5,"loser_rank":5}
  //
  // WHY THIS TEST WAS REWRITTEN, and this is a declared assertion change: the previous
  // version of this test asserted that RESOLVED/model result, on purpose, as a
  // regression marker. It went RED the moment the defect was fixed, which is exactly
  // what a marker is supposed to do. The assertions below REPLACE the bug with the
  // requirement: TASK.md §6 line 248 — "if a conflict cannot be reliably resolved, hand
  // the model an explicit CONFLICT instead of a silent choice" — plus §25. The test is
  // NOT deleted, NOT skipped and NOT weakened: it is longer than before, and every
  // positive control below is an assertion that the fix could break.

  // ---------------------------------------------------------------------------
  // (1) THE REPRODUCING CASE ITSELF. Same two records, same stored strengths.
  // ---------------------------------------------------------------------------
  const refused = resolveConflict({
    a: side("rec_model", "model", { evidence_strength: 1.0 }),
    b: side("rec_tool", "tool", { verified: false, evidence_strength: 0.0 }),
  });
  assert.equal(refused.outcome, "CONFLICT", "a rung-5 pair is no longer silently decided");
  assert.equal(refused.decided, false);
  assert.equal(refused.winner, null, "the model claim must NOT be named");
  assert.equal(refused.loser, null);
  assert.equal(refused.relation, "CONTRADICTS");
  assert.equal(refused.tiebreak, null, "no tiebreak ran, so none is reported");
  assert.equal(
    refused.reason,
    "model_inference_evidence_refused",
    "the refusal names the separator that was withheld",
  );
  assert.ok(
    (RESOLUTION_REASONS as readonly string[]).includes(refused.reason),
    "the new reason must be a declared token, not an ad-hoc string",
  );

  // The ranks are still REPORTED on the undecided arm, and they are both 5 — which is
  // the whole point: the pair is rung-5 versus rung-5, so the ladder had nothing to
  // say and the pair was handed back instead of being given a fabricated winner.
  assert.equal(refused.winner_rank, 5);
  assert.equal(refused.loser_rank, 5);

  // Argument order cannot change the verdict either way.
  const reversed = resolveConflict({
    a: side("rec_tool", "tool", { verified: false, evidence_strength: 0.0 }),
    b: side("rec_model", "model", { evidence_strength: 1.0 }),
  });
  assert.deepEqual(reversed, refused, "the refusal must not depend on which side was passed first");

  // ---------------------------------------------------------------------------
  // (2) SAME DEFECT, TWO MODEL CLAIMS: the stronger-stored one used to win. §6's
  // rung-5 pair is refused for exactly the same reason (its own doc already says
  // "the recency rule below is deliberately NOT available inside rank 5" — the
  // evidence-strength rule is now excluded for the identical reason).
  // ---------------------------------------------------------------------------
  const modelVsModel = resolveConflict({
    a: side("rec_m_hi", "model", { evidence_strength: 0.9 }),
    b: side("rec_m_lo", "model", { evidence_strength: 0.1 }),
  });
  assert.equal(modelVsModel.outcome, "CONFLICT");
  assert.equal(modelVsModel.winner, null, "a model claim cannot out-rank another model claim on its own number");
  assert.equal(modelVsModel.reason, "model_inference_evidence_refused");

  // ---------------------------------------------------------------------------
  // (3) EXHAUSTIVE SWEEP: no model side can ever be named the winner on the
  // evidence-strength path, whatever the rival's rung, verification state, stored
  // strength or timestamp. This is the property, not three examples.
  // ---------------------------------------------------------------------------
  const modelSides: any[] = [];
  for (const verified of [false, true]) {
    for (const evidence_strength of [null, 0.0, 0.3, 0.55, 0.95, 1.0]) {
      modelSides.push(side(`model_${modelSides.length}`, "model", { verified, evidence_strength }));
    }
  }
  let decidedAgainstRivals = 0;
  let refusedPairs = 0;
  for (const model of modelSides) {
    for (const rival of allRivalSides()) {
      const outcome = resolveConflict({ a: model, b: rival });
      assert.notEqual(outcome.winner, model.id, `model ${model.id} beat ${JSON.stringify(rival)}: ${JSON.stringify(outcome)}`);
      if (outcome.outcome === "RESOLVED") {
        decidedAgainstRivals++;
        // If a model side IS decided, it can only have been decided by the LADDER,
        // and only against a strictly higher rung. Never by strength.
        assert.notEqual(outcome.tiebreak, "evidence_strength", `model decided by strength: ${JSON.stringify(outcome)}`);
        assert.ok(outcome.winner_rank < 5, `a decided model side must have lost the ladder: ${JSON.stringify(outcome)}`);
      } else {
        refusedPairs++;
      }
    }
  }
  assert.ok(decidedAgainstRivals > 0, "the sweep must still produce ladder decisions, not only refusals");
  assert.ok(refusedPairs > 0, "the sweep must exercise the refusal arm as well");

  // ---------------------------------------------------------------------------
  // (4) NEGATIVE CONTROL for the fix itself: the ladder DOES stop the model claim
  // whenever the rival is on any rung above 5. Same model record, same strength
  // 1.0, different rival. (Unchanged from the pre-fix version of this test — the
  // fix must not have weakened it.)
  // ---------------------------------------------------------------------------
  for (const rival of [
    side("u", "user", { verified: true }),
    side("t", "test", { verified: true }),
    side("c", "file"),
    side("s", "system"),
    side("n", null, { verified: true }),
  ]) {
    const outcome = resolveConflict({ a: side("rec_model", "model", { evidence_strength: 1.0 }), b: rival });
    assert.equal(outcome.winner, rival.id, `a rank-5 model claim must lose to ${JSON.stringify(rival)}`);
    assert.equal(outcome.reason, "priority_ladder");
  }

  const tableDriven = resolveConflict({
    a: side("rec_model", "model", { evidence_strength: 1.0 }),
    b: side("rec_tool", "tool", { verified: true, evidence_strength: 0.0 }),
  });
  assert.equal(tableDriven.winner, "rec_tool", "with the tool claim VERIFIED the ladder decides first and the model loses");

  // ---------------------------------------------------------------------------
  // (5) THE POSITIVE CONTROL THAT PROVES THE FIX IS NOT "DISABLE THE SEPARATOR".
  // Within rungs 1..4, `evidence_strength` must still be a legitimate tie-break — it
  // was added for exactly these pairs (§6 groups `tool` with `test` and `file` with
  // `system`, and the schema-v3 strength table orders the two members differently).
  // A fix that turned the whole step off would pass (1)..(4) and fail here.
  // ---------------------------------------------------------------------------
  const withinRung = [
    [side("t", "test", { verified: true, evidence_strength: 0.95 }), side("o", "tool", { verified: true, evidence_strength: 0.85 }), "t", 2],
    [side("f1", "file", { evidence_strength: 0.9 }), side("f2", "system", { evidence_strength: 0.2 }), "f1", 3],
    [side("u1", "user", { evidence_strength: 0.0 }), side("u2", "user", { evidence_strength: 1.0 }), "u2", 1],
  ];
  for (const [a, b, expectedWinner, expectedRank] of withinRung) {
    const outcome = resolveConflict({ a, b });
    assert.equal(outcome.outcome, "RESOLVED", `within-rung ${JSON.stringify([a, b])} must still be decided`);
    assert.equal(outcome.winner, expectedWinner, `within-rung ${JSON.stringify([a, b])}`);
    assert.equal(outcome.reason, "evidence_strength");
    assert.equal(outcome.tiebreak, "evidence_strength");
    assert.equal(outcome.winner_rank, expectedRank);
    assert.equal(outcome.loser_rank, expectedRank);
  }

  // ---------------------------------------------------------------------------
  // (6) THE CONSTANT IS THE FIX, asserted rather than trusted: rung 5 is excluded
  // from the evidence-strength separator exactly as it is excluded from recency.
  // ---------------------------------------------------------------------------
  assert.deepEqual([...EVIDENCE_STRENGTH_ELIGIBLE_RANKS], [1, 2, 3, 4]);
  assert.equal((EVIDENCE_STRENGTH_ELIGIBLE_RANKS as readonly number[]).includes(5), false);
  assert.deepEqual([...EVIDENCE_STRENGTH_ELIGIBLE_RANKS], [...RECENCY_ELIGIBLE_RANKS]);

  // ---------------------------------------------------------------------------
  // (7) THE NEW REFUSAL IS PRECISE, NOT A BLANKET: a rung-5 pair that does NOT
  // differ in stored strength keeps the pre-existing token, so the two refusals
  // remain distinguishable from each other and every token this module could
  // already return still means what it meant before.
  // ---------------------------------------------------------------------------
  const recencyOnly = resolveConflict({
    a: side("rec_new", "model", { verified_at: "2026-10-04T00:00:00Z" }),
    b: side("rec_old", "model", { verified_at: "2026-10-01T00:00:00Z" }),
  });
  assert.equal(recencyOnly.outcome, "CONFLICT");
  assert.equal(recencyOnly.reason, "model_inference_recency_refused", "unchanged from before the fix");
  assert.notEqual(recencyOnly.reason, refused.reason, "the two rung-5 refusals must stay distinguishable");

  // Equal strengths on rung 5 are not a refusal of strength — they are a tie.
  const equalStrengths = resolveConflict({
    a: side("rec_x", "model", { evidence_strength: 0.5 }),
    b: side("rec_y", "tool", { verified: false, evidence_strength: 0.5 }),
  });
  assert.equal(equalStrengths.outcome, "CONFLICT");
  assert.equal(equalStrengths.reason, "model_inference_recency_refused", "nothing was withheld; there was nothing to separate");
});

test("§6-2 MODEL CANNOT WIN ANY CONFLICT AGAINST A RANKED RIVAL — exhaustive, 288 pairs", () => {
  // The positive half of §5 line 201, stated as a property over the whole
  // vocabulary rather than as three examples. Every model side (any source-time
  // setting) against every non-model side (every strength and timestamp).
  const modelSides: any[] = [];
  for (const verified of [false, true]) {
    for (const evidence_strength of [null, 0.3, 0.95, 1.0]) {
      modelSides.push(side(`model_${modelSides.length}`, "model", { verified, evidence_strength }));
    }
  }
  const rivalSides: any[] = [];
  for (const source_type of SOURCE_TYPES) {
    if (source_type === "model") continue;
    for (const verified of [false, true]) {
      for (const evidence_strength of [null, 0.0, 0.55, 1.0]) {
        const rival = side(`rival_${rivalSides.length}`, source_type, { verified, evidence_strength });
        // ONLY rivals that §6's ladder places STRICTLY ABOVE rank 5 are in scope
        // for this row. A rival that is itself rank 5 (an unverified tool/test
        // claim, a claim with no source) is EXCLUDED, because that is exactly the
        // configuration in which FINDING §6-2-A lets a model claim win, and
        // asserting "the model never wins" there would be asserting something the
        // module demonstrably does not do. The bound is measured here, not
        // assumed: `filtered` counts how many rivals survived the filter, and a
        // zero would make the whole row vacuous.
        if (priorityFor(rival) < priorityFor({ source_type: "model" })) rivalSides.push(rival);
      }
    }
  }

  const filtered = rivalSides.length;
  assert.equal(filtered, 32, "8 rank-5 unverified tool/test rivals excluded of 40 candidates");
  // (a companion assertion: the filter dropped exactly the 8 unverified
  // tool/test combinations, which are rank 5 like a model claim.)

  let contested = 0;
  for (const model of modelSides) {
    for (const rival of rivalSides) {
      const outcome = resolveConflict({ a: model, b: rival });
      assert.notEqual(outcome.winner, model.id, `model ${model.id} beat ${JSON.stringify(rival)}: ${JSON.stringify(outcome)}`);
      if (outcome.outcome === "RESOLVED") contested++;
    }
  }
  assert.ok(contested > 0, "the sweep must actually produce decisions, not only refusals");
});

/* ========================================================================== */
/* §6-3  DELETION                                                               */
/* ========================================================================== */
/*
 * TASK.md §6 line 209, quoted verbatim:
 *
 *   "Не удалять конфликтующие memories."
 *
 *   -> "Do not delete conflicting memories."
 *
 * TASK.md §4 line 175: "Не удалять устаревшую информацию физически без
 * необходимости." docs/SPEC-3.0-CLUSTER.md §3 line 129: "Never write §4 status
 * into `records.status` and never widen `RECORD_STATUSES`."
 *
 * The attack: run the WHOLE §6 pipeline against a real file on disk and read the
 * state back from a SECOND, independent, read-only connection. A return value
 * from the resolver is not evidence that a row survived.
 */

/** Read `records` state from the FILE, over a connection the test never wrote through. */
function readRecordsOnDisk(path: string): { count: number; ids: string[]; fingerprint: string; statuses: string[]; columns: number; ddl: string } {
  const probe = openStore({ path, readonly: true });
  try {
    const db: DatabaseSync = probe.db;
    const count = Number((db.prepare("SELECT COUNT(*) AS n FROM records").get() as { n: number }).n);
    const rows = db.prepare("SELECT * FROM records ORDER BY id").all() as Array<Record<string, unknown>>;
    const ddl = String(
      (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'records'").get() as { sql: string }).sql,
    );
    const columns = db.prepare("PRAGMA table_info(records)").all().length;
    return {
      count,
      ids: rows.map((row) => String(row["id"])),
      fingerprint: JSON.stringify(rows),
      statuses: rows.map((row) => String(row["status"])),
      columns,
      ddl,
    };
  } finally {
    probe.close();
  }
}

test("§6-3 NEVER DELETES: a full conflict resolution against a real store retires NOTHING", async () => {
  await withFreshDir("cluster-12-nodelete", async (dir) => {
    const path = join(dir, "cluster-12.sqlite");
    const store = openMigratedStore({ path });
    try {
      const db: DatabaseSync = store.db;
      assert.equal(isClusterMetaAvailable(db), true, "the fixture must be schema v3 or the §6-3 assertions are vacuous");

      // A real contradiction, plus two bystanders so "nothing changed" is not
      // trivially true for a two-row table.
      saveRecord(db, { title: "Rate limiter is enabled", body: "the rate limiter flag is enabled for the public API", kind: "fact", project: "BlackBirdDB" });
      saveRecord(db, { title: "Rate limiter is disabled", body: "the rate limiter flag is disabled for the public API", kind: "fact", project: "fact", project: "BlackBirdDB" } as never);
      saveRecord(db, { title: "Cache TTL is 30 seconds", body: "cache entries expire after 30 seconds", kind: "fact", project: "BlackBirdDB" });

      const conflicting = findConflicts(
        db.prepare("SELECT id, title, body, kind, project, status FROM records").all() as never,
      );
      assert.equal(conflicting.length, 1, "the fixture must contain exactly one detected contradiction");

      // THE BASELINE is read off disk BEFORE any §6/§7 work, over its own
      // read-only connection. A return value is not used as evidence anywhere.
      const before = readRecordsOnDisk(path);
      assert.equal(before.count, 3, "the fixture wrote three records");
      assert.equal(before.columns > 0, true);

      // ---- run the whole §6 resolution pipeline over the live rows ----
      const rows = db.prepare("SELECT id, title, body, kind, project, status FROM records ORDER BY id").all() as Array<any>;
      const pair = findConflicts(rows as never)[0]!;
      const resolution = resolveConflict({
        a: side(pair.a, "model"),
        b: side(pair.b, "file"),
      });
      assert.equal(resolution.outcome, "RESOLVED", "the fixture's ladder decides, so the deletion risk is live");
      assert.ok([pair.a, pair.b].includes(resolution.winner as string));
      assert.ok([pair.a, pair.b].includes(resolution.loser as string));

      // The §6/§7 persistence path a real caller would use next: record the edge
      // and the cluster membership in the v3 side tables.
      upsertRecordMeta(db, resolution.winner as string, { importance: 0.9 });
      upsertRecordMeta(db, resolution.loser as string, { importance: 0.4 });
      setLifecycle(db, resolution.loser as string, "CONTESTED");

      // ---- read the file back over a SECOND, independent connection ----
      const after = readRecordsOnDisk(path);
      assert.equal(after.count, before.count, "§6 must not delete a conflicting record");
      assert.deepEqual(after.ids, before.ids, "the record identity set is unchanged");
      assert.equal(after.fingerprint, before.fingerprint, "not one byte of the records table changed");
      assert.equal(after.columns, before.columns, "records gained no column");
      assert.equal(after.ddl, before.ddl, "records DDL is unchanged");

      // Both conflicting records are still READABLE through the public accessor.
      for (const id of [pair.a, pair.b]) {
        const stored = getRecord(db, id);
        assert.ok(stored, `record ${id} must still be readable`);
        assert.equal(stored!.id, id);
      }

      // §"3" of SPEC-3.0-CLUSTER.md: the retirement vocabulary lives in
      // record_meta.lifecycle_status and NEVER in records.status. `records.status`
      // must still be a member of the evidence vocabulary after a lifecycle write.
      for (const status of after.statuses) {
        assert.ok((RECORD_STATUSES as readonly string[]).includes(status), `records.status holds §4 vocabulary: ${status}`);
        assert.equal((LIFECYCLE_STATUSES as readonly string[]).includes(status) && status !== "SUPERSEDED", false, `§4 status leaked into records.status: ${status}`);
      }
      // And the sanctioned retirement is genuinely reachable through the side table.
      const loserMeta = readRecordMeta(db, resolution.loser as string);
      assert.equal(loserMeta!.lifecycle_status, "CONTESTED", "retirement belongs to record_meta.lifecycle_status");
      const loserRow = db.prepare("SELECT status FROM records WHERE id = ?").get(resolution.loser as string) as { status: string };
      assert.notEqual(loserRow.status, "CONTESTED", "records.status must not carry the lifecycle value");
    } finally {
      store.close();
    }
  });
});

/* ========================================================================== */
/* §7-1  THE THREE-TIER LADDER                                                  */
/* ========================================================================== */
/*
 * TASK.md §7 lines 254-260, quoted verbatim:
 *
 *   "Сделать три уровня:
 *      exact duplicate
 *      lexical near-duplicate
 *      semantic duplicate, если semantic backend доступен"
 *
 *   -> "Make three levels: exact duplicate / lexical near-duplicate /
 *       semantic duplicate, if a semantic backend is available."
 *
 * The attack: (a) each tier must be REACHABLE with a real fixture; (b) the tier
 * ORDER must be total and reported STRONGEST-FIRST, never the last tier that
 * happened to run.
 */

/** Tier 1 fixture: identical after case/whitespace/punctuation folding. */
const EXACT_PAIR = [rec("x1", "Port is 8080", "the service listens on 8080"), rec("x2", "port is 8080", "the service listens on 8080!")];

/** Tier 2 fixture: NOT exact (a real word differs) but lexically near-identical. */
const LEXICAL_PAIR = [
  rec("l1", "Cache TTL is 30 seconds", "cache entries expire after 30 seconds"),
  rec("l2", "Cache TTL is thirty seconds", "cache entries expire after 30 seconds in production"),
];

/** Tier 3 fixture: no shared vocabulary at all, so only a backend can merge them. */
const SEMANTIC_ONLY_PAIR = [
  rec("s1", "Login needs MFA", "the login flow requires a second factor"),
  rec("s2", "MFA for sign-in", "authentication demands an extra factor"),
];

test("§7-1 EACH TIER IS REACHABLE, and the boundary between two tiers classifies at the level claimed", () => {
  // Tier 1, reachable.
  const exact = clusterRecords(EXACT_PAIR);
  assert.equal(exact.length, 1);
  assert.equal(exact[0]!.level, "exact", "folding-identical records are an EXACT duplicate");
  assert.deepEqual(exact[0]!.members, ["x1", "x2"]);

  // Tier 2, reachable — and this is the tier-1/tier-2 BOUNDARY: the pair is NOT
  // an exact duplicate, so a module that reported the weaker tier because it
  // checked exact first and never fell through would be caught here.
  const lexical = clusterRecords(LEXICAL_PAIR);
  assert.equal(lexical.length, 1);
  assert.equal(lexical[0]!.level, "lexical", "differing by a real word is NOT exact, and must land on lexical");
  assert.deepEqual(lexical[0]!.members, ["l1", "l2"]);

  // Tier 3, reachable, and ONLY with a backend.
  assert.deepEqual(clusterRecords(SEMANTIC_ONLY_PAIR), [], "the lexical tiers must not reach this pair");
  const semantic = clusterRecords(SEMANTIC_ONLY_PAIR, { semantic: () => DEDUP_SEMANTIC_THRESHOLD });
  assert.equal(semantic.length, 1);
  assert.equal(semantic[0]!.level, "semantic", "a backend that clears the threshold is the semantic tier");
  assert.deepEqual(semantic[0]!.members, ["s1", "s2"]);

  // NEGATIVE CONTROL at the tier-3 boundary: one notch below the threshold the
  // same backend must NOT merge, so "level: semantic" is not just the module
  // labelling whatever it is handed.
  const justUnder = clusterRecords(SEMANTIC_ONLY_PAIR, { semantic: () => DEDUP_SEMANTIC_THRESHOLD - 0.001 });
  assert.deepEqual(justUnder, [], "below the threshold is not a duplicate");
});

test("§7-1 THE TIERS ARE ORDERED: a group reachable at several tiers reports the STRONGEST, not the last", () => {
  // The vocabulary order is the strength order.
  assert.deepEqual([...DEDUP_LEVELS], ["exact", "lexical", "semantic"]);
  const rankOf = (level: string): number => (DEDUP_LEVELS as readonly string[]).indexOf(level);

  // An EXACT pair that the semantic backend would ALSO rate 1.0. If the module
  // reported the last tier that ran, this would read "semantic". It must read
  // "exact": §7's strongest evidence about the grouping.
  const bothTiers = dedupReport(EXACT_PAIR, { semantic: () => 1.0 });
  assert.equal(bothTiers.clusters.length, 1);
  assert.equal(bothTiers.clusters[0]!.level, "exact", "the strongest contributing tier is reported");
  assert.equal(rankOf(bothTiers.clusters[0]!.level), 0, "exact is the strongest tier");

  // The mirror: a pair that ONLY the semantic tier reaches must not be reported
  // as a lower tier, and must not be reported as exact.
  const semanticOnly = dedupReport(SEMANTIC_ONLY_PAIR, { semantic: () => 1.0 });
  assert.equal(semanticOnly.clusters[0]!.level, "semantic");
  assert.equal(rankOf(semanticOnly.clusters[0]!.level), 2);

  // A three-member group where the members were joined by DIFFERENT tiers: the
  // group reports the strongest tier that holds ANY of its members together.
  const mixedRecords = [...EXACT_PAIR, ...LEXICAL_PAIR];
  const mixed = dedupReport(mixedRecords, {
    // Selective on purpose. A backend answering 1.0 for EVERY pair would merge
    // all four records into one group, which is the backend's honest opinion and
    // not what this row measures. Rating the cross-pair combinations below the
    // threshold keeps the two fixture groups separate, so the assertion that
    // follows is about the tier each group REPORTS.
    semantic: (a, b) => ((a.id.startsWith("x") && b.id.startsWith("x")) || (a.id.startsWith("l") && b.id.startsWith("l")) ? 1.0 : 0.1),
  });
  assert.deepEqual(mixed.levels, ["exact", "lexical", "semantic"], "all three tiers ran");
  const sizes = mixed.clusters.map((cluster) => cluster.size).sort();
  assert.deepEqual(sizes, [2, 2], "the two fixture pairs stay two groups");
  const levels = mixed.clusters.map((cluster) => cluster.level).sort();
  assert.deepEqual(levels, ["exact", "lexical"], "each group reports its own strongest tier, not the semantic tier that also ran");

  // And the ordering is total: every level the module can report is in the table,
  // and the table has exactly three entries, so no fourth strength can appear.
  assert.equal(DEDUP_LEVELS.length, 3);
  for (const cluster of mixed.clusters) {
    assert.ok((DEDUP_LEVELS as readonly string[]).includes(cluster.level), `unknown level ${cluster.level}`);
  }
});

test("§7-1 A GROUP FORMED ONLY BY THE WEAKEST TIER IS NEVER UPGRADED BY A STRONGER TIER THAT COULD NOT RUN", () => {
  // Ordering cut from the other side. A semantic-only group must stay
  // "semantic" when re-read with no backend, i.e. the tier must be a property of
  // the grouping evidence, not of the last options bag passed in.
  const withBackend = dedupReport(SEMANTIC_ONLY_PAIR, { semantic: () => 0.95 });
  assert.equal(withBackend.clusters[0]!.level, "semantic");
  const withoutBackend = dedupReport(SEMANTIC_ONLY_PAIR);
  assert.deepEqual(withoutBackend.clusters, [], "with no backend the grouping does not exist at all");
});

/* ========================================================================== */
/* §7-2  THE SEMANTIC TIER'S GRACEFUL DEGRADATION                              */
/* ========================================================================== */
/*
 * TASK.md §7 line 259: "semantic duplicate, если semantic backend доступен"
 *   -> "semantic duplicate, IF A SEMANTIC BACKEND IS AVAILABLE".
 * TASK.md §23: "feature unavailable -> fallback"; "Ни одна новая оптимизация не
 *   должна становиться single point of failure."
 * TASK.md §25 forbids mandatory embeddings.
 *
 * The attack: the worst possible outcome is a skip that reads as "no duplicates
 * found". Both arms must therefore be asserted against the SAME observable
 * (an empty cluster list) so that only the REPORT can tell them apart.
 */

/** Records where the cheap tiers DO find a duplicate, plus a pair only a backend can merge. */
const MIXED_FIXTURE = [...EXACT_PAIR, ...SEMANTIC_ONLY_PAIR];

test("§7-2 NO BACKEND: no throw, the tier is REPORTED skipped, and it is distinguishable from 'clean'", () => {
  const report = dedupReport(MIXED_FIXTURE);

  // (a) it did not throw — reaching this line is the (a) assertion.
  assert.ok(report !== null && typeof report === "object");

  // (b) the semantic tier is explicitly SKIPPED, with a closed reason token.
  assert.deepEqual(report.levels, ["exact", "lexical"], "only the tiers that ran are listed as run");
  const semanticSkips = report.skipped.filter((skip) => skip.level === "semantic");
  assert.equal(semanticSkips.length, 1, "the skip is reported, not swallowed");
  assert.equal(semanticSkips[0]!.reason, "no_backend");
  assert.ok((DEDUP_SKIP_REASONS as readonly string[]).includes(semanticSkips[0]!.reason));
  assert.equal(semanticSkips[0]!.detail.length > 0, true, "the reason says what happened");

  // (c) NOT a silent "no duplicates found": the cheap tiers still ran and still
  // found their duplicate, so the report is not vacuously empty.
  assert.equal(report.clusters.length, 1, "the exact tier still clustered the exact pair");
  assert.equal(report.considered, 4, "every record was still considered");
});

test("§7-2 THE DISCRIMINATOR: 'skipped' and 'ran and found nothing' are DIFFERENT reports", () => {
  // THE decisive row for §7-2. Two runs whose cluster list is IDENTICALLY EMPTY.
  // If the module cannot tell them apart, a caller cannot either, and "skipped"
  // is indistinguishable from a clean answer.
  const pair = SEMANTIC_ONLY_PAIR;

  const skipped = dedupReport(pair);
  const clean = dedupReport(pair, { semantic: () => 0.1 });

  assert.deepEqual(skipped.clusters, [], "no backend: nothing merged");
  assert.deepEqual(clean.clusters, [], "backend present and reporting a low score: nothing merged");
  assert.equal(JSON.stringify(skipped.clusters), JSON.stringify(clean.clusters), "PRECONDITION: the two answers really are identical");

  // ...and yet they are distinguishable, in both directions.
  assert.notDeepEqual(skipped.skipped, clean.skipped, "the skip report separates them");
  assert.notDeepEqual(skipped.levels, clean.levels, "the levels-run list separates them");
  assert.equal(skipped.levels.includes("semantic"), false);
  assert.equal(clean.levels.includes("semantic"), true, "a backend that ran is listed as having run");
  assert.deepEqual(clean.skipped, [], "a low score is a real answer, not a skip");

  // A throwing backend is a THIRD state, distinct from both.
  const threw = dedupReport(pair, {
    semantic: () => {
      throw new Error("embedding backend unreachable");
    },
  });
  assert.deepEqual(threw.clusters, [], "a throwing backend merges nothing");
  assert.equal(threw.skipped[0]!.reason, "backend_threw");
  assert.notEqual(threw.skipped[0]!.reason, skipped.skipped[0]!.reason, "absent and throwing are not the same state");

  // The three reasons are distinguishable pairwise — no two collapse together.
  const reasons = [skipped.skipped[0]!.reason, threw.skipped[0]!.reason, ...clean.skipped.map((s) => s.reason)];
  assert.equal(new Set(reasons.filter(Boolean)).size, 2, "clean contributes no skip reason");
  assert.equal(new Set([skipped.skipped[0]!.reason, threw.skipped[0]!.reason]).size, 2);
});

test("§7-2 A THROWING BACKEND DEGRADES TO THE CHEAP TIERS AND SAYS SO", () => {
  const report = dedupReport(MIXED_FIXTURE, {
    semantic: () => {
      throw new Error("embedding backend unreachable");
    },
  });
  assert.deepEqual(report.levels, ["exact", "lexical"], "the tiers that DID run are still reported");
  assert.equal(report.skipped.length, 1);
  assert.equal(report.skipped[0]!.level, "semantic");
  assert.equal(report.skipped[0]!.reason, "backend_threw");
  assert.equal(report.skipped[0]!.detail.includes("embedding backend unreachable"), true, "the failure detail reaches the caller");
  assert.equal(report.clusters.length, 1, "the exact-tier duplicate survives the failure");
  assert.deepEqual(report.clusters[0]!.members, ["x1", "x2"]);
});

test("§7-2 WITH A BACKEND INJECTED the semantic tier genuinely runs and merges what the lexical tier would not", () => {
  // The opposite twin, so "reports a skip" cannot be satisfied by a module that
  // simply never merges anything.
  const without = dedupReport(SEMANTIC_ONLY_PAIR);
  assert.equal(without.clusters.length, 0);
  assert.equal(without.levels.includes("semantic"), false);

  // A selective backend: it merges the one pair whose ids it is told to merge and
  // rates everything else below the threshold. So the merge below is caused by
  // the backend's score, not by the module merging indiscriminately.
  const selective = dedupReport(SEMANTIC_ONLY_PAIR, {
    semantic: (a, b) => (a.id === "s1" && b.id === "s2" ? 0.97 : 0.2),
  });
  assert.equal(selective.clusters.length, 1, "the semantic tier really merged a pair the lexical tier refused");
  assert.equal(selective.clusters[0]!.level, "semantic");
  assert.deepEqual(selective.clusters[0]!.members, ["s1", "s2"]);
  assert.equal(selective.levels.includes("semantic"), true, "and it reports that it ran");
  assert.deepEqual(selective.skipped, [], "a working backend reports no skip");
  assert.equal(selective.considered, 2);
});

test("§7-2 FIXED: `clusterRecords` REPORTS the skip on its plain return value, and still returns a plain array", () => {
  // ---------------------------------------------------------------------------
  // FINDING §7-2-A. NOW FIXED IN src/core/dedup.ts.
  // ---------------------------------------------------------------------------
  // WHAT THE FINDING WAS. `clusterRecords(records, options)` used to be
  // `buildClusters(records, options).clusters` — it DISCARDED `levels`, `skipped` and
  // `considered` (src/core/dedup.ts:793-795). A caller of the plain entry point
  // therefore received `[]` both for "the semantic backend was unreachable" and for
  // "there are genuinely no duplicates", and could not tell them apart. TASK.md §23
  // requires graceful degradation to be OBSERVABLE; §7 makes semantic dedup
  // conditional on the backend being available, so a silent `[]` was a DEGRADED run
  // wearing the costume of a clean one.
  //
  // WHY THIS TEST WAS REWRITTEN, and this is a declared assertion change: the previous
  // version asserted the gap itself — most pointedly `assert.equal(...skipped,
  // undefined, "no skip channel on the plain return value")` — as a marker. It went
  // RED the moment the defect was fixed, which is what a marker is for. The assertions
  // below REPLACE the API hazard with the requirement §23 states. The test is NOT
  // deleted, NOT skipped and NOT weakened: it grew, and it now also pins the
  // BACKWARD-COMPATIBILITY half of the fix (section (5)), which the gap-marker could
  // not express.
  const pair = SEMANTIC_ONLY_PAIR;
  const noBackend = clusterRecords(pair);
  const lowScore = clusterRecords(pair, { semantic: () => 0.1 });
  const throwing = clusterRecords(pair, {
    semantic: () => {
      throw new Error("embedding backend unreachable");
    },
  });

  // ---------------------------------------------------------------------------
  // (1) THE SKIP REACHES THE PLAIN ENTRY POINT. This is the assertion the old test
  // asserted the absence of.
  // ---------------------------------------------------------------------------
  // Assert the CHANNEL exists before reading through it. Under the pre-fix code
  // `noBackend.skipped` is undefined and the first `.length` throws a TypeError, which
  // is red but says nothing about what was required; these two lines turn the same
  // regression into a readable failure.
  assert.equal(Array.isArray(noBackend.skipped), true, "the plain return value must carry a `skipped` array");
  assert.equal(Array.isArray(noBackend.levels), true, "and a `levels` array");
  assert.equal(typeof noBackend.considered, "number", "and a `considered` count");
  assert.equal(noBackend.skipped.length, 1, "the semantic skip is reported on the plain return value");
  assert.equal(noBackend.skipped[0]!.level, "semantic");
  assert.equal(noBackend.skipped[0]!.reason, "no_backend");
  assert.ok((DEDUP_SKIP_REASONS as readonly string[]).includes(noBackend.skipped[0]!.reason));
  assert.equal(noBackend.skipped[0]!.detail.length > 0, true, "the reason says what happened");
  assert.deepEqual([...noBackend.levels], ["exact", "lexical"], "only the tiers that ran are listed as run");
  assert.equal(noBackend.levels.includes("semantic"), false);
  assert.equal(noBackend.considered, 2, "every record was still considered");

  // ---------------------------------------------------------------------------
  // (2) THE DISCRIMINATOR, now reachable without knowing to prefer `dedupReport`.
  //     Both runs merge nothing, so the cluster list cannot separate them. THE REPORT
  //     must. This is §23's "degradation must be observable" stated as a test.
  // ---------------------------------------------------------------------------
  assert.deepEqual(noBackend.clusters ?? [], [], "PRECONDITION: no backend means nothing merged");
  assert.deepEqual([...noBackend], [], "PRECONDITION: the array itself is empty");
  assert.deepEqual([...lowScore], [], "a low score is also nothing merged");
  assert.equal(JSON.stringify([...noBackend]), JSON.stringify([...lowScore]), "PRECONDITION: the two cluster lists really are identical");
  assert.notDeepEqual(noBackend.skipped, lowScore.skipped, "the skip report separates them");
  assert.notDeepEqual([...noBackend.levels], [...lowScore.levels], "the levels-run list separates them");
  assert.deepEqual(lowScore.skipped, [], "a low score is a real answer, not a skip");
  assert.equal(lowScore.levels.includes("semantic"), true, "a backend that ran is listed as having run");
  assert.deepEqual([...lowScore.levels], ["exact", "lexical", "semantic"]);

  // A THROWING backend is a THIRD state, distinct from both, and it must not throw
  // out of the plain entry point either.
  assert.deepEqual([...throwing], [], "a throwing backend merges nothing");
  assert.equal(throwing.skipped[0]!.reason, "backend_threw");
  assert.equal(throwing.skipped[0]!.detail.includes("embedding backend unreachable"), true, "the failure detail reaches the caller");
  assert.notEqual(throwing.skipped[0]!.reason, noBackend.skipped[0]!.reason, "absent and throwing are not the same state");

  // ---------------------------------------------------------------------------
  // (3) MIXED FIXTURE: the cheap tiers still found their duplicate, so the report is
  //     not vacuously empty and the skip is not masking real work.
  // ---------------------------------------------------------------------------
  const mixed = clusterRecords(MIXED_FIXTURE);
  assert.equal(mixed.length, 1, "the cheap tiers are unaffected");
  assert.equal(mixed.skipped[0]!.reason, "no_backend");
  assert.equal(mixed.considered, 4);
  assert.equal(mixed.clustered, 2, "clustered counts members, not clusters");

  // ---------------------------------------------------------------------------
  // (4) THE FULL REPORT IS ALSO RE-PUBLISHED, so a caller needs no second function.
  // ---------------------------------------------------------------------------
  const standalone = dedupReport(MIXED_FIXTURE);
  assert.deepEqual(mixed.report, standalone, "the attached report equals what dedupReport returns");
  assert.deepEqual([...mixed], standalone.clusters, "and the array still holds exactly the clusters");

  // ---------------------------------------------------------------------------
  // (5) BACKWARD COMPATIBILITY — the half that makes the fix safe. `clusterRecords`
  //     still returns an ARRAY, so every pre-existing use keeps working unchanged.
  //     These are the shapes cluster-08 and cluster-12 already rely on; if a future
  //     edit makes the report fields ENUMERABLE, every one of these goes red.
  // ---------------------------------------------------------------------------
  assert.equal(Array.isArray(noBackend), true, "the return value is still an array");
  assert.equal(typeof noBackend.length, "number");
  assert.equal(Array.isArray(clusterRecords(null)), true);
  assert.deepEqual(clusterRecords(null), [], "deepEqual against a literal must still pass");
  assert.deepEqual(clusterRecords([rec("z1", "Alpha", "a"), rec("z2", "Alpha", "a")]), dedupReport([rec("z1", "Alpha", "a"), rec("z2", "Alpha", "a")]).clusters);
  assert.equal(JSON.stringify(noBackend), "[]", "serialisation of the array is unchanged");
  // The report fields must not be ENUMERABLE, or `deepEqual(x, [])` and
  // `JSON.stringify(x)` would both change for every pre-existing caller. Stated over
  // BOTH an empty and a non-empty array, because an empty array has no index keys of
  // its own and a check written against one alone would not prove the other.
  const REPORT_KEYS = ["report", "levels", "skipped", "considered", "clustered"];
  for (const value of [noBackend, mixed, clusterRecords(null)]) {
    const visible = Object.keys(value).filter((key) => REPORT_KEYS.includes(key));
    assert.deepEqual(visible, [], `no report field may be enumerable, found ${JSON.stringify(visible)}`);
  }
  assert.deepEqual(Object.keys(mixed), ["0"], "a non-empty array still exposes only its indices");
  assert.deepEqual([...noBackend], [], "spread and iteration are unchanged");
  assert.equal(noBackend.clustered, 0, "nothing was clustered");

  // The fields are frozen onto the array: read-only, so a caller cannot corrupt the
  // report for the next reader of the same value.
  for (const key of REPORT_KEYS) {
    const descriptor = Object.getOwnPropertyDescriptor(noBackend, key);
    assert.ok(descriptor !== undefined, `${key} must exist on the return value`);
    assert.equal(descriptor!.enumerable, false, `${key} must be non-enumerable`);
    assert.equal(descriptor!.writable, false, `${key} must be read-only`);
  }
});

/* ========================================================================== */
/* §7-3  CANONICAL IDENTITY                                                     */
/* ========================================================================== */
/*
 * TASK.md §7 lines 262-271, quoted verbatim:
 *
 *   "Для cluster duplicates использовать:  canonical_id   cluster_id"
 *   "Не выбрасывать историю."
 *   "В context передавать canonical fact вместо 5 почти одинаковых memories."
 *
 * The attack: determinism across REPEATED runs and every input ORDER; a
 * content-derived key; a member COUNT a caller can use to substitute one fact
 * for N; and persistence that writes only `record_meta`, leaving `records` — its
 * rows, its columns and its DDL — byte-for-byte alone.
 */

test("§7-3 canonicalIdFor is DETERMINISTIC under every input order AND across repeated runs", () => {
  const members = [...EXACT_PAIR, ...LEXICAL_PAIR];

  // Repeated runs, same order: a stable answer, not a lucky one.
  const firstRun = canonicalIdFor(members);
  for (let repeat = 0; repeat < 5; repeat++) {
    assert.equal(canonicalIdFor(members), firstRun, `run ${repeat} disagreed with run 0`);
  }

  // Every input order: 4 records -> 24 permutations.
  const orders = permutations(members);
  assert.equal(orders.length, 24, "the fixture must exercise every order");
  const seen = new Set<string>();
  for (const order of orders) {
    seen.add(canonicalIdFor(order));
    assert.equal(canonicalIdFor(order), firstRun, "a permutation changed the canonical id");
  }
  assert.equal(seen.size, 1, "one canonical id across 24 orders and 6 runs");

  // The whole report is order-independent too, not only the id.
  const reports = new Set(orders.map((order) => JSON.stringify(dedupReport(order).clusters)));
  assert.equal(reports.size, 1, "every order produced a byte-identical cluster report");

  // A canonical id must be a real member id, never a fabricated one.
  assert.ok(members.some((member) => member.id === firstRun), "the canonical id is one of the members");
});

test("§7-3 the ids are CONTENT-DERIVED: a different member set yields a different key", () => {
  const base = [...EXACT_PAIR];

  // The group key changes when a member is added, when one is removed, when the
  // scope changes and when the kind changes. Note the canonical id may NOT
  // change (it is the representative's record id, and adding a weaker member
  // legitimately leaves the representative alone) — which is exactly why the
  // content-derived GROUP key is the thing asserted here.
  const withExtra = dedupReport([...base, rec("x3", "Port is 8080", "the service listens on 8080 in production")]);
  const withoutOne = dedupReport([base[0]!]);
  const baseReport = dedupReport(base);

  const keyOf = (report: { clusters: Array<{ cluster_id: string }> }): string | null =>
    report.clusters.length === 1 ? report.clusters[0]!.cluster_id : null;

  const keyBase = keyOf(baseReport)!;
  assert.ok(keyBase.startsWith("cl1:"), "a cluster id is namespaced so it cannot be read as a record id");
  assert.notEqual(keyOf(withExtra), keyBase, "adding a member must change the content key");
  assert.equal(keyOf(withoutOne), null, "a single record is not a cluster, so there is no key to compare");

  // Scope and kind are inside the key.
  assert.notEqual(clusterIdFor(base, "Alpha", "fact"), clusterIdFor(base, "Beta", "fact"));
  assert.notEqual(clusterIdFor(base, "Alpha", "fact"), clusterIdFor(base, "Alpha", "decision"));

  // Content really is inside the key: same ids, different text, different key.
  const sameIdsDifferentText = [
    rec("x1", "Port is 9999", "the service listens on 9999"),
    rec("x2", "port is 9999", "the service listens on 9999!"),
  ];
  assert.notEqual(clusterIdFor(sameIdsDifferentText, "BlackBirdDB", "fact"), keyBase, "the key must be derived from CONTENT, not from ids");

  // Order independence of the key, measured directly.
  //
  // FIXTURE CHOICE IS LOAD-BEARING, and the first version of this assertion was
  // VACUOUS — a mutation check caught it. `base` is an EXACT-duplicate pair, so
  // both members fold to the SAME text and swapping them cannot change a
  // concatenation of their folds. Removing the `.sort()` inside `clusterIdFor`
  // survived that version of the test. A fixture can only detect order
  // dependence if its members actually differ, so the members here are the
  // LEXICAL pair (two genuinely different statements that still cluster
  // together), and the precondition is asserted rather than assumed.
  const distinctMembers = LEXICAL_PAIR;
  const claimOf = (member: any): string => `${member.title} ${member.body}`.toLowerCase();
  assert.notEqual(claimOf(distinctMembers[0]!), claimOf(distinctMembers[1]!), "the members must differ or this row cannot detect order dependence");
  assert.equal(clusterRecords(distinctMembers).length, 1, "and they must still be one cluster");

  const distinctKey = clusterIdFor(distinctMembers, "BlackBirdDB", "fact");
  for (const order of permutations(distinctMembers)) {
    assert.equal(clusterIdFor(order, "BlackBirdDB", "fact"), distinctKey, "a permutation changed the group key");
  }

  // And the whole four-record group, whose members are not all equal either.
  const fourKey = clusterIdFor([...EXACT_PAIR, ...LEXICAL_PAIR], "BlackBirdDB", "fact");
  for (const order of permutations([...EXACT_PAIR, ...LEXICAL_PAIR])) {
    assert.equal(clusterIdFor(order, "BlackBirdDB", "fact"), fourKey, "a permutation of the four-member group changed the key");
  }
});

test("§7-3 a cluster exposes enough for a caller to substitute ONE fact for N", () => {
  // §7 line 271: "В context передавать canonical fact вместо 5 почти одинаковых
  // memories." That substitution needs three things and all three are asserted:
  // the member COUNT, the ONE id to read, and the ONE title to label it.
  const report = dedupReport([...EXACT_PAIR, ...LEXICAL_PAIR]);
  assert.equal(report.clusters.length, 2);
  assert.equal(report.clustered, 4, "four records are covered by two clusters");
  assert.equal(report.considered, 4, "nothing was dropped from consideration");

  const sizes: number[] = [];
  for (const cluster of report.clusters) {
    // The COUNT, and it agrees with the member list — so the saving is exact.
    assert.equal(cluster.size, cluster.members.length, "size and members must not disagree");
    sizes.push(cluster.size);
    // ONE record to read.
    assert.ok(cluster.members.includes(cluster.canonical_id), "the representative is a member of its own group");
    assert.equal(typeof cluster.canonical_id, "string");
    assert.notEqual(cluster.canonical_id, "", "a canonical id is never empty");
    // ONE title to label it, so context assembly needs no second lookup.
    const representative = [...EXACT_PAIR, ...LEXICAL_PAIR].find((member) => member.id === cluster.canonical_id)!;
    assert.equal(cluster.canonical_title, representative.title, "the canonical title is the representative's title");
    // History is NOT thrown away: every member is still listed.
    assert.deepEqual([...cluster.members].sort(), cluster.members, "members are reported in a stable order");
  }
  assert.deepEqual(sizes, [2, 2], "each fixture pair is one group of two");

  // The saving a caller can claim: N memories collapse to N groups, and the
  // clusters partition the input rather than overlapping.
  const covered = report.clusters.flatMap((cluster) => cluster.members).sort();
  assert.equal(new Set(covered).size, covered.length, "a record may not appear in two clusters");
  assert.equal(covered.length, report.clustered);
});

test("§7-3 PERSISTING MEMBERSHIP writes record_meta and changes NOTHING about records", async () => {
  await withFreshDir("cluster-12-persist", async (dir) => {
    const path = join(dir, "cluster-12-persist.sqlite");
    const store = openMigratedStore({ path });
    try {
      const db: DatabaseSync = store.db;
      assert.equal(isClusterMetaAvailable(db), true, "the fixture must be schema v3");

      for (const [title, body] of [
        ["Port is 8080", "the service listens on 8080"],
        ["port is 8080", "the service listens on 8080"],
        ["Cache TTL is 30 seconds", "cache entries expire after 30 seconds"],
        ["Cache TTL is thirty seconds", "cache entries expire after 30 seconds in production"],
      ] as const) {
        saveRecord(db, { title, body, kind: "fact", project: "BlackBirdDB" });
      }

      // Schema of `records`, measured before any cluster write.
      const recordsDdlBefore = String(
        (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'records'").get() as { sql: string }).sql,
      );
      const recordsColumnsBefore = db.prepare("PRAGMA table_info(records)").all().map((column) => JSON.stringify(column));
      const recordIdsBefore = (db.prepare("SELECT id FROM records ORDER BY id").all() as Array<{ id: string }>).map((row) => row.id);
      assert.equal(recordIdsBefore.length, 4);

      // Build the cluster report from the live rows, then persist it.
      const rows = db.prepare("SELECT id, title, body, kind, project, status FROM records ORDER BY id").all();
      const report = dedupReport(rows);
      assert.equal(report.clusters.length, 2, "the fixture holds two duplicate pairs");
      assert.equal(report.clustered, 4);

      const written = persistClusters(report, (row) => {
        upsertRecordMeta(db, row.record_id, { canonical_id: row.canonical_id, cluster_id: row.cluster_id });
      });
      assert.equal(written, 4, "one record_meta write per member");

      // ---- record_meta really did gain the membership ----
      const metas = db.prepare("SELECT record_id, canonical_id, cluster_id FROM record_meta ORDER BY record_id").all() as Array<{
        record_id: string;
        canonical_id: string;
        cluster_id: string;
      }>;
      assert.equal(metas.length, 4);
      for (const cluster of report.clusters) {
        for (const member of cluster.members) {
          const meta = metas.find((row) => row.record_id === member);
          assert.ok(meta, `member ${member} has a record_meta row`);
          assert.equal(meta!.canonical_id, cluster.canonical_id);
          assert.equal(meta!.cluster_id, cluster.cluster_id);
          // The two ids are two KINDS of value, deliberately NOT equal to each other:
          // canonical_id is the representative RECORD id, cluster_id the group key.
          assert.notEqual(meta!.cluster_id, meta!.canonical_id);
          // The REPRESENTATIVE legitimately has canonical_id === record_id: it
          // IS the canonical record. Every OTHER member must differ, which is
          // what separates "placed in a cluster" from the schema-v3 "not yet
          // placed" sentinel of canonical_id === cluster_id === record_id.
          if (member === cluster.canonical_id) {
            assert.equal(meta!.canonical_id, member, "the representative is its own canonical id");
          } else {
            assert.notEqual(meta!.canonical_id, meta!.record_id, "a NON-representative member is distinguishable from an unplaced one");
            assert.notEqual(meta!.cluster_id, meta!.record_id, "a non-representative member's cluster_id is the group key, not its own id");
          }
        }
      }
      // And the reader sees it.
      const readBack = readRecordMeta(db, report.clusters[0]!.canonical_id);
      assert.equal(readBack!.canonical_id, report.clusters[0]!.canonical_id);
      assert.equal(readBack!.cluster_id, report.clusters[0]!.cluster_id);

      // ---- records is untouched: same rows, same columns, same DDL ----
      const onDisk = readRecordsOnDisk(path);
      assert.equal(onDisk.count, 4, "no record was added or removed");
      assert.deepEqual(onDisk.ids, recordIdsBefore, "the record identity set is unchanged");
      assert.equal(onDisk.columns, recordsColumnsBefore.length, "records gained no column");
      assert.equal(onDisk.ddl, recordsDdlBefore, "the records DDL is unchanged");
      assert.deepEqual(
        db.prepare("PRAGMA table_info(records)").all().map((column) => JSON.stringify(column)),
        recordsColumnsBefore,
        "every records column is identical, name and type and all",
      );

      // ---- a record that duplicates nothing keeps the documented sentinel ----
      const untouched = saveRecord(db, { title: "Unrelated", body: "nothing to merge here", kind: "fact", project: "BlackBirdDB" }).record.id;
      upsertRecordMeta(db, untouched, {});
      const sentinel = readRecordMeta(db, untouched)!;
      assert.equal(sentinel.canonical_id, untouched, "an unplaced record keeps the self-referential sentinel");
      assert.equal(sentinel.cluster_id, untouched);

      // ---- re-running the whole thing is IDEMPOTENT ----
      const metaBefore = JSON.stringify(db.prepare("SELECT * FROM record_meta ORDER BY record_id").all());
      const second = dedupReport(db.prepare("SELECT id, title, body, kind, project, status FROM records ORDER BY id").all());
      assert.deepEqual(second.clusters, report.clusters, "a second run derives the same clusters");
      assert.equal(canonicalIdFor(second.clusters[0]!.members.map((m) => rows.find((r) => r.id === m)!)), second.clusters[0]!.canonical_id);
      const writtenAgain = persistClusters(second, (row) => {
        upsertRecordMeta(db, row.record_id, { canonical_id: row.canonical_id, cluster_id: row.cluster_id });
      });
      assert.equal(writtenAgain, 4);
      assert.equal(JSON.stringify(db.prepare("SELECT * FROM record_meta ORDER BY record_id").all()), metaBefore, "a second run changes no row");
    } finally {
      store.close();
    }
  });
});

/* ========================================================================== */
/* §4  THE TWO UNREACHABLE PRUNE REASONS                                        */
/* ========================================================================== */
/*
 * TASK.md §4 on pruning, and §23 again: what the module does must be visible in what
 * it reports. `PRUNE_DROP_REASONS` declares
 *
 *   "identical_claim_text"    "Two items fold to the same claim text and neither
 *                              carries a canonical id."
 *   "already_present_in_task" "The same claim text already appears in an
 *                              unconditional section."
 *
 * BOTH are about CLAIM TEXT, and both were UNREACHABLE. The cause was one line in
 * src/cluster/prune.ts: `claimKeyOf` built
 *
 *   foldForEquality(`${item.id}\u0000${item.text}`)
 *
 * — a key that prefixes the record's own id. Two items can only share such a key when
 * they share an ID as well as their text, so:
 *
 *   - `already_known` compared `canonicalId ?? claimKeyOf(item)` across sections, so
 *     distinct records never matched and `already_present_in_task` could not be produced;
 *   - `duplicates` grouped memory items by `txt:${claimKeyOf(item)}`, so two memory items
 *     with IDENTICAL text and different ids were never in the same group at all.
 *
 * MEASURED before the fix on this host: a memory item whose text is stated verbatim in a
 * task item survived the stage, and two memory items with identical text both survived.
 * The module was documenting verdicts it could not reach.
 */

test("§4 FIXED: `already_present_in_task` and `identical_claim_text` are REACHABLE again", () => {
  // (1) THE REASONS ARE DECLARED, so a test may require them to be producible.
  assert.ok((PRUNE_DROP_REASONS as readonly string[]).includes("already_present_in_task"));
  assert.ok((PRUNE_DROP_REASONS as readonly string[]).includes("identical_claim_text"));

  // (2) A memory claim whose text is stated verbatim in a task section is dropped, and
  //     the reason says WHY: the task already says this, which is more useful to a
  //     reader than "it is a duplicate".
  const withTask = JSON.stringify(
    pruneContext([
      { id: "m1", section: "memory", text: "the service listens on 8080" },
      { id: "t1", section: "task", text: "the service listens on 8080" },
    ]),
  );
  assert.ok(withTask.includes("already_present_in_task"), `expected already_present_in_task, got: ${withTask}`);

  // (3) Two memory items with identical text and different ids are duplicates.
  const twins = JSON.stringify(
    pruneContext([
      { id: "m1", section: "memory", text: "the service listens on 8080" },
      { id: "m2", section: "memory", text: "the service listens on 8080" },
    ]),
  );
  assert.ok(twins.includes("identical_claim_text"), `expected identical_claim_text, got: ${twins}`);

  // ---------------------------------------------------------------------------
  // (4) THE CONTROLS. Dropping the id from a key can easily over-delete, so every shape
  //     that must NOT be merged is asserted — and each was measured BEFORE the fix with
  //     exactly the same answer, which is what makes these controls rather than a
  //     description of the new behaviour.
  // ---------------------------------------------------------------------------
  const distinct = JSON.stringify(
    pruneContext([
      { id: "m1", section: "memory", text: "alpha" },
      { id: "m2", section: "memory", text: "beta" },
    ]),
  );
  assert.ok(!distinct.includes("identical_claim_text"), "different text is not a duplicate");

  // SAME id, different text: still not duplicates. The id is no longer part of the key,
  // but two different claims are two different claims whatever their ids.
  const sameId = JSON.stringify(
    pruneContext([
      { id: "dup", section: "memory", text: "alpha" },
      { id: "dup", section: "memory", text: "beta" },
    ]),
  );
  assert.ok(!sameId.includes("identical_claim_text"), "one id does not make two different claims equal");

  // A shared canonicalId still merges items whose TEXTS DIFFER: canonical id is the
  // higher-precedence key at every call site and must not have been demoted.
  const byCanonical = JSON.stringify(
    pruneContext([
      { id: "m1", section: "memory", text: "alpha", canonicalId: "c1" },
      { id: "m2", section: "memory", text: "beta", canonicalId: "c1" },
    ]),
  );
  assert.ok(byCanonical.includes("canonical_id_shared"), `canonical id must still win: ${byCanonical}`);

  // The canonicalId route into already_present_in_task is unchanged: a memory item can
  // still match a task item by canonical id when the texts differ. This arm was already
  // reachable before the fix and must not have been lost.
  const canonicalAcrossSections = JSON.stringify(
    pruneContext([
      { id: "m1", section: "memory", text: "alpha", canonicalId: "c9" },
      { id: "t1", section: "task", text: "something else entirely", canonicalId: "c9" },
    ]),
  );
  assert.ok(canonicalAcrossSections.includes("already_present_in_task"), `the canonicalId route must still work: ${canonicalAcrossSections}`);

  // (5) DETERMINISM: the same input twice gives the same answer. `pruneContext` is
  //     documented as clock-free and never throwing; a key change must not have
  //     introduced an order dependency.
  const fixture = [
    { id: "m1", section: "memory", text: "the service listens on 8080" },
    { id: "t1", section: "task", text: "the service listens on 8080" },
  ];
  assert.equal(JSON.stringify(pruneContext(fixture)), JSON.stringify(pruneContext(fixture)), "pruneContext must be deterministic");
});
