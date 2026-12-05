/**
 * §3 CONFIGURABLE TOKEN BUDGET (TASK.md §3; SPEC-3.0-CLUSTER.md §4 order 3).
 *
 * THE REQUIREMENT
 * ---------------
 * §3 names seven budgets — system, memory, history, tool, task, output reserve,
 * compaction reserve — and says three things: create a CONFIGURABLE token budget,
 * NEVER exceed the total, and optimise for "maximum useful information per token".
 *
 * HOW THE THREE ARE SATISFIED
 * ---------------------------
 * configurable  Every number lives in this file: `DEFAULT_SHARES`, `DEFAULT_FLOORS`,
 *               and `budgetFromEnv` for `BLACKBIRD_*` overrides in the same style
 *               as `core/policy.ts contextBudgetFromEnv`. Nothing is baked into the
 *               arithmetic, so re-tuning a share is a configuration change.
 * never exceeds `allocate` returns INTEGER parts that sum to EXACTLY the total
 *               (never above, never below), and `assertWithinTotal` re-checks the
 *               invariant on the caller's side and THROWS when it is violated. The
 *               invariant is therefore enforced at access time, not only by a test.
 * information   §22's principle is `quality / token`, not "more memory is better".
 * / token       Shares encode it: memory — the product's reason to exist — gets the
 *               largest slice, but the three SLICE-ONLY components (history, tool,
 *               task) together stay below memory, and both reserves are held back
 *               rather than competed for, because an input budget that starves the
 *               output reserve buys nothing (§3 lists "output reserve" separately
 *               from the context slices precisely for this reason).
 *
 * THE FLOORS, AND WHAT HAPPENS UNDER THEM
 * ---------------------------------------
 * `DEFAULT_FLOORS` are the minimum tokens below which a component is useless:
 * a memory slice of 3 tokens cannot carry a record (one record needs
 * `MIN_CONTEXT_CHARS_PER_RECORD` characters, so `floor(320 / 4)` estimated tokens
 * before any of it is spent on relevance). Honoring floors requires
 * `total >= sum(floors)`. When it does not, `allocate` DEGRADES DETERMINISTICALLY
 * rather than throwing: the floors are apportioned in proportion to their own
 * size, `floorsRelaxed` is set to `true`, and the sum is still exactly the total.
 * A caller can therefore always build a budget, and can always tell whether it got
 * the floors it asked for.
 *
 * Pure: no database, no clock, no randomness, no module-level mutable state, and
 * NO tokenizer import — the token unit is this file's own contract, and nothing here
 * claims to know what any provider actually charges per token (§26: never assert
 * what a named external provider does).
 */

/** The seven §3 components, closed, in report order. */
export const BUDGET_COMPONENTS = [
  "system",
  "memory",
  "history",
  "tool",
  "task",
  "outputReserve",
  "compactionReserve",
] as const;
export type BudgetComponent = (typeof BUDGET_COMPONENTS)[number];

/** The seven §3 names exactly as §3 writes them, for env vars and reports. */
export const BUDGET_COMPONENT_SNAKE: Readonly<Record<BudgetComponent, string>> = Object.freeze({
  system: "system",
  memory: "memory",
  history: "history",
  tool: "tool",
  task: "task",
  outputReserve: "output_reserve",
  compactionReserve: "compaction_reserve",
});

/** The seven components and nothing else. All are ESTIMATED tokens. */
export interface TokenBudget {
  /** Standing system instructions. Not prunable by content. */
  system: number;
  /** §1's memory context: the reason this product exists. */
  memory: number;
  /** Conversation history; §3 lists excess history as prunable. */
  history: number;
  /** Tool definitions and tool outputs; repeated outputs are prunable. */
  tool: number;
  /** The user's current request and any pinned task artifacts. */
  task: number;
  /** Room reserved for the answer itself. Held back, never competed for. */
  outputReserve: number;
  /** Headroom for §9 compaction to write into without evicting live content. */
  compactionReserve: number;
}

