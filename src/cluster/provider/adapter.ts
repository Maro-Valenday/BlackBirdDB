/**
 * §17 PROVIDER CAPABILITY MATRIX - vocabulary layer (SPEC-3.0-CLUSTER.md §4 order 12).
 *
 * WHAT THIS FILE IS, AND WHY IT IS SPLIT OUT
 * ------------------------------------------
 * §17 asks for ONE registry describing, per provider: id, name, models,
 * context_limit, tool_calling, structured_output, prompt_cache, cache_ttl,
 * prewarm, speculative, ngram_speculative, streaming, parallel_requests.
 * §15/§16 add a provider adapter API through which the Cluster could use
 * speculative decoding when a concrete backend provides it. Both need the SAME
 * vocabulary, and both need it BELOW the registry - otherwise `registry.ts`
 * would have to import `speculative.ts`/`ngram.ts` for the capability field
 * names, and the capability modules would have to import `registry.ts` to read
 * a provider. That is a cycle.
 *
 * So this file owns the vocabulary and the normaliser, and nothing else:
 *
 *   adapter.ts   CapabilityState, CapabilityKey, ProviderCapability,
 *                ProviderAdapter, normalizeProvider  <- the shared base
 *   registry.ts  PROVIDER_REGISTRY, capabilityOf     <- imports adapter.ts only
 *   router.ts    route                               <- imports adapter.ts only
 *   speculative.ts / ngram.ts                        <- import adapter.ts only
 *
 * Dependency direction is one-way, top to bottom. Nothing here imports
 * `core/**` (SPEC §5 rule 1 is honoured trivially: this layer has no
 * dependencies at all), and nothing here imports another `cluster/` module
 * that this task does not own.
 *
 * THE ONE THING THIS LAYER MUST NOT DO (SPEC §5 rules 2 and 7)
 * ----------------------------------------------------------
 * It must not claim that a named external provider does something. There is no
 * HTTP client and no SDK in this repository and SPEC §5 rule 2 forbids adding
 * one, so NOTHING in this file has ever talked to a provider. Therefore:
 *
 *   - `CapabilityState` has a third value, `unknown`, and it is the DEFAULT for
 *     every field of every real-provider entry. Not "false", not "0", not a
 *     plausible guess: `unknown`.
 *   - Every entry carries a `verification` block naming who established each
 *     capability. `confirmed` lists ONLY keys whose state is `supported`, and
 *     `normalizeProvider` intersects the two, so a record cannot claim
 *     confirmation for a capability it simultaneously denies.
 *   - Numeric signals are `number | null`, and `null` means unmeasured. A router
 *     that receives an unmeasured signal refuses to guess a value; it degrades
 *     with a stated reason (that is `route()`'s job, in `router.ts`).
 *
 * The only place `supported` may legitimately appear is a record an operator or
 * a test injects, declaring what ITS OWN fake backend does. That is the whole
 * mechanism by which this layer is provable on a host with no provider access.
 */

/** The three states of §17. `unknown` is a first-class answer, never a default cast. */
export const CAPABILITY_STATES = ["supported", "unsupported", "unknown"] as const;
export type CapabilityState = (typeof CAPABILITY_STATES)[number];

/**
 * The eight boolean-shaped fields of the §17 matrix. Field NAMES are the §17
 * names verbatim (`tool_calling`, not `toolCalling`): this record is the §17
 * table, and a reader comparing the module to the brief should not have to
 * translate. Local identifiers elsewhere in the layer stay camelCase.
 *
 * `context_limit`, `cache_ttl` and `models` are deliberately NOT here - they are
 * not three-state. They are `number | null` / `string | null` / `readonly
 * string[]` and `null` / `[]` is how they say "unknown".
 */
export const CAPABILITY_KEYS = [
  "tool_calling",
  "structured_output",
  "prompt_cache",
  "prewarm",
  "speculative",
  "ngram_speculative",
  "streaming",
  "parallel_requests",
] as const;
export type CapabilityKey = (typeof CAPABILITY_KEYS)[number];

/** The four ranking signals §18 needs: cheap, fast, strong, good at coding. */
export const SIGNAL_KEYS = ["cost", "speed", "strength", "coding"] as const;
export type SignalKey = (typeof SIGNAL_KEYS)[number];

/** Where a numeric signal came from. `unknown` means the number is absent. */
export const SIGNAL_SOURCES = ["measured-here", "declared-by-operator", "unknown"] as const;
export type SignalSource = (typeof SIGNAL_SOURCES)[number];

