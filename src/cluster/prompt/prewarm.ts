/**
 * §14 CACHE PREWARMING - an optional capability with no hard dependency
 * (SPEC-3.0-CLUSTER.md §4 order 15).
 *
 * WHAT §14 ASKS FOR, INCLUDING ITS ONE PROHIBITION
 * ------------------------------------------------
 *   Implement it as an OPTIONAL capability.
 *   BlackBird must be able to determine: does the provider support prewarm?
 *   If yes:   project opened -> build stable prefix -> prewarm provider cache
 *   If no:    skip
 *   Do NOT create a provider-specific hard dependency.
 *
 * The prohibition is the design. §14 is satisfied by a module that CAN report a
 * prewarm and that is perfectly usable when it cannot: the interesting paths are
 * the ones where nothing happens.
 *
 * WHY THE FOUR OUTCOMES ARE FOUR AND NOT TWO
 * ------------------------------------------
 * A two-valued "did we prewarm? yes/no" cannot express the case that matters
 * most on a host with no provider access, which is "we asked and did not find
 * out". Collapsing that into `no` would manufacture a fact about the provider,
 * and collapsing it into `yes` would manufacture a different one. So
 * {@link PrewarmOutcome.status} has four values, mutually exclusive and
 * independently reachable:
 *
 *   skipped     nothing was called. A reason, and the capability state that
 *               produced it. Never reported for a failure.
 *   attempted   a prewarm WAS called and its outcome was NOT established. The
 *               executor returned something this module refuses to interpret, or
 *               its acknowledgement could not be read. This is the honest answer
 *               to "we called out and do not know".
 *   succeeded   the executor acknowledged success. That is the executor's OWN
 *               claim, relayed - not an observation of a warm provider cache.
 *   failed      the executor threw, or acknowledged a failure. Reported with the
 *               message. Never reported as a skip.
 *
 * The skip/failure split is the one §14 actually turns on: an operator reading a
 * run log must be able to tell "we chose not to ask" from "we asked and it did
 * not work", because the remediation differs. Both states are tested, and a test
 * asserts the two are never interchangeable for the same underlying cause.
 *
 * WHY `acknowledged_by_executor` IS NOT NAMED `warmed`
 * ---------------------------------------------------
 * There is no path in this repository that reads a provider response, so nothing
 * here can observe a warm cache. The executor is injected; whatever boolean it
 * returns is a declaration by that injected component. Naming the field
 * `acknowledged_by_executor` keeps the claim at the width of the instrument that
 * produced it. `provider_cache_hit` stays `null` on the payload for the same
 * reason as in `canonical.ts`.
 *
 * THE CAPABILITY READ IS §17's, NEVER A PARALLEL VOCABULARY
 * ---------------------------------------------------------
 * `prewarm` state comes from `provider/adapter.ts`'s total `capabilityStateOf`
 * when the caller injects a row, and from `provider/registry.ts`'s
 * `capabilityOfKey` when it names only an id. Both are total and non-throwing, so
 * a `null` adapter, a non-object, a garbage `prewarm` value, or a row whose
 * getter throws all produce `status: "skipped"` with a stated reason and never an
 * exception. §15/§16 get the same guarantee from the same two functions.
 *
 * The shipped registry says `prewarm: "unknown"` for all four real provider ids,
 * because nothing has ever contacted one. So the DEFAULT and overwhelmingly
 * common path on this host is `skipped`, and it is a first-class tested result,
 * not an error path.
 *
 * NO NETWORK, NO SOCKET, NO CLOCK
 * -------------------------------
 * This module opens nothing. It calls a method on an object the caller injected
 * and interprets the return value. There is no `Date`, no timer and no TTL
 * arithmetic: §14 says nothing about expiry, and inventing a cache lifetime for a
 * provider whose `cache_ttl` is `null` would be a claim about that provider.
 */

import { capabilityStateOf } from "../provider/adapter.ts";
import type { CapabilityState } from "../provider/adapter.ts";
import { capabilityOfKey } from "../provider/registry.ts";
import { cacheIdentity } from "./canonical.ts";
import type { LocalPrefixIdentity, PromptPacket } from "./canonical.ts";

/* ========================================================================== */
/* vocabulary                                                                  */
/* ========================================================================== */

/** §14's four outcome states. Closed, and the only values `status` ever takes. */
export const PREWARM_STATUSES = Object.freeze(["skipped", "attempted", "succeeded", "failed"] as const);
export type PrewarmStatus = (typeof PREWARM_STATUSES)[number];