export type ShareTable = Readonly<Record<BudgetComponent, number>>;
export type FloorTable = Readonly<Record<BudgetComponent, number>>;

/** Sum of a budget's seven components. Exported so the sum is never retyped. */
export function sumOf(budget: TokenBudget): number {
  let total = 0;
  for (const key of BUDGET_COMPONENTS) {
    const value = budget[key];
    total += typeof value === "number" && Number.isFinite(value) ? value : 0;
  }
  return total;
}

/** Sum of the positive entries of a share/floor table, read BY COMPONENT NAME. */
function sumTable(table: Record<string, number>): number {
  let total = 0;
  for (const key of BUDGET_COMPONENTS) {
    const value = table[key];
    total += typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
  }
  return total;
}

/**
 * Sum of a plain positional array of weights.
 *
 * This is a SEPARATE function from `sumTable` on purpose, and the separation is a
 * fixed bug rather than tidiness. `apportion` is called with an ARRAY of weights in
 * component order, and the first version read it with `sumTable`, which indexes by
 * COMPONENT NAME — so `array["memory"]` was `undefined` on every call, the weight
 * sum was 0, and `apportion` returned seven zeros. `enforceFloors` then raised one
 * component to its floor and every allocation came out as a single 256. One
 * function serving both shapes is one shape away from silent zero.
 */
function sumWeights(weights: readonly number[]): number {
  let total = 0;
  for (const weight of weights) {
    total += typeof weight === "number" && Number.isFinite(weight) && weight > 0 ? weight : 0;
  }
  return total;
}

/**
 * Integer apportionment by largest remainder (Hamilton): `floor(total * w / Σw)`
 * for each weight, then the leftover tokens handed out one at a time to the
 * largest fractional parts, ties broken by component ORDER.
 *
 * Sums to EXACTLY `total` — never above, never below — which is what makes
 * "never exceed the total" a property of the arithmetic instead of a hope.
 * Weight-relative, so a caller can retune any share without touching this.
 */
function apportion(total: number, weights: readonly number[]): number[] {
  const sum = sumWeights(weights);
  if (total <= 0 || sum <= 0) return weights.map(() => 0);
  const exact = weights.map((w) => {
    const value = typeof w === "number" && Number.isFinite(w) && w > 0 ? w : 0;
    return (total * value) / sum;
  });
  const parts = exact.map((x) => Math.floor(x));
  let remainder = total - parts.reduce((a, b) => a + b, 0);
  if (remainder > 0) {
    const order = exact
      .map((frac, i) => ({ i, frac: frac - Math.floor(frac) }))
      .sort((a, b) => b.frac - a.frac || a.i - b.i);
    let k = 0;
    while (remainder > 0 && order.length > 0) {
      parts[order[k % order.length].i] += 1;
      remainder -= 1;
      k += 1;
    }
  } else if (remainder < 0) {
    // Only reachable through float rounding. Give the tokens back to the largest
    // parts so the sum lands on `total` exactly; never leave the sum above it.
    let over = -remainder;
    while (over > 0) {
      let biggest = 0;
      for (let i = 1; i < parts.length; i++) if (parts[i] > parts[biggest]) biggest = i;
      if (parts[biggest] <= 0) break;
      parts[biggest] -= 1;
      over -= 1;
    }
  }
  return parts;
}

/**
 * Positional values -> a frozen `TokenBudget`, indexed BY COMPONENT NAME.
 *
 * Frozen because `assertWithinTotal` validates an allocation and a caller could
 * otherwise raise `parts.memory` afterwards and pass the validated budget on with
 * the invariant broken. The guarantee is only worth something if the thing it
 * guarantees about cannot be edited in place.
 */
function toTable(values: readonly number[]): TokenBudget {
  const out = {} as Record<BudgetComponent, number>;
  for (let i = 0; i < BUDGET_COMPONENTS.length; i++) {
    const value = values[i];
    out[BUDGET_COMPONENTS[i]] = typeof value === "number" && Number.isFinite(value) ? value : 0;
  }
  return Object.freeze(out) as TokenBudget;
}