/**
 * How a record came to exist. `static-registry` is what `PROVIDER_REGISTRY`
 * ships; `injected` is what a test or a deployment hands to `route()`.
 */
export const ADAPTER_KINDS = ["static-registry", "injected"] as const;
export type AdapterKind = (typeof ADAPTER_KINDS)[number];

/**
 * Who established a capability, and which ones they established.
 *
 * SPEC §5 rule 7 / §26: `supported -> tested`. So `source` is not a vibe, it is
 * provenance, and `confirmed` is the list of keys somebody actually vouched for.
 * A record whose `source` is not `measured-here` must have `confirmed` empty -
 * that invariant is what the §26 guard test in `tests/cluster-04-provider.test.ts`
 * asserts over the whole registry.
 */
export const VERIFICATION_SOURCES = ["measured-here", "declared-by-operator", "unverified-by-me"] as const;
export type VerificationSource = (typeof VERIFICATION_SOURCES)[number];

export interface ProviderVerification {
  readonly source: VerificationSource;
  /** Human-readable provenance. Never empty: an unlabelled claim is not a claim. */
  readonly note: string;
  /** Keys vouched for. ALWAYS a subset of the keys whose state is `supported`. */
  readonly confirmed: readonly CapabilityKey[];
}

/** Numeric ranking signals. `null` on any key means "never measured", not zero. */
export type ProviderSignals = Readonly<Record<SignalKey, number | null>> & {
  readonly source: SignalSource;
};

/**
 * ONE row of the §17 matrix, field for field.
 *
 * Field names are §17's. Every three-state field is `CapabilityState`, never
 * `boolean`, because `false` and "nobody asked" are different answers and §17
 * needs both.
 */
export interface ProviderCapability {
  readonly id: string;
  readonly name: string;
  readonly models: readonly string[];
  /** Max input context in tokens, or `null` when unmeasured. */
  readonly context_limit: number | null;
  /** How long a prompt cache entry survives, verbatim as the provider documents
   *  it, or `null`. Deliberately a string: this layer stores no numbers about a
   *  provider it cannot reach, and inventing seconds would be a claim. */
  readonly cache_ttl: string | null;
  readonly tool_calling: CapabilityState;
  readonly structured_output: CapabilityState;
  readonly prompt_cache: CapabilityState;
  readonly prewarm: CapabilityState;
  readonly speculative: CapabilityState;
  readonly ngram_speculative: CapabilityState;
  readonly streaming: CapabilityState;
  readonly parallel_requests: CapabilityState;
  readonly signals: ProviderSignals;
  readonly verification: ProviderVerification;
}

/**
 * A routable provider.
 *
 * With no execution path permitted anywhere in this layer (SPEC §25 forbids
 * speculative decoding over a plain remote API, and there is no HTTP client to
 * do it with anyway), an adapter IS its capability declaration - there is no
 * `generate()` to hang off it. `adapter_kind` records where the record came from
 * so a caller can tell shipped defaults from operator-injected configuration.
 *
 * `degraded_fields` names properties whose read failed or whose value was
 * unusable during normalisation. A record with entries here is still valid and
 * still routable; the field exists so §23 degradation is REPORTED rather than
 * silently absorbed.
 */
export interface ProviderAdapter extends ProviderCapability {
  readonly adapter_kind: AdapterKind;
  readonly degraded_fields: readonly string[];
}

/** Recursively freeze. Used for every object this module exports (SPEC §5 rule 3). */
export function deepFreeze<T extends object>(value: T): T {
  for (const inner of Object.values(value as Record<string, unknown>)) {
    if (typeof inner === "object" && inner !== null && !Object.isFrozen(inner)) deepFreeze(inner);
  }
  return Object.freeze(value);
}

/** Membership test for `CapabilityState`, tolerant of any input. */
export function isCapabilityState(value: unknown): value is CapabilityState {
  return typeof value === "string" && (CAPABILITY_STATES as readonly string[]).includes(value);
}

/**
 * Coerce anything to a `CapabilityState`.
 *
 * `unknown` is returned for every value that is not exactly one of the three
 * literals, INCLUDING the plausible-looking ones: `true`, `1`, `"yes"`, `null`,
 * `undefined`, a typo like `"support"`. That is deliberate. A permissive coercion
 * here would turn a downstream misconfiguration into an assertion about a
 * provider, which is the one failure mode SPEC §5 rule 7 exists to prevent.
 */
export function toCapabilityState(value: unknown): CapabilityState {
  return isCapabilityState(value) ? value : "unknown";
}

