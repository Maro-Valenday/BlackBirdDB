/**
 * §2 ADAPTIVE RETRIEVAL — the memory-need gate (TASK.md §2; SPEC-3.0-CLUSTER.md §4 order 2).
 *
 * THE REQUIREMENT THIS FILE EXISTS TO SATISFY
 * -------------------------------------------
 * TASK.md §2 says memory retrieval must NOT run on every request, and must not
 * depend on conversation history; the decision is `memory_needed = true/false`.
 * TASK.md §25 lists "automatic retrieval на каждый запрос" under things not to do.
 *
 * §2 also says the system must degrade gracefully when semantic search is absent.
 * This module therefore has NO semantic dependency at all: the whole decision is
 * computed from the request text plus explicit caller-supplied facts, so there is
 * nothing to degrade when the optional path is missing.
 *
 * WHY A GATE AND NOT A SCORE THRESHOLD ALONE
 * -------------------------------------------
 * A single weighted sum would make "the caller explicitly asked for memory" and
 * "the query is empty" compete on one numeric scale, which is the wrong shape: an
 * explicit request is not a stronger version of an implicit one, it is a
 * different KIND of statement. So the decision is a short ordered ladder of
 * hard blockers followed by one tunable threshold:
 *
 *   1. degenerate request            -> false   (explainable, never a throw)
 *   2. empty / whitespace query      -> false   (§2's "no history, current query")
 *   3. explicit memory request       -> true    (bypasses 4, 5, 6 and 7)
 *   4. task class with a 0 prior     -> false   (a veto, not a threshold effect)
 *   5. no lexical anchor at all      -> false   (retrieval is lexical here)
 *   6. no memory scope available     -> false   (nothing to retrieve FROM)
 *   7. otherwise: signal >= threshold
 *
 * Every branch pushes a machine-readable reason, so a decision is always
 * EXPLAINED, not merely returned. §2's `memory_needed = true/false` is the boolean;
 * the reasons are what make it auditable.
 *
 * Pure: no database, no clock, no randomness, no module-level mutable state. It
 * reads `core/text.ts tokenizeQuery` for the lexical-anchor test so the gate cannot
 * disagree with the retrieval layer about what a searchable term is.
 */

import { tokenizeQuery } from "../core/text.ts";

/** Bumped when the ladder or the task-class table changes. */
export const GATE_VERSION = 1;

/**
 * Task classes the gate distinguishes. Deliberately a SHORT, coarse list: the
 * gate runs before any provider routing exists, so a class must be something the
 * caller can answer from the request alone, with no model call.
 */
export const TASK_CLASSES = [
  "question",
  "debugging",
  "coding",
  "review",
  "creative",
  "chitchat",
  "system",
] as const;
export type TaskClass = (typeof TASK_CLASSES)[number];

/**
 * Default prior per task class: how likely memory is to be USEFUL, in [0,1].
 *
 * These are priors, not verdicts. `chitchat` and `system` are 0 — and a 0 is a
 * VETO, enforced as its own rung of the ladder, not merely a low score: §2's
 * pipeline exists to inject project knowledge and a greeting can only be made
 * worse by injecting it. `question` and `debugging` are highest because both
 * are overwhelmingly about something that happened before - "why is this failing"
 * and "what did we decide" are the two shapes memory answers best. `creative` is
 * lowest of the non-zero classes: §22 warns against optimising for more, and a
 * creative brief is the one case where prior knowledge is a liability rather than
 * an asset.
 */
export const TASK_CLASS_MEMORY_PRIOR: Readonly<Record<TaskClass, number>> = Object.freeze({
  question: 0.7,
  debugging: 0.8,
  coding: 0.6,
  review: 0.5,
  creative: 0.2,
  chitchat: 0.0,
  system: 0.0,
});

/**
 * Ladder threshold: the weighted signal at or above which memory is retrieved.
 *
 * 0.35 rather than 0.5. The asymmetry is deliberate and follows §2: retrieval
 * costs context tokens on EVERY request that pays it, while a missed retrieval
 * costs one answer that could have been better. So the gate is tuned to fire on
 * the requests most likely to benefit and to stay quiet on the rest - which is
 * also exactly what §25's "not on every request" asks for. It is ONE number in
 * ONE place precisely so it can be tuned without touching the logic.
 */
export const DEFAULT_MEMORY_NEED_THRESHOLD = 0.35;

/** Weight of the task-class prior inside the signal. */
export const SIGNAL_TASK_WEIGHT = 0.6;

/** Weight of query substance (number of distinct searchable terms) inside the signal. */
export const SIGNAL_QUERY_WEIGHT = 0.4;

/** Terms at which the query-substance signal saturates at 1.0. */
export const QUERY_SUBSTANCE_FULL_TERMS = 3;

