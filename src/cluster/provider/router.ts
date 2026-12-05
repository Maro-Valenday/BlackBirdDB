/**
 * §18 PROVIDER ROUTER - policy-based, configurable, model-agnostic.
 *
 * WHAT §18 ASKS FOR
 * -----------------
 * Policy-based routing with six conditional branches:
 *
 *   simple task          -> cheapest/fastest suitable provider
 *   coding task          -> best coding provider
 *   reasoning task       -> strongest available provider
 *   verification         -> independent provider/model
 *   high-confidence task -> single call
 *   high-risk task       -> multi-model + verifier
 *
 * plus three constraints that matter more than the branches:
 *
 *   Provider selection must be configurable.
 *   Do not bind the Cluster to a concrete model.
 *   Providers must connect through ONE adapter interface.
 *
 * THE DESIGN THAT SATISFIES ALL THREE AT ONCE
 * -------------------------------------------
 * The router knows NO provider by name and no model by name. It reads four numeric
 * signals (cost, speed, strength, coding; all 0..1) and eight capability states,
 * both supplied BY THE CALLER - from the frozen `PROVIDER_REGISTRY` (whose real
 * rows are all-`unknown`, so nothing is ever claimed) or from injected fakes. A
 * provider is not "best at coding" because this file says so; it is best at
 * coding because its row carries the highest `coding` signal among eligible
 * rows. That makes the last three §18 lines true by construction, not by
 * discipline.
 *
 * WHERE THE POLICY LIVES, AND WHY IT IS CONFIGURATION
 * ---------------------------------------------------
 * `ROUTING_WEIGHTS` is one deep-frozen object mapping each task class to an
 * ORDERED list of (signal, direction) preferences; `routingConfigOf()` merges an
 * optional override into a frozen snapshot AT CALL TIME. Nothing is hard-coded in
 * the comparison: the loop walks whatever list the snapshot carries. A test
 * overrides one entry and watches the choice change, which is the only honest
 * proof that the policy is data. `routingOverrideFromEnv()` is the same seam by
 * another door (SPEC §5 rule 6 asks for an env/override path), and it degrades
 * like every other boundary here: junk is ignored, not fatal.
 *
 * VERIFICATION INDEPENDENCE, AND ITS HONEST FAILURE MODE
 * -----------------------------------------------------
 * §18 wants an "independent provider/model". The hard part is not excluding the
 * producer - it is what happens when the producer is the ONLY provider. The
 * tempting answer is to route back to the producer and say nothing. That is a lie
 * told to the caller in a field called `independence`.
 *
 * So `RoutingDecision.independence` is one of three declared values, never a
 * boolean that could be silently wrong:
 *
 *   "independent"   a different provider was chosen
 *   "not-required"  the task class does not ask for independence
 *   "unavailable"   independence was required and could NOT be met
 *
 * `unavailable` still returns a usable decision: it falls back to the strongest
 * remaining provider and says in `reason` that the verification is NOT
 * independent. A degraded answer with a stated reason is what §23 requires; a
 * fabricated "independent" is what §26 forbids.
 *
 * §23 graceful degradation is structural: `route()` is TOTAL. A throwing adapter,
 * a missing adapter, an empty model list, a candidate set where nothing has the
 * deciding signal measured - all yield a defined `RoutingDecision` with
 * `degraded: true` and reasons. It never throws, so routing can never be the
 * single point of failure.
 *
 * Pure: no database, no clock, no randomness, no module-level mutable state.
 * Imports `./adapter.ts` and `./registry.ts` only - both in this package, neither
 * reaching core (SPEC §5 rule 1).
 */

import { CAPABILITY_KEYS, deepFreeze, normalizeProvider } from "./adapter.ts";
import type { CapabilityKey, ProviderAdapter, ProviderCapability } from "./adapter.ts";
import { PROVIDER_REGISTRY } from "./registry.ts";

/** The six §18 branches, closed, so a test can enumerate what must be covered. */
export const TASK_CLASSES = [
  "simple",
  "coding",
  "reasoning",
  "verification",
  "high-confidence",
  "high-risk",
] as const;
export type TaskClass = (typeof TASK_CLASSES)[number];