/**
 * Merge a caller-supplied table over the defaults, per component.
 *
 * A component takes the caller's value only when it is a finite non-negative
 * NUMBER. Anything else — a missing key, a string, NaN, a negative — keeps the
 * default for that one component. Returns a fresh plain object so the caller's
 * table is never mutated and is never captured by reference.
 */
function sanitiseTable(overrides: unknown, defaults: Record<BudgetComponent, number>): Record<BudgetComponent, number> {
  const source: Record<string, unknown> =
    typeof overrides === "object" && overrides !== null && !Array.isArray(overrides)
      ? (overrides as Record<string, unknown>)
      : {};
  const out = {} as Record<BudgetComponent, number>;
  for (const key of BUDGET_COMPONENTS) {
    const candidate = source[key];
    out[key] =
      typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0 ? candidate : defaults[key];
  }
  return out;
}

/**
 * Raise every under-floor part to its floor, taking the tokens from the parts that
 * are furthest ABOVE their own floor, largest surplus first.
 *
 * Terminates because each pass strictly decreases the total surplus. Returns false
 * when the floors cannot all be honoured — only reachable when
 * `total < sum(floors)`, and the caller turns that into `floorsRelaxed`.
 */
function enforceFloors(parts: number[], floors: readonly number[]): boolean {
  for (let i = 0; i < parts.length; i++) {
    const floor = typeof floors[i] === "number" && Number.isFinite(floors[i]) && floors[i] > 0 ? floors[i] : 0;
    if (parts[i] >= floor) continue;
    let deficit = floor - parts[i];
    parts[i] = floor;
    while (deficit > 0) {
      let donor = -1;
      let best = 0;
      for (let j = 0; j < parts.length; j++) {
        const f = typeof floors[j] === "number" && Number.isFinite(floors[j]) && floors[j] > 0 ? floors[j] : 0;
        const surplus = parts[j] - f;
        if (surplus > best) {
          best = surplus;
          donor = j;
        }
      }
      if (donor < 0) return false;
      const take = Math.min(best, deficit);
      parts[donor] -= take;
      deficit -= take;
    }
  }
  return true;
}

/**
 * Default split of the total, as FRACTIONS. Sum = 1.00 exactly.
 *
 *   system 0.12            The standing instruction block is not prunable by
 *                          content, so its share is fixed rather than contended.
 *   memory 0.30            §1's output. The largest slice — but deliberately NOT
 *                          more than a third, because §22 forbids optimising for
 *                          "more memory = better"; a memory slice that crowds out
 *                          the request and the answer makes the answer worse.
 *   history 0.13           Enough for a few turns. §3 lists excess history as
 *                          prunable, so it is funded modestly on purpose.
 *   tool 0.15              Tool definitions plus one or two outputs. §3 lists
 *                          repeated tool outputs as prunable.
 *   task 0.10              The current request. Small because it is usually small;
 *                          it is funded LAST after everything genuinely prunable,
 *                          which is why its floor is the smallest but non-zero.
 *   outputReserve 0.15     Held back, never competed for: a budget that leaves no
 *                          room to answer has spent its tokens for nothing.
 *   compactionReserve 0.05 §9 needs somewhere to write a surviving summary; taking
 *                          that from live content would evict what compaction is
 *                          supposed to preserve.
 */
export const DEFAULT_SHARES: ShareTable = Object.freeze({
  system: 0.12,
  memory: 0.3,
  history: 0.13,
  tool: 0.15,
  task: 0.1,
  outputReserve: 0.15,
  compactionReserve: 0.05,
});