/**
 * What the caller knows about the request. EVERY field is optional: this is a
 * gate on a hot path, and an absent fact must degrade the decision, never crash
 * it (§23).
 */
export interface MemoryNeed {
  /** The user's current request. §2: the decision uses the current query only. */
  query?: string | undefined;
  /** Coarse class of the request. Unknown values fall back to the `question` prior. */
  taskClass?: string | undefined;
  /** The caller/agent explicitly asked for memory. Bypasses the threshold. */
  explicitMemoryRequest?: boolean | undefined;
  /**
   * Whether memory is even AVAILABLE (a database is attached, a scope exists).
   * `false` is a hard blocker: retrieval cannot be needed when there is nothing
   * to retrieve from.
   */
  memoryAvailable?: boolean | undefined;
  /** Optional threshold override for this decision. Must be in [0,1] or ignored. */
  threshold?: number | undefined;
}

export type MemoryNeedReason =
  | "degenerate_request"
  | "empty_query"
  | "explicit_request"
  | "task_class_vetoed"
  | "no_lexical_anchor"
  | "memory_unavailable"
  | "threshold_met"
  | "below_threshold";

export interface MemoryNeedDecision {
  /** The §2 output: is memory needed for THIS request. */
  needed: boolean;
  /** Which class of request `taskClass` resolved to, or `"unknown"`. */
  taskClass: TaskClass | "unknown";
  /** The prior that was used, in [0,1]. */
  taskPrior: number;
  /** Number of distinct searchable terms found in the query. */
  queryTerms: number;
  /** Query-substance signal in [0,1]. */
  querySignal: number;
  /** Combined signal actually compared against the threshold, in [0,1]. */
  signal: number;
  /** The threshold that was applied, in [0,1]. */
  threshold: number;
  /** Every reason that fired, in ladder order. Never empty. */
  reasons: MemoryNeedReason[];
  /** One human sentence per reason, for logs and tool output. */
  explanations: string[];
  /** Convenience flag: did the caller explicitly ask. */
  explicit: boolean;
  /** Bumped when the ladder changes; see `GATE_VERSION`. */
  version: number;
}

/** Machine-readable names of every blocker the ladder can report. */
export const MEMORY_NEED_REASONS: readonly MemoryNeedReason[] = Object.freeze([
  "degenerate_request",
  "empty_query",
  "explicit_request",
  "task_class_vetoed",
  "no_lexical_anchor",
  "memory_unavailable",
  "threshold_met",
  "below_threshold",
]);

