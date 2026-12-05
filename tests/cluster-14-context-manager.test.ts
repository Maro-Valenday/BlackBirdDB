/**
 * Cluster 14 — §1 CONTEXT MANAGER, §2 ADAPTIVE RETRIEVAL, §3 CONTEXT PRUNING.
 *
 * WHAT THIS FILE PROVES, AND WHY IT IS SHAPED THIS WAY
 * -----------------------------------------------------
 * §26 says a feature is not PASS "only because the code exists". This file therefore
 * asserts the three §1 properties that a comment could equally well claim:
 *
 *   H1  the packet is MATERIALLY SMALLER than the candidate pool it drew from;
 *   H2  the nine-factor weights are CONFIGURATION — changing one through the real
 *       env-override path changes what the pipeline actually selects;
 *   §2  `memory_needed = false` yields ZERO BBDB context, with the reason carried.
 *
 * ⚠ THE SPREAD FIXTURE IS LOAD-BEARING (`spreadPair`)
 * ---------------------------------------------------
 * `scoring.ts` normalises the positive term by the SUM of the positive weights:
 * `base = Σ(w_i·x_i) / Σw_i`. When a candidate's seven positive factors are all EQUAL
 * the expression collapses to that common value for ANY weights, so such a candidate
 * is invariant under every weight change. A "weights work" test built on uniform
 * factors would therefore pass with the weights deleted — it is VACUOUS.
 *
 * So the weight test uses `spreadPair`, two candidates whose factors differ, and
 * FIRST asserts that they differ (non-degeneracy) and only THEN asserts that the
 * selection flips. If someone later "simplifies" the fixture into uniform factors,
 * the non-degeneracy assertion goes red before the flip assertion becomes meaningless.
 *
 * NEGATIVE CONTROLS / NON-VACUITY
 * -------------------------------
 *   NC-A `absent is not unavailable`: `deps: {}` must produce an EMPTY `degraded`
 *         array, because absent means the REAL module runs. This is the control that
 *         catches a dependency default that was documented but never wired — which is
 *         exactly the bug this file was written after I found in my own first draft.
 *   NC-B "every stage reports zero" is paired with "several stages report NON-ZERO"
 *         on a richer fixture, so a report that is uniformly zero — or uniformly
 *         absent — fails instead of passing.
 *   NC-C the budget sweep asserts the inequality at SEVEN totals including two that
 *         are below `DEFAULT_FLOORS_TOTAL` (1024), where `budget.ts` relaxes the
 *         floors. The default total alone would miss that regime entirely.
 *
 * WHAT THIS FILE DOES NOT CLAIM
 * -----------------------------
 * Token counts are `tokenizer.ts estimateTokens` output, a documented ESTIMATOR, not
 * a tokenizer count (`TOKENIZER_METHOD`). §6 says node 24 PARSES TypeScript without
 * type-checking it and `tsc` is absent here, so NO type-safety claim is made.
 * The mutation check (break `context.ts` in a scratch copy outside the measured tree
 * and watch these tests go red) is NOT performed by this file: it needs a separate
 * runner, and its result is reported by the run log rather than asserted here.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";

import { withFreshDir } from "./support/portable.ts";
import {
  CONTEXT_STAGES,
  CONTEXT_DEGRADATIONS,
  CONTEXT_VERSION,
  DEFAULT_MAX_MEMORIES,
  buildContext,
} from "../src/cluster/context.ts";
import type { ContextCandidate, ContextConflictPair, ContextPacket } from "../src/cluster/context.ts";
import { PRUNE_STAGES, PRUNE_CONTENT_STAGES } from "../src/cluster/prune.ts";
import { POSITIVE_FACTORS, SCORING_WEIGHT_ENV, weightOverrideFromEnv } from "../src/cluster/scoring.ts";
import { RESOLUTION_REASONS } from "../src/core/conflict.ts";
import { openMigratedStore } from "./support/migrated-store.ts";
import { getRecord, saveRecord } from "../src/core/records.ts";
import { retrieve } from "../src/core/retrieval.ts";

/* ========================================================================== */
/* fixtures                                                                    */
/* ========================================================================== */

/** A project name used only inside these fixtures. */
const PROJECT = "ctx-manager-fixture";

/**
 * Build one candidate with a full factor profile.
 *
 * Every field is explicit so a reader can see the whole nine-factor input that
 * `scoring.ts` will consume, rather than trusting a partial object to default.
 */
function candidate(id: string, factors: Partial<Record<string, number>>, body: string): ContextCandidate {
  const merged: Record<string, number> = {
    relevance: 0.5,
    taskFit: 0.5,
    scopeMatch: 0.5,
    freshness: 0.5,
    confidence: 0.5,
    importance: 0.5,
    evidenceStrength: 0.5,
    ...factors,
  };
  return {
    id,
    title: `fact ${id} about the token budget`,
    body,
    kind: "fact",
    project: PROJECT,
    status: "PROVEN",
    relevance: merged.relevance as number,
    factors: merged as ContextCandidate["factors"],
  };
}

/** Every positive factor value of a candidate, for the non-degeneracy assertion. */
function positiveVector(c: ContextCandidate): number[] {
  const factors = (c.factors ?? {}) as Record<string, unknown>;
  return POSITIVE_FACTORS.map((name) => {
    const value = factors[name];
    return typeof value === "number" ? value : Number.NaN;
  });
}

