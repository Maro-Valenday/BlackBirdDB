/**
 * §8 MEMORY TIERS (TASK.md §8; SPEC-3.0-CLUSTER.md §4 row "—").
 *
 * WHAT §8 SAYS, VERBATIM IN EFFECT
 * --------------------------------
 * Four tiers, named by the brief:
 *
 *     L0 = current session / working state
 *     L1 = hot project memory
 *     L2 = stable project knowledge
 *     L3 = historical/archive
 *
 * …and one DEFAULT: retrieval is `L0 + L1 + L2`, with "L3 загружать только при
 * необходимости" — L3 is loaded ONLY WHEN NECESSARY.
 *
 * THE DEFAULT IS NOT ENFORCED BY A COMMENT
 * ----------------------------------------
 * `DEFAULT_TIER_SCOPE` does not contain "L3", and that is asserted by test rather
 * than trusted: a tier scope that merely INTENDED to exclude L3 would still admit
 * it the first time somebody spread a membership test over all four values.
 *
 * `l3Justification` is the other half of the same requirement. §8 does not say
 * "add a flag"; a flag somebody flips is precisely how L3 ends up back in every
 * prompt, and §22 ("не оптимизировать по принципу больше памяти = лучше") is the
 * principle that default is protecting. So L3 admission is a PREDICATE over a
 * closed set of stated reasons, it can REFUSE, and a refusal names which reason
 * it refused and which reasons would have been accepted.
 *
 * WHERE THE TIER VALUES COME FROM — DERIVATION vs JUDGEMENT
 * ---------------------------------------------------------
 * The project has real data to hang tiers on and this file uses both, and says
 * which is which:
 *
 *   DERIVED (from shipped tables):
 *     stability -> tier. `core/freshness.ts` STABILITY_VALUES is already a
 *     statement about how long a fact stays true, which is the same question a
 *     tier answers, so a `durable` record is by construction stable project
 *     knowledge.
 *
 *     lifecycle -> tier. `cluster-meta.ts` LIFECYCLE_STATUSES owns `ARCHIVED`,
 *     and §8's L3 IS "historical/archive" — that is a derivation, not a guess.
 *
 *   JUDGEMENT CALL (stated, not disguised):
 *     `volatile -> L1`, NOT L0. §8's L0 is "current session / working state", and
 *     §9 puts working state in its OWN table (`session_state`), which
 *     `cluster/session.ts` owns and which never becomes a `records` row. A
 *     volatile record is a real fact that goes out of date — a failure bound to
 *     the code that failed — and that is hot project memory, not session scratch.
 *     Mapping volatile to L0 would quietly merge §8's L0 with §9's session state,
 *     which is the exact conflation §9 forbids.
 *
 *     `L3` is therefore never DERIVED from stability or kind. It is reached by an
 *     ARCHIVED lifecycle, or by asking for it through `l3Justification`. Nothing
 *     in a record's own text can promote itself into the archive.
 *
 * NO CLOCK, NO GLOBALS, NO HANDLE (SPEC §5 rules 3 and 4)
 * -------------------------------------------------------
 * Every exported function is pure: no database, no filesystem, no `new Date()`,
 * no `process.env`, no module-level mutable state. `TIERS`,
 * `DEFAULT_TIER_SCOPE`, `TIER_BY_STABILITY`, `L3_JUSTIFICATION_REASONS` and
 * `L3_REFUSAL_REASONS` are frozen. The lexical work reuses
 * `core/text.ts` `tokenizeQuery`, which is the same tokenizer retrieval uses, so
 * a tier decision cannot disagree with the search layer about what a word is.
 *
 * IMPORT DIRECTION
 * ----------------
 * Both vocabularies are read from `core/freshness.ts`, which RE-EXPORTS the
 * lifecycle table that `core/cluster-meta.ts` owns — that re-export is the
 * sanctioned second path (SPEC §4 rows 4/5 name it). Reading them from
 * `freshness.ts` rather than reaching past it into `cluster-meta.ts` keeps this
 * file's dependency on the PURE half of core visible in one line. The lifecycle
 * array is imported, never restated: a third declaration of
 * `LIFECYCLE_STATUSES` here would be a third place for ARCHIVED to be renamed.
 *
 * Nothing in this file imports from `src/cluster/**` other than itself, so SPEC §5
 * rule 1 (no cluster imports into core) is satisfied by construction: the arrow
 * only ever points outward.
 */

