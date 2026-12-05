/**
 * Cluster 04 - provider capability matrix, router, and the two optional
 * speculation capability probes (TASK §15, §16, §17, §18; SPEC-3.0-CLUSTER.md
 * §4 orders 12, 13, 19, 20).
 *
 * WHAT IS UNDER TEST AND WHY IT IS PROVABLE OFFLINE
 * -----------------------------------------------
 * §26 requires runtime evidence, and §5 rule 7 forbids asserting what a named
 * external provider does. This repository has no HTTP client, no provider SDK and
 * no credential (SPEC §5 rule 2), so NOTHING here can or does observe a real
 * provider. The layer is therefore built to be provable two ways:
 *
 *   - the SHIPPED registry rows are all-`unknown`, and a guard asserts that none
 *     of them claims `supported` for anything;
 *   - all behavioural proof comes from FAKE adapters injected by this file, which
 *     declare their own capabilities. That is the only place `supported`
 *     legitimately appears.
 *
 * THE FAKES ARE SCRAMBLED ON PURPOSE
 * ----------------------------------
 * The four injected providers have deliberately anti-correlated signals, so an
 * assertion like "reasoning picks the strongest" is not accidentally true for a
 * router that always returns the first row, the cheapest row, or the row with the
 * best coding score. The scramble is the control that makes each branch test
 * mean something; the per-test comments name what each fake is for.
 *
 * FIXTURES (SPEC §1)
 * ------------------
 * These modules are pure and allocate nothing on disk, but this file still
 * imports `./support/portable.ts` and asserts against its own source text, which
 * is the proof that this file carries no hard-coded drive-letter fixture path -
 * SPEC §1 calls that a defect in a new test. The assertion cannot rot because it
 * reads this file.
 *
 * NEGATIVE CONTROLS (named, and each one able to FAIL)
 * ----------------------------------------------------
 *   NC-1 the §26 guard is exercised against a DELIBERATELY CORRUPTED row, so an
 *        empty result over the shipped registry means "no violation" and not
 *        "the guard cannot see a violation".
 *   NC-2 the comparator's tie-break is order-independent: the same tied pair is
 *        routed from two different input orders and must pick the same provider.
 *        An order-dependent sort fails this.
 *   NC-3 the capability-set test feeds all three states through the same surfaces
 *        and asserts each one comes back EXACTLY as injected, including
 *        `unknown`. A coercion that widened `unknown` into `unsupported` fails
 *        here rather than passing quietly.
 *   NC-4 the router is run with a preference list the test then reads back, and
 *        the assertion is that the chosen provider DIFFERS between the default
 *        policy and the overridden one. If the override were ignored the
 *        assertion fails; it cannot pass by accident because the two policies
 *        provably pick different rows.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { portableBase } from "./support/portable.ts";
import {
  CAPABILITY_KEYS,
  CAPABILITY_STATES,
  capabilityReport,
  capabilityStateOf,
  capabilityStates,
  coerceCapabilityDeclaration,
  deepFreeze,
  isCapabilityState,
  normalizeProvider,
  readField,
  toCapabilityState,
  unsupportedOrUnknown,
  unknownSignals,
  unverified,
} from "../src/cluster/provider/adapter.ts";
import type { CapabilityState, ProviderAdapter } from "../src/cluster/provider/adapter.ts";
import {
  capabilityOf,
  capabilityOfKey,
  isRegistered,
  PROVIDER_REGISTRY,
  REAL_PROVIDER_IDS,
  registryIds,
  unknownCapability,
  unverifiedSupportedClaims,
  withCapability,
} from "../src/cluster/provider/registry.ts";
import {
  ROUTING_OVERRIDE_ENV,
  ROUTING_WEIGHTS,
  route,
  routingConfigOf,
  routingOverrideFromEnv,
  TASK_CLASSES,
  TASK_STRATEGY,
} from "../src/cluster/provider/router.ts";
import type { RouteTarget } from "../src/cluster/provider/router.ts";
import * as speculativeModule from "../src/cluster/provider/speculative.ts";
import { speculativeAdapterFor, speculativeState, speculativeStateFor } from "../src/cluster/provider/speculative.ts";
import * as ngramModule from "../src/cluster/provider/ngram.ts";
import { ngramAdapterFor, ngramState, ngramStateFor } from "../src/cluster/provider/ngram.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

/** Build an adapter-shaped input with explicit signals; nothing is inferred. */
function fake(input: {
  id: string;
  cost?: number | null;
  speed?: number | null;
  strength?: number | null;
  coding?: number | null;
  models?: readonly string[];
  states?: Partial<Record<string, unknown>>;
  kind?: "static-registry" | "injected";
}): Record<string, unknown> {
  const signal = (value: number | null | undefined): number | null => (value === undefined ? null : value);
  return {
    id: input.id,
    name: input.id,
    models: input.models ?? [],
    context_limit: 128000,
    cache_ttl: null,
    tool_calling: "unknown",
    structured_output: "unknown",
    prompt_cache: "unknown",
    prewarm: "unknown",
    speculative: "unknown",
    ngram_speculative: "unknown",
    streaming: "unknown",
    parallel_requests: "unknown",
    ...(input.states ?? {}),
    signals: {
      cost: signal(input.cost),
      speed: signal(input.speed),
      strength: signal(input.strength),
      coding: signal(input.coding),
      source: "declared-by-operator",
    },
    verification: { source: "declared-by-operator", note: "fake injected by cluster-04", confirmed: [] },
    adapter_kind: input.kind ?? "injected",
  };
}

/**
 * THE FOUR FAKES. Signals are anti-correlated on purpose:
 *
 *   fake-cheap    cost 0.05 (cheapest) but slowest and weakest at coding
 *   fake-fast     speed 0.95 but expensive and mediocre
 *   fake-strong   strength 0.95 but mediocre coding and mid-priced
 *   fake-coder    coding 0.99 but the weakest reasoning signal
 *
 * So `simple` must not pick the coder, `coding` must not pick the strong one, and
 * `reasoning` must not pick the cheap one. Every branch assertion below is a real
 * discriminator.
 */
const FAKE_CHEAP = fake({ id: "fake-cheap", cost: 0.05, speed: 0.2, strength: 0.3, coding: 0.1, models: ["tiny"] });
const FAKE_FAST = fake({ id: "fake-fast", cost: 0.8, speed: 0.95, strength: 0.5, coding: 0.3, models: ["swift"] });
const FAKE_STRONG = fake({ id: "fake-strong", cost: 0.4, speed: 0.5, strength: 0.95, coding: 0.6, models: ["deep"] });
const FAKE_CODER = fake({ id: "fake-coder", cost: 0.7, speed: 0.6, strength: 0.25, coding: 0.99, models: ["refactor"] });
const ALL_FAKES: readonly unknown[] = [FAKE_CHEAP, FAKE_FAST, FAKE_STRONG, FAKE_CODER];

function idsOf(targets: readonly RouteTarget[]): readonly string[] {
  return targets.map((t) => t.provider_id);
}