/**
 * THE SPREAD PAIR — the §1-H2 fixture.
 *
 * `alpha` is a relevance specialist: near-perfect `relevance`, near-zero `importance`.
 * `beta` is an importance specialist: near-perfect `importance`, poor `relevance`.
 * Everything else is IDENTICAL, so the ONLY thing that can reorder them is the
 * relative weight of `relevance` against `importance`.
 *
 *   default weights   (Σw = 3.60): alpha 1.872/3.60 = 0.520, beta 1.448/3.60 = 0.402
 *   overridden weights(Σw = 5.30): alpha 0.994/5.30 = 0.188, beta 3.836/5.30 = 0.724
 *
 * So the ORDER FLIPS. That is the whole point: a change of configuration changes the
 * selection. The test asserts the flip; it does not assume it.
 */
function spreadPair(body: string): [ContextCandidate, ContextCandidate] {
  const alpha = candidate("alpha", { relevance: 0.98, importance: 0.02, taskFit: 0.1 }, body);
  const beta = candidate("beta", { relevance: 0.22, importance: 0.98, taskFit: 0.1 }, "the compaction reserve is headroom that section 9 writes a surviving summary into without evicting live content out of the packet");
  return [alpha, beta];
}

/** A pool large enough that "materially smaller" is not a rounding artefact. */
function largePool(count: number): ContextCandidate[] {
  const out: ContextCandidate[] = [];
  for (let i = 0; i < count; i++) {
    out.push(
      candidate(
        `pool-${String(i).padStart(3, "0")}`,
        { relevance: 0.9, taskFit: 0.8, importance: 0.7, evidenceStrength: 0.6 },
        `record ${i} records that the token budget section for memory context is allocated separately from the output reserve and that the compaction reserve exists so live content is never evicted to make room for a summary`,
      ),
    );
  }
  return out;
}

/** A §6 pair that `core/conflict.ts` cannot decide: identical provenance on both sides. */
function undecidablePair(): ContextConflictPair {
  const side = (id: string) => ({
    id,
    source_type: "agent",
    verified: true,
    evidence_strength: 0.5,
    verified_at: "2026-01-01T00:00:00.000Z",
  });
  return { a: side("alpha"), b: side("beta"), label: "token budget ceiling" };
}

/** Retrieval stub that returns a fixed pool, for the pipeline-shape tests. */
function poolRetriever(pool: readonly ContextCandidate[]) {
  return () => pool;
}

/* ========================================================================== */
/* 1. the stage order is implemented and observable                            */
/* ========================================================================== */

test("§1 the pipeline reports §1's stage order, in order, each individually observable", () => {
  const packet = buildContext(
    { query: "what is the memory token budget", taskClass: "question" },
    { deps: { retrieve: poolRetriever(largePool(12)) } },
  );

  assert.equal(packet.version, CONTEXT_VERSION);
  assert.deepStrictEqual(
    packet.stages.map((s) => s.stage),
    [...CONTEXT_STAGES],
    "packet.stages must be exactly §1's stage list, in §1's order",
  );
  for (const [index, stage] of packet.stages.entries()) {
    assert.equal(stage.order, index, `${stage.stage}: order must be its position`);
    assert.equal(typeof stage.ran, "boolean");
    assert.equal(typeof stage.input, "number");
    assert.equal(typeof stage.output, "number");
    assert.equal(typeof stage.degraded, "boolean");
    assert.ok(stage.detail.length > 0, `${stage.stage}: every stage must carry a detail sentence`);
  }
  assert.equal(packet.stages[0]?.stage, "task_analysis");
  assert.equal(packet.stages[packet.stages.length - 1]?.stage, "model");
});

/* ========================================================================== */
/* 2. H1 — the packet is materially smaller than the pool                     */
/* ========================================================================== */

test("§1 H1 the packet is materially smaller than the candidate pool, with measured numbers", (t) => {
  const pool = largePool(40);
  const packet = buildContext(
    {
      query: "how is the token budget split between memory and the output reserve",
      taskClass: "question",
      systemText: "You are a careful engineering assistant.",
    },
    { deps: { retrieve: poolRetriever(pool) } },
  );

  assert.equal(packet.candidates, 40, "all 40 candidates must have been retrieved");
  assert.ok(packet.selected > 0, "some memory must reach the packet");
  assert.ok(
    packet.selected < packet.candidates,
    `H1 VIOLATED: ${packet.selected} of ${packet.candidates} candidates were inserted verbatim`,
  );
  assert.equal(
    packet.excludedBySelection.length,
    packet.candidates - Math.min(DEFAULT_MAX_MEMORIES, packet.candidates),
    "every candidate that lost the H1 selection must be named in excludedBySelection",
  );
  assert.ok(packet.tokens.poolTokens > packet.tokens.memory, "the pool must cost more tokens than the memory section sent");
  assert.ok(
    packet.selectionCompression > 0.5,
    `H1 too weak: only ${(packet.selectionCompression * 100).toFixed(1)}% of pool memory tokens were dropped`,
  );

  t.diagnostic(
    [
      "§1 H1 measured:",
      `  candidates retrieved      = ${packet.candidates}`,
      `  memories selected        = ${packet.selected}`,
      `  excluded by selection    = ${packet.excludedBySelection.length} (maxMemories=${DEFAULT_MAX_MEMORIES})`,
      `  pool tokens (estimated)  = ${packet.tokens.poolTokens}`,
      `  memory section tokens    = ${packet.tokens.memory}`,
      `  selectionCompression     = ${packet.selectionCompression.toFixed(4)}`,
      `  usefulRatio              = ${packet.usefulRatio.toFixed(4)}`,
      `  usefulToPoolRatio        = ${packet.usefulToPoolRatio.toFixed(4)}`,
    ].join("\n"),
  );
});