import { tokenizeQuery } from "../core/text.ts";
import {
  LIFECYCLE_STATUSES,
  STABILITY_VALUES,
  classifyStability,
  type LifecycleStatus,
  type Stability,
} from "../core/freshness.ts";

/** Bumped when the tier table, the reason sets or the phrase lists change. */
export const TIERS_VERSION = 1;

/* ========================================================================== */
/* §8 the four tiers                                                          */
/* ========================================================================== */

/**
 * The four tiers, in §8's own order. Closed, and frozen.
 *
 * §8 names these four and no fifth, so a value outside this array is a data bug
 * rather than an extension point — the same discipline `LIFECYCLE_STATUSES` and
 * `LINK_RELATIONS` already follow in `core/cluster-meta.ts`.
 */
export const TIERS = Object.freeze(["L0", "L1", "L2", "L3"] as const);
export type Tier = (typeof TIERS)[number];

/** §8's own one-line gloss for each tier, kept beside the name it describes. */
export const TIER_MEANING: Readonly<Record<Tier, string>> = Object.freeze({
  L0: "current session / working state",
  L1: "hot project memory",
  L2: "stable project knowledge",
  L3: "historical/archive",
});

/**
 * §8: "По умолчанию retrieval: L0 + L1 + L2" and "L3 загружать только при
 * необходимости".
 *
 * THE ONE PROPERTY THAT MATTERS ABOUT THIS ARRAY: it has three members and L3
 * is not one of them. `tierAllows(DEFAULT_TIER_SCOPE, "L3") === false` is
 * asserted by test, because an array that merely intended to exclude L3 would
 * admit it the first time somebody mapped over all four tier names.
 *
 * Frozen, and a copy is handed out by {@link effectiveTierScope} so a caller
 * cannot mutate the default for the next reader.
 */
export const DEFAULT_TIER_SCOPE: readonly Tier[] = Object.freeze(["L0", "L1", "L2"] as const);

/**
 * Total membership test. Never throws, for ANY input — a guard that can throw is
 * a guard that can take down a caller's normal path (§23).
 */
export function isTier(value: unknown): value is Tier {
  return typeof value === "string" && (TIERS as readonly string[]).includes(value);
}

/* ========================================================================== */
/* tier <- stability  (DERIVED)                                               */
/* ========================================================================== */

/**
 * `stability -> tier`. Derived from `core/freshness.ts` STABILITY_VALUES, which
 * is already a statement about how long a fact stays true.
 *
 * `durable -> L2` and `volatile -> L1` are derivations; `volatile -> L1` rather
 * than L0 is a JUDGEMENT CALL, stated in the file header: §8's L0 is session
 * working state, which §9 keeps in `session_state` and never in `records`. A
 * volatile record is a real fact that expires, not session scratch.
 *
 * There is deliberately no `L0` on the right-hand side. That is not an oversight:
 * a `records` row has no business claiming to BE the working state, and the
 * absence is asserted by test.
 */
export const TIER_BY_STABILITY: Readonly<Record<Stability, Tier>> = Object.freeze({
  durable: "L2",
  normal: "L1",
  volatile: "L1",
});

/* ========================================================================== */
/* tier <- lifecycle  (DERIVED, and the only route to L3)                     */
/* ========================================================================== */

/**
 * `ARCHIVED -> L3`, and that is the whole table.
 *
 * §8's L3 is literally "historical/archive", and `LIFECYCLE_STATUSES` (owned by
 * `core/cluster-meta.ts`, re-exported by `core/freshness.ts`) already has an
 * ARCHIVED member, so this is a derivation rather than an invention. Every OTHER
 * lifecycle maps to "decide from stability" instead of to a tier of its own:
 * ACTIVE/SUPERSEDED/CONTESTED/EXPIRED say something about whether a claim is
 * current, not about how deep in the archive it belongs.
 *
 * It is a constant rather than a computed membership test so a test can assert
 * that ARCHIVED really is a member of the imported table — a value that were
 * misspelled here would otherwise make `tierForRecord` silently never produce L3.
 */