// ---------------------------------------------------------------------------
// 1. Every CapabilityState value round-trips, and a set containing all three is
//    handled everywhere without a fallthrough gap.
// ---------------------------------------------------------------------------

test("§17: every CapabilityState value round-trips through the vocabulary", () => {
  assert.deepEqual([...CAPABILITY_STATES], ["supported", "unsupported", "unknown"]);
  for (const state of CAPABILITY_STATES) {
    assert.equal(toCapabilityState(state), state, `literal ${state} survives coercion`);
    assert.equal(isCapabilityState(state), true, `${state} is recognised`);
  }
  // Values that LOOK like a capability but are not one. A permissive coercion
  // would turn a downstream misconfiguration into a claim about a provider.
  for (const bogus of [true, false, 1, 0, "yes", "no", "SUPPORTED", "support", "", null, undefined, {}, []]) {
    assert.equal(isCapabilityState(bogus), false, `${JSON.stringify(bogus)} is not a CapabilityState`);
    assert.equal(toCapabilityState(bogus), "unknown", `${JSON.stringify(bogus)} coerces to unknown`);
  }
});

test("§17: a capability set containing all three states survives every read surface", () => {
  // Cycle the three states across the eight §17 keys, so the row under test
  // provably contains supported, unsupported AND unknown at once.
  const states: Record<string, CapabilityState> = {};
  CAPABILITY_KEYS.forEach((key, index) => {
    states[key] = CAPABILITY_STATES[index % CAPABILITY_STATES.length];
  });
  const row = normalizeProvider({ ...fake({ id: "fake-mixed" }), ...states });
  assert.ok(row.adapter !== null);
  const adapter = row.adapter;

  // Surface 1: the record itself.
  const read = capabilityStates(adapter);
  for (const key of CAPABILITY_KEYS) {
    assert.equal(read[key], states[key], `${key} survives capabilityStates`);
  }
  // Surface 2: the per-key reader, which normalizes through the same path.
  for (const key of CAPABILITY_KEYS) {
    assert.equal(capabilityStateOf(adapter, key).state, states[key], `${key} survives capabilityStateOf`);
  }
  // Surface 3: the "not guaranteed" list. It collapses the two non-supported
  // states into one list, which is legal for THIS surface only.
  const notGuaranteed = unsupportedOrUnknown(adapter);
  const expectedNotGuaranteed = CAPABILITY_KEYS.filter((key) => states[key] !== "supported");
  assert.deepEqual([...notGuaranteed], expectedNotGuaranteed);
  // Surface 4: the §15 probe reads the same field.
  const spec = speculativeState(speculativeAdapterFor(adapter));
  assert.equal(spec.state, states.speculative, "the §15 probe reads the injected state verbatim");
  // Surface 5: the §16 probe.
  const ng = ngramState(ngramAdapterFor(adapter));
  assert.equal(ng.state, states.ngram_speculative, "the §16 probe reads the injected state verbatim");
});

test("§17: a row mixing all three states keeps verification.confirmed consistent", () => {
  // NC-3 lives here as well: confirmation must never outlive the claim. The row
  // below confirms `streaming` and `tool_calling`; whichever is not `supported`
  // is dropped by the normalizer, and the count proves which.
  const row = normalizeProvider({
    ...fake({ id: "fake-confirm" }),
    tool_calling: "supported",
    streaming: "unsupported",
    verification: {
      source: "declared-by-operator",
      note: "fake",
      confirmed: ["tool_calling", "streaming"],
    },
  });
  assert.ok(row.adapter !== null);
  assert.deepEqual([...row.adapter.verification.confirmed], ["tool_calling"]);
  assert.ok(
    row.adapter.degraded_fields.includes("verification.confirmed"),
    "the dropped confirmation is reported, not absorbed silently",
  );
  const violations = unverifiedSupportedClaims([row.adapter]);
  assert.equal(violations.length, 0, "a declared-by-operator row that confirms only supported keys has no violation");
});

// ---------------------------------------------------------------------------
// 2. capabilityOf is a TOTAL function.
// ---------------------------------------------------------------------------

test("§17: capabilityOf is total - a known id returns the registry row", () => {
  for (const id of registryIds()) {
    const lookup = capabilityOf(id);
    assert.equal(lookup.found, true, `${id} is found`);
    assert.equal(lookup.id, id);
    assert.equal(lookup.capability.id, id);
    assert.ok(lookup.reason.length > 0, "a found lookup still states why");
    assert.equal(isRegistered(id), true);
  }
});

test("§17: capabilityOf returns a stated, all-unknown row for an unknown id", () => {
  const lookup = capabilityOf("no-such-provider");
  assert.equal(lookup.found, false, "an unknown id is reported as absent, not guessed at");
  assert.equal(lookup.id, "no-such-provider");
  assert.ok(/not in the registry/.test(lookup.reason), `reason names the absence: ${lookup.reason}`);
  for (const key of CAPABILITY_KEYS) {
    assert.equal(lookup.capability[key], "unknown", `${key} is unknown, NOT unsupported`);
  }
  assert.equal(lookup.capability.context_limit, null);
  assert.equal(lookup.capability.cache_ttl, null);
  assert.deepEqual([...lookup.capability.models], []);
  assert.equal(isRegistered("no-such-provider"), false);
});

test("§17: capabilityOf returns a defined result for empty, blank, null and undefined", () => {
  const inputs: readonly unknown[] = ["", "   ", "\t\n", null, undefined];
  for (const input of inputs) {
    const lookup = capabilityOf(input);
    assert.notEqual(lookup, undefined, `${JSON.stringify(input)} yields a defined lookup`);
    assert.equal(lookup.found, false);
    assert.equal(lookup.id, "");
    assert.ok(lookup.reason.length > 0, `a reason is stated for ${JSON.stringify(input)}`);
    for (const key of CAPABILITY_KEYS) {
      assert.equal(lookup.capability[key], "unknown", `${key} unknown for ${JSON.stringify(input)}`);
    }
    // Not one of these may throw.
    assert.doesNotThrow(() => capabilityOf(input));
  }
  // A non-string, non-nullish input is also total.
  const numeric = capabilityOf(42);
  assert.equal(numeric.found, false);
  assert.ok(/not a string/.test(numeric.reason), `reason names the type: ${numeric.reason}`);
});

test("§17: capabilityOf never throws on hostile input (a Proxy and a throwing getter)", () => {
  // §23: a failing dependency must not take the normal path down. A provider row
  // can arrive from JSON config or a Proxy, and a getter can throw on any of them.
  const hostile = new Proxy(
    {},
    {
      get(_target, key: string) {
        if (key === "id") return "hostile";
        throw new Error(`boom reading ${key}`);
      },
    },
  );
  let lookup;
  assert.doesNotThrow(() => {
    lookup = capabilityOf(hostile);
  });
  assert.notEqual(lookup, undefined);
  assert.equal(lookup.found, false, "a row whose fields all throw cannot be trusted as a registry hit");
  assert.equal(readField(hostile, "anything"), undefined, "readField swallows the throw");

  const throwingGetter = {
    id: "throwing",
    get models(): readonly string[] {
      throw new Error("models exploded");
    },
  };
  const normalized = normalizeProvider(throwingGetter);
  assert.ok(normalized.adapter !== null, "a throwing models getter still yields a usable row");
  assert.ok(normalized.adapter.degraded_fields.includes("models"), "and the failure is reported");
  assert.deepEqual([...normalized.adapter.models], [], "with an empty model list, never a fabricated one");
});