function clamp01(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/** Resolve an arbitrary string to a known class, or `"unknown"`. Never throws. */
export function taskClassOf(value: unknown): TaskClass | "unknown" {
  if (typeof value !== "string") return "unknown";
  const key = value.trim().toLowerCase();
  if ((TASK_CLASSES as readonly string[]).includes(key)) return key as TaskClass;
  return "unknown";
}

/** The prior for a class; an unknown class borrows the `question` prior. */
export function taskPriorOf(taskClass: TaskClass | "unknown"): number {
  return TASK_CLASS_MEMORY_PRIOR[taskClass] ?? TASK_CLASS_MEMORY_PRIOR.question;
}

/**
 * Query-substance signal in [0,1]: distinct searchable terms, saturating at
 * `QUERY_SUBSTANCE_FULL_TERMS`.
 *
 * Uses `core/text.ts tokenizeQuery`, which caps at `MAX_QUERY_TOKENS = 32` and
 * de-duplicates case-insensitively — so this signal agrees with what FTS5 would
 * actually search rather than counting raw whitespace-split words.
 */
export function querySignalOf(query: unknown): { terms: number; signal: number } {
  const text = typeof query === "string" ? query : "";
  const terms = tokenizeQuery(text).length;
  return { terms, signal: Math.min(1, terms / QUERY_SUBSTANCE_FULL_TERMS) };
}

function decide(threshold: number, needed: boolean, reasons: MemoryNeedReason[], explanations: string[], partial: {
  taskClass: TaskClass | "unknown";
  taskPrior: number;
  terms: number;
  querySignal: number;
  signal: number;
  explicit: boolean;
}): MemoryNeedDecision {
  return {
    needed,
    taskClass: partial.taskClass,
    taskPrior: partial.taskPrior,
    queryTerms: partial.terms,
    querySignal: partial.querySignal,
    signal: partial.signal,
    threshold,
    reasons,
    explanations,
    explicit: partial.explicit,
    version: GATE_VERSION,
  };
}

/**
 * Decide whether memory retrieval should run for one request, and say why.
 *
 * NEVER throws. A `null`/`undefined`/non-object request, a non-string query, a
 * bogus task class, an out-of-range threshold — all produce a decision with a
 * stated reason. Specifically, an EMPTY or whitespace-only query is a clean
 * deterministic `false` with reason `empty_query`: §2 forbids consulting
 * conversation history for the decision, so an empty query means there is nothing
 * to search for, and inventing a retrieval from it would be precisely the
 * "retrieval on every request" §25 forbids.
 */
export function decideMemoryNeed(need?: MemoryNeed | null): MemoryNeedDecision {
  // 1. Degenerate request. Checked first so a missing `query` is reported as a
  //    missing request rather than as an empty query: they are different bugs.
  if (typeof need !== "object" || need === null) {
    return decide(
      DEFAULT_MEMORY_NEED_THRESHOLD,
      false,
      ["degenerate_request"],
      ["no memory-need request was supplied; the gate cannot ask for memory it was never told about"],
      { taskClass: "unknown", taskPrior: 0, terms: 0, querySignal: 0, signal: 0, explicit: false },
    );
  }

  const query = typeof need.query === "string" ? need.query : "";
  const explicit = need.explicitMemoryRequest === true;
  const requestedThreshold =
    typeof need.threshold === "number" && Number.isFinite(need.threshold)
      ? Math.min(1, Math.max(0, need.threshold))
      : DEFAULT_MEMORY_NEED_THRESHOLD;

  // 2. Empty query is a hard, deterministic false and it beats an explicit
  //    request, because an explicit request with nothing to search FOR cannot be
  //    served by a lexical retriever. Reported as its own reason so the caller
  //    can tell "you did not ask" from "you asked about nothing".
  if (query.trim() === "") {
    return decide(
      requestedThreshold,
      false,
      ["empty_query"],
      [
        explicit
          ? "the query is empty; an explicit memory request still has no lexical anchor to retrieve against"
          : "the query is empty and the gate uses only the current request, so there is nothing to retrieve",
      ],
      { taskClass: "unknown", taskPrior: 0, terms: 0, querySignal: 0, signal: 0, explicit },
    );
  }

  const taskClass = taskClassOf(need.taskClass);
  const taskPrior = taskPriorOf(taskClass);
  const { terms, signal: querySignal } = querySignalOf(query);
  const signal = clamp01(SIGNAL_TASK_WEIGHT * taskPrior + SIGNAL_QUERY_WEIGHT * querySignal);

  // 3. Explicit request bypasses 4, 5 and 6. It does not bypass 2, above.
  if (explicit) {
    return decide(
      requestedThreshold,
      true,
      ["explicit_request"],
      ["the caller explicitly requested memory; the threshold is not consulted"],
      { taskClass, taskPrior, terms, querySignal, signal, explicit },
    );
  }

  const partial = { taskClass, taskPrior, terms, querySignal, signal, explicit };

  // 4. A task class whose prior is EXACTLY 0 is vetoed outright. This is a
  //    separate rung rather than a threshold consequence on purpose: with prior 0
  //    the signal is `0.4 * querySignal`, so a long, term-rich greeting still
  //    reaches 0.4 and would clear a 0.35 threshold on QUERY SUBSTANCE alone. That
  //    is wrong — no amount of words in "hi there how are you" makes project
  //    knowledge relevant to it. A prior of 0 therefore means "memory cannot help
  //    this class", and only `threshold: 0` on an explicit request can override it.
  if (taskPrior === 0) {
    return decide(
      requestedThreshold,
      false,
      ["task_class_vetoed"],
      [
        `task class ${taskClass} has a memory prior of 0: injecting project knowledge ` +
          "into this kind of request can only make it worse, whatever the query length",
      ],
      partial,
    );
  }

  // 5. Retrieval here is lexical (FTS5). A query with no searchable term cannot
  //    produce a hit, so spending context tokens on it is pure cost.
  if (terms === 0) {
    return decide(
      requestedThreshold,
      false,
      ["no_lexical_anchor"],
      ["the query contains no searchable term, so a lexical retrieval could only return nothing"],
      partial,
    );
  }

  // 6. Nothing to retrieve FROM. Absence is stated by the caller, not guessed.
  if (need.memoryAvailable === false) {
    return decide(
      requestedThreshold,
      false,
      ["memory_unavailable"],
      ["the caller reports no memory store is attached; there is nothing to retrieve from"],
      partial,
    );
  }

  // 7. The one tunable number.
  if (signal >= requestedThreshold) {
    return decide(
      requestedThreshold,
      true,
      ["threshold_met"],
      [`signal ${signal.toFixed(4)} is at or above the threshold ${requestedThreshold}`],
      partial,
    );
  }
  return decide(
    requestedThreshold,
    false,
    ["below_threshold"],
    [`signal ${signal.toFixed(4)} is below the threshold ${requestedThreshold}`],
    partial,
  );
}