test("§1 H1 maxMemories=0 is a legal configuration that selects nothing", () => {
  const packet = buildContext(
    { query: "how is the token budget split", taskClass: "question" },
    { deps: { retrieve: poolRetriever(largePool(10)) }, maxMemories: 0 },
  );
  assert.equal(packet.candidates, 10);
  assert.equal(packet.selected, 0);
  assert.equal(packet.memories.length, 0);
  assert.equal(packet.excludedBySelection.length, 10);
});

/* ========================================================================== */
/* 3. H2 — the weights are configuration, proved through the pipeline          */
/* ========================================================================== */

test("§1 H2 changing a weight through the env-override path changes the selection (SPREAD fixture)", () => {
  const body =
    "the token budget reserves room for the answer itself so that an input budget which starves the output reserve spends its tokens for nothing at all";
  const [alpha, beta] = spreadPair(body);

  // Non-degeneracy first: the rest of this test is vacuous without it.
  const alphaVector = positiveVector(alpha);
  const betaVector = positiveVector(beta);
  assert.notDeepStrictEqual(
    alphaVector,
    betaVector,
    "the spread fixture collapsed to uniform factors; the weight assertion below would be vacuous",
  );
  assert.ok(alphaVector.every((v) => Number.isFinite(v)), "every positive factor must be a finite number");
  assert.notEqual(
    alpha.factors?.relevance,
    beta.factors?.relevance,
    "alpha and beta must differ on relevance, the factor the override moves",
  );

  const request = { query: "why does the output reserve exist", taskClass: "question" };
  // maxMemories 1 so the SELECTION ITSELF is the observation: the winner's identity.
  const defaults = buildContext(request, {
    deps: { retrieve: poolRetriever([alpha, beta]) },
    maxMemories: 1,
  });
  const override = buildContext(request, {
    deps: { retrieve: poolRetriever([alpha, beta]) },
    maxMemories: 1,
    weights: weightOverrideFromEnv({
      // Through the REAL env-override path: the same variable names a deployment uses.
      [SCORING_WEIGHT_ENV.relevance]: "0.05",
      [SCORING_WEIGHT_ENV.importance]: "3",
    }),
  });

  assert.equal(defaults.selected, 1, "exactly one memory must survive a maxMemories=1 selection");
  assert.equal(override.selected, 1, "exactly one memory must survive a maxMemories=1 selection");

  assert.equal(defaults.memories[0]?.id, "alpha", "with default weights the relevance specialist must win");
  assert.equal(
    override.memories[0]?.id,
    "beta",
    "H2 VIOLATED: re-weighting relevance down and importance up did not change what the pipeline selected",
  );
  assert.deepStrictEqual(defaults.degraded, [], "a weight change is configuration, not a degradation");
  assert.deepStrictEqual(override.degraded, [], "a weight change is configuration, not a degradation");
});

/* ========================================================================== */
/* 4. §2 — memory_needed = false yields ZERO BBDB context                      */
/* ========================================================================== */

test("§2 memory_needed=false adds ZERO BBDB context and carries the reason", () => {
  let retrieveCalls = 0;
  const packet = buildContext(
    // `chitchat` has a memory prior of exactly 0, which `gate.ts` treats as a VETO.
    { query: "hi there how are you doing today", taskClass: "chitchat" },
    {
      deps: {
        retrieve: () => {
          retrieveCalls += 1;
          return largePool(20);
        },
      },
    },
  );

  assert.equal(packet.memoryNeeded, false, "the gate must have said memory is not needed");
  assert.equal(retrieveCalls, 0, "retrieval must not have run at all");
  assert.equal(packet.candidates, 0);
  assert.equal(packet.selected, 0);
  assert.equal(packet.memories.length, 0);
  assert.equal(packet.conflicts.length, 0);
  assert.equal(packet.duplicatesRemoved, 0);
  assert.equal(packet.tokens.memory, 0, "zero BBDB context means a zero memory section");
  assert.equal(packet.tokens.poolTokens, 0);
  assert.equal(packet.excludedBySelection.length, 0);

  assert.ok(packet.memoryNeed.reasons.length > 0, "a decision must carry at least one reason");
  assert.ok(
    packet.memoryNeed.reasons.includes("task_class_vetoed"),
    `expected task_class_vetoed, got ${JSON.stringify(packet.memoryNeed.reasons)}`,
  );
  assert.ok(packet.memoryNeed.explanations.length > 0, "the reasons must be explained, not just enumerated");

  const retrievalStage = packet.stages.find((s) => s.stage === "adaptive_retrieval");
  assert.ok(retrievalStage !== undefined, "the retrieval stage must still be REPORTED when skipped");
  assert.equal(retrievalStage.ran, false, "a skipped stage must say it did not run");
  assert.match(retrievalStage.detail, /gate returned false/);
});

