/**
 * §3 CONTEXT PRUNING (TASK.md §3; SPEC-3.0-CLUSTER.md §4 order 3).
 *
 * WHAT §3 ASKS FOR, TRANSCRIBED
 * -----------------------------
 * "Перед передачей модели удалять:" — before handing anything to the model, remove
 * SEVEN things, and §3 names them as a list:
 *
 *     нерелевантные memories          -> irrelevant_memories
 *     дубликаты                        -> duplicates
 *     устаревшие записи                -> stale_entries
 *     уже известные данные             -> already_known
 *     повторяющиеся tool outputs      -> repeated_tool_outputs
 *     лишнюю историю                   -> excess_history
 *     инструменты, не относящиеся к задаче -> unrelated_tools
 *
 * Then: "Создай configurable token budget" — the seven-way split `budget.ts` already
 * owns — and "Никогда не превышать общий budget", and "Контекст должен
 * оптимизироваться по принципу: maximum useful information per token".
 *
 * THE SEVEN ARE STAGES, NOT A SINGLE FILTER, AND THAT IS THE POINT
 * -----------------------------------------------------------------
 * The report is the receipt. A pruning step that fired zero times has to be able
 * to SAY it fired zero times, because "nothing was pruned" and "the prune never
 * ran" are indistinguishable in a single before/after count — and the second one is
 * the failure §26 is written against. So `PRUNE_CONTENT_STAGES` is the closed list
 * of §3's seven in §3's own order, `pruneContext` runs all of them, and every one
 * appears in `PruneReport.stages` with its own input/dropped/kept counts whether or
 * not it removed anything.
 *
 * §3's seventh budget step is `budget_trim`, which is NOT one of the seven content
 * categories. It is reported as an eighth stage with `category: "budget"` so the
 * arithmetic that enforces "never exceed the total" is as visible as the content
 * decisions it is enforcing.
 *
 * THE TWO SUBTLE CATEGORIES, DECIDED AND DOCUMENTED
 * --------------------------------------------------
 *
 * `already_known` ("уже известные данные"). §3 does not define it, so this file
 * defines it, and the definition is deliberately NARROW:
 *
 *   already-known == data the model is ALREADY GOING TO READ in this same packet
 *   from an UNCONDITIONAL section (`system`, `task`, or a pinned `history` turn),
 *   or data the caller named explicitly through `alreadyKnownIds`.
 *
 * It is decided by CLAIM IDENTITY — the folded title+body text — never by
 * resemblance. This is the important boundary: §6 and §7 own resemblance
 * (contradiction detection and near-duplicate clustering). A §3 stage that dropped
 * something merely because it LOOKED like something else would silently pre-empt
 * both of them, and would be dropping a *distinction* rather than a *redundancy*.
 * Two claims that overlap 80% are not "already known" — they are two claims, and
 * deciding between them is `conflict.ts`'s job, not this file's.
 *
 * `duplicates` ("дубликаты") is therefore a RESIDUAL check, not §7 again. §7's
 * `clusterRecords` runs earlier in the §1 pipeline over the whole candidate pool and
 * assigns `canonical_id`/`cluster_id`. This stage re-checks at packet-assembly
 * time, because the budget selection downstream can drop a cluster's canonical
 * member while keeping a non-canonical twin — and then the twin is the only
 * representative of the fact left in the packet. Identity is `canonical_id` when
 * the caller supplied it, and the folded claim text otherwise.
 *
 * WHAT §3's "maximum useful information per token" MEANS HERE, MEASURED
 * --------------------------------------------------------------------
 * Two ratios are reported, because §22's single phrase is ambiguous and both
 * readings are worth a number:
 *
 *   usefulRatio       = usefulTokens / totalTokens
 *       of the tokens actually handed to the model, how many carried content at or
 *       above `usefulFloor`. This is the ratio that can go DOWN: keeping a memory
 *       that scores below the floor spends tokens that bought nothing, and this
 *       number says so. `usefulFloor` defaults to 0.5.
 *
 *   usefulToPoolRatio = usefulTokens / poolTokens
 *       of everything the candidate pool contained, how much of it was useful AND
 *       survived. This is the compression §3's pruning actually achieved, and it
 *       has no arbitrary threshold in it.
 *
 * `usefulTokens` is defined with the threshold above it, so both are measurable
 * rather than slogans: `usefulTokens` is the tokens of kept items whose
 * `usefulness` is >= `usefulFloor`; an item with no `usefulness` supplied counts as
 * useful (DEFAULT_USEFULNESS = 1), which is the honest default for a non-memory
 * section where the pipeline kept something by explicit selection and has no
 * scoring signal to say otherwise.
 *
 * "NEVER EXCEED THE TOTAL" IS AN ARITHMETIC PROPERTY, NOT A HOPE
 * --------------------------------------------------------------
 * `budget_trim` fills each section under `allocation.parts[section]` and the five
 * content sections' caps sum to at most `sumOf(allocation.parts)`, which
 * `budget.ts` guarantees is exactly `allocation.total`. So
 * `sum(sectionTokens) <= allocation.total` holds by construction, and
 * `assertWithinTotal` re-checks the allocation itself at access time.
 *
 * §23 AT THIS LEVEL: NO STAGE IS A SINGLE POINT OF FAILURE
 * -------------------------------------------------------
 * A stage that throws does not abort the prune. It is reported with `failed: true`
 * and its own message, the items it would have considered are all left ALIVE, and
 * the remaining stages still run. Dropping nothing because one filter is broken is
 * strictly better than refusing to build a packet.
 *
 * Purity (SPEC §5 rule 3): no database handle, no I/O, no randomness, NO module
 * level mutable state — the per-call working set is a `Working` value threaded
 * through the stages, not a module singleton, so two concurrent calls cannot see
 * each other's drops and a repeated call cannot accumulate anything.
 * No `new Date()`: freshness is a number the caller supplies, and "already known"
 * is a set the caller supplies.
 *
 * IMPORT DIRECTION (SPEC §5 rule 1)
 * ---------------------------------
 * This file imports `core/` and other `cluster/` modules. Nothing in `core/` imports
 * this file or anything else under `src/cluster/`.
 */

import { estimateTokens } from "./tokenizer.ts";
import { assertWithinTotal, type Allocation, type BudgetComponent } from "./budget.ts";
import { exposeTools, type ExposeToolsOptions } from "./tools.ts";
import { foldForEquality } from "../core/conflict.ts";
import { LIFECYCLE_STATUSES } from "../core/freshness.ts";

/* ========================================================================== */
/* the stage vocabulary                                                       */
/* ========================================================================== */

/**
 * §3's seven content categories, in §3's own order, verbatim in meaning, plus the
 * eighth step that enforces "never exceed the total".
 *
 * Closed and frozen: a test can enumerate what MUST be covered rather than reading
 * the implementation to find out what it covers.
 */