export const ARCHIVE_LIFECYCLE: LifecycleStatus = "ARCHIVED";

/* ========================================================================== */
/* tierAllows                                                                 */
/* ========================================================================== */

/**
 * Is `tier` inside `scope`?
 *
 * A MEMBERSHIP question and nothing else — no scoring, no ranking, no default
 * resolution. The default belongs to {@link effectiveTierScope}, because
 * "replace the default with this scope" is a different question from "does this
 * scope contain that tier", and folding them together is how a caller ends up
 * passing an empty scope and silently getting L0+L1+L2 back.
 *
 * Total: an absent, empty, malformed or unknown scope answers `false` rather
 * than throwing, so a degraded configuration cannot take down a retrieval path.
 */
export function tierAllows(scope: readonly Tier[] | undefined, tier: unknown): boolean {
  if (!Array.isArray(scope)) return false;
  if (!isTier(tier)) return false;
  return scope.includes(tier);
}

/* ========================================================================== */
/* §8 L3 — the closed justification vocabulary                                */
/* ========================================================================== */

/**
 * The reasons L3 admission can be GRANTED on. Closed, frozen, and every member
 * is a distinct thing a caller can actually be in a position to state — none of
 * them is a synonym for "I felt like it".
 *
 * These are requirements, not preferences: each one names an observable situation
 * (the operator asked; the task refers to the past; a current claim supersedes
 * something; a regression is being hunted; two current claims are in conflict).
 * An operator reading a refusal can name the one that applies and get a different
 * answer, which is the property a boolean flag cannot offer.
 */
export const L3_JUSTIFICATION_REASONS = Object.freeze([
  /** The operator explicitly asked for archive/history rather than current state. */
  "EXPLICIT_USER_REQUEST",
  /** The task text itself refers to a past state of the project. */
  "HISTORICAL_CLAIM_IN_TASK",
  /** Auditing what a currently-valid claim superseded. */
  "SUPERSESSION_AUDIT",
  /** Looking for a known-past failure to explain a present one. */
  "REGRESSION_HUNT",
  /** Two current claims conflict and the archived side may settle it. */
  "CONFLICT_ADJUDICATION",
] as const);
export type L3JustificationReason = (typeof L3_JUSTIFICATION_REASONS)[number];

/**
 * The reasons L3 admission can be REFUSED on. Closed, frozen.
 *
 * This set is the requirement made executable: §8's "only when necessary" has to
 * be able to say "no", and it has to say WHICH no, or the refusal is not
 * actionable. `NO_REASON` in particular is the default-state refusal — the reason
 * §8's own default (`DEFAULT_TIER_SCOPE`) is reachable at all.
 */
export const L3_REFUSAL_REASONS = Object.freeze([
  /** No justification was offered. This is the DEFAULT_TIER_SCOPE path. */
  "NO_REASON",
  /** A justification was offered but it is not a string, or it is blank. */
  "REASON_INVALID",
  /** A string was offered that is outside L3_JUSTIFICATION_REASONS. */
  "REASON_UNKNOWN",
  /** There is no task to justify against. */
  "EMPTY_TASK",
  /** The task asks for the archive with nothing concrete attached ("sometime", "maybe"). */
  "SPECULATIVE_TASK",
] as const);
export type L3RefusalReason = (typeof L3_REFUSAL_REASONS)[number];

/** Everything the two sets can produce, for one exhaustive guard in the test. */
export const L3_DECISION_REASONS: readonly string[] = Object.freeze([
  ...L3_JUSTIFICATION_REASONS,
  ...L3_REFUSAL_REASONS,
]);

/**
 * Phrases that make a task speculative when nothing else grounds it.
 *
 * Closed and frozen, like every other vocabulary in this project. This is NOT a
 * sentiment model and does not pretend to be: it is a small list of phrases a
 * caller uses when they are shopping rather than asking, and it is only ever
 * consulted in combination with {@link HISTORICAL_ANCHORS} (see
 * {@link l3Justification}).
 */
