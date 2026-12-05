/**
 * §15 SPECULATIVE DECODING - capability abstraction only (SPEC §4 order 19).
 *
 * WHAT §15 ASKS FOR, AND WHAT IT REFUSES
 * --------------------------------------
 * The brief is short and its negative half is the whole point:
 *
 *   Не пытаться реализовывать token-level speculative decoding поверх
 *   обычного remote HTTP API.
 *   Вместо этого создать provider capability abstraction:
 *       speculative_decoding: supported | unsupported | unknown
 *   И provider adapter API, через который Cluster сможет использовать
 *   speculative decoding, когда конкретный backend его предоставляет.
 *   Если provider не поддерживает - обычный inference без деградации.
 *
 * SPEC §5 rule 7 / §25 close the same door from the other side.
 *
 * SO THIS MODULE HAS NO EXECUTION PATH, BY CONSTRUCTION
 * ------------------------------------------------------
 * `SpeculativeAdapter` is a pure DATA type. It has no `draft()`, no `decode()`,
 * no `generate()`, no `stream()` - so there is no function in this file that
 * takes tokens and returns tokens, and nothing here can be called to run
 * speculation even by accident. `speculativeState()` is a PROBE: it answers "may
 * this backend do this?" from a declaration, never from a call.
 *
 * That is the deliverable, not a shortfall. §24 lists this as order 19,
 * "Optional speculative adapters", after routing and the prompt layers, and the
 * SPEC module map states it outright: §15/§16 are capability abstractions only,
 * no speculative execution path.
 *
 * THE THREE-STATE CONTRACT, AND WHY `unknown` IS NOT `unsupported`
 * --------------------------------------------------------------
 * §26 requires `unsupported -> clean fallback` AND `unknown -> clean fallback`.
 * Both fall back. They are NOT the same answer, and nothing here collapses them:
 *
 *   - `unsupported`: somebody established the backend cannot do it.
 *   - `unknown`: nobody established anything. FALLING BACK on unknown is safe;
 *     RECORDING unknown as unsupported is a false claim a later reader would
 *     mistake for evidence.
 *
 * So the state is returned verbatim and the fallback is reported separately:
 * `fallback: true` with `state: "unknown"` is a distinguishable, honest pair.
 *
 * §23 graceful degradation: `speculativeState()` is TOTAL. A missing adapter, a
 * nullish adapter, an adapter whose field is garbage, an adapter whose property
 * read throws - all return a defined result with a reason. It never throws, so
 * it can never be the single point of failure §23 forbids.
 *
 * WHY THE COERCION IS NOT LOCAL
 * -----------------------------
 * `ngram.ts` answers the same question for `ngram_speculative`. Two near-identical
 * probes drift, and the drift is invisible until one answers for the other. The
 * shared coercion lives in `./adapter.ts`; this file is the §15 vocabulary, the
 * probe, and the §17 bridge.
 *
 * Pure: no database, no clock, no randomness, no module-level mutable state.
 * Imports only `./adapter.ts`, so it cannot reach `core/**` (SPEC §5 rule 1).
 */

import { capabilityReport, capabilityStateOf, coerceCapabilityDeclaration, normalizeProvider } from "./adapter.ts";
import type { CapabilityReport, CapabilityState, ProviderCapability } from "./adapter.ts";

/**
 * The §15 capability, as a data-only record.
 *
 * There is deliberately no method here. An adapter interface with an execution
 * method is an invitation to implement execution; this one cannot be, because it
 * has nothing to call.
 */
export interface SpeculativeAdapter {
  readonly provider_id: string;
  readonly capability: CapabilityState;
  /** Where the declaration came from. Free text; only its presence is load-bearing. */
  readonly source: string;
  /** Optional, purely descriptive: the name the backend calls the feature. Never
   *  parsed, never used for control flow. Present so a future real integration
   *  has a place to record it without changing the shape. */
  readonly backend_feature?: string;
}

/**
 * §15: what may this backend do about speculative decoding?
 *
 * TOTAL. A defined report for every input, including `null`, `undefined`, a
 * non-object, an adapter with no id, and an adapter whose getters throw. The only
 * way to get `supported` is to inject an adapter that DECLARES it - and that is a
 * fact about the injected fake, never about a real provider. No shipped registry
 * row can produce `supported` here, because no shipped registry row claims any
 * capability at all.
 */
export function speculativeState(adapter: unknown): CapabilityReport {
  const { provider_id, state, declared, reason } = coerceCapabilityDeclaration(adapter, "provider_id", "capability");
  return capabilityReport("speculative", provider_id, state, declared, reason);
}

/** Build a §15 adapter from a §17 capability row. Data in, data out. */
export function speculativeAdapterFor(capability: ProviderCapability): SpeculativeAdapter {
  return Object.freeze({
    provider_id: capability.id,
    capability: capability.speculative,
    source: `registry row ${JSON.stringify(capability.id)} (${capability.verification.source})`,
  });
}

/**
 * §15 read from a §17 row by id, degrading instead of throwing.
 *
 * A row whose `speculative` field is missing or malformed yields
 * `state: "unknown"`, `fallback: true` and the normalization reason. This is the
 * path a real provider takes, and its honest answer is "we have not checked".
 */
export function speculativeStateFor(capability: unknown): CapabilityReport {
  const { adapter } = normalizeProvider(capability);
  if (adapter === null) {
    return capabilityReport(
      "speculative",
      "",
      "unknown",
      false,
      "no usable provider row to read a speculative capability from",
    );
  }
  const read = capabilityStateOf(adapter, "speculative");
  return capabilityReport("speculative", adapter.id, read.state, read.state !== "unknown", read.reason);
}