/** Membership test. Tolerant of any input, so a guard can never throw. */
export function isPrewarmStatus(value: unknown): value is PrewarmStatus {
  return typeof value === "string" && (PREWARM_STATUSES as readonly string[]).includes(value);
}

/**
 * Why nothing was called. Closed set, so "skipped" always has a precise cause and
 * a caller can branch on it instead of matching English text.
 *
 *   capability-unsupported  the provider record SAYS it cannot prewarm
 *   capability-unknown      nobody established anything (§26 fallback)
 *   no-packet               no stable prefix was supplied, so there is nothing to
 *                           prewarm - a MISSING DEPENDENCY, reported as §23 wants
 *   no-executor             the capability is supported but no executor was
 *                           injected, so the supported path is simply unavailable
 */
export const PREWARM_SKIP_REASONS = Object.freeze([
  "capability-unsupported",
  "capability-unknown",
  "no-packet",
  "no-executor",
] as const);
export type PrewarmSkipReason = (typeof PREWARM_SKIP_REASONS)[number];

/** Acknowledge vocabulary this module is willing to believe. Deliberately small. */
export const PREWARM_SUCCESS_TOKENS = Object.freeze(["ok", "succeeded", "success", "warmed", "ready", "cached", "done"] as const);
export const PREWARM_FAILURE_TOKENS = Object.freeze(["error", "failed", "failure", "unsupported", "rejected", "refused"] as const);

/* ========================================================================== */
/* the outcome                                                                 */
/* ========================================================================== */

/**
 * The result of one prewarm attempt, or of one decision not to attempt.
 *
 * NEVER omits a reason. Every field that could be mistaken for a provider-side
 * observation is either absent or pinned: there is no `warmed` boolean, no hit
 * counter, and `identity.provider_cache_hit` is always `null`.
 */
export interface PrewarmOutcome {
  readonly status: PrewarmStatus;
  /** §17 registry id, or `""` when the caller named none. Never a lookup by this module. */
  readonly provider_id: string;
  /** §17 three-state `prewarm` value, verbatim. `unknown` never collapses to `unsupported`. */
  readonly capability: CapabilityState;
  /** `true` only when the source actually DECLARED one of the three states. */
  readonly capability_declared: boolean;
  /** Present exactly when `status === "skipped"`. `null` otherwise. */
  readonly skip_reason: PrewarmSkipReason | null;
  /** `true` iff a call was made. Derived from `status`, never passed in. */
  readonly called: boolean;
  /**
   * The executor's own claim, relayed. `true` only for `succeeded`.
   *
   * NOT an observation of a warm provider cache: this repository has no path that
   * reads a provider response, so nothing here can know one exists. The name says
   * whose claim it is.
   */
  readonly acknowledged_by_executor: boolean;
  /** Failure message, or `null`. Non-null only for `failed`. */
  readonly detail: string | null;
  /**
   * The LOCAL identity of the prefix that was, or would have been, prewarmed.
   * Carried so a caller can see WHAT was sent without conflating it with a hit.
   */
  readonly identity: LocalPrefixIdentity | null;
  /** One sentence. Never empty. */
  readonly reason: string;
  /** Every degradation, in order. Never empty when something was skipped or lost. */
  readonly notes: readonly string[];
}

/* ========================================================================== */
/* the injected seam                                                           */
/* ========================================================================== */

/**
 * The payload handed to an injected executor.
 *
 * Carries the stable prefix and the LOCAL identity, and repeats
 * `provider_cache_hit: null` so that nothing crossing this boundary can be read
 * as a cache hit either. It is a data record; there is no response type here,
 * because this module does not interpret provider responses - it interprets a
 * JavaScript return value.
 */
export interface PrewarmPayload {
  readonly kind: "prewarm-payload";
  readonly provider_id: string;
  readonly static_prefix: string;
  readonly static_segments: readonly { readonly kind: string; readonly text: string }[];
  /** The local digest. Never a provider cache key. */
  readonly local_digest: string;
  readonly provider_cache: CapabilityState;
  /** ALWAYS `null`. See `canonical.ts` for why this cannot be anything else. */
  readonly provider_cache_hit: null;
  readonly note: string;
}

/**
 * The provider-side prewarm seam.
 *
 * `prewarm` returns `unknown` on purpose: real adapters will disagree about the
 * shape of an acknowledgement, and this module's job is to classify whatever
 * comes back into four states rather than to impose an interface that a future
 * real adapter cannot satisfy. A test injects a fake; nothing in this repository
 * implements a real one, because there is nothing to implement against.
 */
