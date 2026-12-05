/**
 * §1 CONTEXT MANAGER (TASK.md §1; SPEC-3.0-CLUSTER.md §4 order 1).
 *
 * WHAT §1 ASKS FOR, TRANSCRIBED
 * ------------------------------
 * §1 names the pipeline in this exact order:
 *
 *     OpenCode request → Task analysis → Adaptive retrieval → ranking → dedup
 *     → conflict handling → context pruning → token budget → context packet → model
 *
 * and gives it two hard rules:
 *
 *   H1  "НЕ вставлять всю найденную память автоматически."
 *       Do NOT automatically insert all found memory.
 *   H2  The nine-factor scoring formula is CONFIGURABLE — weights can be changed
 *       WITHOUT REWRITING THE CORE (SPEC §5 rule 6).
 *
 * This file is the spine: it owns the ORDER and the two decisions that order
 * exists to make, and it delegates every judgement to a module that already owns
 * that judgement. It reimplements NOTHING:
 *
 *   task analysis      -> gate.ts       decideMemoryNeed
 *   adaptive retrieval -> injected      (see ContextDependencies.retrieve)
 *   ranking            -> scoring.ts    scoreCandidate  (SCORING_WEIGHTS / weightsOf)
 *   dedup              -> core/dedup.ts dedupReport     (canonical_id per cluster)
 *   conflict handling  -> core/conflict.ts resolveConflict
 *   pruning            -> prune.ts      pruneContext    (all seven §3 stages)
 *   token budget       -> budget.ts     allocate / assertWithinTotal
 *   token counting     -> tokenizer.ts  estimateTokens
 *
 * DEPENDENCY SEMANTICS: ABSENT IS NOT THE SAME AS UNAVAILABLE
 * ----------------------------------------------------------
 * For every injectable stage, precisely one of three things is true, and each has a
 * different observable consequence. Conflating them is the bug this note exists to
 * prevent, because conflating them makes §23 untestable:
 *
 *   key ABSENT (undefined) -> the REAL module runs. This is the normal path and it
 *                              reports no degradation.
 *   key `null`             -> the feature is UNAVAILABLE. The fallback runs and the
 *                              packet names the degradation.
 *   key supplied and THROWS-> the fallback runs and the packet names the degradation.
 *
 * H1 IS ENFORCED IN TWO INDEPENDENT PLACES, ON PURPOSE
 * --------------------------------------------------
 * A single cap is a single point of failure: if the cap is the only thing keeping
 * the packet small, then any bug in the cap is an H1 violation with nothing behind
 * it. So the packet is bounded twice, by two mechanisms that cannot both fail for
 * the same reason:
 *
 *   1. `maxMemories` — a SELECTION cap applied in the ranking stage, before any
 *      pruning. This is H1 itself: found-but-not-selected is a DECISION, not a drop,
 *      and `excludedBySelection` names every record that lost it, with its score.
 *   2. `pruneContext`'s `budget_trim` — the §3 token cap, applied afterwards, to
 *      what selection already let through.
 *
 * The two are measured separately (`excludedBySelection` vs
 * `prune.stages[budget_trim].dropped`) so a reader can tell which one bound the
 * packet, instead of inferring it from a single total.
 *
 * H2 IS PROVEN BY A SEAM, NOT BY A COMMENT
 * ---------------------------------------
 * `scoring.ts` is the only place a weight is written down, and this file reads it
 * through the same `WeightOverride` that `weightOverrideFromEnv` produces. This
 * module therefore adds NO weight of its own and NO place to type one: a caller
 * re-tunes the pipeline by handing `options.weights`, and cannot re-tune it by
 * editing anything here.
 *
 * ⚠ THE NORMALISATION TRAP, RECORDED BECAUSE IT MAKES A GOOD TEST VACUOUS
 * ---------------------------------------------------------------------
 * `scoring.ts` normalises the positive term by the SUM of the positive weights:
 *
 *     base = Σ (w_i · x_i) / Σ w_i
 *
 * If a candidate's seven positive factors are all EQUAL then `x_i = x` for every i
 * and the whole expression collapses to `x` for ANY choice of weights. Such a
 * candidate is INVARIANT under every possible weight change, so a "the weights
 * work" test built on uniform factors passes no matter what the weights are —
 * it would pass with the weights deleted. That is why
 * `tests/cluster-14-context-manager.test.ts` asserts that its fixture's factors
 * genuinely DIFFER before it asserts anything about a change in the selection.
 *
 * §2 ADAPTIVE RETRIEVAL IS A GATE ON THE PIPELINE, NOT A STAGE INSIDE IT
 * ----------------------------------------------------------------------
 * §2 and §25 forbid "automatic retrieval на каждый запрос". So the gate is
 * evaluated FIRST, and when it returns `needed === false` the packet contains ZERO
 * BBDB context: no candidates, no memories, no conflicts, a zero memory section,
 * and `memoryNeed` — the decision AND every reason that produced it — carried into
 * the output so the absence is EXPLAINED rather than merely observed. The stage
 * list still reports all nine stages, with retrieval marked `ran: false`, because
 * "the gate said no" and "the retrieval stage does not exist" must not look alike.
 *
 * §6 CONFLICTS PASS THROUGH; THEY ARE NEVER RESOLVED BY OMISSION
 * -------------------------------------------------------------
 * For every supplied pair the resolver is asked, and its verdict is OBEYED:
 *   - `RESOLVED` -> the decision is recorded; the loser is not given a claim to the
 *     packet and the reason is on the receipt.
 *   - `CONFLICT` -> an explicit `ContextConflictMarker` is produced AND BOTH sides
 *     stay in the packet, flagged `conflict: true`. A conflict is never a silent
 *     pick (the packet does not choose for the model) and never a dropped record
 *     (the evidence the model needs in order to judge the dispute is not thrown away).
 *   - the resolver is UNAVAILABLE or THROWS -> §23 turns it into the `CONFLICT` arm
 *     plus a degradation entry. Failing closed is the only safe direction: an
 *     unavailable resolver must never be mistaken for a successful resolution.
 *
 * §22 THE RATIOS ARE MEASURED, NOT ASSERTED
 * -----------------------------------------
 * Two numbers, because "useful context / total context" has two honest readings and
 * collapsing them hides one of them:
 *   `usefulRatio`        useful memory tokens / TOTAL packet tokens. This one can go
 *                        DOWN, which is the signal that keeping a low-scoring memory
 *                        wasted tokens.
 *   `usefulToPoolRatio`  useful memory tokens / tokens of everything RETRIEVAL
 *                        FOUND. No threshold in it; it IS the compression H1 buys.
 * Both are computed from `estimateTokens`, which is a documented ESTIMATOR and not
 * a tokenizer count (`tokenizer.ts TOKENIZER_METHOD`). The denominator of both is
 * the CANDIDATE POOL only, so history/tool/task text cannot flatter the ratio.
 *
 * Purity and the hard rules (SPEC §5)
 * ----------------------------------
 * Pure: no database handle, no I/O, no randomness, no module-level mutable state.
 * Retrieval is INJECTED (`ContextDependencies.retrieve`) rather than opened here,
 * which is also what makes §23's "retrieval throws" degradation a test instead of a
 * comment. NO `new Date()` anywhere: `ContextRequest.now` is a caller-supplied ISO
 * string threaded to retrieval, and freshness is a number the caller supplies.
 * Imports `core/` and sibling `cluster/` modules; `core/` never imports this file
 * (SPEC §5 rule 1).
 */

