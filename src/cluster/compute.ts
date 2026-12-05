/**
 * §10 SELF-CONSISTENCY / TEST-TIME COMPUTE
 * (TASK.md §10; SPEC-3.0-CLUSTER.md §4 order 11, §5 rules 3/4/6/7).
 *
 * WHAT §10 ASKS FOR, VERBATIM
 * ---------------------------
 *   LOW      -> one model call
 *   MEDIUM   -> one model call + verifier
 *   HIGH     -> 2 independent candidate calls + verifier
 *   CRITICAL -> 3 candidates + independent critic/verifier
 *
 *   candidates may use the SAME provider or different remote providers
 *   after generation: comparison / voting / scoring
 *   "Do NOT require identical token-by-token answers. Compare semantic /
 *    result-level consistency."
 *
 * AND §25 FORBIDS automatic self-consistency on every task.
 *
 * THE TWO THINGS THIS FILE REFUSES TO DO
 * --------------------------------------
 * 1. It does not choose a level for you. `orchestrate` takes the policy as an
 *    explicit input, and no code path raises it. `LOW` makes exactly one model
 *    call and runs nothing else - the plan is data, and a test counts invocations
 *    on a fake generator to prove it.
 *
 * 2. It does not name a provider. A plan says how many candidate calls and how
 *    independent they must be; who they are is the caller's `panel`. That is what
 *    lets `Provider A x 2` and `Provider B x 2 + Provider A x 1` both be expressed
 *    without a single provider id appearing in this file.
 *
 * NOTHING HERE HAS EVER CONTACTED A MODEL
 * ---------------------------------------
 * There is no HTTP client and no SDK in this repository (SPEC §5 rule 2), and the
 * shipped provider registry is all-`unknown` for every real provider id. So the
 * model call is INJECTED (`CandidateGenerator`) and the verifier is the one from
 * `verify.ts`. Every assertion in `tests/cluster-10-verify-compute.test.ts` is
 * about what THIS code did - how many calls it made, how it scored what it got
 * back - and never about what any model or provider would do.
 *
 * VOTING IS A HEURISTIC, AND SAYS SO
 * ----------------------------------
 * §10 forbids demanding token-identical answers, so `vote()` clusters by
 * normalised token overlap (Jaccard) plus an optional caller-supplied
 * result-level extractor, which is the only place a "these two answers mean the
 * same thing" judgement can legitimately come from - a caller who has a parser, a
 * test oracle, or a structured-output field. The threshold is configuration
 * (`VOTE_CONFIG` / `voteConfigOf`), not a constant buried in a comparison, and
 * `VOTE_METHOD` states in words what the similarity function does and does not do.
 *
 * A clustering that merges two different answers is a false agreement and one that
 * splits a single answer is a false disagreement; both are real failure modes of
 * any threshold, which is why `VoteResult` reports per-candidate similarities and
 * cluster cohesion rather than only the winner.
 *
 * Pure: no clock, no randomness, no module-level mutable state, no database. It
 * imports `verify.ts` (same layer, this task owns both) and the
 * `IndependenceVerdict` TYPE from the provider layer, so §18's three-valued
 * independence is reused rather than reinvented as a second boolean.
 */

import type {
  CommandExecutor,
  CriticAdapter,
  DeterministicCheck,
  HttpProber,
  IndependenceVerdict,
  VerificationVerdict,
  VerifyReport,
} from "./verify.ts";
import { verify } from "./verify.ts";

/** The four levels §10 names, in increasing order of spend. */
export const COMPUTE_LEVELS = ["LOW", "MEDIUM", "HIGH", "CRITICAL"] as const;
export type ComputeLevel = (typeof COMPUTE_LEVELS)[number];

/**
 * How independent the candidate calls must be from EACH OTHER.
 *
 *   "same-provider"    every candidate may come from one provider
 *   "at-most-one-dupe" a provider may appear at most twice, so a 3-candidate
 *                      panel can be `B x 2 + A x 1`
 *   "distinct"         every candidate must come from a different provider
 *
 * It says NOTHING about named providers. It is a CONSTRAINT ON THE PANEL the
 * caller supplies: `orchestrate` checks the ids it was given and records what it
 * could not check.
 */
export const PANEL_RULES = ["same-provider", "at-most-one-dupe", "distinct"] as const;
export type PanelRule = (typeof PANEL_RULES)[number];

/** One slot in the plan. Slots are structural; no provider is named in one. */
export interface PlanSlot {
  /** `candidate` slots are generated then compared; a `critic` slot judges. */
  readonly role: "candidate" | "critic";
  /** 0-based position among slots of the same role. */
  readonly index: number;
  /** Whether this slot must come from a provider other than every candidate. */
  readonly independence: IndependenceVerdict;
  readonly note: string;
}