test("§17: capabilityOfKey keeps a registry miss at unknown rather than collapsing it to unsupported", () => {
  const miss = capabilityOfKey("no-such-provider", "speculative");
  assert.equal(miss.state, "unknown");
  assert.equal(miss.found, false);
  const explicitUnsupported = capabilityOfKey("fake", "speculative");
  assert.equal(explicitUnsupported.state, "unknown");
  // The point: the two are equal here only because `fake` is also absent. With a
  // real registry row the states are still distinct, and neither is rewritten.
  const real = capabilityOfKey(REAL_PROVIDER_IDS[0], "speculative");
  assert.equal(real.state, "unknown");
  assert.equal(real.found, true);
  assert.notEqual(real.state, "unsupported", "a shipped row is unknown, never unsupported");
});

test("§17: the shipped registry reports nothing it cannot support", () => {
  assert.ok(PROVIDER_REGISTRY.length > 0, "the registry ships rows");
  for (const row of PROVIDER_REGISTRY) {
    assert.equal(row.verification.source, "unverified-by-me", `${row.id} is marked unverified-by-me`);
    assert.deepEqual([...row.verification.confirmed], [], `${row.id} confirms nothing`);
    assert.ok(row.verification.note.length > 0, `${row.id} states why it is unknown`);
    for (const key of CAPABILITY_KEYS) {
      assert.equal(row[key], "unknown", `${row.id}.${key} is unknown`);
    }
    for (const signal of ["cost", "speed", "strength", "coding"] as const) {
      assert.equal(row.signals[signal], null, `${row.id}.signals.${signal} is unmeasured`);
    }
    assert.equal(row.signals.source, "unknown");
    assert.deepEqual([...row.models], [], `${row.id} declares no model`);
    assert.equal(row.context_limit, null);
    assert.equal(row.cache_ttl, null);
  }
});

test("§17: registry rows are deep-frozen (measured, not assumed)", () => {
  for (const row of PROVIDER_REGISTRY) {
    assert.equal(Object.isFrozen(row), true, `${row.id} is frozen`);
    assert.equal(Object.isFrozen(row.signals), true, `${row.id}.signals is frozen`);
    assert.equal(Object.isFrozen(row.verification), true, `${row.id}.verification is frozen`);
    assert.equal(Object.isFrozen(row.models), true, `${row.id}.models is frozen`);
    assert.equal(Object.isFrozen(row.degraded_fields), true, `${row.id}.degraded_fields is frozen`);
    // Measured mutation behaviour rather than an assumption about strict mode.
    let threw = false;
    try {
      (row as unknown as Record<string, unknown>).tool_calling = "supported";
    } catch {
      threw = true;
    }
    assert.equal(row.tool_calling, "unknown", `${row.id}.tool_calling is still unknown after the write attempt`);
    void threw;
  }
  assert.equal(Object.isFrozen(PROVIDER_REGISTRY), true, "the registry array itself is frozen");
  assert.equal(Object.isFrozen(ROUTING_WEIGHTS), true, "the routing policy is frozen");
  for (const task of TASK_CLASSES) {
    assert.equal(Object.isFrozen(ROUTING_WEIGHTS[task]), true, `ROUTING_WEIGHTS.${task} is frozen`);
  }
  assert.equal(Object.isFrozen(unknownSignals("x")), true, "unknownSignals returns a frozen block");
  assert.equal(Object.isFrozen(unverified("x")), true, "unverified returns a frozen block");
  assert.equal(Object.isFrozen(unknownCapability("x", "y")), true, "unknownCapability returns a frozen row");
});

// ---------------------------------------------------------------------------
// 3. THE §26 GUARD. No real-provider entry may claim `supported` for anything
//    that was not explicitly verified, plus NC-1 proving the guard can fail.
// ---------------------------------------------------------------------------

test("§26 guard: no shipped real-provider entry claims supported for an unverified capability", () => {
  const violations = unverifiedSupportedClaims();
  assert.deepEqual(
    violations.map((v) => `${v.id}:${v.kind}`),
    [],
    "the shipped registry over-claims nowhere (TASK §26: supported -> tested)",
  );

  // The same rule, asserted independently of the guard helper, so the test does
  // not pass merely because the helper is broken in the same direction as the
  // data it reads.
  let claimed = 0;
  for (const row of PROVIDER_REGISTRY) {
    for (const key of CAPABILITY_KEYS) {
      if (row[key] === "supported") {
        claimed += 1;
        assert.notEqual(
          row.verification.source,
          "unverified-by-me",
          `${row.id} claims ${key} = supported while marked unverified-by-me`,
        );
      }
    }
  }
  assert.equal(claimed, 0, `the shipped registry claims ${claimed} supported capabilities`);
  assert.equal(REAL_PROVIDER_IDS.length, PROVIDER_REGISTRY.length, "every declared id is present");
});

test("§26 guard NC-1: the guard DETECTS a row that claims supported without verification", () => {
  // Built to fail if the guard were vacuous. If `unverifiedSupportedClaims` ever
  // returned [] for this input, the "shipped registry is clean" test above would
  // be measuring nothing.
  const lyingRow = unknownCapability("liar", "constructed for NC-1");
  const corrupted = { ...lyingRow, tool_calling: "supported" } as typeof lyingRow;
  const violations = unverifiedSupportedClaims([corrupted]);
  assert.equal(violations.length, 1, "exactly the one unsupported claim is reported");
  assert.equal(violations[0].kind, "supported-without-verification");
  assert.equal(violations[0].id, "liar");
  assert.ok(/tool_calling/.test(violations[0].detail), "the offending field is named");

  // The converse rule fails independently: a row that vouches for a capability it
  // denies must also be caught.
  const selfContradicting = {
    ...lyingRow,
    verification: { source: "declared-by-operator", note: "NC-1", confirmed: ["streaming"] },
  } as typeof lyingRow;
  const converse = unverifiedSupportedClaims([selfContradicting]);
  assert.equal(converse.length, 1, "confirming a capability whose state is unknown is a violation");
  assert.equal(converse[0].kind, "confirmed-without-supported");

  // And a third, independent failure mode: a state outside the three literals.
  const badState = { ...lyingRow, streaming: "yes" } as unknown as typeof lyingRow;
  const third = unverifiedSupportedClaims([badState]);
  assert.equal(third.length, 1);
  assert.equal(third[0].kind, "bad-state");
});

