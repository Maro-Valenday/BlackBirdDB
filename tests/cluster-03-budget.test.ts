/**
 * Cluster 03 — §3 configurable token budget, seven ways, never over the total.
 *
 * WHAT THIS FILE IS FOR
 * ---------------------
 * TASK.md §3 names seven budgets, says the total must NEVER be exceeded, and says
 * the context should optimise for "maximum useful information per token". SPEC §5
 * rule 4 requires the graceful-degradation property to be a test. This file pins
 * all three as runtime assertions.
 *
 * FIXTURES (SPEC §1)
 * ------------------
 * `budget.ts` is pure and touches no disk. This file still resolves a real,
 * genuinely writable directory through `./support/portable.ts` and proves it, so
 * that the "no hard-coded drive letter" rule of SPEC §1 is enforced against THIS
 * file's own source, the way `cluster-02-scoring.test.ts` does it. A new test that
 * copies the historical existsSync-on-a-lettered-drive probe is a defect.
 *
 * NOTE for anyone editing this comment: writing the forbidden probe out in full here
 * would trip this file's own self-check at the bottom, because that check scans this
 * file's source. Referring to it in words is not only acceptable, it is what makes
 * the self-check keep working.
 *
 * THE SUM INVARIANT IS TESTED AT TWO WIDTHS
 * ------------------------------------------
 *   - exactly: for one budget, the seven parts re-added by hand equal `total`;
 *   - swept: for EVERY total from 0 to 4096, the seven parts are non-negative
 *     integers summing to at most the total. One hand-written case proves a single
 *     allocation; a sweep is what "never exceed" actually claims.
 *
 * NEGATIVE CONTROLS
 * -----------------
 *   NC-A an injected over-budget allocation really does throw `over_budget`, and
 *        the throw happens for an excess of exactly ONE token — so the check is not
 *        passing because the test overshot by a wide margin;
 *   NC-B the same check accepts an allocation that is exactly ON the total, so the
 *        invariant is "at most", not "less than" (a `>=` typo would pass NC-A alone);
 *   NC-C `assertWithinTotal` is shown to reject four DISTINCT broken shapes with
 *        four distinct codes, so it is validating rather than merely summing;
 *   NC-D the sweep's own detector can fail: an intentionally over-budget allocation
 *        built from the sweep's own parts is rejected at every total.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, readFileSync as read, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

import { portableBase } from "./support/portable.ts";
import {
  BUDGET_COMPONENTS,
  BUDGET_COMPONENT_SNAKE,
  BUDGET_ENV,
  BUDGET_VIOLATIONS,
  DEFAULT_SHARES,
  DEFAULT_FLOORS,
  DEFAULT_FLOORS_TOTAL,
  DEFAULT_TOTAL_TOKENS,
  DEFAULT_BUDGET,
  TokenBudgetError,
  allocate,
  assertWithinTotal,
  budgetFromEnv,
  shareEnvName,
  floorEnvName,
  sumOf,
} from "../src/cluster/budget.ts";
import type { Allocation, TokenBudget } from "../src/cluster/budget.ts";
import { MIN_CONTEXT_CHARS_PER_RECORD } from "../src/core/policy.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

/** Re-add the seven parts by hand, so the sum is not checked by the producer's own sumOf. */
function readd(parts: TokenBudget): number {
  let total = 0;
  for (const key of BUDGET_COMPONENTS) total += parts[key];
  return total;
}

function partsAllZero(): TokenBudget {
  return { system: 0, memory: 0, history: 0, tool: 0, task: 0, outputReserve: 0, compactionReserve: 0 };
}

// ---------------------------------------------------------------------------
// §3 The seven components exist and are named as §3 names them
// ---------------------------------------------------------------------------