function asTrimmedString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function asFiniteNumberOrNull(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return value;
}

/** 0..1 clamped, `null` preserved. Out-of-range input is a defect, not a value. */
function asUnitIntervalOrNull(value: unknown): number | null {
  const n = asFiniteNumberOrNull(value);
  if (n === null) return null;
  if (n < 0 || n > 1) return null;
  return n;
}

/**
 * Read one property without ever throwing.
 *
 * §23 says a failing dependency must not take the normal path down. A provider
 * record can come from a hand-written object, a JSON config, or a `Proxy`; a
 * getter can throw on any of them. This helper is the only place this module
 * touches foreign input, and it converts a throw into `undefined` plus a
 * recorded field name.
 */
export function readField(target: unknown, key: string): unknown {
  if (target === null || typeof target !== "object") return undefined;
  try {
    return (target as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const s = asTrimmedString(item);
    if (s !== null) out.push(s);
  }
  return out;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

/** An all-`unknown` signal block. Used for every real-provider entry. */
export function unknownSignals(note: string): ProviderSignals {
  return deepFreeze({
    cost: null,
    speed: null,
    strength: null,
    coding: null,
    source: "unknown" as SignalSource,
    note,
  } as ProviderSignals & { note: string });
}

/**
 * An all-`unknown` verification block. `note` is mandatory because a
 * verification record with no reason attached is indistinguishable from a bug.
 */
export function unverified(note: string): ProviderVerification {
  return deepFreeze({ source: "unverified-by-me", note, confirmed: [] as readonly CapabilityKey[] });
}

export interface ProviderNormalization {
  readonly adapter: ProviderAdapter | null;
  readonly reason: string;
  readonly degraded: readonly string[];
}

/**
 * Turn arbitrary input into a frozen, well-formed `ProviderAdapter`.
 *
 * TOTAL and NON-THROWING, which is what §23 demands of a boundary that reads
 * operator configuration: every property is read through {@link readField}, every
 * value is validated against the §17 shape, and anything unusable becomes
 * `null` / `unknown` plus a named entry in `degraded`. The ONE hard failure is
 * a missing or unusable `id`, because a provider with no identity cannot be
 * reported on at all - it comes back as `adapter: null` with a reason, never a
 * throw.
 *
 * Two normalisations are worth calling out because they are the ones that keep
 * §5 rule 7 honest:
 *
 *   1. `verification.confirmed` is intersected with the keys whose state is
 *      actually `supported`. A record that says `streaming: "unsupported"` AND
 *      lists `streaming` in `confirmed` is self-contradictory; the contradiction
 *      is resolved against the claim, not the evidence.
 *   2. `signals.source` is forced to `unknown` when every signal is `null`. A
 *      block that carries numbers but says `unknown` is dishonest in the other
 *      direction, and a block that says `measured-here` with no numbers is
 *      unfalsifiable.
 */
export function normalizeProvider(candidate: unknown, kind?: AdapterKind): ProviderNormalization {
  const degraded: string[] = [];

  if (candidate === null || candidate === undefined) {
    return {
      adapter: null,
      reason: "provider is null/undefined (an adapter that was never registered)",
      degraded,
    };
  }
  if (typeof candidate !== "object") {
    return {
      adapter: null,
      reason: `provider is ${typeof candidate}, expected an object with an id`,
      degraded,
    };
  }

  // `id` is the only field whose absence is fatal.
  let id: string | null = null;
  try {
    id = asTrimmedString((candidate as Record<string, unknown>).id);
  } catch {
    id = null;
    degraded.push("id");
  }
  if (id === null) {
    return { adapter: null, reason: "provider has no usable id; cannot be reported on", degraded };
  }

  const rawName = readField(candidate, "name");
  const name = asTrimmedString(rawName);
  if (name === null) {
    degraded.push("name");
  }

  const rawModels = readField(candidate, "models");
  const models = readStringArray(rawModels);
  if (!Array.isArray(rawModels)) {
    degraded.push("models");
  }

  const rawContext = readField(candidate, "context_limit");
  const context_limit = asFiniteNumberOrNull(rawContext);
  if (rawContext !== undefined && rawContext !== null && context_limit === null) {
    degraded.push("context_limit");
  }

  const rawTtl = readField(candidate, "cache_ttl");
  const cache_ttl = asTrimmedString(rawTtl);
  if (rawTtl !== undefined && rawTtl !== null && cache_ttl === null) {
    degraded.push("cache_ttl");
  }

  const states = {} as Record<CapabilityKey, CapabilityState>;
  for (const key of CAPABILITY_KEYS) {
    const raw = readField(candidate, key);
    const state = toCapabilityState(raw);
    states[key] = state;
    if (raw !== undefined && raw !== null && !isCapabilityState(raw)) {
      degraded.push(key);
    }
  }

  const rawSignals = readField(candidate, "signals");
  const signalValues = {} as Record<SignalKey, number | null>;
  let anySignal = false;
  for (const key of SIGNAL_KEYS) {
    const raw = readField(rawSignals, key);
    const value = asUnitIntervalOrNull(raw);
    signalValues[key] = value;
    if (value !== null) anySignal = true;
    if (raw !== undefined && raw !== null && value === null) {
      degraded.push(`signals.${key}`);
    }
  }
  if (rawSignals !== null && rawSignals !== undefined && typeof rawSignals !== "object") {
    degraded.push("signals");
  }
  // Honesty in both directions: numbers imply a real source, no numbers imply none.
  const declaredSignalSource = oneOf(readField(rawSignals, "source"), SIGNAL_SOURCES, "unknown");
  const signalSource: SignalSource = anySignal ? (declaredSignalSource === "unknown" ? "declared-by-operator" : declaredSignalSource) : "unknown";
  if (declaredSignalSource !== signalSource) {
    degraded.push("signals.source");
  }

  const supported = CAPABILITY_KEYS.filter((key) => states[key] === "supported");
  const rawVerification = readField(candidate, "verification");
  const declaredConfirmed = readStringArray(readField(rawVerification, "confirmed")).filter(
    (key): key is CapabilityKey => (CAPABILITY_KEYS as readonly string[]).includes(key),
  );
  // Rule 1 above: confirmation cannot outlive the claim it confirms.
  const confirmed = declaredConfirmed.filter((key) => supported.includes(key));
  const verificationSource = oneOf(readField(rawVerification, "source"), VERIFICATION_SOURCES, "unverified-by-me");
  const note = asTrimmedString(readField(rawVerification, "note")) ?? "no provenance supplied";
  if (rawVerification === null || rawVerification === undefined) {
    degraded.push("verification");
  }
  if (declaredConfirmed.length !== confirmed.length) {
    degraded.push("verification.confirmed");
  }
  const verification: ProviderVerification = deepFreeze({
    source: verificationSource,
    note,
    confirmed,
  });

  const adapter: ProviderAdapter = deepFreeze({
    id,
    name: name ?? id,
    models,
    context_limit,
    cache_ttl,
    ...states,
    signals: deepFreeze({ ...signalValues, source: signalSource } as ProviderSignals),
    verification,
    adapter_kind: oneOf(readField(candidate, "adapter_kind"), ADAPTER_KINDS, kind ?? "injected"),
    degraded_fields: Object.freeze(Array.from(new Set(degraded))),
  });

  const reason =
    adapter.degraded_fields.length === 0
      ? `provider ${id} is well formed`
      : `provider ${id} accepted with ${adapter.degraded_fields.length} unusable field(s): ${adapter.degraded_fields.join(", ")}`;
  return { adapter, reason, degraded: adapter.degraded_fields };
}

/**
 * Read one three-state field off a capability record, tolerantly.
 *
 * This is the ONLY way `speculative.ts` and `ngram.ts` learn what a provider can
 * do, and it is total: a nullish or malformed record yields `unknown` with a
 * reason, never a throw and never a fabricated `supported`.
 */
export function capabilityStateOf(
  candidate: unknown,
  key: CapabilityKey,
): { state: CapabilityState; reason: string } {
  const { adapter } = normalizeProvider(candidate);
  if (adapter === null) {
    return { state: "unknown", reason: `cannot read ${key}: ${idReason(candidate)}` };
  }
  return { state: adapter[key], reason: `provider ${adapter.id} reports ${key} = ${adapter[key]}` };
}

/** Shared reason string for "there is no provider record here". */
export function idReason(candidate: unknown): string {
  if (candidate === null || candidate === undefined) return "provider is null/undefined";
  const id = readField(candidate, "id");
  const s = asTrimmedString(id);
  return s === null ? "provider has no usable id" : `provider id ${JSON.stringify(s)}`;
}

/** All eight states as a frozen record. The unit of "a capability set". */
export function capabilityStates(capability: ProviderCapability): Readonly<Record<CapabilityKey, CapabilityState>> {
  const out = {} as Record<CapabilityKey, CapabilityState>;
  for (const key of CAPABILITY_KEYS) out[key] = capability[key];
  return Object.freeze(out);
}

// ---------------------------------------------------------------------------
// §15/§16 shared probe machinery
//
// `speculative.ts` and `ngram.ts` differ only in which capability key they ask
// about, so the coercion and the report shape live HERE rather than being
// written twice. Duplicating it would give the two modules two chances to drift,
// and the drift would be invisible until one of them reported `supported` for a
// value nobody declared.
// ---------------------------------------------------------------------------

/** The generic §15/§16 report. Data only; nothing here can execute anything. */
export interface CapabilityReport {
  /** Which capability was asked about. */
  readonly capability: CapabilityKey;
  readonly provider_id: string;
  /** Verbatim from the source, normalised only into the three legal states. */
  readonly state: CapabilityState;
  /**
   * `true` when the caller MUST use the ordinary inference path.
   *
   * `true` for BOTH `unsupported` and `unknown`, and `state` is what tells the
   * two apart. That pairing is the §26 rule made executable: the fallback
   * decision is uniform, the recorded knowledge is not.
   */
  readonly fallback: boolean;
  /** Never empty. */
  readonly reason: string;
  /** `true` when the source actually declared a state, rather than us defaulting. */
  readonly declared: boolean;
}

/**
 * Read a declared capability off a loose object, defensively.
 *
 * `idField` names the identity property (`provider_id` for an adapter) and
 * `stateField` the capability property. Everything is read inside try/catch, so
 * a throwing getter becomes a reason string instead of an exception (§23).
 *
 * `declared` is `false` whenever the value was not one of the three literals. It
 * is the difference between "the backend said `unsupported`" and "we found
 * garbage and called it unknown", which matters when somebody later asks whether
 * a fallback was an informed choice.
 */
export function coerceCapabilityDeclaration(
  source: unknown,
  idField: string,
  stateField: string,
): { provider_id: string; state: CapabilityState; declared: boolean; reason: string } {
  if (source === null || source === undefined) {
    return { provider_id: "", state: "unknown", declared: false, reason: `no ${stateField} adapter was injected` };
  }
  if (typeof source !== "object") {
    return {
      provider_id: "",
      state: "unknown",
      declared: false,
      reason: `adapter is ${typeof source}, expected an object`,
    };
  }
  const record = source as Record<string, unknown>;
  let rawId: unknown;
  let rawState: unknown;
  try {
    rawId = record[idField];
    rawState = record[stateField];
  } catch (error) {
    return {
      provider_id: "",
      state: "unknown",
      declared: false,
      reason: `adapter properties threw on read: ${String(error)}`,
    };
  }
  const provider_id = typeof rawId === "string" && rawId.trim() !== "" ? rawId.trim() : "";
  if (provider_id === "") {
    return {
      provider_id: "",
      state: "unknown",
      declared: false,
      reason: `adapter has no usable ${idField}`,
    };
  }
  const declared = isCapabilityState(rawState);
  return {
    provider_id,
    // NOT `rawState` directly: a typo like "support" or a boolean must never
    // escape as a capability value.
    state: toCapabilityState(rawState),
    declared,
    reason: declared
      ? `adapter for ${provider_id} declares ${stateField} = ${String(rawState)}`
      : `adapter for ${provider_id} declares ${JSON.stringify(rawState)}, which is not one of supported/unsupported/unknown; treated as unknown`,
  };
}

/** Freeze a {@link CapabilityReport}. `fallback` is derived, never passed in. */
export function capabilityReport(
  capability: CapabilityKey,
  provider_id: string,
  state: CapabilityState,
  declared: boolean,
  reason: string,
): CapabilityReport {
  return Object.freeze({
    capability,
    provider_id,
    state,
    fallback: state !== "supported",
    reason,
    declared,
  });
}

/**
 * Keys of `capability` whose state is not `supported`.
 *
 * Deliberately collapses `unsupported` and `unknown` INTO ONE LIST but keeps them
 * distinguishable via {@link capabilityStates}. A caller that needs the
 * difference (SPEC §26: `unknown` must NOT be silently treated as `unsupported`)
 * reads the states; a caller that only needs "cannot rely on this" reads this.
 * Callers that gate on a capability MUST read the states, never this list.
 */
export function unsupportedOrUnknown(capability: ProviderCapability): readonly CapabilityKey[] {
  return Object.freeze(CAPABILITY_KEYS.filter((key) => capability[key] !== "supported"));
}