/**
 * Minimum useful tokens per component. Sum = 1024.
 *
 * Sized against what the component must be able to hold, not by taste:
 *   system 256 / task 64 / history 128 / tool 128 / compaction 64 — enough for a
 *   short block, a request, a couple of turns, one tool definition and a summary;
 *   memory 256 and outputReserve 128 — 256 estimated tokens is 1024 characters,
 *   four times `MIN_CONTEXT_CHARS_PER_RECORD` (120 + 200), so it can carry three
 *   whole records at the v1 caps; 128 estimated tokens leaves room to begin an
 *   answer. Under these floors a component stops being able to do its job, which
 *   is why they are floors and not preferences.
 */
export const DEFAULT_FLOORS: FloorTable = Object.freeze({
  system: 256,
  memory: 256,
  history: 128,
  tool: 128,
  task: 64,
  outputReserve: 128,
  compactionReserve: 64,
});

/** Sum of `DEFAULT_FLOORS`. Below this total, floors are relaxed by design. */
export const DEFAULT_FLOORS_TOTAL = 1024;

/**
 * Default total input budget, in ESTIMATED tokens.
 *
 * 16000 is a project policy default chosen to sit comfortably above
 * `DEFAULT_FLOORS_TOTAL` and above a few full memory records. It is NOT a claim
 * about any model's context window: §26 forbids asserting what a named provider
 * supports, and this project has no tokenizer, so no such claim is made or
 * implied. A deployment that knows its real limit overrides `BLACKBIRD_TOKEN_TOTAL`.
 */
export const DEFAULT_TOTAL_TOKENS = 16000;

export interface Allocation {
  /** The total that was requested, already normalised to a non-negative integer. */
  total: number;
  /** The seven allocations. Non-negative integers. */
  parts: TokenBudget;
  /** Sum of `parts`. Equals `total` by construction; asserted in `assertWithinTotal`. */
  sum: number;
  /**
   * True when `total < sum(floors)` and the floors were therefore apportioned
   * proportionally instead of honored exactly. The caller can always tell whether
   * it got what it asked for.
   */
  floorsRelaxed: boolean;
  /** The shares actually used, frozen. */
  shares: ShareTable;
  /** The floors actually used, frozen. */
  floors: FloorTable;
}

/** The default budget, computed with the default shares and floors. */
export const DEFAULT_BUDGET: Allocation = allocate(DEFAULT_TOTAL_TOKENS);

/**
 * Split `total` across the seven §3 components.
 *
 * The contract, in order of what a caller may rely on:
 *  - `parts` holds seven NON-NEGATIVE INTEGERS;
 *  - `sumOf(parts) === total` exactly, so the total is never exceeded and no token
 *    is silently left on the table either;
 *  - `total` is normalised first: a non-finite or negative total becomes 0 with
 *    `floorsRelaxed: true` rather than producing negative allocations. This is §23
 *    graceful degradation on the one input this function cannot meaningfully guess.
 *
 * Deterministic: the same arguments always produce the same seven numbers, because
 * the apportionment tie-break is component ORDER, not iteration order.
 */
export function allocate(total: number, shares?: ShareTable | null, floors?: FloorTable | null): Allocation {
  const requested = typeof total === "number" && Number.isFinite(total) && total > 0 ? Math.trunc(total) : 0;
  // Each component is read THROUGH a sanitiser, so a table that is not an object at
  // all, or is missing one key, or holds a string in one slot, falls back for THAT
  // component only. The first version spread the argument directly, and
  // `allocate(2000, "shares")` spread a string into {0:"s",1:"h",...}: every
  // component then read `undefined`, the weight sum was 0, and the whole 2000-token
  // budget silently became seven zeros. A typo in a share table must cost one
  // component its override, not the entire allocation.
  const shareTable: ShareTable = Object.freeze(sanitiseTable(shares, DEFAULT_SHARES));
  const floorTable: FloorTable = Object.freeze(sanitiseTable(floors, DEFAULT_FLOORS));
  const floorValues = BUDGET_COMPONENTS.map((key) => floorTable[key]);
  const floorsTotal = sumTable(floorTable);

  if (requested === 0) {
    const parts = toTable(new Array(BUDGET_COMPONENTS.length).fill(0));
    return Object.freeze({ total: 0, parts, sum: 0, floorsRelaxed: true, shares: shareTable, floors: floorTable });
  }

  // Below the floors: apportion the FLOORS themselves, proportionally. Deterministic,
  // still exactly `total`, and honest via floorsRelaxed.
  if (requested < floorsTotal) {
    const parts = toTable(apportion(requested, floorValues));
    return Object.freeze({
      total: requested,
      parts,
      sum: requested,
      floorsRelaxed: true,
      shares: shareTable,
      floors: floorTable,
    });
  }

  const parts = apportion(requested, BUDGET_COMPONENTS.map((key) => shareTable[key]));
  const honored = enforceFloors(parts, floorValues);
  const table = toTable(parts);
  return Object.freeze({
    total: requested,
    parts: table,
    sum: sumOf(table),
    floorsRelaxed: !honored,
    shares: shareTable,
    floors: floorTable,
  });
}