test("§2 an empty query is a deterministic no-context request, and retrieval never runs", () => {
  let calls = 0;
  const packet = buildContext(
    { query: "   ", explicitMemoryRequest: true },
    {
      deps: {
        retrieve: () => {
          calls += 1;
          return largePool(5);
        },
      },
    },
  );
  assert.equal(packet.memoryNeeded, false);
  assert.equal(calls, 0);
  assert.equal(packet.tokens.memory, 0);
  assert.ok(packet.memoryNeed.reasons.includes("empty_query"), JSON.stringify(packet.memoryNeed.reasons));
});

/* ========================================================================== */
/* 5. §6 — an unresolvable conflict reaches the OUTPUT packet                  */
/* ========================================================================== */

test("§6 an unresolvable conflict reaches the packet as an explicit CONFLICT marker, both sides kept", () => {
  const body = "the memory slice of the token budget is never larger than the output reserve because a starved answer is a wasted budget";
  const [alpha, beta] = spreadPair(body);

  const packet = buildContext(
    { query: "how large may the memory slice become", taskClass: "question" },
    {
      deps: { retrieve: poolRetriever([alpha, beta]) },
      conflicts: [undecidablePair()],
    },
  );

  assert.equal(packet.conflicts.length, 1, "one pair must produce exactly one marker");
  const marker = packet.conflicts[0]!;
  assert.equal(marker.kind, "CONFLICT");
  assert.equal(marker.relation, "CONTRADICTS");
  assert.equal(marker.winner, null, "an undecided conflict must not name a winner");
  assert.equal(marker.tiebreak, null, "an undecided conflict must not name a tiebreak");
  assert.ok(
    (RESOLUTION_REASONS as readonly string[]).includes(marker.reason),
    `marker.reason ${JSON.stringify(marker.reason)} must be a core/conflict.ts RESOLUTION_REASONS token`,
  );

  // Neither a silent pick nor a dropped record.
  const ids = packet.memories.map((m) => m.id);
  assert.ok(ids.includes("alpha"), "the first side must survive into the packet");
  assert.ok(ids.includes("beta"), "the second side must survive into the packet");
  const flagged = packet.memories.filter((m) => m.conflict).map((m) => m.id).sort();
  assert.deepStrictEqual(flagged, ["alpha", "beta"], "both sides must be flagged as conflicted");

  // ...and the MODEL must be able to see it, not just the caller.
  const rendered = packet.render();
  assert.match(rendered, /\[CONFLICT\]/, "the rendered packet must carry the CONFLICT marker");
  assert.match(rendered, /CONFLICT — unverified/, "the conflicted memories must be flagged inline");
  assert.ok(rendered.includes("alpha") && rendered.includes("beta"), "both record ids must be readable");
});

test("§6 no conflict pair supplied is reported as a skipped stage, not an absent one", () => {
  const packet = buildContext(
    { query: "what is the memory ceiling", taskClass: "question" },
    { deps: { retrieve: poolRetriever(largePool(4)) } },
  );
  const stage = packet.stages.find((s) => s.stage === "conflict");
  assert.ok(stage !== undefined);
  assert.equal(stage.ran, false);
  assert.equal(packet.conflicts.length, 0);
});

/* ========================================================================== */
/* 6. §3 — the seven stages, named, each reporting zero when it did not fire   */
/* ========================================================================== */

test("§3 all seven prune stages are named and report zero when they did not fire", () => {
  // Deliberately bare: no history, no tools, no system, no declared-known ids.
  const [alpha, beta] = spreadPair("a memory with a genuinely different factor profile so it survives selection");
  const packet = buildContext(
    { query: "why is the output reserve separate from the compaction reserve", taskClass: "question" },
    { deps: { retrieve: poolRetriever([alpha, beta]) } },
  );

  const report = packet.prune;
  assert.ok(report !== null, "pruning must have produced a report");
  assert.deepStrictEqual(
    report.stages.map((s) => s.stage),
    [...PRUNE_STAGES],
    "every §3 stage must be present, in §3's order, including budget_trim",
  );

  for (const name of PRUNE_CONTENT_STAGES) {
    const stage = report.stages.find((s) => s.stage === name);
    assert.ok(stage !== undefined, `stage ${name} must be REPORTED even when it removed nothing`);
    assert.equal(stage!.category, "content", `${name} is one of §3's seven content categories`);
    assert.equal(typeof stage!.dropped, "number", `${name} must report a numeric drop count`);
    assert.equal(typeof stage!.kept, "number");
    assert.ok(stage!.tokensIn >= 0 && stage!.tokensOut >= 0);
    assert.ok(stage!.detail.length > 0, `${name} must explain itself`);
    assert.equal(stage!.failed, false, `${name} must not have failed on the normal path`);
  }

  // On this bare fixture several stages genuinely fired zero times and are still
  // present with a zero. This is the "absent vs zero" distinction.
  const zeroStages = report.stages.filter((s) => s.category === "content" && s.dropped === 0);
  assert.ok(zeroStages.length > 0, "expected at least one §3 stage to report a real zero on this bare fixture");
});

