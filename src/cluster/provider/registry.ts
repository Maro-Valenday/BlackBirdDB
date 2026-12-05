/**
 * §17 PROVIDER CAPABILITY MATRIX - the registry (SPEC-3.0-CLUSTER.md §4 order 12).
 *
 * WHAT THIS FILE IS FOR
 * ---------------------
 * §17 asks for ONE provider registry carrying the thirteen fields named in
 * `./adapter.ts`, and ends with the two lines that decide everything:
 *
 *   BlackBird must pick an optimal strategy from the provider's REAL capabilities.
 *   Do not assume a capability without confirmation.
 *
 * THE HONEST READING OF THE SECOND LINE
 * ------------------------------------
 * This repository has no HTTP client, no provider SDK and no credential (SPEC
 * §5 rule 2 keeps `package.json` at zero dependencies). From this host, this
 * process, I therefore have NO WAY to confirm anything about a named external
 * provider. Section 17 forbids assuming a capability; SPEC §5 rule 7 / §26 forbid
 * asserting that a named external provider does something.
 *
 * So every real-provider row below is `unknown` on every three-state field, `null`
 * on every numeric field, and `[]` for `models`. Not "probably true", not "true
 * unless the vendor changes" - `unknown`, with a `verification.note` that says in
 * words why. `space-bunny` and `codex` are the two providers §18 names; the other
 * two rows exist to pin the SHAPE of the matrix, not to assert anything.
 *
 * This is not a cop-out, it is the feature working. `unknown` is a distinct third
 * state precisely so that "we have not checked" is representable. A registry
 * filled in from documentation memory would be a claim with no instrument behind
 * it, which is what §26 forbids.
 *
 * WHAT IS ACTUALLY USEFUL HERE
 * ----------------------------
 *  1. The SHAPE is pinned, so an operator can fill it in from their own account
 *     and their own probes. `withCapability()` is that seam.
 *  2. The absence of a claim is a DECISION INPUT: `route()` will not send work to
 *     a provider whose deciding signal was never measured, and says so in a
 *     reason field.
 *  3. `unverifiedSupportedClaims()` is a machine-checkable instrument for the §26
 *     guard, exported so a TEST can assert it is empty over the shipped registry
 *     instead of a human reading the table and believing it.
 *
 * `capabilityOf()` is TOTAL (SPEC §5 rule 4, §23): every input - a known id, an
 * unknown id, empty string, blanks, `null`, `undefined`, a number, an object -
 * yields a defined lookup with a stated reason. Never throws, never `undefined`,
 * never a row that pretends to know.
 */

import {
  CAPABILITY_KEYS,
  deepFreeze,
  isCapabilityState,
  normalizeProvider,
  unknownSignals,
  unverified,
} from "./adapter.ts";
import type {
  CapabilityKey,
  CapabilityState,
  ProviderAdapter,
  ProviderCapability,
  ProviderVerification,
} from "./adapter.ts";

/** All-unknown row, returned for an id that is not in the registry. */
export function unknownCapability(id: string, reason: string): ProviderCapability {
  return deepFreeze({
    id,
    name: `unknown provider ${JSON.stringify(id)}`,
    models: [],
    context_limit: null,
    cache_ttl: null,
    tool_calling: "unknown",
    structured_output: "unknown",
    prompt_cache: "unknown",
    prewarm: "unknown",
    speculative: "unknown",
    ngram_speculative: "unknown",
    streaming: "unknown",
    parallel_requests: "unknown",
    signals: unknownSignals(reason),
    verification: unverified(reason),
  });
}

const UNVERIFIED_NOTE =
  "No confirmation available: this build has no HTTP client, no provider SDK and no credential, so no " +
  "field of this row was observed. Every three-state field is `unknown`, every numeric field is null and " +
  "`models` is empty on purpose (SPEC-3.0-CLUSTER.md §5 rule 7, TASK.md §17: do not assume a " +
  "capability without confirmation). Fill it in with withCapability() from a probe you actually ran.";

/** Ids of the shipped real-provider rows, in registry order. */
export const REAL_PROVIDER_IDS = ["space-bunny", "codex", "openai", "anthropic"] as const;
export type RealProviderId = (typeof REAL_PROVIDER_IDS)[number];