test("§3 the budget has exactly the seven §3 components, in §3's order", () => {
  assert.deepEqual(
    [...BUDGET_COMPONENTS],
    ["system", "memory", "history", "tool", "task", "outputReserve", "compactionReserve"],
    "the component list drifted from §3",
  );
  assert.deepEqual(
    BUDGET_COMPONENTS.map((key) => BUDGET_COMPONENT_SNAKE[key]),
    ["system", "memory", "history", "tool", "task", "output_reserve", "compaction_reserve"],
    "the §3 spelling of the seven components drifted",
  );

  // Every component of DEFAULT_BUDGET is a non-negative integer, and there are
  // exactly seven of them — asserted on the KEYS so a component cannot be added
  // to the type and left unallocated.
  const keys = Object.keys(DEFAULT_BUDGET.parts).sort();
  assert.deepEqual(keys, [...BUDGET_COMPONENTS].sort(), "DEFAULT_BUDGET.parts does not have exactly the seven components");

  for (const key of BUDGET_COMPONENTS) {
    const value = DEFAULT_BUDGET.parts[key];
    assert.ok(Number.isSafeInteger(value), `${key} is not a safe integer: ${value}`);
    assert.ok(value >= 0, `${key} is negative: ${value}`);
  }
});

test("§3 each of the seven components gets its configured share of the total", () => {
  // The seven named components, one named assertion each. A share is checked with a
  // 2-token tolerance, which is the largest rounding error a 16000-token Hamilton
  // apportionment can produce and is itself bounded by the sum assertion below.
  const cases: Array<[string, number]> = [
    ["system", DEFAULT_SHARES.system],
    ["memory", DEFAULT_SHARES.memory],
    ["history", DEFAULT_SHARES.history],
    ["tool", DEFAULT_SHARES.tool],
    ["task", DEFAULT_SHARES.task],
    ["outputReserve", DEFAULT_SHARES.outputReserve],
    ["compactionReserve", DEFAULT_SHARES.compactionReserve],
  ];

  for (const [key, share] of cases) {
    const expected = Math.round(DEFAULT_TOTAL_TOKENS * share);
    const actual = DEFAULT_BUDGET.parts[key as keyof TokenBudget];
    assert.ok(
      Math.abs(actual - expected) <= 2,
      `${key}: expected about ${expected} (${share} of ${DEFAULT_TOTAL_TOKENS}), got ${actual}`,
    );
  }

  // §22's principle, asserted as a relationship rather than a slogan. The claim the
  // default split actually supports — and the one the code documents — is that
  // memory is the LARGEST SINGLE SLICE while remaining a clear MINORITY of the
  // budget. An earlier draft of this test also demanded that memory outweigh
  // history+tool+task combined; the measured default is 4800 vs 6080, so that claim
  // was false and was removed rather than the shares bent to fit it. Pinning the
  // numbers that are actually true stops the same fiction returning.
  const { memory, history, tool, task } = DEFAULT_BUDGET.parts;
  assert.ok(memory > history, `memory (${memory}) must beat history (${history})`);
  assert.ok(memory > tool, `memory (${memory}) must beat tool (${tool})`);
  assert.ok(memory > task, `memory (${memory}) must beat task (${task})`);
  assert.ok(
    memory < DEFAULT_TOTAL_TOKENS / 2,
    `memory (${memory}) is more than half the budget; §22 forbids optimising for "more memory = better"`,
  );
  assert.ok(
    DEFAULT_SHARES.memory === Math.max(...BUDGET_COMPONENTS.map((k) => DEFAULT_SHARES[k])),
    "memory must be the largest configured share",
  );
  assert.ok(
    DEFAULT_BUDGET.parts.outputReserve > 0,
    "§3 lists an output reserve; a zero reserve spends the budget with no room to answer",
  );
  assert.ok(
    DEFAULT_BUDGET.parts.compactionReserve > 0,
    "§9 needs somewhere to write a surviving summary; a zero reserve evicts live content instead",
  );
});

// ---------------------------------------------------------------------------
// §3 NEVER exceed the total — the exact identity and the swept invariant
// ---------------------------------------------------------------------------

test("§3 the seven allocations sum to EXACTLY the total, not merely to at most", () => {
  for (const total of [1024, 1025, 2000, 4096, 16000, 33333, 100000]) {
    const allocation = allocate(total);
    const readded = readd(allocation.parts);
    assert.equal(readded, total, `total ${total}: the parts re-added to ${readded}`);
    assert.equal(allocation.sum, total, `total ${total}: the reported sum is ${allocation.sum}`);
    assert.ok(readded <= total, `total ${total}: the sum ${readded} EXCEEDED the total`);
    assert.equal(assertWithinTotal(allocation), allocation, "assertWithinTotal must return the allocation it checked");
  }
});