test("§3 NC-B(b) the same stages report NON-ZERO on a fixture built to trip them", () => {
  const pool = largePool(9);
  // Two byte-identical records: §7's exact tier must cluster them, so the prune's
  // `duplicates` stage (identity = canonical_id) has something to collapse.
  const twinBody = "identical body text used twice so dedup can cluster it exactly";
  const twins = [candidate("twin", { relevance: 0.9 }, twinBody), candidate("twin-copy", { relevance: 0.9 }, twinBody)];

  const packet = buildContext(
    {
      query: "which stages actually fired on this fixture",
      taskClass: "question",
      history: Array.from({ length: 10 }, (_unused, i) => ({ id: `h${i}`, text: `turn number ${i}`, sequence: i })),
      tools: [
        { id: "kept", text: "read the budget module", toolName: "read_file", output: false },
        { id: "unrelated", text: "list every npm package in the monorepo", toolName: "list_packages", output: false },
        { id: "out-1", text: "identical tool output", toolName: "read_file", output: true },
        { id: "out-2", text: "identical tool output", toolName: "read_file", output: true },
      ],
      exposedTools: ["read_file"],
      alreadyKnownIds: ["pool-000"],
    },
    {
      deps: { retrieve: poolRetriever([...pool, ...twins]) },
      prune: { staleFreshnessFloor: 0.5 },
    },
  );

  const report = packet.prune;
  assert.ok(report !== null);
  const droppedBy = new Map(report.stages.map((s) => [s.stage, s.dropped]));

  assert.ok((droppedBy.get("already_known") ?? 0) > 0, "declared already-known data must be removed");
  assert.ok((droppedBy.get("repeated_tool_outputs") ?? 0) > 0, "the second identical tool output must be removed");
  assert.ok((droppedBy.get("unrelated_tools") ?? 0) > 0, "a tool outside the task exposure must be removed");
  assert.ok((droppedBy.get("excess_history") ?? 0) > 0, "history beyond the newest window must be removed");
  assert.ok(report.stages.some((s) => s.stage === "budget_trim"), "budget_trim must be reported");

  assert.ok(report.dropped.length > 0, "the drop list must name what was removed");
  for (const drop of report.dropped) {
    assert.ok((PRUNE_STAGES as readonly string[]).includes(drop.stage), `drop stage ${drop.stage} must be a §3 stage`);
    assert.ok(drop.id.length > 0, "a removed item must be identifiable");
  }
});

/* ========================================================================== */
/* 7. §3 — the budget is never exceeded, across a swept range                  */
/* ========================================================================== */

test("§3 the packet never exceeds the budget total across a swept range of budgets", (t) => {
  const pool = largePool(30);
  const rows: string[] = [];
  // Two of these are BELOW `DEFAULT_FLOORS_TOTAL` (1024), where `budget.ts allocate`
  // relaxes the floors proportionally. The default total alone would never reach that
  // regime, and the invariant has to hold there too.
  for (const total of [64, 128, 300, 1024, 2048, 16000, 100000]) {
    const packet = buildContext(
      {
        query: "does the packet ever exceed the budget it was given",
        taskClass: "question",
        systemText: "You are a careful engineering assistant.",
        history: [{ id: "h0", text: "the user asked about the budget", sequence: 0 }],
        tools: [{ id: "t0", text: "read the budget module", toolName: "read_file", output: false }],
        exposedTools: ["read_file"],
      },
      { deps: { retrieve: poolRetriever(pool) }, budgetTotal: total },
    );

    assert.equal(packet.tokens.budgetTotal, total, `budgetTotal must be the requested total ${total}`);
    assert.ok(packet.tokens.total <= total, `budget EXCEEDED at total=${total}: packet used ${packet.tokens.total}`);
    assert.equal(packet.tokens.withinBudget, true, `withinBudget must be true at total=${total}`);
    assert.ok(packet.prune !== null);
    assert.equal(packet.prune.withinTotal, true, `prune.withinTotal must be true at total=${total}`);

    const sum = packet.tokens.system + packet.tokens.memory + packet.tokens.history + packet.tokens.tool + packet.tokens.task;
    assert.equal(sum, packet.tokens.total, "total must be the sum of the five content sections");

    rows.push(
      `  total=${String(total).padStart(6)}  memory=${String(packet.tokens.memory).padStart(5)}` +
        `  packet=${String(packet.tokens.total).padStart(5)}  withinBudget=${packet.tokens.withinBudget}`,
    );
  }
  t.diagnostic(["§3 budget sweep measured:", ...rows].join("\n"));
});

/* ========================================================================== */
/* 8. §22 — the useful/total ratio is exposed and measured                     */
/* ========================================================================== */