/** Preference direction for one signal. */
export type SignalDirection = "higher-is-better" | "lower-is-better";

/** The four ranking signals, all 0..1 unit interval. */
export type SignalName = "cost" | "speed" | "strength" | "coding";

/** One ordered preference: compare `signal` in `direction`. */
export type SignalPreference = readonly [signal: SignalName, direction: SignalDirection];

/** Only `high-risk` fans out; every other class is a single call. */
export const TASK_STRATEGY: Readonly<Record<TaskClass, "single" | "multi-model">> = Object.freeze({
  simple: "single",
  coding: "single",
  reasoning: "single",
  verification: "single",
  "high-confidence": "single",
  "high-risk": "multi-model",
});

const SIMPLE_PREFS: readonly SignalPreference[] = [["cost", "lower-is-better"], ["speed", "higher-is-better"]];
const INDEP_PREFS: readonly SignalPreference[] = [["strength", "higher-is-better"], ["speed", "higher-is-better"]];
const REASON_PREFS: readonly SignalPreference[] = [["strength", "higher-is-better"], ["speed", "higher-is-better"], ["cost", "lower-is-better"]];
const CODING_PREFS: readonly SignalPreference[] = [["coding", "higher-is-better"], ["strength", "higher-is-better"], ["cost", "lower-is-better"]];

/**
 * THE POLICY. One deep-frozen object; each entry is an ORDERED preference list,
 * compared lexicographically, so the first signal that differs decides.
 * `cost` is lower-is-better, the rest higher-is-better. `simple` leads with
 * cost (cheapest/fastest); `reasoning` leads with strength and puts cost last.
 */
export const ROUTING_WEIGHTS = deepFreeze({
  simple: SIMPLE_PREFS,
  coding: CODING_PREFS,
  reasoning: REASON_PREFS,
  verification: INDEP_PREFS,
  "high-confidence": INDEP_PREFS,
  "high-risk": INDEP_PREFS,
});

export type EnvBag = Record<string, string | undefined>;

/** Env var carrying a JSON RoutingOverride. One variable, so it cannot half-apply. */
export const ROUTING_OVERRIDE_ENV = "BLACKBIRD_ROUTING";

export interface RoutingOverride {
  /** Replaces the preference list for these classes only. */
  readonly weights?: Partial<Record<TaskClass, readonly SignalPreference[]>>;
  /** Producers in a `high-risk` fan-out (default 2, minimum 1). */
  readonly highRiskPanelSize?: number;
  /** `false` lets verification reuse the producer. Default `true`. */
  readonly requireIndependentVerifier?: boolean;
  /** Name a provider per task class; overrides the preference walk. */
  readonly pin?: Partial<Record<TaskClass, string>>;
}

export interface RoutingConfig {
  readonly weights: Readonly<Record<TaskClass, readonly SignalPreference[]>>;
  readonly highRiskPanelSize: number;
  readonly requireIndependentVerifier: boolean;
  readonly pin: Readonly<Record<TaskClass, string | null>>;
}

/** Pins resolved to a frozen record with every class present. */
function pinsOf(override?: Partial<Record<TaskClass, string>> | null): RoutingConfig["pin"] {
  const out: Record<TaskClass, string | null> = {
    simple: null,
    coding: null,
    reasoning: null,
    verification: null,
    "high-confidence": null,
    "high-risk": null,
  };
  if (override === undefined || override === null) return Object.freeze(out);
  for (const taskClass of TASK_CLASSES) {
    const value = override[taskClass];
    if (typeof value === "string" && value.trim() !== "") out[taskClass] = value.trim();
  }
  return Object.freeze(out);
}

/**
 * Resolve the effective configuration for one call.
 *
 * Reads `ROUTING_WEIGHTS` at CALL TIME, every call, as `scoring.ts`'s
 * `weightsOf()` does - the seam that turns "policy is configuration" from a
 * comment into an observable fact. The result is a frozen snapshot, so a caller
 * cannot mutate the global by holding a reference to it.
 */
