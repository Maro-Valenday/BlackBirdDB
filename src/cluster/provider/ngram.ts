/**
 * §16 N-GRAM SPECULATIVE DECODING - capability abstraction only (SPEC §4 order 20).
 *
 * WHAT §16 ASKS FOR
 * -----------------
 * The brief is four sentences, one of which repeats §15 and two of which repeat
 * the prohibition:
 *
 *   Не эмулировать n-gram speculation на уровне обычного remote API.
 *   Создать capability: ngram_speculative: supported | unsupported | unknown
 *   и adapter interface для backend'ов, которые это позволяют.
 *   Функция должна быть optional и не влиять на базовую работоспособность Cluster.
 *
 * Two readings are available and only one is honest. "Emulate n-gram speculation
 * at the level of an ordinary remote API" means: send the request, guess the next
 * tokens locally, hope. §16 forbids it, and §25 forbids the sibling trick for
 * speculative decoding. So the whole honest surface is the capability plus the
 * adapter interface, and that is what this file is.
 *
 * NO EXECUTION PATH, BY CONSTRUCTION
 * ----------------------------------
 * `NgramAdapter` is a pure DATA type: no `draft()`, no `match()`, no `decode()`,
 * no `generate()`. There is no function here that takes tokens and returns
 * tokens, so nothing in this module can be called to run n-gram speculation, even
 * mistakenly. `ngramState()` is a probe that reads a declaration.
 *
 * WHY THIS FILE IS NOT A COPY-PASTE OF `speculative.ts`
 * ----------------------------------------------------
 * It would have been, and that is the trap: two near-identical capability probes
 * drift, and the drift is invisible until one of them starts answering for the
 * other capability. So the coercion and report shape are shared in
 * `./adapter.ts` (`coerceCapabilityDeclaration`, `capabilityReport`) and this
 * file is only: the adapter type, the probe, and the §17 bridge. §16's
 * "optional, must not affect basic Cluster functionality" is then structural -
 * this module has no state, so it cannot affect anything.
 *
 * THE `unknown` vs `unsupported` DISTINCTION (§26)
 * -----------------------------------------------
 * Both must produce a clean fallback, and both do (`fallback: true`). They are
 * still not the same answer: `unknown` means nobody established anything, and
 * recording it as `unsupported` would fabricate evidence. `state` is returned
 * verbatim so the distinction survives to the log.
 *
 * Pure: no database, no clock, no randomness, no module-level mutable state.
 * Imports only `./adapter.ts`.
 */

import { capabilityReport, capabilityStateOf, coerceCapabilityDeclaration, normalizeProvider } from "./adapter.ts";
import type { CapabilityReport, CapabilityState, ProviderCapability } from "./adapter.ts";

/**
 * The §16 capability, as a data-only record.
 *
 * No methods, on purpose: an adapter interface carrying an execution method is
 * an invitation to implement execution, and §16 has none to implement.
 */
export interface NgramAdapter {
  readonly provider_id: string;
  readonly capability: CapabilityState;
  /** Where the declaration came from. Free text; only its presence is load-bearing. */
  readonly source: string;
  /** Optional and purely descriptive: the backend's own name for the feature. */
  readonly backend_feature?: string;
}

/**
 * §16: what may this backend do about n-gram speculation?
 *
 * TOTAL, by construction: `null`, `undefined`, a number, a string, an object with
 * no `provider_id`, an object whose `capability` getter throws - all return a
 * defined report with a reason. Nothing throws, so this probe can never be the
 * single point of failure §23 and §16 forbid.
 *
 * `supported` is reachable ONLY by injecting an adapter that declares it, which
 * is a fact about the injected fake. No shipped registry row reaches it, because
 * no shipped registry row claims any capability.
 */
export function ngramState(adapter: unknown): CapabilityReport {
  const { provider_id, state, declared, reason } = coerceCapabilityDeclaration(adapter, "provider_id", "capability");
  return capabilityReport("ngram_speculative", provider_id, state, declared, reason);
}

/** Build a §16 adapter from a §17 capability row. Data in, data out. */
export function ngramAdapterFor(capability: ProviderCapability): NgramAdapter {
  return Object.freeze({
    provider_id: capability.id,
    capability: capability.ngram_speculative,
    source: `registry row ${JSON.stringify(capability.id)} (${capability.verification.source})`,
  });
}

/**
 * §16 read from a §17 row by id, degrading instead of throwing.
 *
 * The path a real provider takes, and its honest answer is `unknown` plus the
 * normalization reason - never a fabricated `supported` or `unsupported`.
 */
export function ngramStateFor(capability: unknown): CapabilityReport {
  const { adapter } = normalizeProvider(capability);
  if (adapter === null) {
    return capabilityReport(
      "ngram_speculative",
      "",
      "unknown",
      false,
      "no usable provider row to read an n-gram speculative capability from",
    );
  }
  const read = capabilityStateOf(adapter, "ngram_speculative");
  return capabilityReport("ngram_speculative", adapter.id, read.state, read.state !== "unknown", read.reason);
}