test("§22 a measured useful-context-to-total-context ratio is exposed and bounded", (t) => {
  const packet = buildContext(
    { query: "which fraction of the context I send is actually useful", taskClass: "question" },
    { deps: { retrieve: poolRetriever(largePool(40)) } },
  );

  assert.ok(Number.isFinite(packet.usefulRatio), "usefulRatio must be a number");
  assert.ok(packet.usefulRatio >= 0 && packet.usefulRatio <= 1, `usefulRatio out of range: ${packet.usefulRatio}`);
  assert.ok(Number.isFinite(packet.usefulToPoolRatio));
  assert.ok(
    packet.usefulToPoolRatio >= 0 && packet.usefulToPoolRatio <= 1,
    `usefulToPoolRatio out of range: ${packet.usefulToPoolRatio}`,
  );
  assert.ok(packet.tokens.total > 0, "the packet must actually contain something to be a ratio of");

  // Re-derive from the reported primitives rather than trusting the ratio itself.
  const rederived = packet.tokens.usefulTokens / packet.tokens.total;
  assert.ok(
    Math.abs(rederived - packet.usefulRatio) < 1e-12,
    `usefulRatio must equal usefulTokens/totalTokens (${packet.usefulRatio} vs ${rederived})`,
  );

  t.diagnostic(
    [
      "§22 measured:",
      `  usefulTokens   = ${packet.tokens.usefulTokens}`,
      `  totalTokens    = ${packet.tokens.total}`,
      `  poolTokens     = ${packet.tokens.poolTokens}`,
      `  usefulRatio    = ${packet.usefulRatio.toFixed(4)}`,
      `  usefulToPool   = ${packet.usefulToPoolRatio.toFixed(4)}`,
    ].join("\n"),
  );
});

/* ========================================================================== */
/* 9. NC-A — absent is not unavailable                                         */
/* ========================================================================== */

test("NC-A absent dependencies run the REAL modules and report no degradation", () => {
  const packet = buildContext(
    { query: "does an absent dependency look like an unavailable one", taskClass: "question" },
    { deps: { retrieve: poolRetriever(largePool(6)) } },
  );

  assert.deepStrictEqual(
    [...packet.degraded],
    [],
    `an absent dependency must run the real module and report nothing; got ${JSON.stringify(packet.degraded)}`,
  );
  // ...and the real modules must genuinely have run, not been silently skipped.
  const dedup = packet.stages.find((s) => s.stage === "dedup");
  assert.ok(dedup !== undefined && dedup.ran === true, "core/dedup.ts must have run on the absent-key path");
  assert.match(dedup!.detail, /§7 clustering produced \d+ cluster\(s\)/);
  const budget = packet.stages.find((s) => s.stage === "budget");
  assert.ok(budget !== undefined && budget.ran === true, "budget.ts allocate must have run");
  assert.equal(packet.tokens.budgetTotal, 16000, "the default allocation must be the one budget.ts supplies");
  for (const name of CONTEXT_DEGRADATIONS) {
    assert.ok(!packet.degraded.includes(name), `${name} must not appear on the normal path`);
  }
});

/* ========================================================================== */
/* 10. §23 — four degradations, each injected separately                       */
/* ========================================================================== */

test("§23 retrieval throws: the normal path still produces a packet and says what degraded", () => {
  const packet = buildContext(
    { query: "retrieval is going to throw on this request", taskClass: "question" },
    {
      deps: {
        retrieve: () => {
          throw new Error("injected retrieval failure");
        },
      },
    },
  );

  assert.ok(packet.degraded.includes("retrieval_failed"), JSON.stringify(packet.degraded));
  assert.equal(packet.candidates, 0);
  assert.equal(packet.selected, 0);
  assert.equal(packet.tokens.memory, 0);
  // The packet still exists and is still a packet: nine stages, all accounted for.
  assert.deepStrictEqual(packet.stages.map((s) => s.stage), [...CONTEXT_STAGES]);
  assert.equal(typeof packet.render(), "string");
  const stage = packet.stages.find((s) => s.stage === "adaptive_retrieval");
  assert.equal(stage?.ran, true, "the stage RAN and failed, which is different from not running");
  assert.match(stage!.error, /injected retrieval failure/);
});

test("§23 retrieval unavailable (null) is a different degradation from retrieval failed", () => {
  const packet = buildContext(
    { query: "no retrieval feature is installed here", taskClass: "question" },
    { deps: { retrieve: null } },
  );
  assert.ok(packet.degraded.includes("retrieval_unavailable"), JSON.stringify(packet.degraded));
  assert.ok(!packet.degraded.includes("retrieval_failed"));
  assert.equal(packet.selected, 0);
  assert.equal(packet.stages.find((s) => s.stage === "adaptive_retrieval")?.ran, false);
});

test("§23 ranking throws: a deterministic fallback ranks and the failure is reported", () => {
  const pool = largePool(6);
  const rankThatThrows = () => {
    throw new Error("injected ranking failure");
  };
  const request = { query: "the ranker is going to throw on this request", taskClass: "question" };
  const packet = buildContext(request, {
    deps: { retrieve: poolRetriever(pool), rank: rankThatThrows },
  });

  assert.ok(packet.degraded.includes("ranking_failed"), JSON.stringify(packet.degraded));
  assert.ok(packet.selected > 0, "the fallback must still select memory — dropping everything is not graceful");
  assert.equal(packet.candidates, 6);
  // The fallback produced a REAL ordering, so the selection is still deterministic.
  const second = buildContext(request, {
    deps: { retrieve: poolRetriever(pool), rank: rankThatThrows },
  });
  assert.deepStrictEqual(
    packet.memories.map((m) => m.id),
    second.memories.map((m) => m.id),
    "the fallback ranking must be deterministic",
  );
  assert.deepStrictEqual(packet.stages.map((s) => s.stage), [...CONTEXT_STAGES]);
});