export interface PolicyPlan {
  readonly level: ComputeLevel;
  /** EXACTLY how many candidate model calls this level authorises. */
  readonly candidate_calls: number;
  /** Extra model calls for a critic. 0 for three of the four levels. */
  readonly critic_calls: number;
  /** The deterministic verifier runs after generation. */
  readonly uses_verifier: boolean;
  /** The comparison / voting stage runs. Only meaningful with >1 candidate. */
  readonly uses_vote: boolean;
  /** Constraint on the caller-supplied panel. */
  readonly panel_rule: PanelRule;
  readonly slots: readonly PlanSlot[];
  /** One sentence naming the cost shape. Never empty. */
  readonly summary: string;
}

function candidateSlots(count: number, note: (index: number) => string): readonly PlanSlot[] {
  return Object.freeze(
    Array.from({ length: count }, (_unused, index) =>
      Object.freeze({ role: "candidate" as const, index, independence: "not-required" as const, note: note(index) }),
    ),
  );
}

/**
 * THE POLICY, as frozen data (SPEC §5 rule 6: policy is configuration, not a
 * branch baked into logic).
 *
 *   LOW      1 candidate, no verifier, no vote     - one model call, total
 *   MEDIUM   1 candidate + verifier, still 1 call   - §10's second row
 *   HIGH     2 candidates + verifier + vote
 *   CRITICAL 3 candidates + independent critic + verifier + vote
 *
 * The counts are stored as NUMBERS rather than derived from `slots.length`, so a
 * future edit to `slots` cannot silently change the cost contract §10 specifies.
 */
export const POLICY_PLANS: Readonly<Record<ComputeLevel, PolicyPlan>> = Object.freeze({
  LOW: Object.freeze({
    level: "LOW",
    candidate_calls: 1,
    critic_calls: 0,
    uses_verifier: false,
    uses_vote: false,
    panel_rule: "same-provider",
    slots: candidateSlots(1, () => "LOW: one model call and nothing else (§25 forbids self-consistency on every task)"),
    summary: "LOW: 1 model call; no verifier, no voting",
  }),
  MEDIUM: Object.freeze({
    level: "MEDIUM",
    candidate_calls: 1,
    critic_calls: 0,
    uses_verifier: true,
    uses_vote: false,
    panel_rule: "same-provider",
    slots: candidateSlots(1, () => "MEDIUM: one model call, then the deterministic verifier"),
    summary: "MEDIUM: 1 model call + verifier",
  }),
  HIGH: Object.freeze({
    level: "HIGH",
    candidate_calls: 2,
    critic_calls: 0,
    uses_verifier: true,
    uses_vote: true,
    panel_rule: "at-most-one-dupe",
    slots: candidateSlots(2, (index) =>
      index === 0
        ? "HIGH: first INDEPENDENT candidate call - a separate generation, not one sample reused"
        : "HIGH: second independent candidate call",
    ),
    summary: "HIGH: 2 independent candidates + verifier + vote",
  }),
  CRITICAL: Object.freeze({
    level: "CRITICAL",
    candidate_calls: 3,
    critic_calls: 1,
    uses_verifier: true,
    uses_vote: true,
    panel_rule: "at-most-one-dupe",
    slots: Object.freeze([
      ...candidateSlots(3, (index) => `CRITICAL: candidate ${index + 1} of 3`),
      Object.freeze({
        role: "critic" as const,
        index: 0,
        independence: "independent" as const,
        note: "CRITICAL: the critic must come from a provider OTHER than every candidate (§10, §18)",
      }),
    ]),
    summary: "CRITICAL: 3 candidates + independent critic + verifier + vote",
  }),
});

/** What one candidate or critic slot is asked to produce. */
export interface CandidateRequest {
  readonly role: "candidate" | "critic";
  readonly index: number;
  /** The provider id from the caller's panel. `null` when the caller named none. */
  readonly provider_id: string | null;
  readonly level: ComputeLevel;
  readonly task: string;
  /**
   * §11's retry channel: failure evidence from earlier attempts, when the caller
   * is re-running a failed attempt. Empty on a first attempt.
   */
  readonly feedback: readonly string[];
}

export interface CandidateReply {
  readonly ok: boolean;
  /** The answer text. `null` when the call produced nothing usable. */
  readonly answer?: string | null;
  /** The caller's cost for this call. Absent or non-positive means 0. */
  readonly cost?: number;
  /** Anything that explains a failure. Echoed into notes. */
  readonly error?: string | null;
  /**
   * An optional RESULT-LEVEL key: a digest, a structured verdict, a final numeric
   * answer. When the caller has one, `vote()` compares keys - a result-level
   * comparison - instead of falling back to text. Never inferred here.
   */
  readonly result_key?: string | null;
}