export const PRUNE_STAGES = Object.freeze([
  /** §3 "нерелевантные memories". */
  "irrelevant_memories",
  /** §3 "дубликаты". */
  "duplicates",
  /** §3 "устаревшие записи". */
  "stale_entries",
  /** §3 "уже известные данные". */
  "already_known",
  /** §3 "повторяющиеся tool outputs". */
  "repeated_tool_outputs",
  /** §3 "лишнюю историю". */
  "excess_history",
  /** §3 "инструменты, не относящиеся к задаче". */
  "unrelated_tools",
  /** NOT one of the seven: the arithmetic that enforces §3's total. */
  "budget_trim",
] as const);
export type PruneStageName = (typeof PRUNE_STAGES)[number];

/**
 * §3's seven, exactly — the content categories, excluding the budget arithmetic.
 * A test asserts these seven are each present as a reported stage with their own
 * counts, including when the count is zero.
 */
export const PRUNE_CONTENT_STAGES: readonly PruneStageName[] = Object.freeze(
  PRUNE_STAGES.filter((s) => s !== "budget_trim"),
);

/** The five §3 content sections, in `budget.ts` component order. */
export const PRUNE_SECTIONS = Object.freeze(["system", "memory", "history", "tool", "task"] as const);
export type PruneSection = (typeof PRUNE_SECTIONS)[number];

/**
 * Every `PruneSection` name is also a `budget.ts` component name, which is what
 * lets `budget_trim` cap a section by reading `allocation.parts[section]` without
 * a translation table that could disagree with the budget.
 */
const SECTION_TO_COMPONENT: Readonly<Record<PruneSection, BudgetComponent>> = Object.freeze({
  system: "system",
  memory: "memory",
  history: "history",
  tool: "tool",
  task: "task",
});

/* ========================================================================== */
/* configuration — every number §3 calls "configurable"                       */
/* ========================================================================== */

/**
 * §3 says "configurable token budget" and not one of the seven categories has a
 * threshold written into it. Each default below carries the reason it is that
 * number, because a default nobody can justify is a default nobody should tune.
 */
export const PRUNE_DEFAULTS = Object.freeze({
  /**
   * `irrelevant_memories` cut-off, applied to `PruneItem.relevance`.
   *
   * 0.15 and NOT 0.5. Two constraints pull in opposite directions: §3 wants
   * irrelevant memories gone, and TASK.md §4 says stale information must not be
   * physically deleted and that age must never be strong enough to bury a correct
   * durable fact. A 0.5 cut would silently delete a correct-but-unremarkable
   * project fact the model needed; a 0 cut would never fire and the stage would be
   * a stage in name only. 0.15 sits below anything a real retrieval returns as a
   * hit (retrieval.ts `passesThresholds` requires `minFinal`, far above it) while
   * still collecting genuine tail noise.
   */
  minRelevance: 0.15,
  /**
   * `stale_entries` freshness cut, applied to `PruneItem.freshness`.
   *
   * ZERO by default, and that is a deliberate refusal rather than an oversight.
   * Freshness is a WEIGHT in §1's scoring formula and the smallest positive one
   * precisely because §4 forbids deleting old knowledge; turning it into a kill
   * switch here would contradict that. Age alone never removes anything — only
   * `lifecycleStatus !== "ACTIVE"` does, and that is a STATUS, applied here by
   * reading it and never by deleting a row (§4 "не удалять устаревшую информацию
   * физически").
   */
  staleFreshnessFloor: 0,
  /**
   * How many recent `history` items survive `excess_history`. Newest win, ties
   * broken by id so the answer cannot depend on the input order.
   */
  maxHistoryItems: 8,
  /**
   * Occurrences of one identical tool output at which the later ones are
   * collapsed. 2 means "the second copy of an identical output buys nothing",
   * which is the honest reading of §3's "повторяющиеся tool outputs": one copy is
   * information, the second is a re-read.
   */
  repeatedToolOutputThreshold: 2,
  /**
   * The §22 usefulness bar, used ONLY to compute the reported ratio. It removes
   * nothing: an item below the floor is still sent, and `usefulRatio` is what
   * records the fact that its tokens bought less than the floor.
   */
  usefulFloor: 0.5,
  /**
   * `usefulness` for an item that supplied none. 1 = "count it as useful", which
   * is the honest default for a `task`/`history`/`tool` item the pipeline selected
   * deliberately and for which there is no scoring signal.
   */
  defaultUsefulness: 1,
});

/* ========================================================================== */
/* the item contract                                                          */
/* ========================================================================== */

/**
 * One piece of context, as §3's prune stage sees it.
 *
 * Every optional field is OPTIONAL and every one has a documented neutral reading,
 * because §23 requires a missing fact to degrade the decision, never crash it and
 * never be guessed at.
 */
export interface PruneItem {
  /** Unique within one `pruneContext` call. Used as the deterministic tie-break. */
  id: string;
  /** Which §3 budget section this item belongs to. */
  section: PruneSection;
  /** The text the model would read. Its length IS the cost (estimated, never a tokenizer count). */
  text: string;
  /**
   * Precomputed token cost. When absent it is `estimateTokens(text)`. Never a real
   * tokenizer count — see `tokenizer.ts TOKENIZER_METHOD`.
   */
  tokens?: number | undefined;
  /**
   * [0,1] relevance, already produced by the ranking stage. `irrelevant_memories`
   * drops an item strictly below `minRelevance`. Absent = "not measured", which is
   * NOT "irrelevant": the stage refuses to guess.
   */
  relevance?: number | undefined;
  /** [0,1]; drives the reported useful/total ratio. Absent = `defaultUsefulness`. */
  usefulness?: number | undefined;
  /**
   * `record_meta.lifecycle_status`. Anything in `LIFECYCLE_STATUSES` other than
   * ACTIVE is stale BY STATUS (§4). The row is never deleted — it is simply not put
   * in this packet.
   */
  lifecycleStatus?: string | undefined;
  /**
   * `freshnessScoreFromVerified(...)` from the caller. Compared against
   * `staleFreshnessFloor`; absent = "not measured" and therefore not stale.
   */
  freshness?: number | undefined;
  /**
   * `record_meta.canonical_id` (§7). Items sharing a canonical id are the same
   * fact. Absent falls back to claim-text identity.
   */
  canonicalId?: string | undefined;
  /**
   * Content key for repeated-output detection. Absent = `foldForEquality(text)`,
   * the same fold `conflict.ts` and `dedup.ts` use, so "the same output" means the
   * same thing in all three modules.
   */
  contentKey?: string | undefined;
  /** Tool name, for a `tool`-section item that is a tool DEFINITION. */
  toolName?: string | undefined;
  /** True when a `tool`-section item is a tool OUTPUT rather than a definition. */
  toolOutput?: boolean | undefined;
  /**
   * Monotonic ordering for `history`/`task`: a larger number is more recent.
   * Ties break on id, so the kept window never depends on array order.
   */
  sequence?: number | undefined;
  /** Pinned items sort first within their section. They are still capped. */
  pinned?: boolean | undefined;
}

/* ========================================================================== */
/* the report                                                                 */
/* ========================================================================== */