test("§26: withCapability overlays without mutating the registry", () => {
  const before = PROVIDER_REGISTRY.map((r) => `${r.id}:${r.tool_calling}`).join(",");
  const baseId = REAL_PROVIDER_IDS[0];
  const overlaid = withCapability(baseId, {
    tool_calling: "supported",
    verification: { source: "declared-by-operator", note: "operator probe", confirmed: ["tool_calling"] },
  });
  assert.equal(overlaid.tool_calling, "supported", "the overlay carries the operator's observation");
  assert.deepEqual([...overlaid.verification.confirmed], ["tool_calling"]);
  // The guard's rule 1 must now be satisfied by the SOURCE change, not ignored.
  assert.deepEqual(unverifiedSupportedClaims([overlaid]).map((v) => v.kind), []);
  const after = PROVIDER_REGISTRY.map((r) => `${r.id}:${r.tool_calling}`).join(",");
  assert.equal(after, before, "the frozen registry is unchanged by the overlay");
  assert.equal(capabilityOf(baseId).capability.tool_calling, "unknown", "the lookup still reads the registry row");
});

// ---------------------------------------------------------------------------
// 4. Router: one test per §18 branch, against the scrambled fakes.
// ---------------------------------------------------------------------------

test("§18 simple: routes to the cheapest suitable provider, not the first or the fastest", () => {
  const decision = route({ task: "simple", candidates: ALL_FAKES });
  assert.equal(decision.task, "simple");
  assert.equal(decision.strategy, TASK_STRATEGY.simple);
  assert.deepEqual([...idsOf(decision.targets)], ["fake-cheap"], "cost 0.05 is the lowest in the set");
  // The discriminators: the fastest and the best coder must NOT be chosen.
  assert.notEqual(decision.targets[0].provider_id, "fake-fast");
  assert.notEqual(decision.targets[0].provider_id, "fake-coder");
  assert.equal(decision.degraded, false, "every signal this branch reads was measured");
  assert.equal(decision.independence, "not-required");
  assert.deepEqual(decision.notes, [], "a clean decision carries no fallback notes");
  assert.deepEqual([...ROUTING_WEIGHTS.simple], [["cost", "lower-is-better"], ["speed", "higher-is-better"]]);
});

test("§18 coding: routes to the best coding provider, not the strongest", () => {
  const decision = route({ task: "coding", candidates: ALL_FAKES });
  assert.equal(decision.strategy, TASK_STRATEGY.coding);
  assert.deepEqual([...idsOf(decision.targets)], ["fake-coder"], "coding 0.99 is the highest in the set");
  assert.notEqual(decision.targets[0].provider_id, "fake-strong", "strength 0.95 must not win this branch");
  assert.notEqual(decision.targets[0].provider_id, "fake-cheap", "cost 0.05 must not win this branch");
  assert.equal(decision.targets[0].capability.signals.coding, 0.99, "and the chosen row really carries that signal");
});

test("§18 reasoning: routes to the strongest provider, not the cheapest", () => {
  const decision = route({ task: "reasoning", candidates: ALL_FAKES });
  assert.equal(decision.strategy, TASK_STRATEGY.reasoning);
  assert.deepEqual([...idsOf(decision.targets)], ["fake-strong"], "strength 0.95 is the highest in the set");
  assert.notEqual(decision.targets[0].provider_id, "fake-cheap", "the cheapest provider must not win this branch");
  assert.notEqual(decision.targets[0].provider_id, "fake-coder", "the best coder has the WEAKEST reasoning signal");
});

test("§18 high-confidence: a single call and nothing else", () => {
  const decision = route({ task: "high-confidence", candidates: ALL_FAKES });
  assert.equal(decision.strategy, "single", "high-confidence is explicitly single-call");
  assert.equal(decision.targets.length, 1, "exactly one call");
  assert.equal(decision.verifier, null, "no verifier is spent on a high-confidence task");
  assert.deepEqual([...idsOf(decision.targets)], ["fake-strong"], "strength leads this policy too");
  assert.equal(decision.independence, "not-required");
});

test("§18 high-risk: multi-model plus a verifier that is outside the producer panel", () => {
  const decision = route({ task: "high-risk", candidates: ALL_FAKES });
  assert.equal(decision.strategy, "multi-model", "high-risk is the only fan-out branch");
  assert.equal(decision.targets.length, 2, "the default panel size is 2 producers");
  assert.deepEqual([...idsOf(decision.targets)], ["fake-strong", "fake-fast"], "ranked by strength then speed");
  assert.notEqual(decision.verifier, null, "a verifier is chosen");
  const panel = new Set(idsOf(decision.targets));
  assert.equal(panel.has(decision.verifier!.provider_id), false, "the verifier is not one of the producers");
  assert.deepEqual([...idsOf(decision.targets), decision.verifier!.provider_id].length, 3, "three distinct rows");
  assert.equal(decision.independence, "independent");
  assert.equal(decision.degraded, false, "nothing fell back");
});

test("§18 high-risk: panel size is configuration, and a one-candidate set degrades with a reason", () => {
  const wide = route({ task: "high-risk", candidates: ALL_FAKES }, { highRiskPanelSize: 3 });
  assert.equal(wide.targets.length, 3, "panel size 3 is honoured");
  assert.deepEqual(
    [...idsOf(wide.targets)],
    ["fake-strong", "fake-fast", "fake-cheap"],
    "ranked by strength then speed: 0.95, 0.5, 0.3 - the coder's 0.25 comes fourth",
  );
  assert.equal(wide.verifier?.provider_id, "fake-coder", "and the coder is left to verify");

  const single = route({ task: "high-risk", candidates: [FAKE_STRONG] });
  assert.equal(single.degraded, true, "an unsatisfiable fan-out is degraded");
  assert.equal(single.independence, "unavailable", "and independence is declared unavailable, never assumed");
  assert.ok(
    single.notes.some((n) => /only 1 candidate/.test(n)),
    `the panel shortfall is explained: ${single.notes.join(" | ")}`,
  );
  assert.ok(
    /no candidate outside its own panel/.test(single.reason),
    `the missing verifier is explained: ${single.reason}`,
  );
  assert.equal(single.verifier, null, "and no panel member is relabelled as a verifier");
});

// ---------------------------------------------------------------------------
// 5. Router independence, including the honest single-provider degradation.
// ---------------------------------------------------------------------------

test("§18 verification: routes away from the producer when an independent provider exists", () => {
  // The producer is deliberately the STRONGEST row, so routing back to it would
  // be the lazy answer and the test would still see a plausible id.
  const decision = route({ task: "verification", producedBy: "fake-strong", candidates: ALL_FAKES });
  assert.equal(decision.strategy, TASK_STRATEGY.verification);
  assert.equal(decision.targets.length, 1, "verification is a single call");
  assert.deepEqual([...idsOf(decision.targets)], ["fake-fast"], "the best INDEPENDENT row wins");
  assert.notEqual(decision.targets[0].provider_id, "fake-strong", "the producer never verifies itself");
  assert.equal(decision.independence, "independent");
  assert.equal(decision.degraded, false);
  assert.equal(decision.verifier?.provider_id, "fake-fast", "the verifier field carries the same independent row");
  assert.ok(
    decision.notes.some((n) => /routed away from producer fake-strong/.test(n)),
    `the independence is explained: ${decision.notes.join(" | ")}`,
  );
});