test("§3 swept invariant: for every total 0..4096 the seven parts are non-negative and sum to at most the total", () => {
  // This is the sweep that makes "never exceed the total" a claim rather than a
  // sample. Every single total, including every value at and below the floor sum.
  for (let total = 0; total <= 4096; total++) {
    const allocation = allocate(total);
    const sum = readd(allocation.parts);
    assert.ok(sum <= total, `total ${total}: parts summed to ${sum}, which EXCEEDS the total`);
    for (const key of BUDGET_COMPONENTS) {
      const value = allocation.parts[key];
      assert.ok(Number.isInteger(value), `total ${total}: ${key} is not an integer (${value})`);
      assert.ok(value >= 0, `total ${total}: ${key} is negative (${value})`);
    }
  }
});

test("§3 NC-D: the sweep's own detector rejects an over-budget allocation at every total", () => {
  // The sweep above asserts a property of `allocate`. This asserts the CHECK that
  // would catch a violation of it can actually fail — otherwise "sum <= total" in
  // the sweep could be passing vacuously.
  let rejected = 0;
  for (let total = 1; total <= 512; total++) {
    const parts = allocate(total).parts;
    const broken: Allocation = { ...allocate(total), parts: { ...parts, memory: parts.memory + 1 } };
    assert.throws(
      () => assertWithinTotal(broken),
      (error: unknown) => error instanceof TokenBudgetError && error.code === "over_budget",
      `total ${total}: an allocation one token over the total was NOT rejected`,
    );
    rejected++;
  }
  assert.equal(rejected, 512, "the negative control did not run at every total");
});

test("§3 NC-C: assertWithinTotal distinguishes four broken shapes with four distinct codes", () => {
  const good = allocate(16000);

  // 1. not an object at all
  for (const junk of [null, undefined, 42, "budget", true]) {
    assert.throws(
      () => assertWithinTotal(junk as unknown as Allocation),
      (error: unknown) => error instanceof TokenBudgetError && error.code === "not_an_object",
      `${String(junk)} was not rejected as not_an_object`,
    );
  }

  // 2. an unusable total
  for (const total of [Number.NaN, Number.POSITIVE_INFINITY, -1, "16000" as unknown as number]) {
    assert.throws(
      () => assertWithinTotal({ ...good, total } as Allocation),
      (error: unknown) => error instanceof TokenBudgetError && error.code === "invalid_total",
      `total ${String(total)} was not rejected as invalid_total`,
    );
  }

  // 3. an unusable PART — and the code names WHICH part
  for (const key of BUDGET_COMPONENTS) {
    const parts = { ...good.parts, [key]: Number.NaN };
    assert.throws(
      () => assertWithinTotal({ ...good, parts } as Allocation),
      (error: unknown) => {
        assert.ok(error instanceof TokenBudgetError, `${key}: wrong error type`);
        assert.equal(error.code, "invalid_part", `${key}: wrong code`);
        assert.equal((error as TokenBudgetError).details["part"], key, `${key}: the error must name the offending part`);
        return true;
      },
      `a NaN in ${key} was not rejected as invalid_part`,
    );
  }
  // A negative part is invalid too, even though it does not exceed the total.
  assert.throws(
    () => assertWithinTotal({ ...good, parts: { ...good.parts, tool: -1 } } as Allocation),
    (error: unknown) => error instanceof TokenBudgetError && error.code === "invalid_part",
    "a negative part was accepted",
  );

  // 4. over budget
  assert.throws(
    () => assertWithinTotal({ ...good, parts: { ...good.parts, memory: good.parts.memory + 1 } } as Allocation),
    (error: unknown) => error instanceof TokenBudgetError && error.code === "over_budget",
    "an over-budget allocation was accepted",
  );

  // And the closed list really is the set of codes that can come out.
  assert.deepEqual([...BUDGET_VIOLATIONS], ["not_an_object", "invalid_total", "invalid_part", "over_budget"]);
});