/** Every token a stage's drop `reason` can carry. Closed, so a test can enumerate. */
export const PRUNE_DROP_REASONS = Object.freeze([
  /** `relevance < minRelevance`. */
  "low_relevance",
  /** Two items share a `canonical_id` (§7). */
  "canonical_id_shared",
  /** Two items fold to the same claim text and neither carries a canonical id. */
  "identical_claim_text",
  /** `lifecycle_status` is a §4 status other than ACTIVE. */
  "lifecycle_not_active",
  /** `freshness < staleFreshnessFloor`. */
  "below_freshness_floor",
  /** The caller named this id in `alreadyKnownIds`. */
  "declared_already_known",
  /** The same claim text already appears in an unconditional section. */
  "already_present_in_task",
  /** An identical tool output beyond `repeatedToolOutputThreshold`. */
  "repeated_tool_output",
  /** Outside the newest `maxHistoryItems` history turns. */
  "excess_history",
  /** The tool is not in the task's exposure (§12). */
  "not_exposed_for_task",
  /** The section's §3 budget share is exhausted. */
  "section_budget_exhausted",
  /** The whole §3 total is exhausted, section caps notwithstanding. */
  "total_budget_exhausted",
] as const);
export type PruneDropReason = (typeof PRUNE_DROP_REASONS)[number];

/**
 * ONE stage of §3's pipeline, reported whether or not it removed anything.
 *
 * A stage with `dropped: 0` is the receipt that it ran and found nothing. That is
 * the difference between "pruning removed nothing" (a measurement) and "pruning
 * did not happen" (a defect), and §26 makes them different verdicts.
 */
export interface PruneStage {
  /** Which stage this is. */
  stage: PruneStageName;
  /** `"content"` for §3's seven, `"budget"` for the arithmetic that caps them. */
  category: "content" | "budget";
  /** How many items entered the stage. */
  input: number;
  /** How many the stage removed. Zero is a real, reportable value. */
  dropped: number;
  /** How many survived the stage. */
  kept: number;
  /** Estimated tokens entering the stage. */
  tokensIn: number;
  /** Estimated tokens leaving it. */
  tokensOut: number;
  /** `tokensIn - tokensOut`. Reported, so a stage's saving is a number not a claim. */
  tokensDropped: number;
  /** Drop counts by closed reason token. Empty when nothing was dropped. */
  reasons: Readonly<Record<string, number>>;
  /** One sentence naming what the stage decided. */
  detail: string;
  /**
   * True when the stage itself THREW, or could not run at all because an input it
   * depends on failed. Its items were all left alive and the other stages still ran
   * — §23, made observable.
   */
  failed: boolean;
  /**
   * True when the stage RAN but a contribution it was supposed to make did not
   * complete — the best-effort path taken WITH its reason recorded instead of
   * swallowed.
   *
   * DISTINCT FROM `failed`, and the distinction is load-bearing: a `failed` stage
   * removed nothing at all, whereas a `degraded` one removed what it could and
   * says which part it could not. Reporting the partial failure as `failed` would be
   * a second false report — it would claim the stage dropped nothing when it had
   * already dropped everything it was able to. A caller that wants to know "did §3
   * finish?" tests `failed || degraded` across every stage rather than either alone.
   */
  degraded: boolean;
  /** The thrown message when `failed` or `degraded`, else `""`. */
  error: string;
}

/** One removed item, named. So "why is this fact missing from the packet?" is answerable. */
export interface PruneDrop {
  id: string;
  section: PruneSection;
  stage: PruneStageName;
  reason: PruneDropReason;
  tokens: number;
  /** For a duplicate, the id that represents the fact instead. */
  keptTwin?: string;
}

/** Per-section accounting. */
export interface PruneSectionReport {
  section: PruneSection;
  /** The §3 share this section was capped at. 0 when no budget was supplied. */
  cap: number;
  /** Tokens of the items actually kept. Always <= `cap` when a budget exists. */
  tokens: number;
  /** Tokens before this section was trimmed. */
  tokensIn: number;
  items: number;
  /** True when an item had to be shortened rather than dropped or kept whole. */
  truncated: boolean;
}

export interface PruneMetrics {
  /** Tokens of everything handed in. §22's denominator before pruning. */
  poolTokens: number;
  /** Tokens of the packet §3 actually produces. */
  totalTokens: number;
  /** Tokens of kept items at or above `usefulFloor`. */
  usefulTokens: number;
  bySection: Readonly<Record<PruneSection, number>>;
}

/**
 * Everything §3 did, in one value.
 *
 * This object IS the receipt. It is what a caller reads to answer "what did you
 * remove, how much did it save, and was the total respected", without re-running
 * anything.
 */
export interface PruneReport {
  /** One entry per stage in `PRUNE_STAGES` order — all of them, always. */
  stages: readonly PruneStage[];
  /** The surviving items, in a deterministic order (see `orderKept`). */
  kept: readonly PruneItem[];
  /** Every removed item, in the order it was removed. */
  dropped: readonly PruneDrop[];
  sections: readonly PruneSectionReport[];
  tokens: PruneMetrics;
  /** `usefulTokens / totalTokens`. §22's "useful context / total context". */
  usefulRatio: number;
  /** `usefulTokens / poolTokens`. How much of the found pool was worth sending. */
  usefulToPoolRatio: number;
  /** `1 - totalTokens / poolTokens`. 0 when nothing was pruned. */
  reductionRatio: number;
  /** The budget this prune was capped against, or null when uncapped. */
  budget: Allocation | null;
  /**
   * `sum(section tokens) <= budget.total`, checked AFTER the trim rather than
   * assumed.
   *
   * `true` when no budget was requested at all (nothing to respect), `false` when a
   * budget WAS supplied but REJECTED — because the cap was never applied, so §3's
   * "never exceed the total" was never enforced and cannot be reported as held. See
   * `budget_trim.error` for which invariant broke.
   */
  withinTotal: boolean;
  /** The `usefulFloor` that produced `usefulRatio`. Echoed so the number is readable. */
  usefulFloor: number;
}

/* ========================================================================== */
/* options                                                                    */
/* ========================================================================== */

