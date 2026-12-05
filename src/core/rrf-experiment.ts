/**
 * EXPERIMENT ONLY - reciprocal rank fusion over the factor vectors that
 * `retrieve()` already returns in `diagnostics.explanations[].factors`.
 *
 * NOT WIRED INTO ANYTHING. `ranking.ts` / `rankCandidates` do not import this
 * file, the MCP tools do not import this file, and no test imports this file.
 * It exists so that RRF can be MEASURED against the live ranker before anyone
 * argues for adopting it. See BLACKBIRDB_STAGE2_RRF_EVALUATION.md.
 *
 * WHY THIS FILE EXISTS AT ALL
 * Reciprocal Rank Fusion combines SEVERAL ranked lists. Its whole value comes
 * from fusing genuinely different retrieval channels - typically a lexical one
 * and a vector one. BlackBirdDB has exactly ONE retrieval channel: FTS5/BM25.
 * There is no embedding index and no vector column, so "fuse BM25 with a vector
 * search" is not expressible here today.
 *
 * What IS available is that the live ranker already computes several independent
 * numeric factors per candidate (lexical, exact_term, title_match,
 * current_project, proven_status, evidence_quality, stability, ...). Each of
 * those can be turned into its own ranked list, and those lists CAN be fused.
 * That is a legitimate RRF experiment, and it is what this file implements so
 * the question can be answered with numbers instead of opinion.
 *
 * HONESTY NOTE ON WHAT THIS CAN PROVE
 * Fusing factor-ranks is not the same thing as fusing retrieval channels. Factors
 * are not independent evidence sources - `title_match` and `exact_term` are both
 * derived from the same string match that produced `lexical`. So a positive
 * result here shows "rank fusion over correlated signals helped on this corpus",
 * NOT "semantic retrieval was added". Treat any gain as evidence about ordering
 * heuristics, not about search capability.
 */

/** The standard RRF damping constant. Larger k flattens each list's influence. */
export const RRF_K = 60;

/** One candidate as the ranker already describes it. */
export interface FusionCandidate {
  readonly id: string;
  /** factor name -> value, exactly as `explanations[].factors` reports them. */
  readonly factors: Readonly<Record<string, number>>;
}

/** A single ranked list: candidate id -> 1-based rank. */
export type RankedList = ReadonlyMap<string, number>;

/**
 * Turn one factor into a ranked list.
 *
 * Candidates that do not carry the factor are OMITTED rather than appended at
 * the end: a factor that was "not applied" carries the neutral value 1 and must
 * not be allowed to manufacture a ranking for records the ranker never scored.
 *
 * Ties are broken by ascending id so the result is deterministic. That is a real
 * limitation, not a detail: with 12 candidates sharing `exact_term = 1` their
 * relative order inside the list is arbitrary, and RRF will faithfully carry that
 * arbitrariness into the fused result.
 */
export function rankByFactor(candidates: readonly FusionCandidate[], factor: string): RankedList {
  const scored: Array<{ id: string; value: number }> = [];
  for (const c of candidates) {
    const v = c.factors[factor];
    if (typeof v === "number" && Number.isFinite(v)) scored.push({ id: c.id, value: v });
  }
  scored.sort((a, b) => (b.value - a.value) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const out = new Map<string, number>();
  scored.forEach((s, i) => out.set(s.id, i + 1));
  return out;
}

/**
 * Reciprocal Rank Fusion: score(d) = sum over lists of 1 / (k + rank_i(d)).
 * A candidate absent from a list simply contributes nothing from that list.
 */
export function reciprocalRankFusion(lists: readonly RankedList[], k: number = RRF_K): Array<{ id: string; rrf: number }> {
  if (!Number.isFinite(k) || k <= 0) throw new Error(`RRF_K must be a positive finite number, got ${String(k)}`);
  const acc = new Map<string, number>();
  for (const list of lists) {
    for (const [id, rank] of list) {
      acc.set(id, (acc.get(id) ?? 0) + 1 / (k + rank));
    }
  }
  return [...acc.entries()]
    .map(([id, rrf]) => ({ id, rrf }))
    .sort((a, b) => (b.rrf - a.rrf) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * The candidate list a live `retrieve()` call produced, rebuilt from
 * `diagnostics.explanations`.
 */
export function candidatesFromExplanations(explanations: readonly unknown[]): FusionCandidate[] {
  const out: FusionCandidate[] = [];
  for (const raw of explanations) {
    if (raw === null || typeof raw !== "object") continue;
    const e = raw as { id?: unknown; factors?: unknown };
    if (typeof e.id !== "string" || e.id === "") continue;
    if (!Array.isArray(e.factors)) continue;
    const factors: Record<string, number> = {};
    for (const f of e.factors as unknown[]) {
      if (f === null || typeof f !== "object") continue;
      const g = f as { name?: unknown; value?: unknown };
      if (typeof g.name !== "string") continue;
      if (typeof g.value !== "number" || !Number.isFinite(g.value)) continue;
      factors[g.name] = g.value;
    }
    out.push({ id: e.id, factors });
  }
  return out;
}