export const SPECULATIVE_MARKERS: readonly string[] = Object.freeze([
  "maybe",
  "perhaps",
  "possibly",
  "sometime",
  "one day",
  "just in case",
  "in case",
  "if you want",
  "whatever",
  "anything else",
]);

/**
 * Phrases that ground a task in the project's past. A task holding one of these
 * is not shopping; it is asking about a state of the world that has already
 * passed, which is what §8's L3 exists to answer.
 */
export const HISTORICAL_ANCHORS: readonly string[] = Object.freeze([
  "history",
  "historical",
  "archive",
  "archived",
  "previously",
  "previous",
  "earlier",
  "before",
  "last week",
  "last month",
  "last year",
  "used to",
  "regression",
  "regressed",
  "legacy",
  "deprecated",
  "migration",
  "rollback",
  "superseded",
  "changelog",
]);

/* ========================================================================== */
/* l3Justification                                                            */
/* ========================================================================== */

/** What a caller asks for. Nothing is defaulted: an omitted `reason` is NO_REASON. */
export interface L3Request {
  /** The task L3 admission is claimed for. May be empty — that is EMPTY_TASK. */
  task: string;
  /**
   * A member of L3_JUSTIFICATION_REASONS, verbatim. Typed `unknown` on purpose:
   * an invented reason must be REFUSED, and a narrow type would push the check to
   * compile time — which Node 24's type stripping does not perform (SPEC: this
   * project parses TypeScript, it does not type-check it).
   */
  reason?: unknown;
  /** The scope to widen when admission is granted. Defaults to DEFAULT_TIER_SCOPE. */
  scope?: readonly Tier[];
}

/** The verdict. `allowed: false` is a normal answer, never an exception. */
export interface L3Decision {
  /** True only when every guard passed AND a closed-set reason was stated. */
  allowed: boolean;
  /** A L3_JUSTIFICATION_REASONS member when allowed, else a L3_REFUSAL_REASONS member. */
  reason: L3JustificationReason | L3RefusalReason;
  /** One sentence naming what the caller would have to change. Empty when allowed. */
  message: string;
  /**
   * The tier scope to use. On refusal this is `DEFAULT_TIER_SCOPE` (L3 still out)
   * or the caller's own scope, whichever is narrower — a refusal is therefore
   * directly usable, not just reportable.
   */
  scope: readonly Tier[];
  /** Every reason that WOULD have been accepted, so the refusal is actionable. */
  acceptable_reasons: readonly L3JustificationReason[];
}

/** Lowercase word tokens of a task. Uses the retrieval layer's own tokenizer. */
function words(text: unknown): string[] {
  if (typeof text !== "string") return [];
  return tokenizeQuery(text).map((token) => token.toLowerCase());
}

/**
 * Phrase containment over word tokens, so a marker cannot match inside another
 * word and cannot be faked by punctuation. Built by padding with spaces rather
 * than with a regex, which keeps every caller-supplied string out of a pattern.
 */
function hasPhrase(tokens: readonly string[], phrase: string): boolean {
  const haystack = ` ${tokens.join(" ")} `;
  return haystack.includes(` ${phrase} `);
}

/** The default scope as a fresh frozen copy, so a caller cannot mutate the default. */
function defaultScopeCopy(): readonly Tier[] {
  return Object.freeze([...DEFAULT_TIER_SCOPE] as Tier[]);
}

/** Refusal helper. `scope` is the caller's scope when it already excludes L3. */
function refuse(reason: L3RefusalReason, message: string, scope?: readonly Tier[]): L3Decision {
  const narrowed =
    Array.isArray(scope) && !scope.includes("L3") ? Object.freeze([...scope] as Tier[]) : defaultScopeCopy();
  return Object.freeze({
    allowed: false,
    reason,
    message,
    scope: narrowed,
    acceptable_reasons: L3_JUSTIFICATION_REASONS,
  });
}