test("§3 NC-A and NC-B: an excess of exactly ONE token throws, and exactly ON the total does not", () => {
  // NC-B first, because it is the one that catches a `>=` typo: a budget that lands
  // exactly on its total is legal and must not throw.
  const exact = allocate(1000);
  assert.equal(readd(exact.parts), exact.total, "the fixture must land exactly on its total");
  assert.doesNotThrow(
    () => assertWithinTotal(exact),
    "a budget that sums to EXACTLY the total was rejected; the invariant is 'at most', not 'less than'",
  );

  // NC-A: one token over, and it must throw with the named code and a usable message.
  const oneOver: Allocation = { ...exact, parts: { ...exact.parts, history: exact.parts.history + 1 } };
  assert.equal(readd(oneOver.parts), exact.total + 1, "the fixture must be exactly one token over");
  assert.throws(
    () => assertWithinTotal(oneOver),
    (error: unknown) => {
      assert.ok(error instanceof TokenBudgetError, "wrong error type");
      assert.equal(error.code, "over_budget");
      assert.match((error as Error).message, /exceeds the total/, "the message must say what broke");
      assert.match((error as Error).message, /§3/, "the message must cite the requirement it enforces");
      assert.equal((error as TokenBudgetError).details["sum"], exact.total + 1);
      assert.equal((error as TokenBudgetError).details["total"], exact.total);
      return true;
    },
    "an allocation one token over the total did not throw over_budget",
  );
});

// ---------------------------------------------------------------------------
// §3 Totals below the sum of the floors: deterministic degradation, chosen on purpose
// ---------------------------------------------------------------------------

test("§3 a total below the floor sum degrades DETERMINISTICALLY (chosen behaviour: no throw)", () => {
  // The brief allows either a named throw or a deterministic degradation. This
  // implementation DEGRADES, and the choice is asserted rather than assumed.
  assert.equal(DEFAULT_FLOORS_TOTAL, readd(DEFAULT_FLOORS as unknown as TokenBudget), "the documented floor sum is wrong");

  for (const total of [1, 7, 63, 100, 511, 1000, DEFAULT_FLOORS_TOTAL - 1]) {
    assert.ok(total < DEFAULT_FLOORS_TOTAL, `fixture ${total} is not below the floor sum`);

    let allocation!: Allocation;
    assert.doesNotThrow(() => {
      allocation = allocate(total);
    }, `total ${total} threw; the documented behaviour is deterministic degradation`);

    assert.equal(allocation.floorsRelaxed, true, `total ${total}: floorsRelaxed must be set when the floors cannot be honored`);
    assert.equal(readd(allocation.parts), total, `total ${total}: the degraded parts must still sum to the total`);
    for (const key of BUDGET_COMPONENTS) {
      assert.ok(allocation.parts[key] >= 0, `total ${total}: ${key} went negative while degrading`);
    }

    // The degradation is in PROPORTION to the floors, not arbitrary: a component
    // with a bigger floor keeps a bigger slice. That is what makes it deterministic
    // and explainable rather than merely valid.
    const sumFloors = readd(DEFAULT_FLOORS as unknown as TokenBudget);
    for (const key of BUDGET_COMPONENTS) {
      const proportional = (total * DEFAULT_FLOORS[key]) / sumFloors;
      assert.ok(
        Math.abs(allocation.parts[key] - proportional) <= 1.5,
        `total ${total}: ${key} got ${allocation.parts[key]}, which is not proportional to its floor (${proportional})`,
      );
    }

    // And repeated calls are identical — determinism is the whole claim.
    assert.deepEqual(allocate(total), allocate(total), `total ${total}: allocation is not deterministic`);
  }
});

test("§3 at and above the floor sum, floors are honored exactly and floorsRelaxed is false", () => {
  for (const total of [DEFAULT_FLOORS_TOTAL, DEFAULT_FLOORS_TOTAL + 1, 2000, 16000]) {
    const allocation = allocate(total);
    assert.equal(allocation.floorsRelaxed, false, `total ${total}: the floors should be honorable`);
    for (const key of BUDGET_COMPONENTS) {
      assert.ok(
        allocation.parts[key] >= DEFAULT_FLOORS[key],
        `total ${total}: ${key} got ${allocation.parts[key]}, below its floor ${DEFAULT_FLOORS[key]}`,
      );
    }
    assert.equal(readd(allocation.parts), total);
  }
});