test("§23 dedup report unavailable: no canonicalisation, no silent duplicate collapse", () => {
  const pool = largePool(6);
  const unavailable = buildContext(
    { query: "dedup is not installed here", taskClass: "question" },
    { deps: { retrieve: poolRetriever(pool), dedup: null } },
  );
  assert.ok(unavailable.degraded.includes("dedup_unavailable"), JSON.stringify(unavailable.degraded));
  assert.equal(unavailable.duplicatesRemoved, 0, "with no dedup report nothing may be claimed as deduplicated");
  assert.equal(unavailable.stages.find((s) => s.stage === "dedup")?.ran, false);

  const failing = buildContext(
    { query: "the dedup report is going to throw", taskClass: "question" },
    {
      deps: {
        retrieve: poolRetriever(pool),
        dedup: () => {
          throw new Error("injected dedup failure");
        },
      },
    },
  );
  assert.ok(failing.degraded.includes("dedup_failed"), JSON.stringify(failing.degraded));
  assert.equal(failing.duplicatesRemoved, 0);
  assert.ok(failing.selected > 0, "the packet must still carry memory without dedup");
  assert.deepStrictEqual(failing.stages.map((s) => s.stage), [...CONTEXT_STAGES]);
});

test("§23 conflict resolver throws: the pair FAILS CLOSED to CONFLICT, both sides kept", () => {
  const body = "the output reserve is held back and never competed for by any other section of the budget";
  const [alpha, beta] = spreadPair(body);

  const packet = buildContext(
    { query: "is the output reserve competed for", taskClass: "question" },
    {
      deps: {
        retrieve: poolRetriever([alpha, beta]),
        resolve: () => {
          throw new Error("injected resolver failure");
        },
      },
      conflicts: [undecidablePair()],
    },
  );

  assert.ok(packet.degraded.includes("conflict_resolver_failed"), JSON.stringify(packet.degraded));
  // The safety-critical assertion: a broken resolver must NOT read as a resolution.
  assert.equal(packet.conflicts.length, 1, "a broken resolver must fail closed to an explicit CONFLICT");
  assert.equal(packet.conflicts[0]?.winner, null);
  assert.match(packet.conflicts[0]!.marker, /\[CONFLICT\]/);
  const ids = packet.memories.map((m) => m.id).sort();
  assert.deepStrictEqual(ids, ["alpha", "beta"], "both sides must survive a resolver failure");
  assert.match(packet.render(), /\[CONFLICT\]/);
});

/* ========================================================================== */
/* 11. END-TO-END against a real SQLite database                               */
/* ========================================================================== */