/** The injected model caller. THIS is the only place a model is ever called. */
export type CandidateGenerator = (request: CandidateRequest) => CandidateReply | Promise<CandidateReply>;

/**
 * The caller's COMPUTE POLICY, as data. §25: self-consistency never runs unless
 * it was ASKED for, so this value is the single input that can raise the
 * model-call count above one. `orchestrate` never picks a level for a caller and
 * never escalates one: an unrecognised level degrades DOWN to LOW.
 *
 * `max_calls` is OPTIONAL and can only ever REMOVE calls (candidates AND critic).
 * When it bites, candidate slots are trimmed first - the critic is commentary on
 * an answer that may not exist yet - and the trim is recorded in `notes`, because
 * a silently shortened plan is indistinguishable from one that never asked. A
 * non-finite or negative value clamps to 0, never to `Infinity`: a ceiling that
 * quietly becomes "no ceiling" is a spend limit that does not exist.
 */
export interface ComputePolicy {
  readonly level: ComputeLevel | string | null;
  readonly max_calls?: number | null;
}

export interface OrchestrateInput {
  readonly policy: ComputeLevel | string | ComputePolicy | null;
  readonly task: string;
  readonly generate: CandidateGenerator;
  /**
   * The caller-supplied panel, one entry per candidate slot. The values are
   * provider ids this CALLER has; `orchestrate` neither knows them nor validates
   * them against the shipped registry, because §17 forbids assuming a capability
   * of any provider and no shipped row is anything but `unknown`.
   */
  readonly panel?: readonly (string | null)[] | null;
  /** Provider id for the CRITICAL critic slot. `null` => independence unavailable. */
  readonly criticProviderId?: string | null;
  /** The deterministic checks `verify` runs. Ignored when the level authorises no verifier. */
  readonly checks?: readonly DeterministicCheck[] | null;
  /** Executor for command checks. Forwarded verbatim to `verify`. */
  readonly executor?: CommandExecutor | null;
  /** HTTP prober. Forwarded verbatim to `verify`. */
  readonly prober?: HttpProber | null;
  /** Optional critic model adapter, forwarded to `verify`. */
  readonly critic?: CriticAdapter | null;
  /** Vote configuration. Forwarded to `vote()`. */
  readonly vote_config?: VoteConfig | null;
  /** Send the vote summary to the critic slot's `feedback`. */
  readonly criticSeesVote?: boolean;
}

export interface SlotOutcome {
  readonly role: "candidate" | "critic";
  readonly index: number;
  readonly provider_id: string | null;
  readonly ok: boolean;
  readonly answer: string | null;
  readonly result_key: string | null;
  readonly cost: number;
  readonly error: string | null;
}

export interface OrchestrateReport {
  /** The level actually used. Never higher than what the caller asked for. */
  readonly level: ComputeLevel;
  readonly plan: PolicyPlan;
  /** Every model call this run made, in call order. */
  readonly slots: readonly SlotOutcome[];
  /** Observed model calls. Measured, never inferred from the plan. */
  readonly model_calls: number;
  readonly candidates: readonly SlotOutcome[];
  readonly critic: SlotOutcome | null;
  /** The verifier report, or `null` when the level authorises no verifier. */
  readonly verification: VerifyReport | null;
  /** The voting report, or `null` when the level authorises no vote. */
  readonly consensus: VoteResult | null;
  /** The answer to return, or `null` when nothing succeeded. */
  readonly answer: string | null;
  /** Verdict, or `null` when the level authorises no verification. */
  readonly verdict: VerificationVerdict | null;
  /** Three-valued, per §18. */
  readonly independence: IndependenceVerdict;
  readonly total_cost: number;
  readonly degraded: boolean;
  readonly notes: readonly string[];
  readonly reason: string;
}

// ---------------------------------------------------------------------------
// §10 vote: result-level / semantic consistency, never token equality
// ---------------------------------------------------------------------------

/**
 * What the similarity function IS, in its own words.
 *
 * `token-jaccard` is a SET overlap over lower-cased word tokens with punctuation
 * and stop-words removed. It is deterministic and cheap, and it is NOT semantics:
 * two answers that mean the same thing in different words can score 0, and two
 * answers that quote the same sentence and conclude opposite things can score
 * high. A caller with a real result-level oracle should supply `extract` and let
 * keys decide - that is the only way to compare SEMANTICALLY here, and pretending
 * otherwise would be the token-equality requirement §10 forbids.
 */
export const VOTE_METHOD =
  "heuristic: Jaccard set overlap over lower-cased, punctuation-stripped, stop-word-filtered word tokens; " +
  "two answers agree when their similarity >= VOTE_CONFIG.threshold. This is NOT semantic similarity and NOT " +
  "an embedding: it cannot tell 'returns 404' from 'fails with 404', and it can rate two opposite conclusions " +
  "highly when they share wording. A caller with a result-level oracle should pass extract/result_key and let " +
  "the keys decide. Clustering is greedy in candidate order, so it is order-dependent by construction.";