test("§3 the memory floor is sized against MIN_CONTEXT_CHARS_PER_RECORD, not picked by taste", () => {
  // 256 estimated tokens at the documented 4 chars/token is 1024 characters, and
  // MIN_CONTEXT_CHARS_PER_RECORD is 120 + 200 = 320, so the memory floor can carry
  // three whole records at the v1 caps. Asserted so the number's justification is
  // checkable rather than asserted in prose.
  const charsPerMemoryFloorToken = DEFAULT_FLOORS.memory * 4;
  assert.equal(MIN_CONTEXT_CHARS_PER_RECORD, 320, "the v1 record floor changed; re-justify DEFAULT_FLOORS.memory");
  assert.ok(
    charsPerMemoryFloorToken >= 3 * MIN_CONTEXT_CHARS_PER_RECORD,
    `the memory floor buys ${charsPerMemoryFloorToken} chars, less than three records (${3 * MIN_CONTEXT_CHARS_PER_RECORD})`,
  );
});

// ---------------------------------------------------------------------------
// §3 budgetFromEnv — one test per malformed case, BLACKBIRD_* like core/policy.ts
// ---------------------------------------------------------------------------

test("§3 budgetFromEnv with an EMPTY environment reproduces DEFAULT_BUDGET exactly", () => {
  const fromEmpty = budgetFromEnv({});
  assert.deepEqual(fromEmpty.parts, DEFAULT_BUDGET.parts, "an empty env must give the default allocation");
  assert.equal(fromEmpty.total, DEFAULT_TOTAL_TOKENS);

  // An env bag full of undefined values is the same as an empty one.
  const undefinedBag: Record<string, string | undefined> = {};
  for (const key of BUDGET_COMPONENTS) {
    undefinedBag[shareEnvName(key)] = undefined;
    undefinedBag[floorEnvName(key)] = undefined;
  }
  undefinedBag[BUDGET_ENV.total] = undefined;
  assert.deepEqual(budgetFromEnv(undefinedBag), fromEmpty, "an env of undefined values is not an empty env");

  // And calling it with no argument at all must work — a signature that requires an
  // env bag would fail here.
  assert.doesNotThrow(() => budgetFromEnv());
});

test("§3 budgetFromEnv reads a valid total and a valid share override", () => {
  const allocation = budgetFromEnv({ BLACKBIRD_TOKEN_TOTAL: "8000" });
  assert.equal(allocation.total, 8000, "a valid BLACKBIRD_TOKEN_TOTAL was not read");
  assert.equal(readd(allocation.parts), 8000, "the overridden total was not respected by the split");
  assert.equal(assertWithinTotal(allocation), allocation);

  // A memory-heavy share table must actually move memory's slice. Because a partial
  // override is NOT renormalised, the whole table scales by 1 / Σshares; this test
  // uses a COMPLETE table so the effect is unambiguous.
  const memoryHeavy = budgetFromEnv({
    BLACKBIRD_TOKEN_TOTAL: "8000",
    BLACKBIRD_SHARE_SYSTEM: "0.02",
    BLACKBIRD_SHARE_MEMORY: "0.60",
    BLACKBIRD_SHARE_HISTORY: "0.05",
    BLACKBIRD_SHARE_TOOL: "0.05",
    BLACKBIRD_SHARE_TASK: "0.08",
    BLACKBIRD_SHARE_OUTPUT_RESERVE: "0.15",
    BLACKBIRD_SHARE_COMPACTION_RESERVE: "0.05",
  });
  assert.equal(memoryHeavy.total, 8000);
  assert.equal(readd(memoryHeavy.parts), 8000);
  assert.ok(
    memoryHeavy.parts.memory > DEFAULT_BUDGET.parts.memory * (8000 / DEFAULT_TOTAL_TOKENS),
    `the memory-heavy share table gave ${memoryHeavy.parts.memory}, not more than the proportional default ${DEFAULT_BUDGET.parts.memory}`,
  );

  // A floor override is honoured too.
  const floored = budgetFromEnv({ BLACKBIRD_TOKEN_TOTAL: "4000", BLACKBIRD_FLOOR_MEMORY: "2000" });
  assert.ok(
    floored.parts.memory >= 2000,
    `BLACKBIRD_FLOOR_MEMORY=2000 produced ${floored.parts.memory}`,
  );
  assert.equal(readd(floored.parts), 4000, "raising a floor must not break the sum");
});

test("§3 budgetFromEnv MALFORMED CASE: an empty or whitespace value falls back to the default", () => {
  for (const junk of ["", "   ", "\t", "\n"]) {
    const allocation = budgetFromEnv({ BLACKBIRD_TOKEN_TOTAL: junk, BLACKBIRD_SHARE_MEMORY: junk });
    assert.equal(allocation.total, DEFAULT_TOTAL_TOKENS, `total ${JSON.stringify(junk)} was not ignored`);
    assert.equal(
      allocation.parts.memory,
      DEFAULT_BUDGET.parts.memory,
      `share ${JSON.stringify(junk)} was not ignored`,
    );
  }
});