/**
 * §8's gate: "L3 is loaded only when necessary".
 *
 * THE ORDER IS THE ARGUMENT. Each rung refuses something the rung above it
 * already covered, and the reason is checked before the task text is even read,
 * because a request with no stated reason has not made a claim yet:
 *
 *   1. reason absent / null                    -> NO_REASON       (§8's default)
 *   2. reason not a non-blank string           -> REASON_INVALID
 *   3. reason outside the closed set           -> REASON_UNKNOWN
 *   4. no task to justify against              -> EMPTY_TASK
 *   5. task is speculative and has no anchor   -> SPECULATIVE_TASK
 *   6. otherwise                               -> allowed
 *
 * Rung 5 is the one worth defending, so here is the reasoning: a speculative task
 * is refused ONLY when it also carries no {@link HISTORICAL_ANCHORS} phrase. "maybe
 * be worth checking the archive after the migration" contains BOTH a speculative
 * marker and a historical anchor, and is ALLOWED — the anchor names a concrete past
 * event, which is exactly the "necessary" §8 asks for. "maybe glance at the old
 * notes sometime" carries markers and no anchor, and is refused. The conjunction is
 * what keeps this predicate from being either a rubber stamp or a keyword filter,
 * and both halves of it are exercised by tests with the mirrored pair of tasks.
 *
 * A MEASURED NOTE on choosing the examples, because an earlier draft of this header
 * used "maybe look at the archive sometime" as the REFUSED case and that was wrong:
 * `archive` is itself one of the fourteen anchors above, so that task is ANCHORED
 * and is granted. The refusal arm needs a task with a marker and genuinely no
 * anchor, which is why the examples here are the two above and why the test asserts
 * the anchored/speculative pair rather than asserting one sentence's worth of prose.
 *
 * NEVER THROWS. Any input shape produces a decision, because this sits on the
 * retrieval path and §23 forbids a new optimisation becoming a single point of
 * failure.
 */
export function l3Justification(request: L3Request): L3Decision {
  const scope = Array.isArray(request?.scope) ? request.scope : undefined;

  // Rung 1. An explicit `undefined`/`null` test rather than a falsy one: `null` and
  // "absent" are the same omission, while "" and 0 are different mistakes and are
  // answered by rung 2 with REASON_INVALID.
  if (request?.reason === undefined || request?.reason === null) {
    return refuse(
      "NO_REASON",
      "L3 is excluded by DEFAULT_TIER_SCOPE; state one of the accepted reasons to widen the scope.",
      scope,
    );
  }

  // Rung 2.
  if (typeof request.reason !== "string" || request.reason.trim() === "") {
    return refuse(
      "REASON_INVALID",
      `justification must be a non-empty reason string, received ${typeof request.reason}.`,
      scope,
    );
  }

  // Rung 3.
  if (!(L3_JUSTIFICATION_REASONS as readonly string[]).includes(request.reason)) {
    return refuse("REASON_UNKNOWN", `unknown justification ${JSON.stringify(request.reason)}.`, scope);
  }
  const reason = request.reason as L3JustificationReason;

  // Rung 4.
  const taskTokens = words(request?.task);
  if (taskTokens.length === 0) {
    return refuse("EMPTY_TASK", "there is no task text to justify archive retrieval against.", scope);
  }

  // Rung 5 — the conjunction, in that order so the report can name which half failed.
  const anchored = HISTORICAL_ANCHORS.some((anchor) => hasPhrase(taskTokens, anchor));
  if (!anchored) {
    const speculative = SPECULATIVE_MARKERS.find((marker) => hasPhrase(taskTokens, marker));
    if (speculative !== undefined) {
      return refuse(
        "SPECULATIVE_TASK",
        `the task is speculative (it contains ${JSON.stringify(speculative)}) and names no concrete past event; name the history it needs.`,
        scope,
      );
    }
  }

  const base = (Array.isArray(scope) ? scope : DEFAULT_TIER_SCOPE) as readonly Tier[];
  const widened = Object.freeze([...base, "L3"] as Tier[]);
  return Object.freeze({
    allowed: true,
    reason,
    message: `L3 admitted: ${reason}.`,
    scope: widened,
    acceptable_reasons: L3_JUSTIFICATION_REASONS,
  });
}

