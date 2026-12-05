import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CONFLICT_OUTCOMES,
  PRIORITY_LADDER_IDS,
  RECENCY_ELIGIBLE_RANKS,
  RELATIONS,
  RESOLUTION_REASONS,
  SOURCE_PRIORITY,
  isRelation,
  priorityFor,
  resolveConflict,
} from "../src/core/conflict.ts";
import { LINK_RELATIONS, SOURCE_TYPES } from "../src/core/cluster-meta.ts";
import { readFileSync } from "node:fs";

const COLON = String.fromCharCode(58);

test("§6 relations: RELATIONS is exactly the six values, frozen and closed", () => {
  assert.deepEqual(
    [...RELATIONS],
    ["CONTRADICTS", "SUPERSEDES", "SUPPORTS", "DERIVED_FROM", "DUPLICATES", "REFINES"],
  );
  assert.equal(Object.isFrozen(RELATIONS), true);
  for (const relation of RELATIONS) assert.equal(isRelation(relation), true);
  for (const bad of ["CONTRADICT", "supersedes", "", null, undefined, 7]) {
    assert.equal(isRelation(bad), false);
  }
});

test("NEGATIVE CONTROL: isRelation can fail, and membership is case-sensitive", () => {
  assert.equal(isRelation("CONTRADICTS"), true);
  assert.equal(isRelation("CONTRADICTSX"), false);
  assert.equal(isRelation("contradicts"), false);
});

test("§6 relations: RELATIONS and the schema-v3 LINK_RELATIONS are the same six (SPEC §3)", () => {
  assert.deepEqual([...RELATIONS], [...LINK_RELATIONS]);
});

test("§6 ladder: SOURCE_PRIORITY is the five rungs, ordered top to bottom, frozen", () => {
  assert.equal(Object.isFrozen(SOURCE_PRIORITY), true);
  assert.equal(SOURCE_PRIORITY.length, 5);
  assert.deepEqual(SOURCE_PRIORITY.map((rung) => rung.rank), [1, 2, 3, 4, 5]);
  assert.deepEqual(
    SOURCE_PRIORITY.map((rung) => rung.statement),
    ["explicit user statement", "verified tool/test", "project/config source", "older verified fact", "model inference"],
  );
  assert.deepEqual([...PRIORITY_LADDER_IDS], SOURCE_PRIORITY.map((rung) => rung.id));
});

test("§6 ladder: every real source_type is ranked exactly once and none is invented", () => {
  const ranked = SOURCE_PRIORITY.flatMap((rung) => [...rung.sources]).sort();
  assert.deepEqual(ranked, [...SOURCE_TYPES].sort());
  assert.equal(new Set(ranked).size, ranked.length, "a source must not sit in two rungs");
});

test("§6 ladder: rung 4 has no source of its own — it is a verification STATE", () => {
  const rung = SOURCE_PRIORITY.find((candidate) => candidate.rank === 4)!;
  assert.deepEqual([...rung.sources], []);
  assert.equal(rung.requiresVerified, true);
});

test("§6 ladder: priorityFor maps every source/verification combination", () => {
  const cases: Array<[Record<string, unknown>, number]> = [
    [{ source_type: "user", verified: false }, 1],
    [{ source_type: "user", verified: true }, 1],
    [{ source_type: "test", verified: true }, 2],
    [{ source_type: "tool", verified: true }, 2],
    [{ source_type: "test", verified: false }, 5],
    [{ source_type: "tool", verified: false }, 5],
    [{ source_type: "file", verified: false }, 3],
    [{ source_type: "system", verified: false }, 3],
    [{ source_type: "model", verified: true }, 5],
    [{ source_type: "model", verified: false }, 5],
    [{ source_type: null, verified: true }, 4],
    [{ source_type: null, verified: false }, 5],
    [{ source_type: "bogus", verified: true }, 4],
    [{ source_type: "bogus", verified: false }, 5],
  ];
  for (const [input, expected] of cases) {
    assert.equal(priorityFor(input as never), expected, JSON.stringify(input));
  }
});