test("§3 budgetFromEnv MALFORMED CASE: a non-numeric value falls back to the default", () => {
  for (const junk of ["abc", "12abc", "0x10", "--5", "1,000", "eight thousand", "NaN", "null", "undefined"]) {
    const allocation = budgetFromEnv({ BLACKBIRD_TOKEN_TOTAL: junk, BLACKBIRD_SHARE_MEMORY: junk });
    assert.equal(
      allocation.total,
      DEFAULT_TOTAL_TOKENS,
      `BLACKBIRD_TOKEN_TOTAL=${JSON.stringify(junk)} was not ignored`,
    );
    assert.equal(
      allocation.parts.memory,
      DEFAULT_BUDGET.parts.memory,
      `BLACKBIRD_SHARE_MEMORY=${JSON.stringify(junk)} was not ignored`,
    );
  }
});

test("§3 budgetFromEnv MALFORMED CASE: Infinity and NaN literals fall back to the default", () => {
  // These PARSE as numbers in JavaScript, so a naive `Number.isInteger` check would
  // accept "Infinity". They are junk and must be ignored.
  for (const junk of ["Infinity", "-Infinity", "NaN"]) {
    const allocation = budgetFromEnv({ BLACKBIRD_TOKEN_TOTAL: junk });
    assert.equal(
      allocation.total,
      DEFAULT_TOTAL_TOKENS,
      `BLACKBIRD_TOKEN_TOTAL=${junk} was not ignored; a non-finite value reached the allocator`,
    );
  }
  // A non-fumeric FLOOR would produce a negative or NaN part, so it matters too.
  const floored = budgetFromEnv({ BLACKBIRD_TOKEN_TOTAL: "4000", BLACKBIRD_FLOOR_MEMORY: "Infinity" });
  assert.ok(
    Number.isInteger(floored.parts.memory) && floored.parts.memory >= 0,
    `a non-finite floor reached the parts: ${floored.parts.memory}`,
  );
  assert.equal(readd(floored.parts), 4000);
});

test("§3 budgetFromEnv MALFORMED CASE: a NEGATIVE value falls back to the default, never to a negative part", () => {
  // §3 requires non-negative parts, so a negative share must be refused rather than
  // honoured and then clamped somewhere downstream.
  for (const junk of ["-1", "-0.5", "-1000000"]) {
    const allocation = budgetFromEnv({ BLACKBIRD_SHARE_MEMORY: junk, BLACKBIRD_TOKEN_TOTAL: "4000" });
    assert.equal(
      allocation.parts.memory,
      budgetFromEnv({ BLACKBIRD_TOKEN_TOTAL: "4000" }).parts.memory,
      `BLACKBIRD_SHARE_MEMORY=${junk} was not ignored`,
    );
    assert.ok(allocation.parts.memory >= 0, `a negative share produced a negative part: ${allocation.parts.memory}`);
  }

  // A negative TOTAL would otherwise produce negative allocations; it falls back to
  // the default total, which is the same rule core/policy.ts applies to junk.
  for (const junk of ["-1", "-16000"]) {
    const allocation = budgetFromEnv({ BLACKBIRD_TOKEN_TOTAL: junk });
    assert.equal(allocation.total, DEFAULT_TOTAL_TOKENS, `BLACKBIRD_TOKEN_TOTAL=${junk} was not ignored`);
    assert.equal(readd(allocation.parts), DEFAULT_TOTAL_TOKENS);
  }

  // A negative FLOOR is also refused; it would otherwise be a floor of nothing.
  const negativeFloor = budgetFromEnv({ BLACKBIRD_TOKEN_TOTAL: "4000", BLACKBIRD_FLOOR_MEMORY: "-500" });
  assert.equal(readd(negativeFloor.parts), 4000, "a negative floor broke the sum");
  for (const key of BUDGET_COMPONENTS) {
    assert.ok(negativeFloor.parts[key] >= 0, `${key} went negative because of a negative floor`);
  }
});