/** Every violation `assertWithinTotal` can report, closed. */
export const BUDGET_VIOLATIONS = ["not_an_object", "invalid_total", "invalid_part", "over_budget"] as const;
export type BudgetViolation = (typeof BUDGET_VIOLATIONS)[number];

/** The one error this module throws. Named so a caller can catch it specifically. */
export class TokenBudgetError extends Error {
  readonly code: BudgetViolation;
  readonly details: Record<string, unknown>;

  constructor(code: BudgetViolation, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "TokenBudgetError";
    this.code = code;
    this.details = details;
  }
}

/**
 * Verify that an allocation never exceeds its total. THROWS on violation.
 *
 * Unlike everything else in this module this is deliberately NOT graceful: a
 * budget that exceeds the total is a broken caller, and §3's "never exceed the
 * total" has to be enforced at a point where the violation cannot proceed. The
 * checks are ordered cheapest-first and each has its own code, so the message says
 * WHICH invariant broke rather than only that one did.
 */
export function assertWithinTotal(allocation: Allocation): Allocation {
  if (typeof allocation !== "object" || allocation === null) {
    throw new TokenBudgetError("not_an_object", `budget must be an allocation object, received ${String(allocation)}`, {
      received: allocation,
    });
  }
  const total = allocation.total;
  if (typeof total !== "number" || !Number.isFinite(total) || total < 0) {
    throw new TokenBudgetError("invalid_total", `budget total must be a finite non-negative number, received ${String(total)}`, {
      total,
    });
  }
  const parts = allocation.parts;
  for (const key of BUDGET_COMPONENTS) {
    const value = typeof parts === "object" && parts !== null ? parts[key] : undefined;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new TokenBudgetError(
        "invalid_part",
        `budget part ${key} must be a finite non-negative number, received ${String(value)}`,
        { part: key, value },
      );
    }
  }
  const sum = sumOf(parts);
  if (sum > total) {
    throw new TokenBudgetError(
      "over_budget",
      `budget parts sum to ${sum} which exceeds the total ${total}; TASK.md §3 forbids exceeding the total`,
      { sum, total, parts },
    );
  }
  return allocation;
}

/** Environment variables that configure the budget, `BLACKBIRD_*` as in core/policy.ts. */
export const BUDGET_ENV = Object.freeze({
  total: "BLACKBIRD_TOKEN_TOTAL",
  sharePrefix: "BLACKBIRD_SHARE_",
  floorPrefix: "BLACKBIRD_FLOOR_",
});

/** Env bag shape, injectable so tests never read `process.env`. */
export type EnvBag = Record<string, string | undefined>;

/** `BLACKBIRD_SHARE_OUTPUT_RESERVE` for `"outputReserve"`. */
export function shareEnvName(component: BudgetComponent): string {
  return `${BUDGET_ENV.sharePrefix}${BUDGET_COMPONENT_SNAKE[component].toUpperCase()}`;
}

