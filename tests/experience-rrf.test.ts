import { test } from "node:test";
import assert from "node:assert/strict";

import {
  EXPERIENCE_RRF_DEFAULT_K,
  reciprocalRankFusion,
  type RrfCandidate,
  type RrfChannel,
} from "../src/core/experience-rrf-experiment.ts";

const candidates: RrfCandidate[] = [
  { id: "alpha", stableKey: "src/a.ts\u0000validate" },
  { id: "beta", stableKey: "src/b.ts\u0000validate" },
  { id: "gamma", stableKey: "src/c.ts\u0000validate" },
];

function channel(name: string, ids: string[]): RrfChannel {
  return { name, ids, source: "fixture", independence: "fixture list" };
}

test("RRF matches the hand-computed formula and records every channel contribution", () => {
  const result = reciprocalRankFusion(
    candidates,
    [channel("text", ["alpha", "beta"]), channel("symbol", ["beta", "alpha"])],
    1,
  );
  assert.deepEqual(result.map((item) => item.id), ["alpha", "beta", "gamma"]);
  assert.equal(result[0]!.rrf, 1 / 2 + 1 / 3);
  assert.equal(result[1]!.rrf, 1 / 2 + 1 / 3);
  assert.deepEqual(result[0]!.contributions, [
    { channel: "text", rank: 1, contribution: 1 / 2 },
    { channel: "symbol", rank: 2, contribution: 1 / 3 },
  ]);
  assert.deepEqual(result[2]!.contributions, []);
});

test("a missing candidate gets no fabricated rank, and filtered ids cannot return", () => {
  const result = reciprocalRankFusion(
    candidates.slice(0, 2),
    [channel("text", ["filtered", "alpha"]), channel("empty", [])],
    EXPERIENCE_RRF_DEFAULT_K,
  );
  assert.deepEqual(result.map((item) => item.id), ["alpha", "beta"]);
  assert.deepEqual(result[0]!.contributions.map(({ rank }) => rank), [1]);
  assert.deepEqual(result[1]!.contributions, []);
  assert.equal(result.some((item) => item.id === "filtered"), false);
});

test("equal RRF scores resolve by stable key, independently of input order", () => {
  const channels = [channel("one", ["beta", "alpha"]), channel("two", ["alpha", "beta"])];
  const forward = reciprocalRankFusion(candidates.slice(0, 2), channels, 60);
  const reversed = reciprocalRankFusion([...candidates.slice(0, 2)].reverse(), channels, 60);
  assert.deepEqual(forward, reversed);
  assert.deepEqual(forward.map((item) => item.id), ["alpha", "beta"]);
});

test("contradictory and empty lists remain deterministic and k is validated", () => {
  const result = reciprocalRankFusion(
    candidates,
    [channel("first", ["gamma", "alpha"]), channel("second", ["beta"]), channel("third", [])],
    10,
  );
  assert.deepEqual(result.map((item) => item.id), ["beta", "gamma", "alpha"]);
  assert.throws(() => reciprocalRankFusion(candidates, [], 0), /positive finite/);
  assert.throws(() => reciprocalRankFusion(candidates, [channel("x", [])], Number.NaN), /positive finite/);
  assert.throws(() => reciprocalRankFusion(candidates, [channel("x", []), channel("x", [])]), /duplicated/);
});