test("§25: a model claim is never promoted out of the bottom rung", () => {
  for (const verified of [false, true]) {
    for (const strength of [null, 0.0, 0.5, 1.0]) {
      assert.equal(priorityFor({ source_type: "model", verified, evidence_strength: strength } as never), 5);
    }
  }
});

test("NEGATIVE CONTROL: priorityFor is total and never throws", () => {
  for (const hostile of [null, undefined, 0, "", [], { source_type: 7 }, { verified: "yes" }]) {
    const rank = priorityFor(hostile as never);
    assert.equal(Number.isInteger(rank) && rank >= 1 && rank <= 5, true);
  }
});

test("THE CENTRAL INVARIANT: a winner exists if and only if the conflict was DECIDED", () => {
  // §6 line 248 enforced structurally, not by convention. Asserted against real
  // return values because type-stripping does not type-check on this host.
  const decided = resolveConflict({
    a: { id: "rec_u", source_type: "user", verified: true },
    b: { id: "rec_m", source_type: "model" },
  });
  const recency = resolveConflict({
    a: { id: "rec_f1", source_type: "file", verified_at: "2026-10-04T00:00:00Z" },
    b: { id: "rec_f2", source_type: "file", verified_at: "2026-10-01T00:00:00Z" },
  });
  const evidence = resolveConflict({
    a: { id: "rec_t", source_type: "test", verified: true, evidence_strength: 0.95 },
    b: { id: "rec_o", source_type: "tool", verified: true, evidence_strength: 0.85 },
  });
  const tie = resolveConflict({
    a: { id: "rec_p", source_type: "file" },
    b: { id: "rec_q", source_type: "file" },
  });
  const modelTie = resolveConflict({
    a: { id: "rec_m1", source_type: "model", verified_at: "2026-10-04T00:00:00Z" },
    b: { id: "rec_m2", source_type: "model", verified_at: "2026-10-01T00:00:00Z" },
  });
  const unproven = resolveConflict({
    a: { id: "rec_p", source_type: "file" },
    b: { id: "rec_q", source_type: "user", verified: true },
    subject: { subject: "rl", predicate: "on", scope: "prod", validity_overlap: false },
  });
  const sameId = resolveConflict({ a: { id: "rec_z" }, b: { id: "rec_z" } });
  const unusable = resolveConflict({ a: { id: "" }, b: { id: "rec_h" } });
  const nullInput = resolveConflict(null as never);

  const outcomes = [decided, recency, evidence, tie, modelTie, unproven, sameId, unusable, nullInput];
  const kinds = new Set<string>();
  for (const outcome of outcomes) {
    const was = outcome.outcome === "RESOLVED";
    assert.equal(outcome.decided, was, "the boolean and the discriminator must agree");
    assert.equal(was ? outcome.winner !== null : outcome.winner === null, true, JSON.stringify(outcome));
    assert.equal(was ? outcome.loser !== null : outcome.loser === null, true);
    assert.equal(outcome.relation, was ? "SUPERSEDES" : "CONTRADICTS");
    assert.equal(was ? outcome.tiebreak !== null : outcome.tiebreak === null, true);
    assert.ok((RESOLUTION_REASONS as readonly string[]).includes(outcome.reason), outcome.reason);
    kinds.add(outcome.outcome);
  }
  assert.deepEqual([...kinds].sort(), ["CONFLICT", "RESOLVED"], "the fixture must exercise BOTH outcomes");
  assert.deepEqual([...CONFLICT_OUTCOMES].sort(), ["CONFLICT", "RESOLVED"]);
});

test("§25: recency is REFUSED between two model claims, so the newer cannot silently win", () => {
  const outcome = resolveConflict({
    a: { id: "rec_new", source_type: "model", verified_at: "2026-10-04T00:00:00Z" },
    b: { id: "rec_old", source_type: "model", verified_at: "2026-10-01T00:00:00Z" },
  });
  assert.equal(outcome.outcome, "CONFLICT");
  assert.equal(outcome.winner, null);
  assert.equal(outcome.reason, "model_inference_recency_refused");
  assert.deepEqual([...RECENCY_ELIGIBLE_RANKS], [1, 2, 3, 4]);
  assert.equal((RECENCY_ELIGIBLE_RANKS as readonly number[]).includes(5), false);
});