/** Words carrying no discriminating power, removed before the overlap. */
export const VOTE_STOP_WORDS: readonly string[] = Object.freeze([
  "a", "an", "and", "are", "as", "at", "be", "but", "by", "for", "from", "has", "have", "in", "is", "it",
  "its", "of", "on", "or", "that", "the", "then", "this", "to", "was", "were", "will", "with",
]);

export interface VoteConfig {
  /** 0..1. Overlap at or above this counts as agreement. Default 0.6. */
  readonly threshold: number;
  /**
   * Optional caller-supplied RESULT-LEVEL extractor. When present, two candidates
   * with EQUAL extracted keys agree regardless of text overlap, and two with
   * different keys never agree.
   */
  readonly extract?: ((answer: string, index: number) => string | null) | null;
  /** Stop-word table override. `null` uses {@link VOTE_STOP_WORDS}. */
  readonly stop_words?: readonly string[] | null;
}

/** The default threshold and behaviour. Frozen. */
export const VOTE_CONFIG: VoteConfig = Object.freeze({
  threshold: 0.6,
  extract: null,
  stop_words: null,
});

/**
 * Resolve the effective vote configuration at CALL TIME (SPEC §5 rule 6), returning
 * a frozen copy so a caller cannot mutate the defaults through a returned handle.
 * An out-of-range threshold is IGNORED and the default substituted - the
 * degradation is visible because `config.threshold` differs from what was asked.
 */
export function voteConfigOf(override?: VoteConfig | null): VoteConfig {
  const raw = override?.threshold;
  const threshold =
    typeof raw === "number" && Number.isFinite(raw) && raw >= 0 && raw <= 1 ? raw : VOTE_CONFIG.threshold;
  const extract = typeof override?.extract === "function" ? override.extract : null;
  const stopWords = Array.isArray(override?.stop_words)
    ? Object.freeze((override.stop_words as readonly string[]).map((w) => String(w).toLowerCase()))
    : null;
  return Object.freeze({ threshold, extract, stop_words: stopWords });
}

export interface VoteInput {
  readonly index: number;
  readonly answer: string | null;
  /** A caller-supplied result-level key. Preferred over text comparison. */
  readonly result_key?: string | null;
}

export interface VoteCluster {
  /** 0-based cluster id, assigned in candidate order. */
  readonly id: number;
  /** Candidate indices in this cluster, ascending. */
  readonly members: readonly number[];
  /** The candidate whose answer represents the cluster (its lowest index). */
  readonly representative: number;
  /** members.length / usable count. The score §10 asks to be exposed. */
  readonly share: number;
  /** Mean pairwise similarity inside the cluster, 4 decimals. 1 for a singleton. */
  readonly cohesion: number;
}

export interface VoteResult {
  readonly clusters: readonly VoteCluster[];
  /** Largest cluster; ties go to the lowest cluster id. `null` when nothing is usable. */
  readonly winner: VoteCluster | null;
  /** The winning candidate index, or `null`. */
  readonly answer_index: number | null;
  /** Candidates that carried an answer. A failed call cannot vote. */
  readonly usable: number;
  /** Candidates offered to `vote()`. */
  readonly total: number;
  /** winner.share, or 0. */
  readonly agreement: number;
  /** True when one cluster holds a STRICT majority of the usable candidates. */
  readonly consensus: boolean;
  /** Similarity of every usable candidate to the winner's representative. */
  readonly similarities: readonly { readonly index: number; readonly similarity: number; readonly key_equal: boolean }[];
  readonly config: VoteConfig;
  readonly method: string;
  readonly degraded: boolean;
  readonly reason: string;
}

function tokensOf(answer: string, stop: ReadonlySet<string>): readonly string[] {
  const out: string[] = [];
  for (const word of answer.toLowerCase().split(/[^a-z0-9]+/)) {
    if (word === "" || stop.has(word)) continue;
    out.push(word);
  }
  return out;
}

/** Jaccard overlap of two token sets: 1 = identical sets, 0 = disjoint. */
export function jaccard(a: readonly string[], b: readonly string[]): number {
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size === 0 && sb.size === 0) return 1;
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const token of sa) if (sb.has(token)) inter += 1;
  return inter / (sa.size + sb.size - inter);
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

interface Usable {
  readonly index: number;
  readonly key: string | null;
  readonly tokens: readonly string[];
}

function textOf(value: unknown): string {
  try {
    return typeof value === "string" ? value : String(value);
  } catch {
    return "unprintable value";
  }
}