/* ========================================================================== */
/* effectiveTierScope — the only place a default becomes a live scope         */
/* ========================================================================== */

/** Optional inputs to {@link effectiveTierScope}. */
export interface TierScopeOptions {
  /** The caller's own scope. When absent, DEFAULT_TIER_SCOPE is used. */
  scope?: readonly Tier[];
  /** An L3 request. When omitted, L3 is simply not available. */
  l3?: L3Request | undefined;
}

/**
 * The tier scope retrieval should actually use, with §8's default applied.
 *
 *   1. `options.scope` if given, else DEFAULT_TIER_SCOPE. A caller-supplied scope
 *      that ALREADY contains L3 is respected as-is: it asked, and this function is
 *      not a policy engine over an explicit caller.
 *   2. An `l3` request is then run through {@link l3Justification}. Only an
 *      `allowed` decision widens the scope; a refusal leaves the scope exactly as
 *      it was and costs nothing but the check.
 *
 * So the default L3 exclusion is reachable by omission, by a refusal, and by a
 * scope that never mentions L3 — three independent paths, all of them tested.
 */
export function effectiveTierScope(options: TierScopeOptions = {}): readonly Tier[] {
  const requested = Array.isArray(options?.scope)
    ? Object.freeze([...options.scope] as Tier[])
    : defaultScopeCopy();
  if (requested.includes("L3")) return requested;
  if (options?.l3 === undefined || options.l3 === null) return requested;
  const decision = l3Justification(options.l3);
  return decision.allowed ? decision.scope : requested;
}

/* ========================================================================== */
/* tierForRecord — where the derived and the judged meet                       */
/* ========================================================================== */

/** Everything {@link tierForRecord} can look at. All fields optional. */
export interface TierForRecordInput {
  /** `record_meta.lifecycle_status`. ARCHIVED is the only value that yields L3. */
  lifecycle_status?: unknown;
  /** An already-classified stability. When absent it is derived from the text. */
  stability?: unknown;
  /** `records.kind` — passed to `classifyStability` when `stability` is absent. */
  kind?: unknown;
  title?: unknown;
  body?: unknown;
}

/**
 * The tier a `records` row belongs in, and the two rungs that produce it.
 *
 *   1. `lifecycle_status === "ARCHIVED"` -> "L3". Derived: §8's L3 IS "archive"
 *      and ARCHIVED is a member of the vocabulary `core/cluster-meta.ts` owns.
 *   2. otherwise -> {@link TIER_BY_STABILITY} over the stability, which is taken
 *      from `input.stability` when it is a real `Stability` and otherwise computed
 *      by `classifyStability` on the record's own text.
 *
 * What this function CANNOT return is `L0`, and that is the point rather than a
 * gap: §9 keeps current working state in `session_state`, owned by
 * `cluster/session.ts`, which never emits a `records` row. A `records` row has no
 * standing to claim it is the session's scratch space. A caller that wants session
 * state reads `cluster/session.ts`.
 *
 * A lifecycle value outside `LIFECYCLE_STATUSES` is a fact about the FILE, not
 * about this caller, and it is IGNORED rather than refused: refusing here would
 * mean one corrupt column could take down every ranking path, which is §23's exact
 * prohibition. `core/cluster-meta.ts` already refuses such a value at the row
 * boundary (`LIFECYCLE_STATUS_CORRUPT`), so the defect is reported at its own
 * layer and this function stays total.
 */
export function tierForRecord(input: TierForRecordInput): Tier {
  const lifecycle = input?.lifecycle_status;
  if (typeof lifecycle === "string" && (LIFECYCLE_STATUSES as readonly string[]).includes(lifecycle)) {
    if (lifecycle === ARCHIVE_LIFECYCLE) return "L3";
  }

  const declared = input?.stability;
  const stability: Stability =
    typeof declared === "string" && (STABILITY_VALUES as readonly string[]).includes(declared)
      ? (declared as Stability)
      : classifyStability({
          kind: typeof input?.kind === "string" ? input.kind : "",
          title: typeof input?.title === "string" ? input.title : "",
          body: typeof input?.body === "string" ? input.body : "",
        });

  return TIER_BY_STABILITY[stability];
}