test("§1 END-TO-END: a real store, real saved records, real retrieve(), the whole pipeline", async (t) => {
  await withFreshDir("cluster-14-e2e", (dir) => {
    const store = openMigratedStore({ path: join(dir, "cluster-14.db") });
    try {
      // ---- write REAL records through the REAL writer ----
      const project = "cluster-14-e2e-project";
      const seeds: Array<{ title: string; body: string; kind: string }> = [
        {
          title: "token budget memory slice",
          body: "the memory slice of the token budget is allocated separately from the output reserve so a starved answer is a wasted budget",
          kind: "constraint",
        },
        {
          title: "token budget compaction reserve",
          body: "the compaction reserve exists so a surviving summary can be written without evicting live content from the context packet",
          kind: "decision",
        },
        {
          title: "token budget history slice",
          body: "excess history is prunable because a long conversation is not a better answer only a more expensive one",
          kind: "fact",
        },
        {
          title: "token budget tool slice",
          body: "repeated tool outputs are prunable because the second identical copy of an output buys nothing and costs full price",
          kind: "fact",
        },
        {
          title: "token budget pruning stages",
          body: "every pruning stage reports a zero when it removed nothing so an absent stage is never confused with a stage that did not run",
          kind: "fact",
        },
        {
          title: "unrelated release process",
          body: "the release process signs every artefact and publishes a provenance bundle to the registry mirror",
          kind: "fact",
        },
      ];

      const saved: string[] = [];
      for (const seed of seeds) {
        const result = saveRecord(store.db, {
          title: seed.title,
          body: seed.body,
          kind: seed.kind,
          project,
          status: "PROVEN",
          source: "agent",
          evidence: "read of src/cluster/budget.ts while writing tests/cluster-14-context-manager.test.ts: " + seed.title,
          meta: { evidence_kind: "file_read" },
        });
        assert.ok(result.record.id.length > 0, "saveRecord must have produced a real row id");
        assert.equal(result.deduplicated, false, "each seed must actually have been written");
        saved.push(result.record.id);
      }
      assert.equal(saved.length, 6, "six records must have been written");
      for (const id of saved) {
        assert.ok(getRecord(store.db, id) !== null, `record ${id} must be readable back out of the real database`);
      }

      // ---- REAL retrieval, injected as the pipeline's retrieval stage ----
      const query = "token budget memory reserve pruning stages";
      const retrieved = retrieve(store.db, { query, project, limit: 50 });
      const candidates: ContextCandidate[] = retrieved.hits.map((hit) => {
        const full = getRecord(store.db, hit.id);
        return {
          id: hit.id,
          title: hit.title,
          body: full?.body ?? hit.excerpt,
          kind: hit.kind,
          project: hit.project,
          status: full?.status ?? hit.status,
          relevance: hit.score,
        };
      });

      // ---- RUN A: memory IS needed ----
      const packet: ContextPacket = buildContext(
        {
          query,
          taskClass: "question",
          project,
          now: "2026-01-01T00:00:00.000Z",
          systemText: "You are a careful engineering assistant.",
          history: [
            { id: "h0", text: "the user asked how the token budget is split", sequence: 0 },
            { id: "h1", text: "the assistant explained the seven components", sequence: 1 },
          ],
          tools: [{ id: "t0", text: "read src/cluster/budget.ts", toolName: "read_file", output: false }],
          exposedTools: ["read_file"],
        },
        { deps: { retrieve: () => candidates }, maxMemories: 3 },
      );

      assert.equal(packet.memoryNeeded, true);
      assert.equal(packet.candidates, candidates.length, "the packet must report exactly what retrieval returned");
      assert.ok(packet.selected <= 3, "the H1 selection cap must hold");
      assert.ok(packet.tokens.total <= (packet.tokens.budgetTotal ?? Number.POSITIVE_INFINITY));
      assert.equal(packet.tokens.withinBudget, true);

      // ---- RUN B: memory is NOT needed (the §2 negative, on the same DB) ----
      const gated = buildContext(
        { query: "hello there, good morning to you", taskClass: "chitchat", project, now: "2026-01-01T00:00:00.000Z" },
        { deps: { retrieve: () => candidates }, maxMemories: 3 },
      );
      assert.equal(gated.memoryNeeded, false);
      assert.equal(gated.candidates, 0);
      assert.equal(gated.selected, 0);
      assert.equal(gated.tokens.memory, 0);
      assert.equal(gated.conflicts.length, 0);
      assert.ok(gated.memoryNeed.reasons.length > 0);

      const pruneStages = (packet.prune?.stages ?? []).map((s) => `${s.stage}=${s.dropped}`).join(" ");

      t.diagnostic(
        [
          "§1 END-TO-END, real SQLite, real saveRecord, real retrieve():",
          `  rows written by saveRecord        = ${saved.length}`,
          `  candidates retrieved             = ${packet.candidates} (retrieve.hits=${retrieved.hits.length}, truncated=${retrieved.truncated})`,
          `  memories selected                = ${packet.selected} (maxMemories=3)`,
          `  excluded by the H1 selection     = ${packet.excludedBySelection.length}`,
          `  duplicates removed (§7 clusters)  = ${packet.duplicatesRemoved}`,
          `  conflicts surfaced               = ${packet.conflicts.length}`,
          `  prune stages (dropped)           = ${pruneStages}`,
          `  tokens memory                    = ${packet.tokens.memory}`,
          `  tokens history                   = ${packet.tokens.history}`,
          `  tokens tool                      = ${packet.tokens.tool}`,
          `  tokens task                      = ${packet.tokens.task}`,
          `  tokens system                    = ${packet.tokens.system}`,
          `  tokens total                     = ${packet.tokens.total}`,
          `  budget total                     = ${packet.tokens.budgetTotal}`,
          `  total <= budget                  = ${packet.tokens.total} <= ${packet.tokens.budgetTotal} -> ${packet.tokens.withinBudget}`,
          `  candidate pool tokens            = ${packet.tokens.poolTokens}`,
          `  useful/total ratio               = ${packet.usefulRatio.toFixed(4)}`,
          `  useful/pool ratio                = ${packet.usefulToPoolRatio.toFixed(4)}`,
          `  selection compression            = ${packet.selectionCompression.toFixed(4)}`,
          `  degradations                     = [${packet.degraded.join(", ")}]`,
          "  --- memory_needed = false, same database, same retriever ---",
          `  candidates retrieved             = ${gated.candidates}`,
          `  memories selected                = ${gated.selected}`,
          `  tokens memory                    = ${gated.tokens.memory}`,
          `  gate reasons                     = ${gated.memoryNeed.reasons.join(", ")}`,
        ].join("\n"),
      );
    } finally {
      store.close();
    }
  });
});

/* ========================================================================== */
/* 12. determinism and purity                                                  */
/* ========================================================================== */

test("the same request and the same pool produce byte-identical packets", () => {
  const pool = largePool(14);
  const request = {
    query: "is the pipeline deterministic",
    taskClass: "question",
    history: [{ id: "h0", text: "a turn", sequence: 0 }],
  };
  const first = buildContext(request, { deps: { retrieve: poolRetriever(pool) } });
  const second = buildContext(request, { deps: { retrieve: poolRetriever([...pool].reverse()) } });
  assert.deepStrictEqual(
    first.memories.map((m) => m.id),
    second.memories.map((m) => m.id),
    "input order must not change the selection",
  );
  assert.equal(first.render(), second.render(), "the rendered packet must not depend on retrieval order");
  assert.equal(first.tokens.total, second.tokens.total);
});