test("§18 verification: with only the producer available it DEGRADES and does not claim independence", () => {
  const decision = route({ task: "verification", producedBy: "fake-strong", candidates: [FAKE_STRONG] });
  assert.equal(decision.independence, "unavailable", "independence is declared unavailable, never faked");
  assert.notEqual(decision.independence, "independent");
  assert.equal(decision.degraded, true, "the decision is marked degraded");
  assert.equal(decision.targets.length, 1, "a usable target is still returned (§23)");
  assert.equal(decision.targets[0].provider_id, "fake-strong");
  assert.notEqual(decision.verifier, null, "the verifier field is populated with the fallback");
  assert.ok(
    /no independent provider available/.test(decision.reason),
    `the reason states the shortfall: ${decision.reason}`,
  );
  assert.ok(
    decision.notes.some((n) => /independence required but unavailable/.test(n)),
    "and a note explains it in detail",
  );
});

test("§18 verification: without a recorded producer independence cannot be demonstrated", () => {
  const decision = route({ task: "verification", candidates: ALL_FAKES });
  // With nobody recorded as the producer, "different from the producer" is not
  // checkable - and the router says so instead of implying it checked something.
  assert.ok(
    /independence is NOT demonstrated/.test(decision.reason),
    `the reason admits the check was impossible: ${decision.reason}`,
  );
  assert.equal(decision.independence, "unavailable", "an undemonstrated claim is never 'independent'");
  assert.equal(decision.degraded, true, "an undemonstrated claim is a degraded one");
});

test("§18 verification: independence can be switched off by configuration", () => {
  const decision = route({ task: "verification", producedBy: "fake-strong", candidates: ALL_FAKES }, {
    requireIndependentVerifier: false,
  });
  assert.equal(decision.independence, "not-required", "the requirement is configuration, not a constant");
  assert.deepEqual([...idsOf(decision.targets)], ["fake-strong"], "so the strongest row is reused");
});

// ---------------------------------------------------------------------------
// 6. Router configurability: changing the configuration changes the choice.
//    (NC-4: the two policies provably pick different rows, so this cannot pass
//    by accident if the override is ignored.)
// ---------------------------------------------------------------------------

test("§18 configurability: the preference order is configuration, not baked-in logic", () => {
  // Default: `coding` leads with the coding signal, so the coder wins.
  const byDefault = route({ task: "coding", candidates: ALL_FAKES });
  assert.deepEqual([...idsOf(byDefault.targets)], ["fake-coder"]);

  // Overridden: put strength first and cost second. Now the STRONG row wins, and
  // the cheapest row is the first tie-break - which it cannot reach, because
  // strength already separates the two candidates.
  const overridden = route({ task: "coding", candidates: ALL_FAKES }, {
    weights: { coding: [["strength", "higher-is-better"], ["cost", "lower-is-better"]] },
  });
  assert.deepEqual([...idsOf(overridden.targets)], ["fake-strong"], "the override moved the choice");
  assert.notEqual(
    overridden.targets[0].provider_id,
    byDefault.targets[0].provider_id,
    "NC-4: the two policies provably pick DIFFERENT providers, so an ignored override fails here",
  );

  // A second, independent change: reverse `simple` from cheapest to fastest.
  const simpleByDefault = route({ task: "simple", candidates: ALL_FAKES });
  assert.deepEqual([...idsOf(simpleByDefault.targets)], ["fake-cheap"]);
  const simpleBySpeed = route({ task: "simple", candidates: ALL_FAKES }, {
    weights: { simple: [["speed", "higher-is-better"]] },
  });
  assert.deepEqual([...idsOf(simpleBySpeed.targets)], ["fake-fast"], "speed-first picks the fastest row");

  // The snapshot is frozen and per-call: mutating the frozen policy cannot leak.
  const snapshot = routingConfigOf(null);
  assert.equal(Object.isFrozen(snapshot), true);
  assert.deepEqual([...snapshot.weights.simple], [["cost", "lower-is-better"], ["speed", "higher-is-better"]]);
  assert.equal(routingConfigOf({ weights: { simple: [] } }).weights.simple.length, 2, "an empty override is ignored");
  assert.equal(routingConfigOf({ highRiskPanelSize: 0 }).highRiskPanelSize, 2, "a nonsense panel size is ignored");
  assert.equal(routingConfigOf({ highRiskPanelSize: 3.9 }).highRiskPanelSize, 3, "a panel size is floored");
  assert.equal(
    routingConfigOf({ highRiskPanelSize: 1.5 }).highRiskPanelSize,
    1,
    "and rounded down, because a fractional producer count is not a count",
  );
});

test("§18 configurability: a pin overrides the policy, and an absent pin is reported not silently substituted", () => {
  const pinned = route({ task: "reasoning", candidates: ALL_FAKES }, { pin: { reasoning: "fake-coder" } });
  assert.deepEqual([...idsOf(pinned.targets)], ["fake-coder"], "the pin beats the strongest signal");
  assert.ok(pinned.notes.some((n) => /pinned to provider fake-coder/.test(n)), "and the pin is recorded");

  const absent = route({ task: "reasoning", candidates: ALL_FAKES }, { pin: { reasoning: "ghost-provider" } });
  assert.ok(
    absent.notes.some((n) => /is not among the candidates; ignored/.test(n)),
    `an unresolvable pin is stated: ${absent.notes.join(" | ")}`,
  );
  assert.deepEqual([...idsOf(absent.targets)], ["fake-strong"], "and the policy applies rather than nothing happening");
});

test("§18 configurability: the env override path applies, and junk in it is ignored not fatal", () => {
  const applied = routingOverrideFromEnv({
    [ROUTING_OVERRIDE_ENV]: JSON.stringify({ weights: { simple: [["speed", "higher-is-better"]] } }),
  });
  assert.notEqual(applied.override, null);
  assert.ok(/applied/.test(applied.reason));
  const decision = route({ task: "simple", candidates: ALL_FAKES }, applied.override);
  assert.deepEqual([...idsOf(decision.targets)], ["fake-fast"], "the env-supplied policy actually changed the choice");

  const junk = [
    "",
    "   ",
    "{not json",
    "[1,2,3]",
    '"a string"',
    JSON.stringify({ weights: { simple: [["nonsense", "higher-is-better"]] } }),
    JSON.stringify({ weights: { simple: "not-a-list" } }),
    JSON.stringify({ highRiskPanelSize: -5, requireIndependentVerifier: "yes" }),
  ];
  for (const value of junk) {
    const result = routingOverrideFromEnv({ [ROUTING_OVERRIDE_ENV]: value });
    assert.ok(result.reason.length > 0, `a reason is stated for ${JSON.stringify(value)}`);
    assert.doesNotThrow(() => routingConfigOf(result.override));
  }
  // The malformed-weight case is reported by name rather than dropped in silence.
  const badList = routingOverrideFromEnv({
    [ROUTING_OVERRIDE_ENV]: JSON.stringify({ weights: { simple: [["nonsense", "higher-is-better"]] } }),
  });
  assert.ok(/malformed weight list/.test(badList.reason), `the malformed list is named: ${badList.reason}`);
  // Unset means defaults, with a reason.
  assert.equal(routingOverrideFromEnv({}).override, null);
  assert.ok(/unset/.test(routingOverrideFromEnv({}).reason));
});