export interface PruneOptions {
  /**
   * §3's budget, normally from `budget.ts allocate()` or `budgetFromEnv`. When
   * absent the seven content stages still run and nothing is capped.
   */
  budget?: Allocation | null | undefined;
  /** Overrides `PRUNE_DEFAULTS.minRelevance`. Out-of-range values fall back. */
  minRelevance?: number | undefined;
  /** Overrides `PRUNE_DEFAULTS.staleFreshnessFloor`. */
  staleFreshnessFloor?: number | undefined;
  /** Overrides `PRUNE_DEFAULTS.maxHistoryItems`. */
  maxHistoryItems?: number | undefined;
  /** Overrides `PRUNE_DEFAULTS.repeatedToolOutputThreshold`. */
  repeatedToolOutputThreshold?: number | undefined;
  /** Overrides `PRUNE_DEFAULTS.usefulFloor`. Removes nothing; measures only. */
  usefulFloor?: number | undefined;
  /** The task text, for `unrelated_tools` when `exposedTools` is not supplied. */
  task?: string | undefined;
  /**
   * The tool names §12 exposed for this task. When omitted and `task` is given,
   * `exposeTools(task)` decides — the cluster's own §12 module, not a second copy
   * of the policy. When BOTH are omitted the stage is skipped and reports it.
   */
  exposedTools?: readonly string[] | undefined;
  /** Forwarded to `exposeTools` (catalogue injection, capabilities). */
  toolOptions?: ExposeToolsOptions | undefined;
  /** Ids the caller states the model already has. */
  alreadyKnownIds?: readonly string[] | undefined;
  /**
   * §7's semantic backend, IF one exists. §25 forbids mandatory embeddings, so it
   * is absent on this host and the `duplicates` stage runs on identity alone —
   * which is reported, not silently narrowed.
   */
  semanticIdentity?: ((a: PruneItem, b: PruneItem) => number) | null | undefined;
  /**
   * Similarity at which `semanticIdentity` merges two memories. Mirrors
   * `dedup.ts DEDUP_SEMANTIC_THRESHOLD` (0.9) and is only read when a backend is
   * actually supplied.
   */
  semanticThreshold?: number | undefined;
}