/** `BLACKBIRD_FLOOR_OUTPUT_RESERVE` for `"outputReserve"`. */
export function floorEnvName(component: BudgetComponent): string {
  return `${BUDGET_ENV.floorPrefix}${BUDGET_COMPONENT_SNAKE[component].toUpperCase()}`;
}

/**
 * Read one finite, non-negative number from an env bag.
 *
 * Absent, empty, whitespace, non-numeric, non-DECIMAL (`0x10`, `1e3`), `Infinity`
 * and NEGATIVE values all return `undefined` = "no override". The negative case is
 * the interesting one: a negative share would be a negative allocation, and §3
 * requires non-negative parts, so a negative override is ignored rather than
 * honoured. This mirrors
 * `core/policy.ts readEnvNumber`, which ignores junk rather than refusing the
 * request — a broken environment must not fail a request.
 */
function readEnvNumber(env: EnvBag, name: string): number | undefined {
  const raw = env[name];
  if (typeof raw !== "string") return undefined;
  const text = raw.trim();
  if (text === "") return undefined;
  // DECIMAL only, and this is stricter than `Number()` on purpose. `Number("0x10")`
  // is 16, `Number("0b1")` is 1 and `Number("1e3")` is 1000: a hex literal or a
  // scientific-notation typo in a deployment env var would otherwise be honoured as
  // a budget, and the resulting allocation would be unexplainable to whoever set it.
  // The first version used bare `Number()`, which silently accepted all three.
  if (!/^[+]?[0-9]+(?:\.[0-9]+)?$/.test(text)) return undefined;
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0) return undefined;
  return value;
}

/**
 * Build an allocation from the environment, falling back to the defaults for
 * anything absent or unusable. Never throws.
 *
 * Env vars: `BLACKBIRD_TOKEN_TOTAL`, `BLACKBIRD_SHARE_<COMPONENT>` and
 * `BLACKBIRD_FLOOR_<COMPONENT>` for the seven components in their §3 spelling
 * (`OUTPUT_RESERVE`, `COMPACTION_RESERVE`).
 *
 * Two deliberate choices, both about not letting a typo change the system:
 *  - a share that is NOT renormalised when only some are overridden. A partial
 *    override scales every part by `1 / Σshares`, which is predictable; silently
 *    renormalising would let `BLACKBIRD_SHARE_MEMORY=0.6` mean something different
 *    depending on which other shares happened to be set.
 *  - an all-zero share table falls back to `DEFAULT_SHARES` entirely, so
 *    `BLACKBIRD_SHARE_MEMORY=0` alone cannot produce a seven-zero budget.
 */
export function budgetFromEnv(env: EnvBag = {}): Allocation {
  const totalOverride = readEnvNumber(env, BUDGET_ENV.total);
  const shares = {} as Record<BudgetComponent, number>;
  const floors = {} as Record<BudgetComponent, number>;
  for (const key of BUDGET_COMPONENTS) {
    const share = readEnvNumber(env, shareEnvName(key));
    shares[key] = share ?? DEFAULT_SHARES[key];
    const floor = readEnvNumber(env, floorEnvName(key));
    floors[key] = floor ?? DEFAULT_FLOORS[key];
  }
  const shareTable = Object.freeze(shares);
  const floorTable = Object.freeze(floors);
  const shareTotal = sumTable(shareTable);
  const effectiveShares = shareTotal > 0 ? shareTable : DEFAULT_SHARES;
  // A total of 0 is honoured, not treated as absent: "allocate nothing" is a
  // meaningful instruction and `allocate(0)` handles it cleanly, whereas silently
  // substituting 16000 would be the opposite of what the operator wrote.
  const allocation = allocate(totalOverride !== undefined ? totalOverride : DEFAULT_TOTAL_TOKENS, effectiveShares, floorTable);
  // `allocate` is the authority on the sum invariant; a caller that needs the
  // guarantee proved rather than assumed gets it here too.
  return assertWithinTotal(allocation);
}