/**
 * §10 VOTE.
 *
 * Non-identical answers are the EXPECTED case, so the comparison unit is
 * `VOTE_METHOD` plus the caller's result key when one exists. There is no code
 * path that requires two answers to be equal strings: two completely different
 * answers return two clusters, `agreement: 0.5`, `consensus: false`, and a winner
 * naming the first - which is a usable, honest "they disagree", not an error.
 *
 * Greedy single-pass clustering: each candidate joins the FIRST existing cluster
 * whose representative it agrees with at the threshold, otherwise it opens a new
 * one. Greedy is order-dependent and `VOTE_METHOD` says so; full agglomerative
 * would buy a symmetry nothing at N=3 needs.
 *
 * A candidate with a null or blank answer is NOT usable and is excluded from both
 * the clustering and the denominator - but `total` and `usable` are both reported,
 * so a 2-of-3 panel cannot be mistaken for unanimity.
 */
export function vote(candidates: readonly VoteInput[] | null | undefined, override?: VoteConfig | null): VoteResult {
  const config = voteConfigOf(override);
  const stop = new Set<string>(config.stop_words ?? VOTE_STOP_WORDS);
  const list = Array.isArray(candidates) ? (candidates as readonly VoteInput[]) : [];
  const notes: string[] = [];

  const usable: Usable[] = [];
  let unusableCount = 0;
  for (const raw of list) {
    const index = typeof raw?.index === "number" && Number.isFinite(raw.index) ? raw.index : -1;
    const answer = typeof raw?.answer === "string" ? raw.answer : null;
    if (answer === null || answer.trim() === "") {
      unusableCount += 1;
      continue;
    }
    let key: string | null = typeof raw?.result_key === "string" && raw.result_key.trim() !== "" ? raw.result_key : null;
    if (key === null && config.extract !== null) {
      try {
        const extracted = config.extract(answer, index);
        key = typeof extracted === "string" && extracted.trim() !== "" ? extracted : null;
      } catch (error) {
        notes.push(`extract() threw for candidate ${index} (${textOf(error)}); the text heuristic was used instead`);
      }
    }
    usable.push({ index, key, tokens: tokensOf(answer, stop) });
  }
  if (unusableCount > 0) {
    notes.push(`${unusableCount} of ${list.length} candidate(s) carried no answer and were excluded from the vote`);
  }

  /** Similarity between two candidates. Keys decide whenever both are present. */
  const similarityOf = (
    a: { key: string | null; tokens: readonly string[] },
    b: { key: string | null; tokens: readonly string[] },
  ): { score: number; keyEqual: boolean } => {
    if (a.key !== null && b.key !== null) return { score: a.key === b.key ? 1 : 0, keyEqual: a.key === b.key };
    return { score: jaccard(a.tokens, b.tokens), keyEqual: false };
  };

  const buckets: { rep: Usable; members: number[] }[] = [];
  for (const cand of usable) {
    const bucket = buckets.find((b) => similarityOf(cand, b.rep).score >= config.threshold);
    if (bucket === undefined) buckets.push({ rep: cand, members: [cand.index] });
    else bucket.members.push(cand.index);
  }

  const clusters: VoteCluster[] = buckets.map((bucket, id) => {
    const members = usable.filter((u) => bucket.members.includes(u.index));
    let pairSum = 0;
    let pairCount = 0;
    for (let i = 0; i < members.length; i += 1) {
      for (let j = i + 1; j < members.length; j += 1) {
        pairSum += similarityOf(members[i], members[j]).score;
        pairCount += 1;
      }
    }
    return Object.freeze({
      id,
      members: Object.freeze([...bucket.members].sort((x, y) => x - y)),
      representative: bucket.members[0],
      share: round4(usable.length === 0 ? 0 : bucket.members.length / usable.length),
      cohesion: pairCount === 0 ? 1 : round4(pairSum / pairCount),
    });
  });

  let winner: VoteCluster | null = null;
  for (const cluster of clusters) {
    if (winner === null || cluster.members.length > winner.members.length) winner = cluster;
  }

  const similarities: { index: number; similarity: number; key_equal: boolean }[] = [];
  if (winner !== null) {
    const rep = usable.find((u) => u.index === winner.representative);
    const fallback: Usable = { index: winner.representative, key: null, tokens: [] };
    for (const cand of usable) {
      const s = similarityOf(cand, rep ?? fallback);
      similarities.push({ index: cand.index, similarity: round4(s.score), key_equal: s.keyEqual });
    }
  }

  const consensus = winner !== null && usable.length > 1 && winner.members.length > usable.length / 2;
  const degraded = unusableCount > 0 || usable.length < list.length || notes.length > 0;
  const reason =
    usable.length === 0
      ? "no candidate carried an answer; there is nothing to vote on"
      : clusters.length === 1
        ? `all ${usable.length} usable candidate(s) landed in one cluster at threshold ${config.threshold}`
        : `${clusters.length} cluster(s) among ${usable.length} usable candidate(s) at threshold ${config.threshold}: ` +
          `the candidates disagree, so the largest cluster is reported and it is NOT a consensus`;

  return Object.freeze({
    clusters: Object.freeze(clusters),
    winner,
    answer_index: winner === null ? null : winner.representative,
    usable: usable.length,
    total: list.length,
    agreement: winner === null ? 0 : winner.share,
    consensus,
    similarities: Object.freeze(similarities),
    config,
    method: VOTE_METHOD,
    degraded,
    reason: degraded && notes.length > 0 ? `${reason} (${notes.join("; ")})` : reason,
  });
}