/* ========================================================================== */
/* small helpers — all total, none throws                                      */
/* ========================================================================== */

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function nonNegativeOr(value: unknown, fallback: number): number {
  const n = finiteOr(value, Number.NaN);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function unitOr(value: unknown, fallback: number): number {
  const n = finiteOr(value, Number.NaN);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(1, Math.max(0, n));
}

/** A finite, non-negative token count. Never negative, never NaN. */
function tokensOf(item: PruneItem): number {
  const declared = finiteOr(item.tokens, Number.NaN);
  if (Number.isFinite(declared) && declared >= 0) return Math.trunc(declared);
  return estimateTokens(item.text);
}

/**
 * The identity key used by `duplicates` and `already_known`: PURE CLAIM TEXT.
 *
 * FIX: this used to be `foldForEquality(`${item.id}\u0000${item.text}`)` — a key that
 * prefixed the record's own id. Prefixing the id makes the key IDENTITY-THE-ID,
 * not identity-the-claim, and that defeated both stages that use it:
 *
 *   - `already_known` (line ~830/~835): the unconditional set is filled with
 *     `item.canonicalId ?? claimKeyOf(item)` for system/task/pinned-history items and
 *     probed with the same expression for memory items. With the id in the key the
 *     two can only match when the two items SHARE AN ID, so for distinct records the
 *     `already_present_in_task` reason was UNREACHABLE — measured: a memory item whose
 *     text is stated verbatim in a task item survived the stage. The reason token is
 *     still declared at PRUNE_DROP_REASONS, so the module was documenting a verdict it
 *     could not reach.
 *   - `duplicates` (line ~986): two memory items with IDENTICAL text but different ids
 *     got different keys and were never grouped, so `identical_claim_text` was
 *     unreachable for the same reason — also measured.
 *
 * It was an internal inconsistency, not a design choice: `repeated_tool_outputs` in
 * this same file already uses pure-text identity (`item.contentKey ??
 * foldForEquality(item.text)`), and `canonicalId` remains the higher-precedence key at
 * every call site, so an item that SHOULD be identified by id still is.
 */
function claimKeyOf(item: PruneItem): string {
  return foldForEquality(item.text);
}

function isSection(value: unknown): value is PruneSection {
  return typeof value === "string" && (PRUNE_SECTIONS as readonly string[]).includes(value);
}

/** A §4 lifecycle status other than ACTIVE, or null. */
function staleLifecycle(item: PruneItem): string | null {
  const status = item.lifecycleStatus;
  if (typeof status !== "string") return null;
  if (!(LIFECYCLE_STATUSES as readonly string[]).includes(status)) return null;
  return status === "ACTIVE" ? null : status;
}

function totalTokensOf(items: readonly PruneItem[]): number {
  let total = 0;
  for (const item of items) total += tokensOf(item);
  return total;
}

/** Deterministic item order: newer `sequence` first, then id. */
function bySequenceThenId(a: PruneItem, b: PruneItem): number {
  const va = finiteOr(a.sequence, 0);
  const vb = finiteOr(b.sequence, 0);
  if (va !== vb) return vb - va;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Fill order inside one section: pinned first, then most useful, then relevance, then id. */
function byFillOrder(a: PruneItem, b: PruneItem): number {
  if ((a.pinned === true) !== (b.pinned === true)) return a.pinned === true ? -1 : 1;
  const ua = unitOr(a.usefulness, PRUNE_DEFAULTS.defaultUsefulness);
  const ub = unitOr(b.usefulness, PRUNE_DEFAULTS.defaultUsefulness);
  if (ua !== ub) return ub - ua;
  const ra = unitOr(a.relevance, 1);
  const rb = unitOr(b.relevance, 1);
  if (ra !== rb) return rb - ra;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * The order §3's packet is rendered in: `PRUNE_SECTIONS` order, and inside a
 * section the fill order. Fully determined by the items, never by input order.
 */
export function orderKept(items: readonly PruneItem[]): PruneItem[] {
  const sectionRank = (section: PruneSection): number => {
    const index = (PRUNE_SECTIONS as readonly string[]).indexOf(section);
    return index < 0 ? PRUNE_SECTIONS.length : index;
  };
  return [...items].sort(
    (a, b) => sectionRank(a.section) - sectionRank(b.section) || byFillOrder(a, b) || bySequenceThenId(a, b),
  );
}

/**
 * Shorten `text` so it fits `roomTokens`, on code points.
 *
 * Used in exactly one situation: the highest-priority item in a section cannot fit
 * the section's remaining room even alone. Dropping the user's own request because
 * its text is long would be a worse answer than sending a shortened one, and §3's
 * "never exceed the total" is preserved either way because the shortened text is
 * MEASURED, not assumed.
 *
 * `estimateTokens` is non-decreasing in the length of the text (tokenizer.ts G4,
 * stated for prepending; appending runs is the same monotonicity), which is what
 * makes the binary search below terminate on a real boundary rather than oscillating.
 */
export function truncateToTokens(text: string, roomTokens: number): string {
  const full = estimateTokens(text);
  if (full <= roomTokens) return text;
  if (roomTokens <= 0) return "";
  const points = Array.from(text);
  let low = 0;
  let high = points.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateTokens(points.slice(0, mid).join("")) <= roomTokens) low = mid;
    else high = mid - 1;
  }
  return points.slice(0, low).join("");
}

/* ========================================================================== */
/* the per-call working set — a parameter, never module state                 */
/* ========================================================================== */

/** A stage that did not run, still owed an entry in the report. */
interface PendingStage {
  name: PruneStageName;
  category: "content" | "budget";
  input: number;
  tokens: number;
  detail: string;
  /**
   * Non-empty when the stage did not run because something it depends on THREW,
   * rather than because it had nothing to do. This is the difference between "the
   * caller gave me nothing to judge" (not a failure) and "the judgement blew up" (a
   * failure the caller must be able to see).
   */
  error: string;
}

/** The mutable working set of ONE `pruneContext` call. */
interface Working {
  readonly minRelevance: number;
  readonly staleFloor: number;
  readonly maxHistory: number;
  readonly repeatThreshold: number;
  readonly exposed: Set<string> | null;
  /** Why `exposed` is null when that was a FAILURE rather than an absent input. */
  readonly exposureError: string;
  readonly pending: PendingStage[];
  drops: PruneDrop[];
  stages: PruneStage[];
  truncated: Set<PruneSection>;
}

/**
 * Run one stage. A throwing stage is reported, not propagated (§23): its predicate
 * returns "keep" for everything, so nothing it would have removed is removed and
 * the remaining stages still run.
 *
 * `degradedError` is for a stage that RAN but could not complete one of its
 * contributions — `duplicateStage`'s optional semantic tier is the case in point.
 * It is reported as `degraded` rather than `failed`, because the identity tier
 * already did its work and claiming the stage dropped nothing would be its own kind
 * of false report.
 */
function runStage(
  working: Working,
  name: PruneStageName,
  category: "content" | "budget",
  input: readonly PruneItem[],
  predicate: (item: PruneItem) => { drop: boolean; reason?: PruneDropReason; twin?: string },
  degradedError = "",
): PruneItem[] {
  const tokensIn = totalTokensOf(input);
  const kept: PruneItem[] = [];
  const reasons: Record<string, number> = {};
  let dropped = 0;
  let failed = false;
  let error = "";

  for (const item of input) {
    let verdict: { drop: boolean; reason?: PruneDropReason; twin?: string };
    try {
      verdict = predicate(item);
    } catch (thrown) {
      failed = true;
      if (error === "") error = String(thrown);
      verdict = { drop: false };
    }
    if (verdict.drop) {
      dropped += 1;
      const reason: PruneDropReason = verdict.reason ?? "low_relevance";
      reasons[reason] = (reasons[reason] ?? 0) + 1;
      const drop: PruneDrop = { id: item.id, section: item.section, stage: name, reason, tokens: tokensOf(item) };
      if (verdict.twin !== undefined) drop.keptTwin = verdict.twin;
      working.drops.push(drop);
    } else {
      kept.push(item);
    }
  }

  const tokensOut = totalTokensOf(kept);
  // A pre-recorded contribution failure never overwrites a predicate throw: both are
  // real, and `error` is the FIRST one by construction, matching how the loop above
  // keeps only the first thrown message.
  const degraded = !failed && degradedError !== "";
  if (degraded) error = degradedError;
  working.stages.push(
    Object.freeze({
      stage: name,
      category,
      input: input.length,
      dropped,
      kept: kept.length,
      tokensIn,
      tokensOut,
      tokensDropped: tokensIn - tokensOut,
      reasons: Object.freeze(reasons),
      detail: describeStage({
        failed,
        degraded,
        error,
        name,
        dropped,
        inputCount: input.length,
        saved: tokensIn - tokensOut,
      }),
      failed,
      degraded,
      error,
    }),
  );
  return kept;
}

/**
 * One sentence naming what a content stage decided, in the two failure vocabularies
 * the report actually distinguishes.
 */
function describeStage(a: {
  failed: boolean;
  degraded: boolean;
  error: string;
  name: PruneStageName;
  dropped: number;
  inputCount: number;
  saved: number;
}): string {
  if (a.failed) return `stage ${a.name} failed and removed nothing: ${a.error}`;
  if (a.degraded) {
    return `stage ${a.name} removed ${a.dropped} of ${a.inputCount} item(s) but could not complete every check: ${a.error}`;
  }
  return `removed ${a.dropped} of ${a.inputCount} item(s), saving ${a.saved} estimated token(s)`;
}

/**
 * Record a stage that did not run, so the report still accounts for it.
 *
 * The entry is buffered on the call's `Working` rather than appended to `stages`
 * immediately, because `PRUNE_STAGES` order is the report order and the control
 * flow reaches the stages in that order only by accident of nesting.
 *
 * `error` is the difference between a stage that had nothing to do (not a failure)
 * and a stage whose dependency threw (a failure, reported with `failed: true` so
 * §23's degradation is observable rather than silent).
 */
function skipStage(
  working: Working,
  name: PruneStageName,
  category: "content" | "budget",
  input: readonly PruneItem[],
  detail: string,
  error = "",
): void {
  working.pending.push({ name, category, input: input.length, tokens: totalTokensOf(input), detail, error });
}

/* ========================================================================== */
/* pruneContext                                                               */
/* ========================================================================== */

/** Normalise whatever was handed in into a usable item list. Never throws. */
function normaliseItems(input: unknown): PruneItem[] {
  const list = Array.isArray(input)
    ? input
    : Array.isArray((input as { items?: unknown } | null)?.items)
      ? ((input as { items: unknown[] }).items)
      : [];
  const out: PruneItem[] = [];
  for (const candidate of list) {
    if (candidate === null || typeof candidate !== "object") continue;
    const item = candidate as PruneItem;
    if (typeof item.id !== "string" || item.id.trim() === "") continue;
    if (typeof item.text !== "string") continue;
    if (!isSection(item.section)) continue;
    out.push({ ...item });
  }
  return out;
}

/**
 * §12's exposure, degrading to "cannot judge" rather than throwing.
 *
 * THE SWALLOW IS FIXED, NOT REMOVED (§23 still holds — this never throws), but the
 * throw is no longer silent. `exposeTools` reads `options.catalogue`,
 * `options.config` and `options.capabilities` OUTSIDE its own guard, so a caller
 * that forwards a `toolOptions` object whose accessors throw really does make it
 * throw (measured — see tests/cluster-17-prune-errors.test.ts ARM B). Returning a
 * bare `null` for that made `unrelated_tools` report "no tool exposure was supplied
 * or derivable", which is a FALSE statement about the caller: a task WAS supplied.
 * Every unrelated tool then survived and the report read as a clean run.
 *
 * So the outcome now carries WHY it was null: `error` is empty when there was
 * genuinely nothing to derive from (the contract-correct skip) and holds the
 * thrown message when the derivation blew up.
 */
function resolveExposure(options: PruneOptions): { names: Set<string> | null; error: string } {
  const supplied = options.exposedTools;
  if (Array.isArray(supplied)) {
    const names = new Set<string>();
    for (const name of supplied) if (typeof name === "string") names.add(name);
    return { names, error: "" };
  }
  const task = options.task;
  if (typeof task !== "string") return { names: null, error: "" };
  try {
    const exposure = exposeTools(task, options.toolOptions ?? {});
    const names = new Set<string>();
    for (const name of Array.isArray(exposure.prompt) ? exposure.prompt : []) {
      if (typeof name === "string") names.add(name);
    }
    return { names, error: "" };
  } catch (thrown) {
    // Degradation stays (§23: the prune does not abort); the diagnostic is what was
    // missing. Recorded so `unrelated_tools` reports `failed` with this message.
    return { names: null, error: `§12 tool exposure could not be derived for the supplied task: ${String(thrown)}` };
  }
}

/**
 * §3's pruning: run all seven content stages, then cap to the budget, and report
 * every one of them.
 *
 * NEVER throws. A stage that throws is reported with `failed: true` and removes
 * nothing (§23); a budget that is not a valid allocation is ignored rather than
 * fatal; a task that cannot be exposed makes `unrelated_tools` a no-op that says so.
 *
 * ORDER IS FIXED and it is §3's order, with two documented reasons for the sequence:
 *  - `irrelevant_memories` runs FIRST so the later identity stages compare as few
 *    items as possible (O(n) once instead of several times over dead weight);
 *  - `already_known` runs AFTER `duplicates` so "already known" is asked about the
 *    items that survived canonicalisation — otherwise a duplicate of something the
 *    task already states would be reported as a duplicate, which is a less useful
 *    reason than "the task already says this".
 */
export function pruneContext(input: unknown, options: PruneOptions = {}): PruneReport {
  const items = normaliseItems(input);

  const minRelevance = unitOr(options.minRelevance, PRUNE_DEFAULTS.minRelevance);
  const staleFloor = unitOr(options.staleFreshnessFloor, PRUNE_DEFAULTS.staleFreshnessFloor);
  const declaredMaxHistory = nonNegativeOr(options.maxHistoryItems, PRUNE_DEFAULTS.maxHistoryItems);
  const maxHistory = Math.trunc(declaredMaxHistory);
  const declaredRepeat = nonNegativeOr(options.repeatedToolOutputThreshold, PRUNE_DEFAULTS.repeatedToolOutputThreshold);
  const repeatThreshold = Math.max(1, Math.trunc(declaredRepeat));
  const usefulFloor = unitOr(options.usefulFloor, PRUNE_DEFAULTS.usefulFloor);

  const declaredKnown = new Set<string>();
  for (const id of Array.isArray(options.alreadyKnownIds) ? options.alreadyKnownIds : []) {
    if (typeof id === "string") declaredKnown.add(id);
  }

  const exposure = resolveExposure(options);

  const working: Working = {
    minRelevance,
    staleFloor,
    maxHistory,
    repeatThreshold,
    exposed: exposure.names,
    exposureError: exposure.error,
    pending: [],
    drops: [],
    stages: [],
    truncated: new Set<PruneSection>(),
  };

  /* -- stage 1: irrelevant memories ---------------------------------------- */
  let alive: PruneItem[] = items;
  if (alive.length === 0) {
    skipStage(working, "irrelevant_memories", "content", alive, "no items entered pruning");
  } else {
    alive = runStage(working, "irrelevant_memories", "content", alive, (item) => ({
      drop: item.section === "memory" && unitOr(item.relevance, 1) < minRelevance,
      reason: "low_relevance",
    }));
  }

  /* -- stage 2: duplicates (§7 residual at assembly time) ------------------ */
  if (alive.length > 0) {
    alive = duplicateStage(working, alive, options);
  } else {
    skipStage(working, "duplicates", "content", alive, "no items survived irrelevant_memories");
  }

  /* -- stage 3: stale entries (§4 status, never a delete) ------------------- */
  if (alive.length > 0) {
    alive = runStage(working, "stale_entries", "content", alive, (item) => {
      if (staleLifecycle(item) !== null) return { drop: true, reason: "lifecycle_not_active" };
      const freshness = item.freshness;
      if (typeof freshness === "number" && Number.isFinite(freshness) && freshness < staleFloor) {
        return { drop: true, reason: "below_freshness_floor" };
      }
      return { drop: false };
    });
  } else {
    skipStage(working, "stale_entries", "content", alive, "no items survived duplicates");
  }

  /* -- stage 4: already known data (claim identity, never resemblance) ------ */
  if (alive.length > 0) {
    const unconditional = new Set<string>();
    for (const item of alive) {
      const readsUnconditionally =
        item.section === "system" || item.section === "task" || (item.section === "history" && item.pinned === true);
      if (readsUnconditionally) unconditional.add(item.canonicalId ?? claimKeyOf(item));
    }
    alive = runStage(working, "already_known", "content", alive, (item) => {
      if (item.section !== "memory") return { drop: false };
      if (declaredKnown.has(item.id)) return { drop: true, reason: "declared_already_known" };
      const key = item.canonicalId ?? claimKeyOf(item);
      return { drop: unconditional.has(key), reason: "already_present_in_task" };
    });
  } else {
    skipStage(working, "already_known", "content", alive, "no items survived stale_entries");
  }

  /* -- stage 5: repeated tool outputs --------------------------------------- */
  if (alive.length > 0) {
    const seenOutputs = new Map<string, number>();
    alive = runStage(working, "repeated_tool_outputs", "content", alive, (item) => {
      if (item.section !== "tool" || item.toolOutput !== true) return { drop: false };
      const key = item.contentKey ?? foldForEquality(item.text);
      const count = (seenOutputs.get(key) ?? 0) + 1;
      seenOutputs.set(key, count);
      return { drop: count >= repeatThreshold, reason: "repeated_tool_output" };
    });
  } else {
    skipStage(working, "repeated_tool_outputs", "content", alive, "no items survived already_known");
  }

  /* -- stage 6: excess history ---------------------------------------------- */
  if (alive.length > 0) {
    const newest = alive
      .filter((item) => item.section === "history")
      .sort(bySequenceThenId)
      .slice(0, maxHistory)
      .map((item) => item.id);
    const allowed = new Set(newest);
    alive = runStage(working, "excess_history", "content", alive, (item) => ({
      drop: item.section === "history" && !allowed.has(item.id),
      reason: "excess_history",
    }));
  } else {
    skipStage(working, "excess_history", "content", alive, "no items survived repeated_tool_outputs");
  }

  /* -- stage 7: unrelated tools (§12 exposure) ------------------------------ */
  if (alive.length === 0) {
    skipStage(working, "unrelated_tools", "content", alive, "no items survived excess_history");
  } else if (working.exposed === null) {
    if (working.exposureError !== "") {
      // The stage could not RUN: §12's decision blew up on a task the caller DID
      // supply. `failed: true` rather than a clean zero, because a reader must not
      // conclude "every tool in this packet is related to the task" from a stage
      // that never ran. All tools stay alive (§23) — but the report says so.
      skipStage(
        working,
        "unrelated_tools",
        "content",
        alive,
        `tool exposure could not be derived, so no tool could be judged: ${working.exposureError}`,
        working.exposureError,
      );
    } else {
      // The contract-correct skip: nothing to judge and nothing claimed. Not a failure.
      skipStage(
        working,
        "unrelated_tools",
        "content",
        alive,
        "no tool exposure was supplied or derivable, so no tool could be judged unrelated",
      );
    }
  } else {
    const exposed = working.exposed;
    alive = runStage(working, "unrelated_tools", "content", alive, (item) => ({
      drop: item.section === "tool" && typeof item.toolName === "string" && !exposed.has(item.toolName),
      reason: "not_exposed_for_task",
    }));
  }

  /* -- stage 8: the token budget (§3's "never exceed the total") ------------ */
  const budgetVerdict = validBudget(options.budget);
  const budget = budgetVerdict.allocation;
  let kept = alive;
  const sections: PruneSectionReport[] = [];
  if (budget === null) {
    skipStage(
      working,
      "budget_trim",
      "budget",
      alive,
      budgetVerdict.error !== ""
        ? budgetVerdict.error
        : "no usable §3 budget was supplied, so nothing was capped",
      budgetVerdict.error,
    );
    for (const section of PRUNE_SECTIONS) {
      const inSection = alive.filter((item) => item.section === section);
      const tokens = totalTokensOf(inSection);
      sections.push({
        section,
        cap: 0,
        tokens,
        tokensIn: tokens,
        items: inSection.length,
        truncated: false,
      });
    }
  } else {
    kept = budgetTrim(working, alive, budget);
    for (const section of PRUNE_SECTIONS) {
      const keptIn = kept.filter((item) => item.section === section);
      const allIn = alive.filter((item) => item.section === section);
      sections.push({
        section,
        cap: nonNegativeOr(budget.parts[SECTION_TO_COMPONENT[section]], 0),
        tokens: totalTokensOf(keptIn),
        tokensIn: totalTokensOf(allIn),
        items: keptIn.length,
        truncated: working.truncated.has(section),
      });
    }
  }

  kept = orderKept(kept);

  /* -- metrics -------------------------------------------------------------- */
  const poolTokens = totalTokensOf(items);
  const totalTokens = totalTokensOf(kept);
  let usefulTokens = 0;
  for (const item of kept) {
    if (unitOr(item.usefulness, PRUNE_DEFAULTS.defaultUsefulness) >= usefulFloor) usefulTokens += tokensOf(item);
  }
  const bySection = Object.freeze({
    system: totalTokensOf(kept.filter((i) => i.section === "system")),
    memory: totalTokensOf(kept.filter((i) => i.section === "memory")),
    history: totalTokensOf(kept.filter((i) => i.section === "history")),
    tool: totalTokensOf(kept.filter((i) => i.section === "tool")),
    task: totalTokensOf(kept.filter((i) => i.section === "task")),
  }) as Readonly<Record<PruneSection, number>>;

  return Object.freeze({
    stages: orderStages(working.stages, working.pending),
    kept,
    dropped: Object.freeze([...working.drops]),
    sections: Object.freeze(sections),
    tokens: Object.freeze({ poolTokens, totalTokens, usefulTokens, bySection }),
    usefulRatio: totalTokens > 0 ? usefulTokens / totalTokens : 0,
    usefulToPoolRatio: poolTokens > 0 ? usefulTokens / poolTokens : 0,
    reductionRatio: poolTokens > 0 ? 1 - totalTokens / poolTokens : 0,
    budget,
    // A REJECTED budget must never read as "§3's total was respected". It was not
    // enforced, and an invariant that was never enforced cannot be reported as held —
    // so a supplied-but-invalid allocation makes this `false` rather than vacuously
    // `true`. `budget_trim.error` says which invariant broke. This is the last place
    // the swallow could still have produced a false PASS, so it is closed explicitly.
    withinTotal: budget !== null ? totalTokens <= budget.total : budgetVerdict.error === "",
    usefulFloor,
  });
}

/* ========================================================================== */
/* stage 2 and stage 8 in detail                                              */
/* ========================================================================== */

/**
 * §7's residual, at packet-assembly time.
 *
 * Identity is `canonical_id` when the caller supplied one, and the folded claim
 * text otherwise. Two items in the same group: the fill-order winner survives and
 * the other is dropped with `keptTwin` naming the survivor, so "why is this one
 * here and not that one" has an answer.
 *
 * `semanticIdentity` is consulted ONLY when supplied, at `semanticThreshold`
 * (default `dedup.ts DEDUP_SEMANTIC_THRESHOLD`'s 0.9, restated as this file's own
 * default rather than imported, because §25 forbids a mandatory embedding backend
 * and a default that cannot be read without one is not a default). On this host it
 * is never supplied and the stage runs on identity alone — which the stage detail
 * says, so a reader is never left believing a semantic tier ran.
 *
 * A backend that throws contributes NOTHING: the identity groups already computed
 * stand, and the throw is REPORTED — as `duplicates.degraded` with the message in
 * `duplicates.error`. (Before this fix the throw was genuinely swallowed here and
 * that sentence was untrue; see the catch below.)
 */
function duplicateStage(working: Working, alive: readonly PruneItem[], options: PruneOptions): PruneItem[] {
  /** id -> the id that represents the fact, plus the reason to report. */
  const survivorOf = new Map<string, { id: string; reason: PruneDropReason }>();

  const groups = new Map<string, PruneItem[]>();
  for (const item of alive) {
    if (item.section !== "memory") continue;
    const key = typeof item.canonicalId === "string" && item.canonicalId !== "" ? `cid:${item.canonicalId}` : `txt:${claimKeyOf(item)}`;
    const bucket = groups.get(key);
    if (bucket) bucket.push(item);
    else groups.set(key, [item]);
  }

  for (const [key, members] of groups) {
    if (members.length < 2) continue;
    const sorted = [...members].sort((a, b) => byFillOrder(a, b) || bySequenceThenId(a, b));
    const winner = sorted[0]!;
    const reason: PruneDropReason = key.startsWith("cid:") ? "canonical_id_shared" : "identical_claim_text";
    for (const loser of sorted.slice(1)) survivorOf.set(loser.id, { id: winner.id, reason });
  }

  const backend = options.semanticIdentity;
  let semanticError = "";
  if (typeof backend === "function") {
    const threshold = unitOr(options.semanticThreshold, 0.9);
    const memories = alive.filter((item) => item.section === "memory").sort(bySequenceThenId);
    try {
      for (let i = 0; i < memories.length; i++) {
        for (let j = i + 1; j < memories.length; j++) {
          const a = memories[i]!;
          const b = memories[j]!;
          if (survivorOf.has(a.id) && survivorOf.has(b.id)) continue;
          const score = backend(a, b);
          if (typeof score !== "number" || !Number.isFinite(score) || score < threshold) continue;
          const [keep, drop] = byFillOrder(a, b) <= 0 ? [a, b] : [b, a];
          if (!survivorOf.has(drop.id)) survivorOf.set(drop.id, { id: keep.id, reason: "identical_claim_text" });
        }
      }
    } catch (thrown) {
      // The identity groups already computed stand; a broken optional backend may not
      // remove the semantic stage, only its own contribution. That behaviour is
      // CORRECT and is kept exactly as it was — §25 makes the backend optional, so a
      // dead one must not cost the caller their identity dedup.
      //
      // What was WRONG was the silence. The docblock above has always claimed "the
      // throw is visible in the stage report"; measured before this change it was
      // visible NOWHERE — the stage reported `failed: false, error: ""` and a detail
      // reading "removed 0 of 2 item(s)", indistinguishable from a backend that
      // legitimately found no semantic twins. So the claim was documented and not
      // implemented. The diagnostic is now recorded and surfaced as `degraded`,
      // which is the honest label: the stage DID run and DID drop identity
      // duplicates, it just could not finish one of its checks.
      semanticError = `the optional semantic dedup backend threw, so identity dedup ran but the semantic tier did not: ${String(thrown)}`;
    }
  }

  return runStage(
    working,
    "duplicates",
    "content",
    alive,
    (item) => {
      const twin = survivorOf.get(item.id);
      if (twin === undefined) return { drop: false };
      return { drop: true, reason: twin.reason, twin: twin.id };
    },
    semanticError,
  );
}

/**
 * §3's total, enforced per section.
 *
 * Each section is filled in `byFillOrder` up to `allocation.parts[section]`. Because
 * the five content caps sum to at most `sumOf(allocation.parts)`, and `budget.ts`
 * guarantees that equals `allocation.total`, `sum(sectionTokens) <= total` holds
 * without a second global pass — and `PruneReport.withinTotal` re-checks it
 * afterwards anyway, because an invariant that is only argued is not enforced.
 */
function budgetTrim(working: Working, alive: readonly PruneItem[], budget: Allocation): PruneItem[] {
  const kept: PruneItem[] = [];
  const reasons: Record<string, number> = {};
  let dropped = 0;

  for (const section of PRUNE_SECTIONS) {
    const cap = nonNegativeOr(budget.parts[SECTION_TO_COMPONENT[section]], 0);
    const inSection = alive.filter((item) => item.section === section).sort(byFillOrder);
    let used = 0;
    for (const item of inSection) {
      const cost = tokensOf(item);
      if (used + cost <= cap) {
        kept.push(item);
        used += cost;
        continue;
      }
      const room = cap - used;
      if (room > 0) {
        const shortened = truncateToTokens(item.text, room);
        const shortenedTokens = estimateTokens(shortened);
        if (shortenedTokens > 0 && shortened.trim() !== "") {
          kept.push({ ...item, text: shortened, tokens: shortenedTokens });
          used += shortenedTokens;
          working.truncated.add(section);
          continue;
        }
      }
      const reason: PruneDropReason = "section_budget_exhausted";
      working.drops.push({ id: item.id, section, stage: "budget_trim", reason, tokens: cost });
      reasons[reason] = (reasons[reason] ?? 0) + 1;
      dropped += 1;
    }
  }

  const tokensIn = totalTokensOf(alive);
  const tokensOut = totalTokensOf(kept);
  working.stages.push(
    Object.freeze({
      stage: "budget_trim",
      category: "budget",
      input: alive.length,
      dropped,
      kept: kept.length,
      tokensIn,
      tokensOut,
      tokensDropped: tokensIn - tokensOut,
      reasons: Object.freeze(reasons),
      detail:
        `capped ${PRUNE_SECTIONS.join(", ")} at their §3 shares; ` +
        `${tokensOut} of ${tokensIn} estimated tokens kept against a total of ${budget.total}`,
      failed: false,
      degraded: false,
      error: "",
    }),
  );
  return kept;
}

/* ========================================================================== */
/* report assembly                                                            */
/* ========================================================================== */

/**
 * An allocation is usable only when `budget.ts assertWithinTotal` accepts it.
 *
 * Anything else is treated as "no budget to cap against" — §23 on the one input a
 * caller can get wrong silently — but the REASON is no longer discarded.
 *
 * THE SWALLOW IS FIXED, NOT REMOVED. Before this change a supplied-but-invalid
 * allocation produced `budget: null`, `budget_trim` skipped with the detail "no
 * usable §3 budget was supplied, so nothing was capped", and — because
 * `withinTotal` is vacuously true when there is no budget — `withinTotal: true`.
 * Read as a whole that is a false success in the strongest form this module can
 * produce: §3's "never exceed the total" is reported as RESPECTED for a packet of
 * 28 tokens against a `total` of 10, and the one thing the caller needed — WHICH
 * invariant broke — was thrown away. `assertWithinTotal` names it precisely
 * (`over_budget`, `invalid_total`, `invalid_part`, `not_an_object`); that name is
 * now carried through to the report instead of being caught and dropped.
 *
 * The cap is still not applied (§23 — a broken budget must not take the packet
 * down), so the drop-nothing behaviour is unchanged; only the truthfulness of the
 * report changed.
 */
function validBudget(candidate: unknown): { allocation: Allocation | null; error: string } {
  if (candidate === null || candidate === undefined || typeof candidate !== "object") {
    return { allocation: null, error: "" };
  }
  try {
    assertWithinTotal(candidate as Allocation);
    return { allocation: candidate as Allocation, error: "" };
  } catch (thrown) {
    return {
      allocation: null,
      error: `the supplied §3 budget was rejected and nothing was capped: ${String(thrown)}`,
    };
  }
}

/**
 * `PRUNE_STAGES` order, every stage present exactly once.
 *
 * A stage that never ran still gets an entry — with its own counts and the detail
 * saying it had nothing to consider — because "the stage did not run" and "the
 * stage ran and found nothing" are different facts and §26 makes them different
 * verdicts.
 */
function orderStages(runs: readonly PruneStage[], pending: readonly PendingStage[]): PruneStage[] {
  const byName = new Map<string, PruneStage>();
  for (const stage of runs) byName.set(stage.stage, stage);
  for (const skipped of pending) {
    if (byName.has(skipped.name)) continue;
    byName.set(
      skipped.name,
      Object.freeze({
        stage: skipped.name,
        category: skipped.category,
        input: skipped.input,
        dropped: 0,
        kept: skipped.input,
        tokensIn: skipped.tokens,
        tokensOut: skipped.tokens,
        tokensDropped: 0,
        reasons: Object.freeze({}) as Readonly<Record<string, number>>,
        detail: skipped.detail,
        // A skipped stage is `failed` only when it was SKIPPED BECAUSE something
        // threw. Having nothing to consider is not a failure, and saying so would
        // make every thin fixture look broken.
        failed: skipped.error !== "",
        degraded: false,
        error: skipped.error,
      }),
    );
  }
  const out: PruneStage[] = [];
  for (const name of PRUNE_STAGES) {
    const stage = byName.get(name);
    out.push(
      stage ??
        Object.freeze({
          stage: name,
          category: name === "budget_trim" ? "budget" : "content",
          input: 0,
          dropped: 0,
          kept: 0,
          tokensIn: 0,
          tokensOut: 0,
          tokensDropped: 0,
          reasons: Object.freeze({}) as Readonly<Record<string, number>>,
          detail: `stage ${name} was not reached`,
          failed: false,
          degraded: false,
          error: "",
        }),
    );
  }
  return out;
}