test("§18 routing NC-2: a fully tied pair is broken by id, independent of input order", () => {
  const tied = { ...fake({ id: "tied-b" }), signals: { cost: 0.5, speed: 0.5, strength: 0.5, coding: 0.5, source: "declared-by-operator" } };
  const other = { ...fake({ id: "tied-a" }), signals: { cost: 0.5, speed: 0.5, strength: 0.5, coding: 0.5, source: "declared-by-operator" } };
  const forward = route({ task: "simple", candidates: [tied, other] });
  const reversed = route({ task: "simple", candidates: [other, tied] });
  assert.equal(forward.targets[0].provider_id, "tied-a", "the lexicographically smaller id wins a full tie");
  assert.equal(reversed.targets[0].provider_id, "tied-a", "NC-2: the same winner regardless of input order");
  assert.equal(forward.targets[0].provider_id, reversed.targets[0].provider_id);
});

// ---------------------------------------------------------------------------
// 7. §23 graceful degradation, per surface.
// ---------------------------------------------------------------------------

test("§23: a throwing adapter still yields a usable routing decision", () => {
  // The candidate's every property throws. The router must not throw, must not
  // crash, and must route to the healthy rows with the failure reported.
  const exploding = new Proxy(
    {},
    {
      get(_target, key: string) {
        if (key === "id") return "exploding";
        throw new Error(`exploding adapter refuses to answer ${key}`);
      },
    },
  );
  let decision;
  assert.doesNotThrow(() => {
    decision = route({ task: "simple", candidates: [exploding, FAKE_CHEAP, FAKE_FAST] });
  });
  assert.notEqual(decision, undefined, "a decision was produced");
  assert.deepEqual([...idsOf(decision.targets)], ["fake-cheap"], "the healthy rows still route");
  assert.equal(decision.degraded, true, "and the failure is surfaced as degradation");
  assert.ok(
    decision.notes.some((n) => /exploding/.test(n)),
    `the throwing candidate is named in the notes: ${decision.notes.join(" | ")}`,
  );
});

test("§23: a missing adapter still yields a usable routing decision", () => {
  const decision = route({
    task: "reasoning",
    candidates: [null, undefined, 42, "a string", {}, { id: "" }, FAKE_STRONG],
  });
  assert.deepEqual([...idsOf(decision.targets)], ["fake-strong"], "the one usable row still routes");
  assert.equal(decision.degraded, true, "seven unusable candidates degrade the decision");
  assert.ok(decision.notes.length >= 6, `each rejection is recorded: ${decision.notes.length} notes`);
  assert.ok(
    decision.notes.some((n) => /no usable id/.test(n)),
    "an id-less row is rejected with a reason",
  );
  assert.ok(
    decision.notes.some((n) => /null\/undefined/.test(n)),
    "a nullish adapter is rejected with a reason",
  );

  // And the fully-empty case: still a defined decision, not a throw.
  const empty = route({ task: "simple", candidates: [] });
  assert.deepEqual([...idsOf(empty.targets)], [], "nothing to route to");
  assert.equal(empty.degraded, true);
  assert.ok(/no routable provider candidates/.test(empty.reason), `reason: ${empty.reason}`);
  assert.equal(empty.verifier, null);
  assert.notEqual(empty, undefined);
});

test("§23: an adapter with an empty model list still yields a usable decision", () => {
  const noModels = fake({ id: "fake-no-models", cost: 0.01, speed: 0.9, strength: 0.9, coding: 0.9, models: [] });
  const decision = route({ task: "simple", candidates: [noModels, FAKE_CHEAP] });
  assert.deepEqual([...idsOf(decision.targets)], ["fake-no-models"], "the row still wins on its signals");
  assert.equal(decision.targets[0].model, null, "model is null, not a fabricated model name");
  assert.ok(decision.targets[0].reason.length > 0, "the target still states why it was chosen");
  assert.equal(decision.degraded, true, "and the decision is marked degraded");
  assert.equal(decision.targets.length, 1, "the decision is still usable: exactly one target");

  // And the whole-candidate case, where the note is the only warning there is.
  const allModelless = route({ task: "simple", candidates: [noModels] });
  assert.equal(allModelless.targets[0].model, null);
  assert.ok(
    allModelless.notes.some((n) => /no candidate declares a model/.test(n)),
    `the missing model list is reported in words: ${allModelless.notes.join(" | ")}`,
  );
  assert.equal(allModelless.degraded, true);
  // A row WITH models still names one, i.e. the empty list did not become global.
  const mixed = route({ task: "simple", candidates: [noModels, FAKE_CODER] });
  assert.equal(mixed.targets[0].provider_id, "fake-no-models");
  assert.equal(mixed.targets[0].model, null);
  assert.equal(
    route({ task: "simple", candidates: [FAKE_CODER] }).targets[0].model,
    "refactor",
    "a sibling row WITH models is unaffected: the empty list is per-row, not global",
  );
});

test("§23: a row with unmeasured signals is retained, ranked last on that axis, and reported", () => {
  const unmeasured = fake({ id: "fake-unmeasured", cost: null, speed: null, strength: null, coding: null });
  const decision = route({ task: "simple", candidates: [unmeasured, FAKE_CHEAP] });
  assert.deepEqual([...idsOf(decision.targets)], ["fake-cheap"], "a measured row beats an unmeasured one");
  assert.equal(decision.degraded, true, "the unmeasured candidate degrades the decision");
  assert.ok(
    decision.notes.some((n) => /no measured cost/.test(n)),
    `the unmeasured axis is named: ${decision.notes.join(" | ")}`,
  );
  // Null is never treated as 0, which would make "cheap" mean "free".
  const unmeasuredFirst = route({ task: "simple", candidates: [unmeasured, FAKE_CHEAP] }, {
    weights: { simple: [["cost", "higher-is-better"]] },
  });
  assert.deepEqual(
    [...idsOf(unmeasuredFirst.targets)],
    ["fake-cheap"],
    "even cost-highest-first must not read null as 0",
  );
});