export interface PrewarmExecutor {
  readonly provider_id?: string;
  prewarm(payload: PrewarmPayload): unknown;
}

/** Input to {@link prewarm}. Everything except `provider_id` is optional. */
export interface PrewarmRequest {
  /** §17 registry id. Only used to read `capabilityOfKey` when no row is given. */
  readonly provider_id?: unknown;
  /** A §17 capability row. When present it WINS over the registry, always. */
  readonly capability?: unknown;
  /** The stable prefix to prewarm. Absent means there is nothing to prewarm. */
  readonly packet?: PromptPacket | null | undefined;
  /** The injected provider-side step. Absent means the supported path is unavailable. */
  readonly executor?: PrewarmExecutor | null | undefined;
}

/* ========================================================================== */
/* acknowledgement classification                                              */
/* ========================================================================== */

/** The three classes an executor's return value can fall into. */
export type PrewarmAckClass = "success" | "failure" | "unestablished";

/**
 * Classify whatever an executor returned.
 *
 * TOTAL and NON-THROWING: a primitive, `null`, an array, an object with none of
 * the recognised keys, and an object whose getter throws are all handled, and the
 * last of those becomes `unestablished` rather than an exception. §23 says a
 * failing dependency must not become a single point of failure, and an
 * acknowledgement object is exactly a dependency this module does not own.
 *
 * Belief is deliberately conservative. Recognised booleans and words are honoured;
 * an unrecognised value is NOT optimistically read as success, because that would
 * turn "we did not understand the answer" into "the cache is warm".
 */
export function classifyPrewarmAck(
  value: unknown,
): { klass: PrewarmAckClass; detail: string | null; note: string | null } {
  if (value === true) return { klass: "success", detail: null, note: null };
  if (value === false) return { klass: "failure", detail: null, note: "executor returned false" };
  if (value === null || value === undefined) {
    return {
      klass: "unestablished",
      detail: null,
      note: `executor returned ${value === null ? "null" : "undefined"}`,
    };
  }
  if (typeof value === "string") {
    const token = value.trim().toLowerCase();
    if ((PREWARM_SUCCESS_TOKENS as readonly string[]).includes(token)) return { klass: "success", detail: null, note: null };
    if ((PREWARM_FAILURE_TOKENS as readonly string[]).includes(token)) {
      return { klass: "failure", detail: `executor returned ${JSON.stringify(value)}`, note: null };
    }
    return {
      klass: "unestablished",
      detail: null,
      note: `executor returned the unrecognised string ${JSON.stringify(value)}`,
    };
  }
  if (typeof value !== "object") {
    return {
      klass: "unestablished",
      detail: null,
      note: `executor returned ${typeof value}, which is not an acknowledgement this module can read`,
    };
  }

  // Read defensively: an acknowledgement object is foreign input.
  let ok: unknown;
  let warmed: unknown;
  let state: unknown;
  let error: unknown;
  try {
    const record = value as Record<string, unknown>;
    ok = record["ok"];
    warmed = record["warmed"];
    state = record["status"] ?? record["state"];
    error = record["error"];
  } catch (thrown) {
    return { klass: "unestablished", detail: null, note: `acknowledgement properties threw on read: ${String(thrown)}` };
  }

  if (ok === true || warmed === true) return { klass: "success", detail: null, note: null };
  // An explicit false is a failure, and any message it carries is RELAYED: dropping a backend's own error text would leave the operator with nothing to act on.
  if (ok === false || warmed === false) {
    const carried = typeof error === "string" && error.trim() !== "" ? error : null;
    return { klass: "failure", detail: carried ?? "acknowledgement reported false", note: "acknowledgement reported false" };
  }
  if (typeof state === "string") {
    const token = state.trim().toLowerCase();
    if ((PREWARM_SUCCESS_TOKENS as readonly string[]).includes(token)) return { klass: "success", detail: null, note: null };
    if ((PREWARM_FAILURE_TOKENS as readonly string[]).includes(token)) {
      return { klass: "failure", detail: `acknowledgement status ${JSON.stringify(state)}`, note: null };
    }
  }
  if (typeof error === "string" && error.trim() !== "") return { klass: "failure", detail: error, note: null };
  if (error !== null && error !== undefined) {
    return { klass: "failure", detail: `acknowledgement carried an error: ${String(error)}`, note: null };
  }
  return { klass: "unestablished", detail: null, note: "acknowledgement carried no field this module recognises" };
}