/** THE REGISTRY. Deep-frozen; rows built through the same validator as input. */
export const PROVIDER_REGISTRY: readonly ProviderAdapter[] = deepFreeze(
  REAL_PROVIDER_IDS.map((id) => {
    const { adapter } = normalizeProvider(
      {
        id,
        name: id,
        models: [],
        context_limit: null,
        cache_ttl: null,
        tool_calling: "unknown",
        structured_output: "unknown",
        prompt_cache: "unknown",
        prewarm: "unknown",
        speculative: "unknown",
        ngram_speculative: "unknown",
        streaming: "unknown",
        parallel_requests: "unknown",
        signals: unknownSignals(UNVERIFIED_NOTE),
        verification: unverified(UNVERIFIED_NOTE),
        adapter_kind: "static-registry",
      },
      "static-registry",
    );
    if (adapter === null) throw new Error(`PROVIDER_REGISTRY: row ${id} failed normalization`);
    return adapter;
  }),
);

/** Lookup result. `reason` is never empty. */
export interface CapabilityLookup {
  readonly id: string;
  readonly found: boolean;
  readonly capability: ProviderCapability;
  readonly reason: string;
}

/** Ids in the registry. Sorted copy; the registry itself stays frozen. */
export function registryIds(): readonly string[] {
  return Object.freeze(PROVIDER_REGISTRY.map((p) => p.id).sort());
}

/** True when a string id names a registry row. Tolerates any input. */
export function isRegistered(id: unknown): boolean {
  return typeof id === "string" && PROVIDER_REGISTRY.some((p) => p.id === id);
}

/** The §17 lookup. TOTAL, deterministic, never pretends to know. */
export function capabilityOf(id: unknown): CapabilityLookup {
  if (id === null || id === undefined) {
    const reason = "provider id is null/undefined; nothing to look up";
    return { id: "", found: false, capability: unknownCapability("", reason), reason };
  }
  if (typeof id !== "string") {
    // `String(id)` can THROW on a Symbol, a null-prototype object, or any object
    // with a hostile `toString`. A lookup that throws is a single point of
    // failure on the routing path, so the coercion is guarded like everything
    // else in this layer.
    let label = "";
    try {
      label = String(id);
    } catch {
      label = "";
    }
    const reason = `provider id is ${typeof id}, not a string; nothing to look up`;
    return { id: label, found: false, capability: unknownCapability(label, reason), reason };
  }
  const trimmed = id.trim();
  if (trimmed === "") {
    const reason = "provider id is blank; nothing to look up";
    return { id: "", found: false, capability: unknownCapability("", reason), reason };
  }
  const row = PROVIDER_REGISTRY.find((p) => p.id === trimmed);
  if (row === undefined) {
    const reason = `provider ${JSON.stringify(trimmed)} is not in the registry`;
    return { id: trimmed, found: false, capability: unknownCapability(trimmed, reason), reason };
  }
  const reason =
    `provider ${JSON.stringify(row.id)} found; verification source ` +
    `${JSON.stringify(row.verification.source)}, ${row.verification.confirmed.length} confirmed`;
  return { id: trimmed, found: true, capability: row, reason };
}

/** Overlay known values onto a row WITHOUT MUTATING the registry. */
export function withCapability(id: string, overlay: Partial<ProviderCapability>): ProviderCapability {
  const base = capabilityOf(id);
  const merged = normalizeProvider({ ...base.capability, ...overlay, id: base.id });
  return merged.adapter ?? base.capability;
}

/** One way the shipped registry over-claims. */
export interface RegistryViolation {
  readonly id: string;
  readonly kind: "supported-without-verification" | "confirmed-without-supported" | "bad-state";
  readonly detail: string;
}

/** THE §26 GUARD, as an executable instrument. Empty list == no over-claim. */
export function unverifiedSupportedClaims(
  registry: readonly ProviderCapability[] = PROVIDER_REGISTRY,
): readonly RegistryViolation[] {
  const out: RegistryViolation[] = [];
  for (const entry of registry) {
    const supported = CAPABILITY_KEYS.filter((key) => entry[key] === "supported");
    if (supported.length > 0 && entry.verification.source === "unverified-by-me") {
      for (const key of supported) {
        out.push({ id: entry.id, kind: "supported-without-verification", detail: `${key} = supported while unverified-by-me` });
      }
    }
    for (const key of entry.verification.confirmed) {
      if (entry[key] !== "supported") {
        out.push({ id: entry.id, kind: "confirmed-without-supported", detail: `${key} confirmed but state is ${JSON.stringify(entry[key])}` });
      }
    }
    for (const key of CAPABILITY_KEYS) {
      if (!isCapabilityState(entry[key])) {
        out.push({ id: entry.id, kind: "bad-state", detail: `${key} is not a CapabilityState` });
      }
    }
  }
  return Object.freeze(out);
}

/** Read one capability off a provider id, tolerantly. */
export function capabilityOfKey(id: unknown, key: CapabilityKey) {
  const lookup = capabilityOf(id);
  return { state: lookup.capability[key], found: lookup.found, reason: lookup.reason };
}