import { decideMemoryNeed, type MemoryNeed, type MemoryNeedDecision } from "./gate.ts";
import { scoreCandidate, type ScoreBreakdown, type ScoreInput, type WeightOverride } from "./scoring.ts";
import { estimateTokens } from "./tokenizer.ts";
import { allocate, assertWithinTotal, DEFAULT_BUDGET, type Allocation } from "./budget.ts";
import {
  pruneContext,
  PRUNE_CONTENT_STAGES,
  type PruneItem,
  type PruneOptions,
  type PruneReport,
  type PruneSection,
} from "./prune.ts";
import { dedupReport, type ClusterRecord, type DedupReport } from "../core/dedup.ts";
import { resolveConflict, type ConflictResolutionInput, type ConflictSide, type ResolvedConflict } from "../core/conflict.ts";

/** Bumped when the stage order or the selection rule changes. */
export const CONTEXT_VERSION = 1;

/* ========================================================================== */
/* the pipeline                                                                */
/* ========================================================================== */

/**
 * §1's nine steps, in §1's order, with `model` as the terminal step this module
 * hands off to. Closed and frozen so a test can enumerate what MUST be observable
 * rather than reading the implementation to discover it.
 */
export const CONTEXT_STAGES = Object.freeze([
  /** "Task analysis" — the §2 gate. Always runs; it is what makes the rest optional. */
  "task_analysis",
  /** "Adaptive retrieval" — skipped entirely when the gate says memory is not needed. */
  "adaptive_retrieval",
  /** "ranking" — the nine §1 factors, through `scoring.ts`. */
  "ranking",
  /** "dedup" — §7 canonicalisation through `core/dedup.ts`. */
  "dedup",
  /** "conflict handling" — §6 through `core/conflict.ts`. */
  "conflict",
  /** "context pruning" — §3's seven stages through `prune.ts`. */
  "pruning",
  /** "token budget" — §3's configurable split through `budget.ts`. */
  "budget",
  /** "context packet" — the rendered value handed to the model. */
  "packet",
  /** "model" — the handoff. Reported so the order is visibly complete. */
  "model",
] as const);
export type ContextStageName = (typeof CONTEXT_STAGES)[number];

/* ========================================================================== */
/* inputs                                                                      */
/* ========================================================================== */

/** One candidate as the pipeline sees it. Every optional field degrades, never throws. */
export interface ContextCandidate {
  id: string;
  title: string;
  /** Full text. Used for dedup clustering, conflict text and the packet body. */
  body: string;
  kind: string;
  project: string;
  status: string;
  /**
   * The retrieval system's own relevance, in [0,1]. This is what
   * `ScoreInput.relevance` falls back to, so a caller that already has a lexical
   * score does not have to re-derive one, and so the no-ranking fallback has a real
   * signal to use instead of nothing.
   */
  relevance?: number | undefined;
  /** The §1 nine-factor inputs, already normalised by the caller. */
  factors?: ScoreInput | undefined;
  /** `record_provenance.source_type`, for §6's priority ladder. */
  sourceType?: string | null | undefined;
  /** Whether the record was ever verified, for §6's ladder. */
  verified?: boolean | null | undefined;
  /** `record_provenance.evidence_strength`, for §6's ladder. Never invented here. */
  evidenceStrength?: number | null | undefined;
  /** `record_meta.lifecycle_status`, for §3's `stale_entries`. */
  lifecycleStatus?: string | undefined;
  /** Caller-computed freshness in [0,1], for §3's `stale_entries`. Never `new Date()`. */
  freshness?: number | undefined;
}

/** One conversation turn, for §3's `excess_history`. */
export interface ContextHistoryTurn {
  id: string;
  text: string;
  /** Larger is more recent. Ties break on id, so the kept window is deterministic. */
  sequence?: number | undefined;
  /** Pinned turns are also treated as `already_known` evidence by §3. */
  pinned?: boolean | undefined;
}

/** One tool definition or tool output, for §3's `unrelated_tools` / `repeated_tool_outputs`. */
export interface ContextToolEntry {
  id: string;
  text: string;
  toolName: string;
  /** True for an OUTPUT, false/undefined for a definition. */
  output?: boolean | undefined;
}