// ---------------------------------------------------------------------------
// §10 orchestrate
// ---------------------------------------------------------------------------

function resolvePanel(
  plan: PolicyPlan,
  panel: readonly (string | null)[],
  candidateCalls: number,
): { ids: readonly (string | null)[]; notes: string[] } {
  const notes: string[] = [];
  let ids: (string | null)[] = panel.slice(0, candidateCalls);
  if (ids.length < candidateCalls) {
    notes.push(
      `panel supplied ${ids.length} provider(s) for ${candidateCalls} candidate slot(s); ` +
        `the remaining slot(s) ran with provider_id null, which independence cannot be judged from`,
    );
    ids = [...ids, ...new Array<null>(candidateCalls - ids.length).fill(null)];
  } else if (panel.length > candidateCalls) {
    notes.push(`panel supplied ${panel.length} provider(s); only the first ${candidateCalls} were used`);
  }
  const named = ids.filter((id): id is string => typeof id === "string" && id.trim() !== "");
  if (plan.panel_rule === "distinct" && named.length > 0 && new Set(named).size !== named.length) {
    notes.push(`panel_rule "distinct" is violated by the supplied panel: ${named.join(", ")}`);
  } else if (plan.panel_rule === "at-most-one-dupe") {
    const counts = new Map<string, number>();
    for (const id of named) counts.set(id, (counts.get(id) ?? 0) + 1);
    for (const [id, count] of counts) {
      if (count > 2) notes.push(`panel_rule "at-most-one-dupe" is violated: provider ${id} appears ${count} time(s)`);
    }
  }
  if (named.length < ids.length) {
    notes.push(
      `panel_rule ${plan.panel_rule} was only checked against the ${named.length} named provider(s); ` +
        `a null provider id is an absence of information, not a violation`,
    );
  }
  return { ids, notes };
}

/**
 * §10 ORCHESTRATE. The policy is an input; nothing here raises it.
 *
 * Order of operations - it is §10's order:
 *
 *   1. resolve the plan from `policy` (a table lookup, not a behavioural branch)
 *   2. run EXACTLY `plan.candidate_calls` generations through the injected
 *      `generate`, recording each outcome. A failing call is recorded, never
 *      silently retried - a retry here would be an unbudgeted model call.
 *   3. if `plan.uses_vote`, `vote()`
 *   4. if the plan has a critic slot, call it and report §18's independence
 *   5. if `plan.uses_verifier`, `verify()` - a level that authorises no verifier
 *      reports `verification: null` and `verdict: null`, which is NOT a PASS
 *
 * Degradation (SPEC §23), every case a reachable state rather than a throw:
 *   - every candidate fails           -> answer null, verdict FAIL, degraded
 *   - the generator throws            -> that slot ok=false, recorded, degraded
 *   - `generate` missing              -> no call attempted, explicit failure
 *   - no critic provider recorded     -> independence "unavailable", not assumed
 *   - the verifier gets no checks     -> UNCERTAIN, never PASS
 */