test("§3 budgetFromEnv MALFORMED CASE: an all-zero share table falls back entirely to DEFAULT_SHARES", () => {
  // `BLACKBIRD_SHARE_MEMORY=0` alone must not be able to produce a seven-zero
  // budget; the documented rule is that an all-zero TABLE falls back whole.
  const onlyMemoryZero = budgetFromEnv({ BLACKBIRD_SHARE_MEMORY: "0" });
  assert.notEqual(onlyMemoryZero.sum, 0, "zeroing one share emptied the whole budget");
  assert.equal(readd(onlyMemoryZero.parts), DEFAULT_TOTAL_TOKENS);

  // Every share zeroed at once DOES fall back to the defaults, by the documented rule.
  const allZero: Record<string, string> = {};
  for (const key of BUDGET_COMPONENTS) allZero[shareEnvName(key)] = "0";
  const recovered = budgetFromEnv(allZero);
  assert.deepEqual(recovered.parts, DEFAULT_BUDGET.parts, "an all-zero share table did not fall back to DEFAULT_SHARES");
  assert.equal(recovered.total, DEFAULT_TOTAL_TOKENS);
});

test("§3 budgetFromEnv MALFORMED CASE: a zero or fractional total is handled without breaking the invariant", () => {
  // Zero total: legitimately zero tokens, not a fallback to the default.
  const zero = budgetFromEnv({ BLACKBIRD_TOKEN_TOTAL: "0" });
  assert.equal(zero.total, 0, "a total of 0 is a valid request, not junk");
  assert.equal(readd(zero.parts), 0);
  assert.equal(zero.floorsRelaxed, true, "a zero total cannot honor any floor");

  // Fractional total: truncated, because tokens are integers, and still exact.
  const fractional = budgetFromEnv({ BLACKBIRD_TOKEN_TOTAL: "1000.7" });
  assert.equal(fractional.total, 1000, "a fractional total must be truncated to whole tokens");
  assert.equal(readd(fractional.parts), 1000);

  // Below the floor sum via env: the documented degradation, reached through the
  // env path rather than the direct call.
  const tiny = budgetFromEnv({ BLACKBIRD_TOKEN_TOTAL: "10" });
  assert.equal(tiny.total, 10);
  assert.equal(readd(tiny.parts), 10, "a tiny env total broke the sum");
  assert.equal(tiny.floorsRelaxed, true);
  assert.ok(assertWithinTotal(tiny));
});

// ---------------------------------------------------------------------------
// §3 §23 graceful degradation, purity, and configuration
// ---------------------------------------------------------------------------

test("§3 §23 graceful degradation: a junk total degrades to a zero budget instead of throwing", () => {
  const junkTotals: unknown[] = [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -1,
    -0.5,
    "16000",
    null,
    undefined,
    {},
    [],
    true,
    () => 0,
  ];

  for (const junk of junkTotals) {
    let allocation!: Allocation;
    assert.doesNotThrow(() => {
      allocation = allocate(junk as number);
    }, `allocate(${String(junk)}) threw; §23 requires the normal path to continue`);
    assert.equal(allocation.total, 0, `allocate(${String(junk)}) produced total ${allocation.total}`);
    assert.equal(readd(allocation.parts), 0, `allocate(${String(junk)}) leaked tokens into the parts`);
    for (const key of BUDGET_COMPONENTS) {
      assert.equal(allocation.parts[key], 0, `allocate(${String(junk)}) gave ${key} = ${allocation.parts[key]}`);
    }
  }

  // A junk share/floor table degrades the same way rather than producing NaN parts.
  for (const junk of [null, undefined, "shares", 42]) {
    const allocation = allocate(2000, junk as never, junk as never);
    assert.equal(readd(allocation.parts), 2000, `allocate(2000, ${String(junk)}) broke the sum`);
    for (const key of BUDGET_COMPONENTS) {
      assert.ok(Number.isInteger(allocation.parts[key]), `allocate(2000, ${String(junk)}) gave ${key} a non-integer`);
    }
  }
});