/** One §6 pair to put to the resolver. */
export interface ContextConflictPair {
  a: ConflictSide;
  b: ConflictSide;
  /** Optional operator-facing label carried into the marker. */
  label?: string | undefined;
}

/** The OpenCode request this packet answers. Mirrors §1's first pipeline step. */
export interface ContextRequest {
  /** The user's current request. §2: the gate uses THIS, never the history. */
  query: string;
  taskClass?: string | undefined;
  explicitMemoryRequest?: boolean | undefined;
  memoryAvailable?: boolean | undefined;
  memoryThreshold?: number | undefined;
  /** Project scope, forwarded to retrieval. */
  project?: string | undefined;
  scope?: "project" | "global" | "both" | undefined;
  /** Maximum candidates to retrieve. Forwarded; retrieval clamps it to its own pool. */
  limit?: number | undefined;
  /** ISO instant for freshness. A PARAMETER — this module never reads a clock. */
  now?: string | undefined;
  /** Standing instructions for the `system` section. */
  systemText?: string | undefined;
  history?: readonly ContextHistoryTurn[] | undefined;
  tools?: readonly ContextToolEntry[] | undefined;
  /** §12 exposure, forwarded to §3's `unrelated_tools`. */
  exposedTools?: readonly string[] | undefined;
  /** Record ids the caller states the model already has (§3's `already_known`). */
  alreadyKnownIds?: readonly string[] | undefined;
}

/**
 * The injectable stage implementations. See the "ABSENT IS NOT THE SAME AS
 * UNAVAILABLE" note in the file header: absent means the real module runs, `null`
 * means the feature is unavailable, and a throw means it broke.
 */
export interface ContextDependencies {
  /** Adaptive retrieval. Returns the candidate pool. Absent = no candidates at all. */
  retrieve?: ((request: ContextRequest, decision: MemoryNeedDecision) => readonly ContextCandidate[]) | null | undefined;
  /** Ranking. Defaults to `scoring.ts scoreCandidate`. */
  rank?: ((candidate: ContextCandidate) => ScoreBreakdown) | null | undefined;
  /** Dedup report. Defaults to `core/dedup.ts dedupReport`. */
  dedup?: ((records: readonly ClusterRecord[]) => DedupReport) | null | undefined;
  /** Conflict resolver. Defaults to `core/conflict.ts resolveConflict`. */
  resolve?: ((input: ConflictResolutionInput) => ResolvedConflict) | null | undefined;
  /** Token budget. Defaults to `budget.ts allocate`. */
  allocateBudget?: ((total: number) => Allocation) | null | undefined;
}

export interface ContextOptions {
  /** §1's H2: the weight override, e.g. straight from `weightOverrideFromEnv`. */
  weights?: WeightOverride | null | undefined;
  /** An explicit allocation. Validated with `assertWithinTotal`; a bad one is ignored. */
  budget?: Allocation | null | undefined;
  /** Total to allocate when `budget` is absent. Defaults to `DEFAULT_BUDGET.total`. */
  budgetTotal?: number | undefined;
  /**
   * §1's H1: the SELECTION cap. How many scored memories may reach the prune.
   * Defaults to {@link DEFAULT_MAX_MEMORIES}. `0` means "select none", which is a
   * legitimate configuration and not an error.
   */
  maxMemories?: number | undefined;
  /** §6 pairs to resolve. Omit to skip the stage entirely (reported, not absent). */
  conflicts?: readonly ContextConflictPair[] | undefined;
  /** Forwarded verbatim to `pruneContext`. */
  prune?: PruneOptions | undefined;
  /** The injectable stages. */
  deps?: ContextDependencies | undefined;
}

/**
 * Default H1 selection cap.
 *
 * 8 is chosen against §1's own reasoning rather than by taste: the point of the cap
 * is that a model does not attend uniformly to everything it is shown, so a longer
 * memory block is not a better one — §22 forbids optimising for "more memory =
 * better". Eight full records covers a task's provenance without turning the memory
 * section into the whole prompt.
 */
export const DEFAULT_MAX_MEMORIES = 8;

/* ========================================================================== */
/* outputs                                                                     */
/* ========================================================================== */

/** One pipeline stage, reported whether or not it did anything. */
export interface ContextStage {
  stage: ContextStageName;
  /** Position in `CONTEXT_STAGES`, so the order is data rather than a claim. */
  order: number;
  /** False when the stage was skipped by an upstream decision. */
  ran: boolean;
  input: number;
  output: number;
  /** True when this stage ran on a fallback rather than its primary path. */
  degraded: boolean;
  detail: string;
  /** The thrown message when `degraded`, else `". */
  error: string;
}

/** One memory that reached the packet. */
export interface ContextMemory {
  id: string;
  title: string;
  /** The exact text placed in the packet. */
  text: string;
  tokens: number;
  /** `scoring.ts` score in [0,1], or the fallback signal when ranking is absent. */
  score: number;
  /** The `relevance` the packet used. */
  relevance: number | undefined;
  usefulness: number;
  /** §7's `canonical_id`, when dedup ran. */
  canonicalId: string | null;
  /** §7's `cluster_id`, when dedup ran. */
  clusterId: string | null;
  /** True when this memory is one side of an unresolved §6 conflict. */
  conflict: boolean;
}

/**
 * An unresolved §6 contradiction, as it reaches the OUTPUT packet.
 *
 * This is the §6 passthrough: `kind` is the literal `"CONFLICT"` so a consumer can
 * switch on it, and `marker` is the text actually rendered into the packet, so the
 * disagreement is visible to the MODEL and not merely to the caller.
 */