export async function orchestrate(input: OrchestrateInput | null | undefined): Promise<OrchestrateReport> {
  const notes: string[] = [];
  const raw: unknown = input?.policy;
  const policyObject: Partial<ComputePolicy> | null =
    typeof raw === "object" && raw !== null ? (raw as Partial<ComputePolicy>) : null;
  const asked: unknown = policyObject === null ? raw : policyObject.level;
  const level: ComputeLevel =
    typeof asked === "string" && (COMPUTE_LEVELS as readonly string[]).includes(asked) ? (asked as ComputeLevel) : "LOW";
  if (asked !== level) {
    notes.push(
      `policy ${JSON.stringify(asked)} is not one of LOW/MEDIUM/HIGH/CRITICAL; degraded to LOW, the cheapest level, ` +
        `rather than guessing a more expensive one`,
    );
  }
  const plan = POLICY_PLANS[level];
  const rawCap: unknown = policyObject?.max_calls;
  const hasCap = typeof rawCap === "number" && Number.isFinite(rawCap);
  const callCap =
    rawCap === null || rawCap === undefined
      ? Number.POSITIVE_INFINITY
      : hasCap
        ? Math.max(0, Math.floor(rawCap as number))
        : 0;
  if (rawCap !== null && rawCap !== undefined && !hasCap) {
    notes.push(`policy.max_calls ${JSON.stringify(rawCap)} is not a finite number; clamped to 0 model calls`);
  } else if (hasCap && (rawCap as number) < 0) {
    notes.push(`policy.max_calls ${JSON.stringify(rawCap)} is negative; clamped to 0 model calls`);
  }
  const plannedCalls = plan.candidate_calls + plan.critic_calls;
  const effectiveCalls = Math.min(plannedCalls, callCap);
  const candidateCalls = Math.min(plan.candidate_calls, effectiveCalls);
  const criticCalls = plan.critic_calls > 0 && effectiveCalls > candidateCalls ? 1 : 0;
  if (effectiveCalls < plannedCalls) {
    notes.push(
      `policy.max_calls ${callCap} trimmed the ${level} plan, which authorised ${plannedCalls} call(s) ` +
        `(${plan.candidate_calls} candidate + ${plan.critic_calls} critic); issued ${candidateCalls} candidate ` +
        `and ${criticCalls} critic call(s) instead`,
    );
  }

  if (typeof input?.generate !== "function") {
    return Object.freeze({
      level,
      plan,
      slots: Object.freeze([]),
      model_calls: 0,
      candidates: Object.freeze([]),
      critic: null,
      verification: null,
      consensus: null,
      answer: null,
      verdict: null,
      independence: "not-required" as IndependenceVerdict,
      total_cost: 0,
      degraded: true,
      notes: Object.freeze([...notes, "no candidate generator was injected; no model call was attempted"]),
      reason: "orchestrate could not run: the injected generator is missing",
    });
  }

  const panel = resolvePanel(
    plan,
    Array.isArray(input?.panel) ? (input.panel as readonly (string | null)[]) : [],
    candidateCalls,
  );
  notes.push(...panel.notes);

  const slots: SlotOutcome[] = [];
  let totalCost = 0;

  const callSlot = async (
    role: "candidate" | "critic",
    index: number,
    providerId: string | null,
    feedback: readonly string[],
  ): Promise<SlotOutcome> => {
    const request: CandidateRequest = Object.freeze({
      role,
      index,
      provider_id: providerId,
      level,
      task: typeof input?.task === "string" ? input.task : "",
      feedback: Object.freeze([...feedback]),
    });
    let reply: CandidateReply;
    try {
      reply = await (input.generate as CandidateGenerator)(request);
    } catch (error) {
      const message = textOf(error);
      notes.push(`generator threw for ${role} #${index}: ${message}`);
      return Object.freeze({
        role,
        index,
        provider_id: providerId,
        ok: false,
        answer: null,
        result_key: null,
        cost: 0,
        error: message,
      });
    }
    if (reply === null || typeof reply !== "object") {
      const shown = reply === null ? "null" : typeof reply;
      notes.push(`generator returned ${shown} for ${role} #${index}; the slot is unusable`);
      return Object.freeze({
        role,
        index,
        provider_id: providerId,
        ok: false,
        answer: null,
        result_key: null,
        cost: 0,
        error: `generator returned ${shown}`,
      });
    }
    const answer = typeof reply.answer === "string" && reply.answer.trim() !== "" ? reply.answer : null;
    const ok = reply.ok === true && answer !== null;
    const cost = typeof reply.cost === "number" && Number.isFinite(reply.cost) && reply.cost > 0 ? reply.cost : 0;
    totalCost += cost;
    if (!ok) {
      notes.push(
        `${role} #${index}${providerId === null ? "" : ` (${providerId})`} produced no usable answer` +
          `${reply.error ? `: ${textOf(reply.error)}` : ""}`,
      );
    }
    return Object.freeze({
      role,
      index,
      provider_id: providerId,
      ok,
      answer,
      result_key: typeof reply.result_key === "string" && reply.result_key.trim() !== "" ? reply.result_key : null,
      cost,
      error: ok ? null : textOf(reply.error ?? (answer === null ? "no usable answer" : "generator reported ok=false")),
    });
  };

  // Step 2: exactly `plan.candidate_calls` generations, sequentially. Sequential
  // is not a throughput decision - it is what makes the invocation COUNT a direct
  // measurement rather than a race.
  for (let index = 0; index < candidateCalls; index += 1) {
    slots.push(await callSlot("candidate", index, panel.ids[index] ?? null, []));
  }
  const candidates = slots.filter((s) => s.role === "candidate");

  // Step 3: comparison / voting / scoring.
  const consensus: VoteResult | null = plan.uses_vote
    ? vote(
        candidates.map((c) => ({ index: c.index, answer: c.answer, result_key: c.result_key })),
        input?.vote_config ?? null,
      )
    : null;

  // Step 4: the critic slot, with §18's independence judged from the ids we were
  // given and reported in three values when it cannot be established.
  let critic: SlotOutcome | null = null;
  let independence: IndependenceVerdict = "not-required";
  if (criticCalls > 0) {
    const rawCriticId = input?.criticProviderId;
    const criticId = typeof rawCriticId === "string" && rawCriticId.trim() !== "" ? rawCriticId.trim() : null;
    const candidateIds = new Set(candidates.map((c) => c.provider_id).filter((id): id is string => id !== null));
    if (criticId === null) {
      independence = "unavailable";
      notes.push("no critic provider id was supplied, so CRITICAL's INDEPENDENT critic could not be established");
    } else if (candidateIds.has(criticId)) {
      independence = "unavailable";
      notes.push(`critic provider ${criticId} is also a candidate provider; §18 requires an independent critic`);
    } else if (candidateIds.size === 0) {
      independence = "unavailable";
      notes.push("no candidate provider id was recorded, so critic independence cannot be demonstrated");
    } else {
      independence = "independent";
    }
    const feedback =
      input?.criticSeesVote === true && consensus !== null
        ? [
            `the ${consensus.usable} usable candidate(s) formed ${consensus.clusters.length} cluster(s) at threshold ${consensus.config.threshold}`,
            ...consensus.clusters.map((c) => `cluster ${c.id}: candidates ${c.members.join(",")} share ${c.share}`),
          ]
        : [];
    critic = await callSlot("critic", 0, criticId, feedback);
    // The critic slot is a model call like any other, so it belongs in `slots`:
    // `model_calls` is derived from that array, and a count that excluded the
    // critic would under-report the spend this level authorised.
    slots.push(critic);
  }

  // Step 5: the verifier, only where the level authorises one.
  const chosen: SlotOutcome | undefined =
    consensus === null ? candidates[0] : candidates.find((c) => c.index === consensus.answer_index);
  const verification: VerifyReport | null = plan.uses_verifier
    ? await verify({
        checks: input?.checks ?? null,
        result: chosen?.answer ?? null,
        executor: input?.executor ?? null,
        prober: input?.prober ?? null,
        critic: input?.critic ?? null,
        producedBy: chosen?.provider_id ?? null,
        criticProviderId: typeof input?.criticProviderId === "string" ? input.criticProviderId : null,
      })
    : null;
  if (verification !== null && verification.degraded) {
    notes.push(`verification degraded: ${verification.reason}`);
  }

  const anyCandidate = candidates.some((c) => c.ok);
  const answer = chosen?.answer ?? null;
  let verdict: VerificationVerdict | null = null;
  if (!anyCandidate) {
    // §23 (NC-5 / all-candidates-fail): a deterministic check that PASSES says
    // nothing about whether an answer was produced, so letting the verification
    // verdict stand would report PASS for a run that produced NOTHING. The
    // verification verdict is not discarded - it stays on `verification` and
    // still describes the artifact - but the run's verdict is FAIL, because the
    // absence of an answer is a certain failure, not an uncertain one.
    verdict = "FAIL";
    notes.push(
      `no candidate produced an answer, so verdict is FAIL even though verification reported ` +
        `${verification === null ? "no verdict" : verification.verdict}; the verification verdict describes ` +
        `the artifact, not the run`,
    );
  } else if (verification !== null) {
    verdict = verification.verdict;
  } else {
    // Candidates answered, but this level authorises NO verifier (LOW). There is
    // therefore no verification verdict to report, and inventing one would be a
    // claim about work nothing ran: `verdict` stays null, which is distinct from
    // FAIL and from PASS.
    notes.push(`level ${level} authorises no verifier, so no verdict is reported at all`);
  }

  const degraded =
    candidates.some((c) => !c.ok) ||
    (critic !== null && !critic.ok) ||
    (verification !== null && verification.degraded) ||
    independence === "unavailable" ||
    (consensus !== null && consensus.degraded) ||
    notes.length > 0;

  const reason =
    `level ${level}: ${plan.summary}; ` +
    `${candidates.length} candidate call(s) issued, ${candidates.filter((c) => c.ok).length} usable; ` +
    (consensus === null ? "no voting at this level" : consensus.reason) +
    (verification === null
      ? "; no verifier at this level, so no verification verdict was produced"
      : `; verification ${verification.verdict}`) +
    (critic === null
      ? "; no critic at this level"
      : `; critic ${critic.ok ? "answered" : "did not answer"}, independence ${independence}`);

  return Object.freeze({
    level,
    plan,
    slots: Object.freeze(slots),
    model_calls: slots.length,
    candidates: Object.freeze(candidates),
    critic,
    verification,
    consensus,
    answer,
    verdict,
    independence,
    total_cost: totalCost,
    degraded,
    notes: Object.freeze(notes),
    reason,
  });
}