/* ========================================================================== */
/* the entry point                                                             */
/* ========================================================================== */

function freezeOutcome(outcome: PrewarmOutcome): PrewarmOutcome {
  Object.freeze(outcome.notes);
  return Object.freeze(outcome);
}

/** `status` is the input; `called` and `acknowledged_by_executor` are DERIVED. */
function build(
  status: PrewarmStatus,
  fields: Omit<PrewarmOutcome, "status" | "called" | "acknowledged_by_executor" | "notes">,
  notes: readonly string[],
): PrewarmOutcome {
  return freezeOutcome({
    status,
    // Derived, never supplied: an outcome cannot claim it did not call, and
    // cannot claim an acknowledgement without a success.
    called: status !== "skipped",
    acknowledged_by_executor: status === "succeeded",
    ...fields,
    notes: Object.freeze([...notes]),
  });
}

/** §17 capability read. An injected row wins; otherwise the id is looked up. */
function readPrewarmCapability(request: PrewarmRequest): {
  provider_id: string;
  state: CapabilityState;
  declared: boolean;
  reason: string;
} {
  const named = typeof request?.provider_id === "string" ? request.provider_id.trim() : "";
  const row = request?.capability;
  if (row === undefined || row === null) {
    const lookup = capabilityOfKey(named, "prewarm");
    return {
      provider_id: named,
      state: lookup.state,
      declared: lookup.found && lookup.state !== "unknown",
      reason: lookup.reason,
    };
  }
  const read = capabilityStateOf(row, "prewarm");
  // The row's own id when it has a usable one, else the id the caller named.
  let rowId = "";
  try {
    const id = (row as Record<string, unknown>)["id"];
    if (typeof id === "string" && id.trim() !== "") rowId = id.trim();
  } catch {
    rowId = "";
  }
  return {
    provider_id: rowId || named,
    state: read.state,
    declared: read.state !== "unknown",
    reason: read.reason,
  };
}

/** Display helper, so a `""` id never renders as `""` in a reason string. */
function labelOf(providerId: string): string {
  return providerId === "" ? "<unnamed>" : JSON.stringify(providerId);
}

/**
 * §14 prewarm.
 *
 * NEVER THROWS. A missing packet, a missing executor, a `null` adapter, a garbage
 * capability value, a row whose getter throws, a non-function `prewarm`, and an
 * executor that throws on the call are seven different degradations and all seven
 * come back as a {@link PrewarmOutcome} whose `reason` names which one happened.
 * §14's "do not create a provider-specific hard dependency" is satisfied by making
 * the dependency optional at the type level AND by making its failure a value
 * rather than an exception.
 *
 * The order of the checks is the order §14 gives: capability first, then the
 * prefix, then the executor. A capability of `unknown` or `unsupported` skips
 * without ever touching the packet, which is what makes the no-caching default
 * path cheap on a host where every provider is `unknown`.
 */