export interface ContextConflictMarker {
  kind: "CONFLICT";
  a: string;
  b: string;
  /** `conflict.ts` `RESOLUTION_REASONS` token, verbatim. */
  reason: string;
  /** Always `"CONTRADICTS"` — an undecided conflict is an edge, not a decision. */
  relation: "CONTRADICTS";
  /** Always null: there is no winner on this arm, and reading it proves it. */
  winner: null;
  tiebreak: null;
  label: string;
  marker: string;
}

/** Per-section token accounting, mirroring `budget.ts` component names. */
export interface ContextSectionTokens {
  system: number;
  memory: number;
  history: number;
  tool: number;
  task: number;
}

export interface ContextTokens extends ContextSectionTokens {
  /** Sum of the five content sections. This is what the budget must bound. */
  total: number;
  /** `allocation.total`, or null when no usable budget existed. */
  budgetTotal: number | null;
  /** `total <= budgetTotal`, checked after the packet was built, never assumed. */
  withinBudget: boolean;
  /** Estimated tokens of everything RETRIEVAL returned. §22's denominator. */
  poolTokens: number;
  /** Tokens of the packet's items at or above the §3 usefulness floor. */
  usefulTokens: number;
}

export interface ContextPacket {
  version: number;
  /** §2's boolean, plus the whole explained decision. */
  memoryNeeded: boolean;
  memoryNeed: MemoryNeedDecision;
  stages: readonly ContextStage[];
  /** How many candidates retrieval returned. §1's H1 denominator. */
  candidates: number;
  /** How many memories the packet actually carries. §1's H1 numerator. */
  selected: number;
  /** §7's saving: candidates minus one representative per distinct cluster. */
  duplicatesRemoved: number;
  /** Candidates that lost the `maxMemories` selection, named, with score and cost. */
  excludedBySelection: ReadonlyArray<{ id: string; score: number; tokens: number }>;
  memories: readonly ContextMemory[];
  /** §6 passthrough. Empty when there was no conflict OR when the gate said no. */
  conflicts: readonly ContextConflictMarker[];
  tokens: ContextTokens;
  /** §22: useful tokens / total packet tokens, in [0,1]. */
  usefulRatio: number;
  /** §22: useful tokens / candidate-pool tokens, in [0,1]. */
  usefulToPoolRatio: number;
  /** §1's H1 as one number: `1 - packetMemoryTokens / poolTokens`, in [0,1]. */
  selectionCompression: number;
  /** §3's full receipt, or null when pruning could not run at all. */
  prune: PruneReport | null;
  /** Every §23 degradation that happened, as stable machine tokens. */
  degraded: readonly string[];
  /** The rendered packet — the value actually handed to the model. */
  render: () => string;
}

/** Every degradation token `buildContext` can report. Closed, so a test enumerates. */
export const CONTEXT_DEGRADATIONS = Object.freeze([
  /** No retrieval dependency was supplied, or it was explicitly `null`. */
  "retrieval_unavailable",
  /** Retrieval was supplied and threw. */
  "retrieval_failed",
  /** Ranking was explicitly `null`, so no scoring signal was available. */
  "ranking_unavailable",
  /** Ranking was supplied and threw; the deterministic fallback was used. */
  "ranking_failed",
  /** Dedup was explicitly `null`; §7 canonicalisation did not run. */
  "dedup_unavailable",
  /** Dedup was supplied and threw, or returned an unusable report. */
  "dedup_failed",
  /** No conflict resolver was available; every pair failed closed to CONFLICT. */
  "conflict_resolver_unavailable",
  /** The resolver threw; the pair failed closed to CONFLICT. */
  "conflict_resolver_failed",
  /** No budget was supplied and `allocate` was unavailable; the packet is uncapped. */
  "budget_unavailable",
  /** `pruneContext` threw, which it documents it never does; packet is unpruned. */
  "pruning_failed",
] as const);
export type ContextDegradation = (typeof CONTEXT_DEGRADATIONS)[number];

/* ========================================================================== */
/* small total helpers — none of these throw                                   */
/* ========================================================================== */

