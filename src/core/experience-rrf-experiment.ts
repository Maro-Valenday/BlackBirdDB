/**
 * Experimental Reciprocal Rank Fusion for the Codebase Experience lab.
 *
 * This module is deliberately independent from `searchExperience`: it only
 * reorders a candidate pool that has already passed the Experience filters.
 * It does not query a database, build an index, or change MCP behaviour.
 */

export const EXPERIENCE_RRF_K_VALUES = Object.freeze([10, 30, 60, 120] as const);
export const EXPERIENCE_RRF_DEFAULT_K = 60;

export interface RrfCandidate {
  readonly id: string;
  /** Stable source/path key used only after the RRF score ties. */
  readonly stableKey: string;
}

export interface RrfChannel {
  readonly name: string;
  /** Candidate ids in this channel's measured order, highest ranked first. */
  readonly ids: readonly string[];
  /** Human-readable provenance for the laboratory report. */
  readonly source: string;
  /** Why this list is distinct from the other measured lists. */
  readonly independence: string;
}

export interface RrfContribution {
  readonly channel: string;
  readonly rank: number;
  readonly contribution: number;
}

export interface RrfRankedCandidate {
  readonly id: string;
  readonly rrf: number;
  readonly contributions: readonly RrfContribution[];
}

function compareStable(a: RrfCandidate, b: RrfCandidate): number {
  return a.stableKey < b.stableKey ? -1 : a.stableKey > b.stableKey ? 1 : a.id.localeCompare(b.id);
}

/**
 * Fuse measured ranked lists with the standard formula:
 * `RRF(d) = sum(1 / (k + rank_i(d)))`.
 *
 * Every channel is first restricted to the already-approved candidate pool.
 * Thus an excluded project, stale source, incompatible framework, or other
 * filtered row cannot be reintroduced by RRF. A missing candidate contributes
 * nothing for that channel; it is never assigned a made-up rank. Candidates
 * absent from every channel remain in the pool with score zero so the
 * experiment cannot silently change result cardinality.
 */
export function reciprocalRankFusion(
  candidates: readonly RrfCandidate[],
  channels: readonly RrfChannel[],
  k: number = EXPERIENCE_RRF_DEFAULT_K,
): RrfRankedCandidate[] {
  if (!Number.isFinite(k) || k <= 0) {
    throw new Error(`RRF k must be a positive finite number, got ${String(k)}`);
  }

  const byId = new Map<string, RrfCandidate>();
  for (const candidate of candidates) {
    if (candidate.id === "" || byId.has(candidate.id)) continue;
    byId.set(candidate.id, candidate);
  }

  const channelNames = new Set<string>();
  const scores = new Map<string, number>();
  const explanation = new Map<string, RrfContribution[]>();
  for (const id of byId.keys()) {
    scores.set(id, 0);
    explanation.set(id, []);
  }

  for (const channel of channels) {
    if (channel.name === "") throw new Error("RRF channel name must not be empty");
    if (channelNames.has(channel.name)) throw new Error(`RRF channel name is duplicated: ${channel.name}`);
    channelNames.add(channel.name);

    const seen = new Set<string>();
    let rank = 0;
    for (const id of channel.ids) {
      if (seen.has(id) || !byId.has(id)) continue;
      seen.add(id);
      rank += 1;
      const contribution = 1 / (k + rank);
      scores.set(id, (scores.get(id) ?? 0) + contribution);
      explanation.get(id)!.push({ channel: channel.name, rank, contribution });
    }
  }

  return [...byId.values()]
    .map((candidate) => ({
      id: candidate.id,
      rrf: scores.get(candidate.id) ?? 0,
      contributions: explanation.get(candidate.id) ?? [],
    }))
    .sort((a, b) => {
      if (a.rrf !== b.rrf) return b.rrf - a.rrf;
      return compareStable(byId.get(a.id)!, byId.get(b.id)!);
    });
}