export function routingConfigOf(override?: RoutingOverride | null): RoutingConfig {
  const overrideWeights = override?.weights ?? {};
  const weights = {} as Record<TaskClass, readonly SignalPreference[]>;
  for (const taskClass of TASK_CLASSES) {
    const candidate = overrideWeights[taskClass];
    weights[taskClass] =
      Array.isArray(candidate) && candidate.length > 0
        ? Object.freeze([...(candidate as readonly SignalPreference[])])
        : ROUTING_WEIGHTS[taskClass];
  }
  const rawPanel = override?.highRiskPanelSize;
  const panel = typeof rawPanel === "number" && Number.isFinite(rawPanel) && rawPanel >= 1 ? Math.floor(rawPanel) : 2;
  const requireIndependent =
    typeof override?.requireIndependentVerifier === "boolean" ? override.requireIndependentVerifier : true;
  return deepFreeze({
    weights: weights as Readonly<Record<TaskClass, readonly SignalPreference[]>>,
    highRiskPanelSize: panel,
    requireIndependentVerifier: requireIndependent,
    pin: pinsOf(override?.pin),
  } as RoutingConfig);
}

function validPreference(value: unknown): value is SignalPreference {
  if (!Array.isArray(value) || value.length !== 2) return false;
  const signal = value[0];
  const direction = value[1];
  return (
    (signal === "cost" || signal === "speed" || signal === "strength" || signal === "coding") &&
    (direction === "higher-is-better" || direction === "lower-is-better")
  );
}

/**
 * The override path, from an environment bag.
 *
 * One JSON blob rather than a dozen variables, because a half-applied routing
 * policy is worse than none: a policy that changed `simple` but not `high-risk`
 * would look configured while behaving like the default. Junk is IGNORED, not
 * fatal (23): malformed JSON, a malformed preference list or a non-object yields
 * the defaults plus a reason, never a throw.
 */