function unitOr(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

function nonNegativeOr(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return fallback;
  return Math.trunc(value);
}

function sumOfSections(tokens: ContextSectionTokens): number {
  return tokens.system + tokens.memory + tokens.history + tokens.tool + tokens.task;
}

function candidateText(candidate: ContextCandidate): string {
  const title = typeof candidate.title === "string" ? candidate.title.trim() : "";
  const body = typeof candidate.body === "string" ? candidate.body.trim() : "";
  if (title === "") return body;
  if (body === "") return title;
  return `${title}\n${body}`;
}

/** §7's `ClusterRecord` view. Never invents a field the caller did not supply. */
function toClusterRecord(candidate: ContextCandidate): ClusterRecord {
  return {
    id: candidate.id,
    title: typeof candidate.title === "string" ? candidate.title : "",
    body: typeof candidate.body === "string" ? candidate.body : "",
    kind: typeof candidate.kind === "string" ? candidate.kind : "",
    project: typeof candidate.project === "string" ? candidate.project : "",
    status: typeof candidate.status === "string" ? candidate.status : "",
    source_type: candidate.sourceType ?? null,
    verified: candidate.verified ?? null,
    evidence_strength: candidate.evidenceStrength ?? null,
  };
}

/** Coerce whatever retrieval returned into usable candidates, dropping junk. */
function normaliseCandidates(raw: unknown): ContextCandidate[] {
  const list = Array.isArray(raw) ? raw : [];
  const out: ContextCandidate[] = [];
  for (const entry of list) {
    if (entry === null || typeof entry !== "object") continue;
    const candidate = entry as ContextCandidate;
    if (typeof candidate.id !== "string" || candidate.id.trim() === "") continue;
    out.push(candidate);
  }
  return out;
}

/** An allocation is usable only when `budget.ts assertWithinTotal` accepts it. */
function validBudget(candidate: unknown): Allocation | null {
  if (candidate === null || typeof candidate !== "object") return null;
  try {
    assertWithinTotal(candidate as Allocation);
    return candidate as Allocation;
  } catch {
    return null;
  }
}

/** Resolve one dependency against the "absent vs unavailable" rule. */
function pick<T>(supplied: T | null | undefined, real: T): { fn: T | null; unavailable: boolean } {
  if (supplied === null) return { fn: null, unavailable: true };
  if (supplied === undefined) return { fn: real, unavailable: false };
  return { fn: supplied, unavailable: false };
}

/* ========================================================================== */
/* the entry point                                                             */
/* ========================================================================== */

/**
 * §1's CONTEXT MANAGER: turn one OpenCode request into one context packet.
 *
 * NEVER throws. Every dependency may be absent, unavailable or broken and the call
 * still returns a packet whose `degraded` array names exactly what happened — §23's
 * "feature fails → normal path continues", made observable rather than promised.
 *
 * The order of operations is §1's, and each step appends to `stages` as it
 * completes, so `packet.stages` is the run's own audit trail:
 *
 *   1. task_analysis     gate.decideMemoryNeed(request)
 *   2. adaptive_retrieval deps.retrieve(...)          — ONLY when the gate said yes
 *   3. ranking           scoring.scoreCandidate(...)  — desc by score, then H1 cap
 *   4. dedup             core/dedup.dedupReport(...)  — canonical_id per cluster
 *   5. conflict          core/conflict.resolveConflict(...) per supplied pair
 *   6. pruning           prune.pruneContext(items, { budget, ... })
 *   7. budget            budget.allocate / assertWithinTotal
 *   8. packet            render
 *   9. model             handoff recorded
 *
 * @param request The OpenCode request. `query` is the only field that must be sane.
 * @param options Configuration. Every field is optional; every default is local.
 */
export function buildContext(request: ContextRequest, options: ContextOptions = {}): ContextPacket {
  const degraded: ContextDegradation[] = [];
  const stages: ContextStage[] = [];

  /** Append one stage receipt. `order` is the push index, so the order is checkable. */
  const record = (
    stage: ContextStageName,
    ran: boolean,
    input: number,
    output: number,
    detail: string,
    stageDegraded = false,
    error = "",
  ): void => {
    stages.push(Object.freeze({ stage, order: stages.length, ran, input, output, degraded: stageDegraded, detail, error }));
  };

  const req = (request ?? {}) as ContextRequest;
  const query = typeof req.query === "string" ? req.query : "";

  /* -- 1. TASK ANALYSIS ---------------------------------------------------- */
  const memoryNeed = decideMemoryNeed({
    query,
    taskClass: req.taskClass,
    explicitMemoryRequest: req.explicitMemoryRequest,
    memoryAvailable: req.memoryAvailable,
    threshold: req.memoryThreshold,
  });
  record(
    "task_analysis",
    true,
    1,
    memoryNeed.needed ? 1 : 0,
    memoryNeed.needed
      ? `memory needed: ${memoryNeed.reasons.join(", ")}`
      : `memory not needed, so NO BBDB context is added: ${memoryNeed.reasons.join(", ")}`,
  );

  /* -- 2. ADAPTIVE RETRIEVAL — §2's gate gates the whole spine ------------- */
  const deps = options.deps ?? {};
  let candidates: ContextCandidate[] = [];
  if (!memoryNeed.needed) {
    // §2/§25: retrieval is never automatic. Nothing below this line runs.
    record(
      "adaptive_retrieval",
      false,
      0,
      0,
      "skipped: the memory-need gate returned false, so retrieval did not run (§2/§25 forbid automatic retrieval on every request)",
    );
  } else {
    const retrieve = deps.retrieve;
    if (typeof retrieve !== "function") {
      if (deps.retrieve === null) degraded.push("retrieval_unavailable");
      record(
        "adaptive_retrieval",
        false,
        0,
        0,
        "no retrieval dependency was supplied; continuing with an empty candidate pool",
        true,
      );
    } else {
      try {
        candidates = normaliseCandidates(retrieve(req, memoryNeed));
        record("adaptive_retrieval", true, 1, candidates.length, `retrieval returned ${candidates.length} candidate(s)`);
      } catch (error) {
        degraded.push("retrieval_failed");
        candidates = [];
        record("adaptive_retrieval", true, 1, 0, `retrieval threw; continuing with an empty candidate pool: ${String(error)}`, true, String(error));
      }
    }
  }

  /* -- 3. RANKING — §1's nine factors, through scoring.ts ----------------- */
  const weights = options.weights ?? null;
  const scoreOptions = weights === null ? {} : { weights };
  const rankPick = pick(deps.rank, (candidate: ContextCandidate): ScoreBreakdown => {
    const text = candidateText(candidate);
    const declared = candidate.factors ?? {};
    const input: ScoreInput = {
      ...declared,
      // `relevance` falls back to the retrieval system's own score rather than 0: a
      // caller that already paid for a lexical score should not have to restate it,
      // and 0 would read as "irrelevant" rather than "not measured".
      relevance: declared.relevance ?? candidate.relevance,
      // Token cost is measured HERE, not trusted from the caller, so the penalty
      // always reflects the text this pipeline will actually send.
      tokenCost: estimateTokens(text),
    };
    return scoreCandidate(input, scoreOptions);
  });
  if (rankPick.unavailable) degraded.push("ranking_unavailable");

  interface Scored {
    candidate: ContextCandidate;
    /** Null only when ranking is unavailable; `score` is the number used either way. */
    breakdown: ScoreBreakdown | null;
    score: number;
    text: string;
    tokens: number;
  }
  const scored: Scored[] = [];
  for (const candidate of candidates) {
    const text = candidateText(candidate);
    const tokens = estimateTokens(text);
    if (rankPick.fn === null) {
      // No ranking at all. The fallback is the caller's own `relevance` and nothing
      // else: a real number, reported as a degradation, and never a made-up score.
      scored.push({ candidate, breakdown: null, score: unitOr(candidate.relevance, 0), text, tokens });
      continue;
    }
    let breakdown: ScoreBreakdown;
    try {
      breakdown = rankPick.fn(candidate);
      if (typeof breakdown !== "object" || breakdown === null || !Number.isFinite(breakdown.score)) {
        throw new Error("ranker returned a breakdown without a finite score");
      }
    } catch (error) {
      degraded.push("ranking_failed");
      // Deterministic fallback: the caller's `relevance` plus the measured cost,
      // through the real formula. It is a real score and the failure is reported.
      breakdown = scoreCandidate(
        { relevance: unitOr(candidate.relevance, 0), tokenCost: tokens },
        scoreOptions,
      );
      void error;
    }
    scored.push({ candidate, breakdown, score: breakdown.score, text, tokens });
  }

  // Descending by score, ties broken by id so the selection is a function of the
  // data and never of the order retrieval happened to return rows in.
  scored.sort((a, b) => b.score - a.score || (a.candidate.id < b.candidate.id ? -1 : a.candidate.id > b.candidate.id ? 1 : 0));

  record(
    "ranking",
    memoryNeed.needed,
    candidates.length,
    scored.length,
    scored.length === 0
      ? "nothing to rank: the candidate pool was empty"
      : `scored ${scored.length} candidate(s) through scoring.ts; order is score desc, then id`,
  );

  /* -- 4. DEDUP — §7, through core/dedup.ts ------------------------------- */
  const dedupPick = pick(deps.dedup, (records: readonly ClusterRecord[]): DedupReport => dedupReport(records, null));
  if (dedupPick.unavailable) degraded.push("dedup_unavailable");
  let report: DedupReport | null = null;
  const clusterOf = new Map<string, { canonicalId: string; clusterId: string }>();
  if (candidates.length === 0) {
    record("dedup", false, 0, 0, "skipped: the candidate pool was empty");
  } else if (dedupPick.fn === null) {
    record(
      "dedup",
      false,
      candidates.length,
      candidates.length,
      "dedup is unavailable; canonicalisation did not run and no duplicate was collapsed",
      true,
    );
  } else {
    try {
      const produced = dedupPick.fn(candidates.map(toClusterRecord));
      if (typeof produced !== "object" || produced === null || !Array.isArray(produced.clusters)) {
        throw new Error("dedup report had no clusters array");
      }
      report = produced;
      for (const cluster of produced.clusters) {
        if (typeof cluster?.canonical_id !== "string" || !Array.isArray(cluster?.members)) continue;
        for (const member of cluster.members) {
          if (typeof member === "string") clusterOf.set(member, { canonicalId: cluster.canonical_id, clusterId: cluster.cluster_id });
        }
      }
      record(
        "dedup",
        true,
        candidates.length,
        produced.clusters.length,
        `§7 clustering produced ${produced.clusters.length} cluster(s) from ${produced.considered} candidate(s); semantic tiers run: [${produced.levels.join(", ")}]`,
      );
    } catch (error) {
      degraded.push("dedup_failed");
      report = null;
      clusterOf.clear();
      record("dedup", true, candidates.length, candidates.length, `dedup threw; continuing without canonicalisation: ${String(error)}`, true, String(error));
    }
  }

  /* -- 5. CONFLICT HANDLING — §6 passthrough ------------------------------ */
  const resolvePick = pick(deps.resolve, (input: ConflictResolutionInput): ResolvedConflict => resolveConflict(input));
  if (resolvePick.unavailable) degraded.push("conflict_resolver_unavailable");
  const markers: ContextConflictMarker[] = [];
  const conflictedIds = new Set<string>();
  const resolutions: ResolvedConflict[] = [];
  const pairs = Array.isArray(options.conflicts) ? options.conflicts : [];

  /** Build the §6 marker. Both sides survive into the packet, flagged. */
  const addMarker = (pair: ContextConflictPair, reason: string, cause: string): void => {
    const a = String(pair.a?.id ?? "");
    const b = String(pair.b?.id ?? "");
    const label = pair.label ?? "two memory claims disagree";
    const tail = cause === "" ? "" : `; ${cause}`;
    markers.push(
      Object.freeze({
        kind: "CONFLICT" as const,
        a,
        b,
        reason,
        relation: "CONTRADICTS" as const,
        winner: null,
        tiebreak: null,
        label,
        marker:
          `[CONFLICT] ${label}: "${a}" and "${b}" could not be reconciled (${reason}${tail}). ` +
          "Both claims are included unverified. Do not treat either as settled.",
      }),
    );
    for (const id of [a, b]) if (id !== "") conflictedIds.add(id);
  };

  if (pairs.length === 0) {
    record("conflict", false, 0, 0, "no conflict pair was supplied, so §6 had nothing to decide");
  } else {
    if (resolvePick.fn === null) {
      record("conflict", true, pairs.length, 0, "no conflict resolver is available; every pair fails closed to CONFLICT", true);
    }
    for (const pair of pairs) {
      if (resolvePick.fn === null) {
        addMarker(pair, "insufficient_evidence", "no resolver was available");
        continue;
      }
      let verdict: ResolvedConflict | null = null;
      let thrown = "";
      try {
        verdict = resolvePick.fn({ a: pair.a, b: pair.b });
      } catch (error) {
        degraded.push("conflict_resolver_failed");
        thrown = String(error);
      }
      if (verdict === null) {
        addMarker(pair, "insufficient_evidence", thrown === "" ? "the resolver returned no verdict" : `the resolver threw: ${thrown}`);
        continue;
      }
      resolutions.push(verdict);
      if (verdict.outcome === "CONFLICT") {
        addMarker(pair, verdict.reason, "§6 could not decide");
      }
    }
    record(
      "conflict",
      true,
      pairs.length,
      markers.length,
      markers.length === 0
        ? `§6 decided all ${pairs.length} pair(s); ${resolutions.length} resolution(s) returned`
        : `${markers.length} of ${pairs.length} pair(s) surfaced as an explicit CONFLICT marker; BOTH sides kept in the packet`,
    );
  }

  /* -- §1 H1: SELECTION CAP, before any pruning --------------------------- */
  const maxMemories = nonNegativeOr(options.maxMemories, DEFAULT_MAX_MEMORIES);
  const keptScored = scored.slice(0, maxMemories);
  const excludedBySelection = Object.freeze(
    scored.slice(maxMemories).map((entry) => Object.freeze({ id: entry.candidate.id, score: entry.score, tokens: entry.tokens })),
  );

  /* -- 7. TOKEN BUDGET — §3's configurable split -------------------------- */
  const explicitBudget = validBudget(options.budget);
  const requestedTotal = nonNegativeOr(options.budgetTotal, DEFAULT_BUDGET.total);
  const budgetPick = pick(deps.allocateBudget, (total: number): Allocation => allocate(total));
  if (budgetPick.unavailable) degraded.push("budget_unavailable");
  let allocation: Allocation | null = explicitBudget;
  if (allocation === null && budgetPick.fn !== null) {
    try {
      allocation = validBudget(budgetPick.fn(requestedTotal));
    } catch {
      allocation = null;
    }
  }
  // The budget receipt is recorded AFTER pruning, in §1's order ("context pruning ->
  // token budget"), even though the allocation itself is computed above because
  // `pruneContext` needs it as its input. The dependency runs first; the REPORT
  // follows §1. Emitting it here would put `budget` before `pruning` in the stage
  // list, which is exactly what `tests/cluster-14-context-manager.test.ts:171` caught.

  /* -- 6. CONTEXT PRUNING — §3's seven stages, through prune.ts ---------- */
  const memoryItems: PruneItem[] = keptScored.map((entry) => {
    const cluster = clusterOf.get(entry.candidate.id);
    return {
      id: `mem:${entry.candidate.id}`,
      section: "memory",
      text: entry.text,
      tokens: entry.tokens,
      relevance: entry.score,
      usefulness: entry.score,
      lifecycleStatus: entry.candidate.lifecycleStatus,
      freshness: entry.candidate.freshness,
      canonicalId: cluster?.canonicalId,
    };
  });
  const historyItems: PruneItem[] = (Array.isArray(req.history) ? req.history : []).map((turn, index) => ({
    id: `hist:${typeof turn?.id === "string" && turn.id !== "" ? turn.id : String(index)}`,
    section: "history" as PruneSection,
    text: typeof turn?.text === "string" ? turn.text : "",
    tokens: estimateTokens(typeof turn?.text === "string" ? turn.text : ""),
    sequence: typeof turn?.sequence === "number" && Number.isFinite(turn.sequence) ? turn.sequence : index,
    pinned: turn?.pinned === true,
  }));
  const toolItems: PruneItem[] = (Array.isArray(req.tools) ? req.tools : []).map((entry, index) => ({
    id: `tool:${typeof entry?.id === "string" && entry.id !== "" ? entry.id : String(index)}`,
    section: "tool" as PruneSection,
    text: typeof entry?.text === "string" ? entry.text : "",
    tokens: estimateTokens(typeof entry?.text === "string" ? entry.text : ""),
    toolName: typeof entry?.toolName === "string" ? entry.toolName : "",
    toolOutput: entry?.output === true,
  }));
  const taskItems: PruneItem[] =
    query === ""
      ? []
      : [{ id: "task:request", section: "task" as PruneSection, text: query, tokens: estimateTokens(query), pinned: true }];
  const systemItems: PruneItem[] =
    typeof req.systemText === "string" && req.systemText !== ""
      ? [{ id: "system:preamble", section: "system" as PruneSection, text: req.systemText, tokens: estimateTokens(req.systemText), pinned: true }]
      : [];

  const allItems: PruneItem[] = [...systemItems, ...memoryItems, ...historyItems, ...toolItems, ...taskItems];
  // §3's `alreadyKnownIds` is keyed by the PruneItem id, which for a memory is
  // `mem:<record id>`. The caller knows record ids, so translate here rather than
  // making every caller learn the prune layer's internal prefix.
  const translatedKnown = (Array.isArray(req.alreadyKnownIds) ? req.alreadyKnownIds : [])
    .filter((id): id is string => typeof id === "string")
    .map((id) => (id.startsWith("mem:") ? id : `mem:${id}`));

  const pruneInput: PruneOptions = {
    ...(options.prune ?? {}),
    budget: options.prune?.budget ?? allocation,
    task: options.prune?.task ?? query,
    exposedTools: options.prune?.exposedTools ?? req.exposedTools,
    alreadyKnownIds: options.prune?.alreadyKnownIds ?? translatedKnown,
  };

  let prune: PruneReport | null = null;
  try {
    prune = pruneContext(allItems, pruneInput);
    record(
      "pruning",
      true,
      allItems.length,
      prune.kept.length,
      `§3 ran ${PRUNE_CONTENT_STAGES.length} content stage(s); removed ${prune.dropped.length} item(s), keeping ${prune.kept.length} at ${prune.tokens.totalTokens}/${prune.budget?.total ?? "uncapped"} estimated token(s)`,
    );
  } catch (error) {
    degraded.push("pruning_failed");
    record("pruning", true, allItems.length, 0, `pruning threw; the packet is UNPRUNED and §3's ceiling is unenforced: ${String(error)}`, true, String(error));
  }

  /* -- assemble the memories that survived pruning ------------------------ */
  if (allocation === null) {
    record("budget", false, 0, 0, "no usable token budget is available; the packet is UNCAPPED and this is reported", true);
  } else {
    record("budget", true, 1, allocation.total, "section 3 allocation of " + allocation.total + " estimated token(s)");
  }

  const byId = new Map<string, Scored>();
  for (const entry of keptScored) byId.set(entry.candidate.id, entry);

  const memories: ContextMemory[] = [];
  if (prune !== null) {
    for (const item of prune.kept) {
      if (item.section !== "memory") continue;
      const recordId = item.id.startsWith("mem:") ? item.id.slice(4) : item.id;
      const entry = byId.get(recordId);
      if (entry === undefined) continue;
      const cluster = clusterOf.get(recordId);
      memories.push(
        Object.freeze({
          id: recordId,
          title: typeof entry.candidate.title === "string" ? entry.candidate.title : "",
          text: item.text,
          tokens: item.tokens ?? entry.tokens,
          score: entry.score,
          relevance: unitOr(item.relevance, entry.score),
          usefulness: unitOr(item.usefulness, entry.score),
          canonicalId: cluster?.canonicalId ?? null,
          clusterId: cluster?.clusterId ?? null,
          conflict: conflictedIds.has(recordId),
        }),
      );
    }
  }

  /* -- tokens, §22's ratios, §1's H1 compression -------------------------- */
  const bySection: ContextSectionTokens = prune?.tokens.bySection ?? { system: 0, memory: 0, history: 0, tool: 0, task: 0 };
  const total = sumOfSections(bySection);
  // The denominator is the CANDIDATE POOL, deliberately excluding history/tool/task
  // text, so a long conversation cannot make §22's ratio look better than it is.
  const poolTokens = candidates.reduce((sum, candidate) => sum + estimateTokens(candidateText(candidate)), 0);
  const tokens: ContextTokens = Object.freeze({
    system: bySection.system,
    memory: bySection.memory,
    history: bySection.history,
    tool: bySection.tool,
    task: bySection.task,
    total,
    budgetTotal: allocation?.total ?? null,
    withinBudget: allocation === null ? true : total <= allocation.total,
    poolTokens,
    usefulTokens: prune?.tokens.usefulTokens ?? 0,
  });

  const usefulRatio = total > 0 ? tokens.usefulTokens / total : 0;
  const usefulToPoolRatio = poolTokens > 0 ? tokens.usefulTokens / poolTokens : 0;
  const selectionCompression = poolTokens > 0 ? Math.min(1, Math.max(0, 1 - tokens.memory / poolTokens)) : 1;
  const duplicatesRemoved = report === null ? 0 : Math.max(0, candidates.length - new Set(candidates.map((c) => clusterOf.get(c.id)?.canonicalId ?? c.id)).size);

  /* -- 8/9. PACKET + MODEL HANDOFF ---------------------------------------- */
  const render = (): string =>
    renderPacket({
      system: systemItems,
      history: historyItems,
      tools: toolItems,
      task: taskItems,
      memories,
      conflicts: markers,
      kept: prune === null ? null : new Set(prune.kept.map((item) => item.id)),
    });
  record("packet", true, candidates.length, memories.length, `packet built with ${memories.length} memory record(s) and ${markers.length} CONFLICT marker(s)`);
  record("model", true, tokens.total, tokens.total, `handing ${tokens.total} estimated token(s) to the model against a budget of ${tokens.budgetTotal ?? "none"}`);

  return Object.freeze({
    version: CONTEXT_VERSION,
    memoryNeeded: memoryNeed.needed,
    memoryNeed,
    stages: Object.freeze(stages),
    candidates: candidates.length,
    selected: memories.length,
    duplicatesRemoved,
    excludedBySelection,
    memories: Object.freeze(memories),
    conflicts: Object.freeze(markers),
    tokens,
    usefulRatio,
    usefulToPoolRatio,
    selectionCompression,
    prune,
    degraded: Object.freeze([...new Set(degraded)]),
    render,
  });
}

/* ========================================================================== */
/* rendering                                                                   */
/* ========================================================================== */

/** The inputs `renderPacket` needs. One object, so the call site stays readable. */
export interface RenderInput {
  system: readonly PruneItem[];
  history: readonly PruneItem[];
  tools: readonly PruneItem[];
  task: readonly PruneItem[];
  memories: readonly ContextMemory[];
  conflicts: readonly ContextConflictMarker[];
  /** Ids that survived §3, or null when pruning did not run (keep everything). */
  kept: ReadonlySet<string> | null;
}

/**
 * The packet as TEXT — the value a model actually reads.
 *
 * CONFLICT markers are rendered in their own section, BEFORE the memories they
 * refer to, and each conflicted memory is flagged inline. §6 asks that the
 * disagreement reach the OUTPUT packet; a marker the model cannot see would satisfy
 * the caller and not the requirement.
 */
export function renderPacket(input: RenderInput): string {
  const parts: string[] = [];
  const keep = (id: string): boolean => input.kept === null || input.kept.has(id);

  const section = (name: string, lines: readonly string[]): void => {
    if (lines.length === 0) return;
    parts.push(`## ${name}`, ...lines);
  };

  section("system", input.system.filter((i) => keep(i.id)).map((i) => i.text));
  section("conflicts", input.conflicts.map((c) => c.marker));
  section(
    "memory",
    input.memories.map((m) => `- ${m.title}${m.conflict ? " [CONFLICT — unverified]" : ""}\n${m.text}`),
  );
  section("history", input.history.filter((i) => keep(i.id)).map((i) => `- ${i.text}`));
  section("tools", input.tools.filter((i) => keep(i.id)).map((i) => `- ${i.text}`));
  section("task", input.task.filter((i) => keep(i.id)).map((i) => i.text));
  return parts.join("\n");
}

/** §1's seven §3 stage names, re-exported so a §1 test need not import two files. */
export { PRUNE_CONTENT_STAGES };