test("§3 the module is PURE: allocate is deterministic and never mutates its inputs", () => {
  // Determinism across repeats.
  for (const total of [0, 1, 1023, 1024, 16000, 99999]) {
    const first = allocate(total);
    for (let i = 0; i < 50; i++) {
      assert.deepEqual(allocate(total), first, `allocate(${total}) is not deterministic at attempt ${i}`);
    }
  }

  // The frozen defaults really are frozen, so a caller cannot retune the module's
  // behaviour by writing to them — weights/shares are configuration, not globals.
  assert.ok(Object.isFrozen(DEFAULT_SHARES), "DEFAULT_SHARES must be frozen");
  assert.ok(Object.isFrozen(DEFAULT_FLOORS), "DEFAULT_FLOORS must be frozen");
  for (const key of BUDGET_COMPONENTS) {
    assert.ok(
      Object.isFrozen(DEFAULT_SHARES[key]),
      `DEFAULT_SHARES.${key} is not frozen, so a caller could retune the module in place`,
    );
  }
  assert.throws(() => {
    (DEFAULT_SHARES as { memory: number }).memory = 0.99;
  }, TypeError, "writing to a frozen share must throw in strict mode");
  assert.notEqual(DEFAULT_SHARES.memory, 0.99, "a failed mutation must not have taken effect");

  // And the returned allocation is frozen, so a caller cannot "fix" a budget after
  // the fact and leave the invariant broken elsewhere.
  const allocation = allocate(16000);
  assert.ok(Object.isFrozen(allocation), "the allocation must be frozen");
  assert.ok(Object.isFrozen(allocation.parts), "the parts must be frozen");
  assert.throws(() => {
    (allocation.parts as { memory: number }).memory = 99999;
  }, TypeError, "writing to a frozen parts object must throw");
});

test("§3 allocate is stable against input ORDER: the same numbers give the same result", () => {
  // The apportionment tie-break is component ORDER, so passing the same shares in a
  // different object key order must not change anything. A Map/Set-based
  // implementation would get this wrong, which is why it is tested.
  const sharesA: Record<string, number> = {};
  const sharesB: Record<string, number> = {};
  const keys = [...BUDGET_COMPONENTS];
  for (const key of keys) {
    sharesA[key] = DEFAULT_SHARES[key];
  }
  for (const key of [...keys].reverse()) {
    sharesB[key] = DEFAULT_SHARES[key];
  }
  const a = allocate(7777, sharesA as never);
  const b = allocate(7777, sharesB as never);
  assert.deepEqual(a.parts, b.parts, "the allocation depends on object key order");
  assert.equal(readd(a.parts), 7777);
});

test("§3 sumOf agrees with the hand re-addition on a real allocation", () => {
  for (const total of [1, 512, 1024, 16000, 123457]) {
    const allocation = allocate(total);
    assert.equal(sumOf(allocation.parts), readd(allocation.parts), `sumOf disagrees with the hand sum at total ${total}`);
  }
  // And it contains junk rather than propagating it.
  const junk = sumOf({ memory: Number.NaN, tool: 5 } as unknown as TokenBudget);
  assert.equal(junk, 5, "sumOf propagated a NaN instead of containing it");
  assert.equal(sumOf(partsAllZero()), 0);
});

test("§3 the portable fixture root is genuinely used and genuinely writable", () => {
  // SPEC §1: new tests resolve their fixture root through the helper. The helper
  // hands out a scratch directory; prove it is writable rather than merely present.
  const base = portableBase();
  assert.ok(base.length > 0, "portableBase() returned an empty path");
  const probe = join(base, `bbdb-budget-probe-${process.pid}`);
  writeFileSync(probe, "written by cluster-03", "utf8");
  try {
    assert.equal(read(probe, "utf8"), "written by cluster-03", "the portable base is not writable");
  } finally {
    rmSync(probe, { force: true });
  }
});

test("SPEC §1: this test file hard-codes no drive-letter fixture path", () => {
  // SPEC §1: "A new test that hard-codes D: is a defect." Enforced against this
  // file's own source, with the self-check excluded so it cannot match itself.
  const source = readFileSync(join(HERE, "cluster-03-budget.test.ts"), "utf8");
  const selfStart = source.indexOf('test("SPEC §1: this test file hard-codes no drive-letter fixture path"');
  assert.ok(selfStart > 0, "this self-check test is missing from the source");
  const withoutSelf = source.slice(0, selfStart);

  assert.ok(
    !/[A-Za-z]:\\\\/.test(withoutSelf),
    "a Windows drive-letter path appears in this test outside the self-check; SPEC §1 calls that a defect",
  );
  assert.ok(!withoutSelf.includes("D:\\bbdb-temp"), "this test copies a fixed Windows temporary-root fixture pattern");
});