test("§23: requires excludes only on `unsupported`; `unknown` stays eligible and is reported", () => {
  const explicitlyNoTools = fake({ id: "fake-no-tools", cost: 0.01, speed: 0.99, strength: 0.99, coding: 0.99, states: { tool_calling: "unsupported" } });
  const unknownTools = fake({ id: "fake-unknown-tools", cost: 0.02, speed: 0.98, strength: 0.98, coding: 0.98, states: { tool_calling: "unknown" } });
  const hasTools = fake({ id: "fake-tools", cost: 0.9, speed: 0.1, strength: 0.1, coding: 0.1, states: { tool_calling: "supported" } });

  const decision = route({ task: "simple", candidates: [explicitlyNoTools, unknownTools, hasTools], requires: ["tool_calling"] });
  assert.deepEqual(
    [...idsOf(decision.targets)],
    ["fake-unknown-tools"],
    "the unsupported row is out, the unknown row stays in - collapsing the two is what §26 forbids",
  );
  assert.ok(
    decision.notes.some((n) => /tool_calling reported unsupported/.test(n)),
    "the exclusion is explained",
  );
  assert.ok(
    decision.notes.some((n) => /tool_calling is unknown/.test(n)),
    "and the retained-on-an-unconfirmed-capability row is flagged",
  );

  // And when every candidate is unsupported, the decision is still defined.
  const allUnsupported = route({ task: "simple", candidates: [explicitlyNoTools], requires: ["tool_calling"] });
  assert.deepEqual([...idsOf(allUnsupported.targets)], []);
  assert.equal(allUnsupported.degraded, true);
  assert.ok(/every candidate was excluded/.test(allUnsupported.reason), `reason: ${allUnsupported.reason}`);
});

test("§23: an unknown task class degrades to the cheapest branch and says so", () => {
  const decision = route({ task: "not-a-class" as never, candidates: ALL_FAKES });
  assert.equal(decision.task, "simple", "it falls back rather than throwing");
  assert.ok(decision.notes.some((n) => /unknown task class/.test(n)), `reason: ${decision.notes.join(" | ")}`);
  // A nullish request must not throw either.
  assert.doesNotThrow(() => route(null as never));
  assert.doesNotThrow(() => route({} as never));
});

// ---------------------------------------------------------------------------
// 8. §15 / §16 capability probes: supported -> tested; unsupported AND unknown
//    both fall back, and the two are DISTINGUISHED.
// ---------------------------------------------------------------------------

test("§15: a fake adapter declaring supported is reported supported", () => {
  const report = speculativeState({ provider_id: "fake-spec", capability: "supported", source: "test fake" });
  assert.equal(report.capability, "speculative");
  assert.equal(report.provider_id, "fake-spec");
  assert.equal(report.state, "supported", "an injected declaration is honoured");
  assert.equal(report.declared, true, "and it is recorded as declared, not defaulted");
  assert.equal(report.fallback, false, "no fallback is needed");
  assert.ok(report.reason.includes("fake-spec"), `the reason names the adapter: ${report.reason}`);
});

test("§15/§16: unsupported and unknown both produce a clean fallback AND stay distinguishable", () => {
  for (const probe of [
    { name: "speculative", fn: speculativeState, key: "speculative" },
    { name: "ngram", fn: ngramState, key: "ngram_speculative" },
  ] as const) {
    const unsupported = probe.fn({ provider_id: "p", capability: "unsupported", source: "test" });
    const unknown = probe.fn({ provider_id: "p", capability: "unknown", source: "test" });

    // §26: both must fall back.
    assert.equal(unsupported.fallback, true, `${probe.name}: unsupported falls back`);
    assert.equal(unknown.fallback, true, `${probe.name}: unknown falls back`);

    // §26: and they must NOT be collapsed into one another.
    assert.equal(unsupported.state, "unsupported");
    assert.equal(unknown.state, "unknown");
    assert.notEqual(unsupported.state, unknown.state, `${probe.name}: the two states stay distinct`);
    assert.equal(unsupported.declared, true, `${probe.name}: unsupported was DECLARED`);
    assert.equal(unknown.declared, true, `${probe.name}: unknown was DECLARED as unknown`);
    assert.notEqual(unsupported.reason, unknown.reason, `${probe.name}: the reasons differ`);
    assert.equal(probe.fn({ provider_id: "p", capability: "supported", source: "test" }).fallback, false);
  }
});

test("§15/§16: a value that is not one of the three states is unknown and NOT declared", () => {
  for (const bogus of [true, 1, "yes", "SUPPORTED", "", null, undefined, {}]) {
    const report = speculativeState({ provider_id: "p", capability: bogus, source: "test" });
    assert.equal(report.state, "unknown", `${JSON.stringify(bogus)} -> unknown`);
    assert.equal(report.declared, false, `${JSON.stringify(bogus)} was not declared`);
    assert.equal(report.fallback, true);
    assert.ok(/not one of supported/.test(report.reason), `reason: ${report.reason}`);
  }
});

test("§15/§16: the probes are TOTAL over missing and hostile adapters (§23)", () => {
  const hostileInputs: readonly unknown[] = [
    null,
    undefined,
    42,
    "string",
    {},
    { provider_id: "" },
    { provider_id: "  " },
    { capability: "supported" },
  ];
  for (const input of hostileInputs) {
    let report;
    assert.doesNotThrow(() => {
      report = speculativeState(input);
    }, `speculativeState survived ${JSON.stringify(input)}`);
    assert.equal(report.state, "unknown", "an unusable adapter is never supported");
    assert.equal(report.fallback, true);
    assert.ok(report.reason.length > 0, `a reason is stated for ${JSON.stringify(input)}`);
    assert.doesNotThrow(() => ngramState(input), `ngramState survived ${JSON.stringify(input)}`);
    assert.equal(ngramState(input).fallback, true);
  }
  // A throwing getter becomes a reason, not an exception.
  const throwing = {
    get provider_id(): string {
      throw new Error("no identity for you");
    },
    capability: "supported",
  };
  const report = speculativeState(throwing);
  assert.equal(report.state, "unknown", "a throwing adapter cannot be read as supported");
  assert.equal(report.fallback, true);
  assert.ok(/threw on read/.test(report.reason), `reason: ${report.reason}`);
});

test("§15/§16: reading a real registry row through the probes stays unknown", () => {
  for (const id of registryIds()) {
    const capability = capabilityOf(id).capability;
    const spec = speculativeStateFor(capability);
    const ng = ngramStateFor(capability);
    assert.equal(spec.capability, "speculative");
    assert.equal(ng.capability, "ngram_speculative");
    assert.equal(spec.state, "unknown", `${id} speculative is unknown, never assumed`);
    assert.equal(ng.state, "unknown", `${id} ngram is unknown, never assumed`);
    assert.equal(spec.fallback, true);
    assert.equal(ng.fallback, true);
    assert.equal(speculativeAdapterFor(capability).capability, "unknown");
    assert.equal(ngramAdapterFor(capability).capability, "unknown");
  }
  assert.equal(speculativeStateFor(null).state, "unknown", "a nullish row degrades too");
  assert.equal(ngramStateFor(undefined).fallback, true);
});