export function prewarm(request: PrewarmRequest = {}): PrewarmOutcome {
  const notes: string[] = [];
  const capability = readPrewarmCapability(request ?? {});
  const { provider_id, state, declared, reason: capabilityReason } = capability;
  notes.push(capabilityReason);

  const common = {
    provider_id,
    capability: state,
    capability_declared: declared,
    identity: null as LocalPrefixIdentity | null,
  };

  // 1. Capability check. §26: `unsupported -> clean fallback` AND
  //    `unknown -> clean fallback`, both recorded, never conflated.
  if (state !== "supported") {
    const skip_reason: PrewarmSkipReason = state === "unsupported" ? "capability-unsupported" : "capability-unknown";
    notes.push(
      state === "unsupported"
        ? "the provider record states it cannot prewarm; skipping without calling anything (TASK.md §14: if not, skip)"
        : "nobody established whether this provider can prewarm; skipping without calling anything (TASK.md §26: unknown -> clean fallback)",
    );
    return build(
      "skipped",
      { ...common, skip_reason, detail: null, reason: `skipped (${skip_reason}) for provider ${labelOf(provider_id)}: ${capabilityReason}` },
      notes,
    );
  }

  // 2. The prefix. §14: "project opened -> build stable prefix -> prewarm".
  //    No prefix means nothing to prewarm: a MISSING DEPENDENCY, reported.
  const packet: unknown = request?.packet ?? null;
  if (packet === null || typeof packet !== "object" || (packet as { kind?: unknown }).kind !== "prompt-packet") {
    notes.push("no PromptPacket was supplied, so there is no stable prefix to prewarm; the injected dependency is missing");
    return build(
      "skipped",
      {
        ...common,
        skip_reason: "no-packet",
        detail: null,
        reason: `skipped (no-packet) for provider ${labelOf(provider_id)}: no stable prefix was available to prewarm`,
      },
      notes,
    );
  }

  let identity: LocalPrefixIdentity;
  try {
    identity = cacheIdentity(packet as PromptPacket);
  } catch (thrown) {
    // A malformed packet cannot be digested. Degrade rather than propagate: the
    // caller's project-open path must continue.
    notes.push(`the packet could not be digested locally: ${String(thrown)}`);
    return build(
      "skipped",
      {
        ...common,
        skip_reason: "no-packet",
        detail: String(thrown),
        reason: `skipped (no-packet) for provider ${labelOf(provider_id)}: the supplied packet has no usable static prefix`,
      },
      notes,
    );
  }

  const withIdentity = { ...common, provider_id: identity.provider_id || provider_id, identity };

  // 3. The executor. Supported capability with no injected step: the supported
  //    path is simply not available here, which is a skip and NOT a failure.
  const executor: unknown = request?.executor ?? null;
  let call: ((payload: PrewarmPayload) => unknown) | null = null;
  if (executor !== null && typeof executor === "object") {
    // Read `prewarm` inside try/catch: a getter that throws is a dependency
    // failure and must not become an exception escaping this function.
    try {
      const candidate = (executor as { prewarm?: unknown }).prewarm;
      if (typeof candidate === "function") call = candidate as (payload: PrewarmPayload) => unknown;
    } catch (thrown) {
      notes.push(`reading the executor's prewarm method threw: ${String(thrown)}`);
    }
  }
  if (call === null) {
    notes.push("the capability is supported but no prewarm executor was injected; the provider-specific step is unavailable");
    return build(
      "skipped",
      {
        ...withIdentity,
        skip_reason: "no-executor",
        detail: null,
        reason: `skipped (no-executor) for provider ${labelOf(withIdentity.provider_id)}: nothing is able to perform the prewarm on this host`,
      },
      notes,
    );
  }

  const payload: PrewarmPayload = Object.freeze({
    kind: "prewarm-payload",
    provider_id: withIdentity.provider_id,
    static_prefix: (packet as PromptPacket).static_prefix,
    static_segments: (packet as PromptPacket).static_segments,
    local_digest: identity.local_digest,
    provider_cache: identity.provider_cache,
    provider_cache_hit: null,
    note: identity.note,
  });

  // 4. The call. A throwing executor is a FAILURE, reported - never a skip, and
  //    never allowed to escape and take the project-open path with it (§23).
  let raw: unknown;
  try {
    raw = call(payload);
  } catch (thrown) {
    const message = thrown instanceof Error ? thrown.message : String(thrown);
    notes.push(`the injected executor threw; reported as a failure and NOT as a skip: ${message}`);
    return build(
      "failed",
      {
        ...withIdentity,
        skip_reason: null,
        detail: `prewarm executor threw: ${message}`,
        reason: `failed for provider ${labelOf(withIdentity.provider_id)}: the injected executor threw`,
      },
      notes,
    );
  }

  const ack = classifyPrewarmAck(raw);
  if (ack.note !== null) notes.push(ack.note);

  if (ack.klass === "success") {
    return build(
      "succeeded",
      {
        ...withIdentity,
        skip_reason: null,
        detail: null,
        reason:
          `prewarm executor for provider ${labelOf(withIdentity.provider_id)} acknowledged success for local identity ` +
          `${identity.local_digest.slice(0, 12)}; this relays the executor's own claim and is not an observation of a provider-side cache`,
      },
      notes,
    );
  }

  if (ack.klass === "failure") {
    return build(
      "failed",
      {
        ...withIdentity,
        skip_reason: null,
        detail: ack.detail ?? "prewarm executor reported failure",
        reason: `failed for provider ${labelOf(withIdentity.provider_id)}: the injected executor reported failure`,
      },
      notes,
    );
  }

  return build("attempted", { ...withIdentity, skip_reason: null, detail: ack.detail,
    reason: "attempted for provider " + labelOf(withIdentity.provider_id) + ": called, acknowledgement unestablished" }, notes);
}