export function routingOverrideFromEnv(env: EnvBag = {}): { override: RoutingOverride | null; reason: string } {
  const raw = env[ROUTING_OVERRIDE_ENV];
  if (raw === undefined || raw.trim() === "") {
    return { override: null, reason: `${ROUTING_OVERRIDE_ENV} unset; using default routing policy` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { override: null, reason: `${ROUTING_OVERRIDE_ENV} is not valid JSON (${String(error)}); using defaults` };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { override: null, reason: `${ROUTING_OVERRIDE_ENV} is not a JSON object; using defaults` };
  }
  const record = parsed as Record<string, unknown>;
  const weightsIn = record.weights;
  const weights: Partial<Record<TaskClass, readonly SignalPreference[]>> = {};
  let skipped = 0;
  if (weightsIn !== null && typeof weightsIn === "object" && !Array.isArray(weightsIn)) {
    for (const taskClass of TASK_CLASSES) {
      const value = (weightsIn as Record<string, unknown>)[taskClass];
      if (value === undefined) continue;
      if (!Array.isArray(value) || value.length === 0 || !value.every(validPreference)) {
        skipped += 1;
        continue;
      }
      weights[taskClass] = value as readonly SignalPreference[];
    }
  }
  const pin: Partial<Record<TaskClass, string>> = {};
  const pinIn = record.pin;
  if (pinIn !== null && typeof pinIn === "object" && !Array.isArray(pinIn)) {
    for (const taskClass of TASK_CLASSES) {
      const value = (pinIn as Record<string, unknown>)[taskClass];
      if (typeof value === "string" && value.trim() !== "") pin[taskClass] = value.trim();
    }
  }
  const panel = record.highRiskPanelSize;
  const flag = record.requireIndependentVerifier;
  const override: RoutingOverride = {
    weights,
    highRiskPanelSize:
      typeof panel === "number" && Number.isFinite(panel) && panel >= 1 ? Math.floor(panel) : undefined,
    requireIndependentVerifier: typeof flag === "boolean" ? flag : undefined,
    pin,
  };
  const reason =
    skipped > 0
      ? `${ROUTING_OVERRIDE_ENV} applied with ${skipped} malformed weight list(s) ignored`
      : `${ROUTING_OVERRIDE_ENV} applied`;
  return { override, reason };
}

/** One chosen provider, with the evidence for the choice attached. */
export interface RouteTarget {
  readonly provider_id: string;
  /** First declared model, or `null` when the row declares none. */
  readonly model: string | null;
  /** The row as routed. Frozen. */
  readonly capability: ProviderCapability;
  /** Why this one: the preference walk, or a pin, in words. */
  readonly reason: string;
}

/** What §18 calls a verification target; see the independence contract above. */
export type IndependenceVerdict = "independent" | "not-required" | "unavailable";

export interface RoutingDecision {
  readonly task: TaskClass;
  /** `single` for five classes, `multi-model` for `high-risk`. */
  readonly strategy: "single" | "multi-model";
  /** Producers: one entry, or `highRiskPanelSize` entries for `high-risk`. */
  readonly targets: readonly RouteTarget[];
  /** The verifier for `verification` and `high-risk`; `null` elsewhere. */
  readonly verifier: RouteTarget | null;
  /** Three declared values, never a boolean that could be silently wrong. */
  readonly independence: IndependenceVerdict;
  /** `true` when anything fell back, was excluded, or could not be ranked. */
  readonly degraded: boolean;
  /** One sentence naming what happened. Never empty. */
  readonly reason: string;
  /** Every exclusion and fallback, in order. Never empty when degraded. */
  readonly notes: readonly string[];
  /** The policy actually used, so a decision can be reproduced. */
  readonly config: RoutingConfig;
}

export interface RouteRequest {
  readonly task: TaskClass;
  /** The provider that produced the answer under verification. */
  readonly producedBy?: string | null;
  /** Candidate rows. Defaults to the frozen shipped registry. */
  readonly candidates?: readonly unknown[];
  /** Capabilities the caller needs; a row marked `unsupported` is excluded. */
  readonly requires?: readonly CapabilityKey[];
}

/** A row plus whether it survived normalization. */
interface Candidate {
  readonly adapter: ProviderAdapter;
  readonly degraded: readonly string[];
}

/**
 * Normalize a candidate list into routable rows, recording every rejection.
 *
 * A missing adapter, a nullish entry, a non-object, an object with no id: each
 * becomes a note, never an exception. That is the 23 requirement applied at the
 * boundary that reads configuration, which is the only place it can be applied
 * cheaply.
 */
function candidatesOf(request: RouteRequest, notes: string[]): Candidate[] {
  const source = Array.isArray(request?.candidates) ? (request.candidates as readonly unknown[]) : PROVIDER_REGISTRY;
  const out: Candidate[] = [];
  const seen = new Set<string>();
  for (const entry of source) {
    const { adapter, degraded, reason } = normalizeProvider(entry);
    if (adapter === null) {
      notes.push(`candidate rejected: ${reason}`);
      continue;
    }
    if (seen.has(adapter.id)) {
      notes.push(`candidate ${adapter.id} appears more than once; the later row was ignored`);
      continue;
    }
    seen.add(adapter.id);
    if (degraded.length > 0) notes.push(`candidate ${adapter.id} accepted with degraded fields: ${degraded.join(", ")}`);
    out.push({ adapter, degraded: degraded.slice() });
  }
  return out;
}

/**
 * Lexicographic comparison over an ORDERED preference list.
 *
 * `null` (never measured) loses against every number, and only ever against the
 * signal being compared - it is not treated as 0 and it is not treated as
 * infinity. Both would be a fabricated measurement. A missing signal means the
 * router cannot claim this provider wins on this axis, which is what pushes the
 * decision into `degraded` rather than a silent pick.
 */
function better(
  a: ProviderAdapter,
  b: ProviderAdapter,
  prefs: readonly SignalPreference[],
): "a" | "b" {
  for (const [signal, direction] of prefs) {
    const av = a.signals[signal];
    const bv = b.signals[signal];
    if (av === null && bv === null) continue;
    if (av === null) return "b";
    if (bv === null) return "a";
    if (av === bv) continue;
    const aBetter = direction === "higher-is-better" ? av > bv : av < bv;
    return aBetter ? "a" : "b";
  }
  // Fully tied on every measured axis: stable by id so the decision is
  // reproducible rather than dependent on array order.
  return a.id < b.id ? "a" : "b";
}

/** Sort descending by the preference walk. Returns a new array; input untouched. */
function ranked(candidates: readonly Candidate[], prefs: readonly SignalPreference[]): Candidate[] {
  const out = candidates.slice();
  out.sort((x, y) => (better(x.adapter, y.adapter, prefs) === "a" ? -1 : 1));
  return out;
}

/** How many leading candidates are missing the FIRST deciding signal. */
function unmeasuredLeading(candidates: readonly Candidate[], prefs: readonly SignalPreference[]): number {
  const first = prefs[0];
  if (first === undefined) return 0;
  const [signal] = first;
  return candidates.filter((c) => c.adapter.signals[signal] === null).length;
}

function targetOf(adapter: ProviderAdapter, reason: string): RouteTarget {
  const model = adapter.models.length > 0 ? adapter.models[0] : null;
  return Object.freeze({
    provider_id: adapter.id,
    model,
    capability: adapter,
    reason,
  });
}

/** An empty decision, used only when there is genuinely nothing to route to. */
function emptyDecision(task: TaskClass, config: RoutingConfig, reason: string, notes: readonly string[]): RoutingDecision {
  return Object.freeze({
    task,
    strategy: TASK_STRATEGY[task],
    targets: Object.freeze([]),
    verifier: null,
    independence: task === "verification" || task === "high-risk" ? "unavailable" : "not-required",
    degraded: true,
    reason,
    notes: Object.freeze([...notes]),
    config,
  });
}

/**
 * §18 ROUTE. TOTAL, pure, configurable, provider-agnostic.
 *
 * The six branches, and what each one actually does here:
 *
 *   simple            cheapest, then fastest. Fan-out: one.
 *   coding            highest `coding`, then `strength`, then cheapest.
 *   reasoning         highest `strength`, then fastest, then cheapest.
 *   high-confidence   ONE call. Highest `strength`, then fastest. No verifier:
 *                     the branch is about not spending a second call.
 *   verification      one call to a provider OTHER THAN `producedBy`, if one
 *                     exists; independence is reported, never assumed.
 *   high-risk         `highRiskPanelSize` producers PLUS an independent verifier.
 *
 * `requires` excludes a candidate whose capability is `unsupported`. A candidate
 * whose capability is `unknown` is NOT excluded - that would treat "we have not
 * checked" as "it cannot", which is the specific collapse 26 forbids. The
 * candidate stays eligible and the unknown is recorded in `notes`, so the caller
 * can see that the choice rests on an unverified capability.
 *
 * Never throws: any input produces a defined decision.
 */
export function route(request: RouteRequest, override?: RoutingOverride | null): RoutingDecision {
  const config = routingConfigOf(override);
  // An unknown or missing task class is NOT fatal: it falls back to the cheapest
  // branch and says so, because a router that throws on a bad enum value is a
  // single point of failure (SPEC §23).
  const task: TaskClass = (TASK_CLASSES as readonly string[]).includes(request?.task)
    ? (request.task as TaskClass)
    : "simple";
  const notes: string[] = [];
  if (task !== request?.task) {
    notes.push(`unknown task class ${JSON.stringify(request?.task)}; treated as "simple"`);
  }
  const prefs = config.weights[task];

  let pool = candidatesOf(request, notes);
  if (pool.length === 0) {
    return emptyDecision(task, config, "no routable provider candidates were supplied", notes);
  }

  const requires = Array.isArray(request?.requires) ? (request.requires as readonly CapabilityKey[]) : [];
  if (requires.length > 0) {
    const kept: Candidate[] = [];
    for (const candidate of pool) {
      const blocking = requires.filter((key) => candidate.adapter[key] === "unsupported");
      const unknown = requires.filter((key) => candidate.adapter[key] === "unknown");
      if (blocking.length > 0) {
        notes.push(`candidate ${candidate.adapter.id} excluded: ${blocking.join(", ")} reported unsupported`);
        continue;
      }
      if (unknown.length > 0) {
        notes.push(
          `candidate ${candidate.adapter.id} retained on unconfirmed capability: ${unknown.join(", ")} is unknown`,
        );
      }
      kept.push(candidate);
    }
    if (kept.length === 0) {
      return emptyDecision(task, config, `every candidate was excluded by requires=${requires.join(",")}`, notes);
    }
    pool = kept;
  }

  const missing = unmeasuredLeading(pool, prefs);
  if (missing > 0) {
    notes.push(
      `${missing} of ${pool.length} candidate(s) have no measured ${prefs[0][0]}; ranking those rows is a guess`,
    );
  }
  if (pool.every((c) => c.adapter.models.length === 0)) {
    notes.push("no candidate declares a model; each target is provider-level with model = null");
  }
  // A CHOOSEN row without models is a degradation of THIS decision, even when
  // other candidates have models: the caller receives `model: null` and has to
  // resolve the model itself. That has to be visible, so it is recorded against
  // the rows that are actually selected rather than against the whole pool.
  const noteModelless = (rows: readonly Candidate[], role: string): void => {
    for (const row of rows) {
      if (row.adapter.models.length === 0) {
        notes.push(`${role} ${row.adapter.id} declares no model; its target.model is null`);
      }
    }
  };

  const ordered = ranked(pool, prefs);

  // A pin wins outright, which is what makes provider selection configuration
  // rather than policy. A pin naming a provider that is not in the pool is
  // recorded and then ignored, because silently substituting a different
  // provider for an explicit request would be worse than degrading.
  const pinnedId = config.pin[task];
  if (pinnedId !== null) {
    const pinned = ordered.find((c) => c.adapter.id === pinnedId);
    if (pinned === undefined) {
      notes.push(`pin ${JSON.stringify(pinnedId)} for ${task} is not among the candidates; ignored`);
    } else {
      notes.push(`task ${task} pinned to provider ${pinnedId} by configuration`);
      return singleDecision(task, config, pinned, true, notes, `pinned to ${pinnedId} by configuration`);
    }
  }

  const needsIndependent = task === "verification" || task === "high-risk";
  const producerId = typeof request?.producedBy === "string" && request.producedBy.trim() !== ""
    ? request.producedBy.trim()
    : null;

  if (task === "verification") {
    const independent = ordered.filter((c) => c.adapter.id !== producerId);
    if (config.requireIndependentVerifier && independent.length > 0) {
      const chosen = independent[0];
      notes.push(
        `verification routed away from producer ${producerId ?? "(none given)"} to ${chosen.adapter.id}`,
      );
      // `producerId === null` means nothing was recorded to be different FROM, so
      // independence was not demonstrated even though a provider was chosen.
      const demonstrated = producerId !== null;
      if (!demonstrated) {
        notes.push("no producer was recorded, so independence could not be demonstrated");
      }
      return Object.freeze({
        task,
        strategy: TASK_STRATEGY[task],
        targets: Object.freeze([targetOf(chosen.adapter, `verification target ${chosen.adapter.id}`)]),
        verifier: targetOf(chosen.adapter, `verification target ${chosen.adapter.id}`),
        independence: config.requireIndependentVerifier
          ? demonstrated
            ? "independent"
            : "unavailable"
          : "not-required",
        degraded: !demonstrated || chosen.adapter.models.length === 0,
        reason:
          `verification routed to ${chosen.adapter.id}` +
          (demonstrated
            ? `, a provider other than the producer ${producerId}`
            : "; no producer was recorded, so independence is NOT demonstrated"),
        notes: Object.freeze([...notes]),
        config,
      });
    }
    // No independent provider exists. Degrade WITH A STATED REASON rather than
    // claiming independence that does not exist.
    const fallback = ordered[0];
    notes.push(
      `independence required but unavailable: ${pool.length} candidate(s), none distinct from producer ` +
        `${producerId ?? "(none given)"}; falling back to ${fallback.adapter.id}`,
    );
    return Object.freeze({
      task,
      strategy: TASK_STRATEGY[task],
      targets: Object.freeze([targetOf(fallback.adapter, `fallback: no independent provider for ${task}`)]),
      verifier: targetOf(fallback.adapter, "fallback verifier: independence unavailable"),
      independence: config.requireIndependentVerifier ? "unavailable" : "not-required",
      degraded: true,
      reason:
        `no independent provider available for ${task}` +
        (producerId === null ? "; independence cannot be demonstrated without a recorded producer" : ""),
      notes: Object.freeze([...notes]),
      config,
    });
  }

  if (task === "high-risk") {
    const panel = ordered.slice(0, Math.min(config.highRiskPanelSize, ordered.length));
    if (panel.length < config.highRiskPanelSize) {
      notes.push(`high-risk wanted ${config.highRiskPanelSize} producer(s); only ${panel.length} candidate(s) exist`);
    }
    // The verifier must come from OUTSIDE the producer panel. If the panel covers
    // every candidate there is no such row, and the honest answer is
    // `independence: "unavailable"` with `verifier: null` - not the panel's own
    // head relabelled as a verifier.
    const outside = ordered.filter((c) => !panel.some((p) => p.adapter.id === c.adapter.id));
    const verifierCandidate = outside.length > 0 ? outside[0] : undefined;
    const targets = Object.freeze(
      panel.map((c, index) =>
        targetOf(c.adapter, index === 0 ? `primary producer for ${task}` : `additional producer ${index} for ${task}`),
      ),
    );
    if (verifierCandidate === undefined) {
      return Object.freeze({
        task,
        strategy: TASK_STRATEGY[task],
        targets,
        verifier: null,
        independence: config.requireIndependentVerifier ? "unavailable" : "not-required",
        degraded: true,
        reason: `${task} has no candidate outside its own panel; a verifier could not be chosen`,
        notes: Object.freeze([...notes]),
        config,
      });
    }
    // `verifierCandidate` came from `outside`, so it is distinct from the panel by
    // construction. What is NOT established is its independence from the
    // PRODUCER the caller recorded, and that is reported rather than assumed.
    if (producerId !== null && verifierCandidate.adapter.id === producerId) {
      notes.push(`verifier ${verifierCandidate.adapter.id} IS the recorded producer ${producerId}`);
    }
    return Object.freeze({
      task,
      strategy: TASK_STRATEGY[task],
      targets,
      verifier: targetOf(verifierCandidate.adapter, `verifier for ${task}`),
      independence: config.requireIndependentVerifier ? "independent" : "not-required",
      degraded: notes.length > 0,
      reason:
        `${task}: ${panel.length} producer(s) plus verifier ${verifierCandidate.adapter.id}` +
        (producerId !== null && verifierCandidate.adapter.id === producerId
          ? "; the verifier is the recorded producer, so it is independent of the PANEL only"
          : ""),
      notes: Object.freeze([...notes]),
      config,
    });
  }

  // simple / coding / reasoning / high-confidence: one call, top of the walk.
  const top = ordered[0];
  // `degraded` is derived from the notes, not tracked separately: every reason the
  // decision is less than clean is already written into `notes`, so a second
  // boolean could only drift from them.
  noteModelless([top], "producer");
  return singleDecision(
    task,
    config,
    top,
    notes.length > 0,
    notes,
    `${task}: single call to ${top.adapter.id} (${prefs.map((p) => p[0]).join(" then ")})`,
  );
}

/** The one-call decision shared by four branches plus the verification fallback. */
function singleDecision(
  task: TaskClass,
  config: RoutingConfig,
  chosen: Candidate,
  degraded: boolean,
  notes: readonly string[],
  reason: string,
): RoutingDecision {
  return Object.freeze({
    task,
    strategy: TASK_STRATEGY[task],
    targets: Object.freeze([targetOf(chosen.adapter, reason)]),
    verifier: null,
    independence: "not-required",
    degraded,
    reason,
    notes: Object.freeze([...notes]),
    config,
  });
}

/** Capability keys, re-exported so a caller can build `requires` without a second import. */
export { CAPABILITY_KEYS };