test("§6's five facets are checked before anything is ranked", () => {
  const blankFacet = resolveConflict({
    a: { id: "rec_p", source_type: "file" },
    b: { id: "rec_q", source_type: "user", verified: true },
    subject: { subject: "", predicate: "on", scope: "prod" },
  });
  assert.equal(blankFacet.outcome, "CONFLICT", "ranking a pair that is not the same question resolves the wrong conflict");
  assert.equal(blankFacet.reason, "conflict_definition_unproven");
  assert.equal(blankFacet.winner_rank, null, "an unproven pair is never even ranked");

  const proven = resolveConflict({
    a: { id: "rec_p", source_type: "file" },
    b: { id: "rec_q", source_type: "user", verified: true },
    subject: { subject: "rate limiter", predicate: "enabled", scope: "prod", validity_overlap: true },
  });
  assert.equal(proven.outcome, "RESOLVED");
  assert.equal(proven.winner, "rec_q");
});

test("the resolver is deterministic and independent of argument order", () => {
  const left = { id: "rec_1", source_type: "user", verified: true };
  const right = { id: "rec_2", source_type: "test", verified: true, evidence_strength: 0.95 };
  const forward = resolveConflict({ a: left, b: right });
  const backward = resolveConflict({ a: right, b: left });
  assert.equal(forward.winner, backward.winner, "the winner must not depend on which side was passed first");
  assert.equal(forward.loser, backward.loser);

  const battery = [
    { id: "rec_u", source_type: "user", verified: true },
    { id: "rec_t", source_type: "test", verified: true, evidence_strength: 0.95 },
    { id: "rec_m", source_type: "model" },
  ];
  const byPair = new Map<string, Set<string>>();
  for (const rotation of [0, 1, 2]) {
    const rotated = [...battery.slice(rotation), ...battery.slice(0, rotation)];
    for (let i = 0; i < rotated.length; i++) {
      for (let j = 0; j < rotated.length; j++) {
        if (i === j) continue;
        const outcome = resolveConflict({ a: rotated[i]!, b: rotated[j]! });
        const key = [rotated[i]!.id, rotated[j]!.id].sort().join("+");
        const bucket = byPair.get(key) ?? new Set<string>();
        bucket.add(String(outcome.winner));
        byPair.set(key, bucket);
      }
    }
  }
  assert.equal(byPair.size, 3, "three unordered pairs");
  for (const [pair, winners] of byPair) {
    assert.equal(winners.size, 1, `${pair} produced two different winners: ${[...winners].join(", ")}`);
  }
});

test("the resolver is pure: a frozen input is byte-identical afterwards", () => {
  const input = Object.freeze([
    Object.freeze({ id: "rec_1", source_type: "user", verified: true }),
    Object.freeze({ id: "rec_2", source_type: "model" }),
  ]);
  const before = JSON.stringify(input);
  resolveConflict({ a: input[0]!, b: input[1]! });
  resolveConflict({ a: input[1]!, b: input[0]! });
  assert.equal(JSON.stringify(input), before);
});

test("§6 NEVER DELETES: conflict.ts names no way to write or remove anything", () => {
  const source = readFileSync(new URL("../src/core/conflict.ts", import.meta.url), "utf8");
  for (const forbidden of ["DatabaseSync", "INSERT", "UPDATE", "DELETE", "withTransaction", "openStore", "prepare("]) {
    assert.equal(source.includes(forbidden), false, `conflict.ts must not mention ${forbidden}`);
  }
});

test("§6 NEVER DELETES: even a decided conflict still NAMES the losing record", () => {
  const outcome = resolveConflict({
    a: { id: "rec_a", source_type: "user", verified: true },
    b: { id: "rec_b", source_type: "model" },
  });
  assert.equal(outcome.outcome, "RESOLVED");
  assert.equal(outcome.loser, "rec_b", "the contradicted record is named so it can be kept and linked");
  assert.deepEqual([outcome.winner, outcome.loser].sort(), ["rec_a", "rec_b"]);
});