test("§15/§16: NO speculative execution path exists - the surfaces can only report", () => {
  // §25 forbids speculative decoding over a remote API, and the SPEC module map
  // says §15/§16 are capability abstractions only. That is asserted STRUCTURALLY,
  // by enumerating the exported surface, not by reading the source:
  //
  //  1. every export of either module is a FUNCTION or a frozen constant - never
  //     a class, a factory returning a callable, or a handle to a backend;
  //  2. no exported name matches an execution verb;
  //  3. the adapter types are DATA records. TypeScript erases interfaces at
  //     runtime, so their shape is asserted from the source text instead: a
  //     `SpeculativeAdapter`/`NgramAdapter` may declare only `readonly` data
  //     properties, never a method signature.
  const modules: Record<string, Record<string, unknown>> = {
    speculative: speculativeModule as unknown as Record<string, unknown>,
    ngram: ngramModule as unknown as Record<string, unknown>,
  };
  // A bare verb, not a prefix: `ngramAdapterFor` is a builder, not an execution
  // path, so the test must not flag the noun that names the capability.
  const executionVerbs = /^(draft|decode|generate|stream|sample|predict|guess|emit|run|invoke|complete|execute|send|post|fetch)\b/i;
  for (const [moduleName, mod] of Object.entries(modules)) {
    for (const [exportName, value] of Object.entries(mod)) {
      assert.equal(typeof value, "function", `${moduleName}.${exportName} is a function, never a live object handle`);
      assert.equal(executionVerbs.test(exportName), false, `${moduleName} exports an execution-shaped name: ${exportName}`);
    }
    // Only probes and adapter builders may exist. This is the exhaustive list.
    assert.deepEqual(
      Object.keys(mod).sort(),
      moduleName === "speculative"
        ? ["speculativeAdapterFor", "speculativeState", "speculativeStateFor"]
        : ["ngramAdapterFor", "ngramState", "ngramStateFor"],
      `${moduleName} exports exactly its three probe/builder functions and nothing else`,
    );
  }

  // (3) the adapter interfaces carry no methods - read from the source text.
  for (const file of ["speculative.ts", "ngram.ts"]) {
    const source = readFileSync(join(HERE, "..", "src", "cluster", "provider", file), "utf8");
    const iface = source.match(/export interface (Speculative|Ngram)Adapter \{([\s\S]*?)\n\}/);
    assert.notEqual(iface, null, `${file} declares its adapter interface`);
    const body = iface![2];
    assert.equal(
      /^\s*(readonly\s+\w+\??:)/m.test(body),
      true,
      `${file} adapter interface declares readonly data properties`,
    );
    assert.equal(
      /\)\s*:\s*\w+;|^\s*\w+\s*\(/m.test(body),
      false,
      `${file} adapter interface declares NO method signature - there is nothing that could execute`,
    );
  }
});

test("§15/§16: the shared probe machinery is total and derives fallback, never receives it", () => {
  for (const state of CAPABILITY_STATES) {
    const report = capabilityReport("speculative", "p", state, true, "test");
    assert.equal(report.state, state);
    assert.equal(report.fallback, state !== "supported", `fallback for ${state} is derived, not passed in`);
  }
  assert.equal(Object.isFrozen(capabilityReport("speculative", "p", "unknown", false, "r")), true);

  const coerced = coerceCapabilityDeclaration({ provider_id: " p ", capability: "supported" }, "provider_id", "capability");
  assert.equal(coerced.provider_id, "p", "the id is trimmed");
  assert.equal(coerced.state, "supported");
  assert.equal(coerced.declared, true);
  assert.equal(coerceCapabilityDeclaration(null, "provider_id", "capability").state, "unknown");
  assert.equal(coerceCapabilityDeclaration({}, "provider_id", "capability").declared, false);
});

// ---------------------------------------------------------------------------
// 9. Layering: the provider package depends on nothing, and nothing depends on
//    it yet. SPEC §5 rule 1 is checked from the source text.
// ---------------------------------------------------------------------------

test("§5 rule 1: no file in src/core imports the cluster provider layer", () => {
  const dir = join(HERE, "..", "src", "core");
  const offenders: string[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".ts")) continue;
    const source = readFileSync(join(dir, name), "utf8");
    if (/from\s+"[^"]*cluster\//.test(source)) offenders.push(name);
  }
  assert.deepEqual(offenders, [], "core must not know about the cluster layer");
});

test("§5 rule 1: the provider package imports only itself (no core, no siblings outside provider/)", () => {
  const dir = join(HERE, "..", "src", "cluster", "provider");
  const files = readdirSync(dir).filter((name) => name.endsWith(".ts"));
  assert.deepEqual([...files].sort(), ["adapter.ts", "ngram.ts", "registry.ts", "router.ts", "speculative.ts"]);
  for (const name of files) {
    const source = readFileSync(join(dir, name), "utf8");
    const specifiers = [...source.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    for (const specifier of specifiers) {
      // Every import must be a SIBLING inside this package. Nothing may reach
      // `../core/**` (SPEC §5 rule 1), and nothing may reach another
      // `cluster/` module owned by a different task - those may not even exist
      // yet, and a dependency on them would couple two independently-owned
      // layers.
      assert.ok(
        specifier.startsWith("./"),
        `${name} imports ${specifier}; the provider layer must not depend outward (SPEC §5 rule 1)`,
      );
      assert.ok(
        files.includes(specifier.slice(2)),
        `${name} imports ${specifier}, which is not a file in src/cluster/provider`,
      );
    }
    // And nothing in the package reaches for a network or SDK surface.
    assert.equal(
      /from\s+"(node:https?|node:net|node:dgram|undici|axios|openai|@anthropic)/.test(source),
      false,
      `${name} imports a network/SDK module; SPEC §5 rule 2 keeps this layer at zero runtime dependencies`,
    );
  }
});

// ---------------------------------------------------------------------------
// 10. §1 - this file must not carry the historical full-drive fixture pattern.
// ---------------------------------------------------------------------------

test("§1: this test file hard-codes no drive-letter fixture path", () => {
  // SPEC §1: "A new test that hard-codes D: is a defect." The source of THIS file
  // is read and inspected, so the rule is enforced against the file carrying it.
  const source = readFileSync(join(HERE, "cluster-04-provider.test.ts"), "utf8");

  // Strip this very test, which necessarily contains the pattern it forbids, so
  // the assertion cannot pass by matching itself.
  const selfStart = source.indexOf('test("§1: this test file hard-codes no drive-letter fixture path"');
  assert.ok(selfStart > 0, "this self-check test is missing from the source");
  const withoutSelf = source.slice(0, selfStart);

  assert.ok(
    !/[A-Za-z]:\\\\/.test(withoutSelf),
    "a Windows drive-letter path appears in this test outside the self-check; SPEC §1 calls that a defect",
  );
  assert.ok(
    !/[A-Za-z]:[\\/]TEMP/.test(withoutSelf),
    "this test copies the historical TEMP fixture pattern on a named drive",
  );
  assert.equal(withoutSelf.includes("D:"), false, "no drive D reference outside the self-check");

  // And the portable helper is genuinely in use, on a genuinely writable root.
  assert.ok(portableBase().length > 0, "portableBase() returned an empty path");
});