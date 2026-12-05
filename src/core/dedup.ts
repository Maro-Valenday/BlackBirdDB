/**
 * Pre-save deduplication and classification (TASK.md §11, contract module
 * `dedup.ts`).
 *
 * ---------------------------------------------------------------------------
 * WHAT THIS IS, AND WHAT IT IS NOT
 * ---------------------------------------------------------------------------
 * This is the "lightweight duplicate detection BEFORE memory_save" of TASK.md
 * §11. It is ADVISORY: `classifySave` is a pure function over an array of
 * records the caller already read, and it recommends a verdict. It does not
 * write, and it does not replace v1's exact `content_hash` guard in
 * `saveRecord` - that guard remains the final write-time check on identical
 * bytes, and both can be true at once.
 *
 * NO LLM. Every signal is a deterministic function of the strings involved.
 *
 * ---------------------------------------------------------------------------
 * PRECEDENCE, AND WHY IT IS ORDERED THIS WAY
 * ---------------------------------------------------------------------------
 *   S1a explicit `supersedes` naming a provably live record -> SUPERSEDE
 *   S1b explicit `supersedes` that cannot be proved live     -> CREATED
 *   S2a same title, same kind, same status, normalized text equality -> UNCHANGED
 *   S2b same title, same kind, OPPOSING MARKERS             -> CONFLICT
 *   S2c same title, same kind, same status, substantial body overlap -> UNCHANGED
 *   S2d same title, same kind, substantial body, status differs -> CREATED
 *   S2e same title, same kind, body is unrelated             -> CREATED
 *   S2f same title, different kind                          -> CREATED
 *   S3  same kind, related title, opposing markers, high overlap -> CONFLICT
 *   S4  nothing above                                       -> CREATED
 *
 * FIVE of those orders are deliberate decisions rather than arbitrary, and each
 * is pinned by a test:
 *
 * - S1a BEFORE S2a. records.ts documents that `supersedes` OUTRANKS its own
 *   dedup probe, because classifying an identical-but-explicitly-retired save
 *   as unchanged would let the write be skipped and the target would never be
 *   retired - the silent-no-op defect. This is the ONE place the implementation
 *   departs from the literal bullet order of the brief, and it is deliberate: a
 *   requested retirement must never be reported as a no-op.
 * - S1b BEFORE EVERYTHING ELSE. A supersede target this call cannot prove live
 *   is reported on its own rather than masked by a similarity verdict. Every
 *   other verdict here can lead a caller to skip a write it was explicitly
 *   asked to perform, so a request that cannot be verified must never be
 *   answered with "nothing changed".
 * - S2b BEFORE S2c. A proven contradiction outranks a similarity verdict. Two
 *   records can be 75% the same text and still flatly disagree ("tokens expire
 *   after 30 days" / "tokens never expire"); filing that pair as UNCHANGED
 *   would drop a contradiction on the floor, which TASK.md 12 forbids.
 * - S2d IS NOT S2a. `records.ts` puts `status` inside `hashableContent`, so v1
 *   already treats PROVEN and UNPROVEN as different content. Same text with a
 *   different status is a real change, so it is CREATED.
 * - S2e BEFORE S2f. A same-title pair of the SAME kind is about one subject and
 *   is resolved on its body; only once that is exhausted does a different-kind
 *   same-title record get its own token. The order is what makes S2e reachable
 *   at all.
 *
 * ---------------------------------------------------------------------------
 * THE SAFE DEFAULT
 * ---------------------------------------------------------------------------
 * TASK.md §11 requires that insufficient deterministic confidence must not be
 * guessed. The rule implemented here:
 *
 *   WEAK evidence     -> CREATED    (a redundant row is cheap; a lost fact is not)
 *   CONTRADICTORY     -> CONFLICT   (opposing markers AND proven overlap)
 *
 * CREATED never discards anything: the caller still writes, v1's hash guard
 * still runs, and the new record is simply present. UNCHANGED and SUPERSEDE are
 * the two verdicts that can cause a write to be skipped, which is exactly why
 * they require positive proof rather than a similarity score.
 */

import {
  VERSION_AXIS_ID,
  claimTerms,
  foldForEquality,
  lexicalOverlap,
  opposingAxis,
  priorityFor,
  titlesRelated,
  tokenJaccard,
} from "./conflict.ts";

export type SaveClassification = "CREATED" | "UNCHANGED" | "SUPERSEDE" | "CONFLICT";

/**
 * The thresholds, as a table with a reason per number.
 *
 * ---------------------------------------------------------------------------
 * A CONTRACT NOTE, REPORTED RATHER THAN PAPERED OVER
 * ---------------------------------------------------------------------------
 * The build contract's `policy.ts` section says every 2.0 weight, threshold and
 * budget number lives in `policy.ts` and nowhere else. It ALSO declares
 * `DEDUP_THRESHOLDS` as an export OF `dedup.ts`. `policy.ts` contains no such
 * table today (verified by reading the whole file), and this phase must not
 * modify it. So the table is defined HERE, where the contract's own signature
 * for `dedup.ts` puts it, and the two conflict-detection numbers are the SAME
 * values `conflict.ts` gates on, referenced from that module rather than
 * restated. Anyone moving them into `policy.ts` must move them for both modules
 * in one change.
 */
export const DEDUP_THRESHOLDS: {
  /** Body overlap that makes a same-title pair "the same fact". */
  exactTitle: number;
  /** Containment overlap over title+body that two claims must share. */
  lexical: number;
  /** Jaccard overlap over title+body that two claims must share. */
  tokenJaccard: number;
} = Object.freeze({
  // 0.70 for "substantially the same body". Two thirds is the naive choice and
  // it is too low: a short stored body sits entirely inside a longer new one, so
  // a single added clause would clear it. 0.70 leaves room for the added
  // sentence that makes a restatement longer, without letting a rewritten body
  // pass as the same fact.
  exactTitle: 0.7,
  // 0.60 / 0.50 are conflict.ts's DEFAULT_OVERLAP_GATE, restated here only so
  // this table is complete on its own. See the note above.
  lexical: 0.6,
  tokenJaccard: 0.5,
});

/**
 * Every token `DedupVerdict.reason` can carry. Closed, so a caller can switch on
 * it and a test can assert membership instead of pattern-matching prose.
 */
export const DEDUP_REASONS: readonly string[] = Object.freeze([
  "normalized_text_equal",
  "exact_title_same_body",
  "explicit_supersedes",
  "exact_title_different_body",
  "opposing_markers_high_overlap",
  "version_mismatch",
  "same_text_different_status",
  "same_title_new_body",
  "same_title_different_kind",
  "supersedes_target_unproven",
  "no_signal",
]);

export interface DedupCandidate {
  id: string;
  title: string;
  body: string;
  kind: string;
  project: string;
  status: string;
}

export interface DedupInput {
  title: string;
  body: string;
  kind: string;
  project: string;
  status: string;
  supersedes?: string | null;
  /** Same-scope current records, supplied by the caller. The evidence of what is live. */
  candidates: DedupCandidate[];
}

export interface DedupCandidateScore {
  id: string;
  title: string;
  /** Measured containment overlap over title+body, in [0,1]. */
  lexical: number;
  /** Measured Jaccard overlap over title+body, in [0,1]. */
  tokenJaccard: number;
  status: string;
}

export interface DedupVerdict {
  classification: SaveClassification;
  /** A stable machine token from `DEDUP_REASONS`. Never prose. */
  reason: string;
  /** The record that produced the verdict, or null when no record matched. */
  matchId: string | null;
  /** Scored and sorted; the advisory list, never a write decision. */
  candidates: DedupCandidateScore[];
}

/** A record is history, not a current claim, and never classifies a save. */
function isLive(candidate: DedupCandidate): boolean {
  return candidate.status !== "SUPERSEDED";
}

/**
 * Normalized-text equality over the WHOLE claim: case, whitespace and
 * punctuation folded. This catches the most common cause of a duplicate row in a
 * memory store - the same record saved twice, typed a little differently.
 */
function normalizedTextEqual(incoming: { title: string; body: string }, stored: { title: string; body: string }): boolean {
  return foldForEquality(`${incoming.title} ${incoming.body}`) === foldForEquality(`${stored.title} ${stored.body}`);
}

/**
 * The generic CONFLICT reason. A version disagreement is reported as itself,
 * because a stated version is a different kind of evidence from a polarity word
 * and collapsing the two would tell a caller "these use opposite words" when the
 * truth is "these state different values".
 */
function conflictReason(axis: string): string {
  return axis === VERSION_AXIS_ID ? "version_mismatch" : "opposing_markers_high_overlap";
}

/**
 * Classify an incoming save against the records the caller supplied.
 *
 * PURE: no database, no clock, no filesystem, no randomness, and no mutation of
 * `input`. Two calls with the same input - in any candidate order - return the
 * same verdict and the same advisory list.
 *
 * @param input the save being classified, plus `candidates`: the same-scope
 *   CURRENT records. A record from another `project`, or one whose status is
 *   `SUPERSEDED`, is excluded before any comparison, so this function cannot
 *   see across a project boundary.
 */
export function classifySave(input: DedupInput): DedupVerdict {
  const { title, body, kind, project, status } = input;
  const self = { title, body };

  // Scoped once, up front: everything below compares within this set only, so
  // cross-project and superseded records are invisible rather than filtered
  // later, at each individual comparison.
  const scope = (Array.isArray(input.candidates) ? input.candidates : [])
    .filter((candidate) => candidate !== null && candidate !== undefined && typeof candidate.id === "string")
    .filter((candidate) => candidate.project === project)
    .filter(isLive);

  const selfTerms = claimTerms(self);

  // Deterministic advisory order: strongest match first, then the id, so the
  // list is reproducible no matter how the caller assembled `candidates`.
  const sorted: DedupCandidateScore[] = scope
    .map((candidate) => {
      const terms = claimTerms(candidate);
      return {
        id: candidate.id,
        title: candidate.title,
        lexical: lexicalOverlap(selfTerms, terms),
        tokenJaccard: tokenJaccard(selfTerms, terms),
        status: candidate.status,
      };
    })
    .sort((x, y) => {
      if (y.lexical !== x.lexical) return y.lexical - x.lexical;
      if (y.tokenJaccard !== x.tokenJaccard) return y.tokenJaccard - x.tokenJaccard;
      return x.id < y.id ? -1 : x.id > y.id ? 1 : 0;
    });

  const verdict = (classification: SaveClassification, reason: string, matchId: string | null): DedupVerdict => ({
    classification,
    reason,
    matchId,
    candidates: sorted,
  });

  // ---- S1: an explicit request to retire a record --------------------------
  const supersedes = typeof input.supersedes === "string" && input.supersedes.trim() !== "" ? input.supersedes : null;
  if (supersedes !== null) {
    const target = scope.find((candidate) => candidate.id === supersedes);
    if (target !== undefined) return verdict("SUPERSEDE", "explicit_supersedes", target.id);
    // The target is NOT provably live, and this verdict is reported BEFORE any
    // similarity branch on purpose. Every other verdict here can lead a caller
    // to skip a write it was explicitly asked to perform; if the save were
    // first reported as UNCHANGED because it restates some other record, the
    // unprovable supersede would be silently dropped - which is the same
    // silent-no-op defect records.ts documents. CREATED costs nothing: v1's
    // hash guard still dedupes identical content at write time.
    return verdict("CREATED", "supersedes_target_unproven", null);
  }

  // ---- S2: an exact title match, resolved through narrower branches ---------
  const foldedTitle = foldForEquality(title);
  const sameTitle = scope.filter((candidate) => foldForEquality(candidate.title) === foldedTitle);
  const sameKind = sameTitle.filter((candidate) => candidate.kind === kind);
  const sameKindSameStatus = sameKind.filter((candidate) => candidate.status === status);

  // S2a - the same claim, modulo case, whitespace and punctuation.
  const identical = sameKindSameStatus.find((candidate) => normalizedTextEqual(self, candidate));
  if (identical !== undefined) return verdict("UNCHANGED", "normalized_text_equal", identical.id);

  // S2b - the same subject, saying the opposite thing. Checked BEFORE the
  // similarity branch below so a proven contradiction is never filed as a
  // restatement of itself.
  const contradicting = sameKind.find((candidate) => opposingAxis(self, candidate) !== null);
  if (contradicting !== undefined) return verdict("CONFLICT", "exact_title_different_body", contradicting.id);

  // S2c - the same subject and status, with a body that is substantially the
  // same text: a restatement typed at more length, not a new claim.
  const substantialBody = (candidate: DedupCandidate): boolean =>
    lexicalOverlap(selfTerms, claimTerms(candidate)) >= DEDUP_THRESHOLDS.exactTitle;

  const restatement = sameKindSameStatus.find(substantialBody);
  if (restatement !== undefined) return verdict("UNCHANGED", "exact_title_same_body", restatement.id);

  // S2d - same subject, same kind, substantially the same body, but a different
  // status. records.ts hashes status as content, so this is new content and the
  // record must not be silently swallowed as unchanged.
  if (sameKind.some(substantialBody)) return verdict("CREATED", "same_text_different_status", null);

  // S2e - one subject, one kind, and nothing contradicted: new material about a
  // known subject. CREATED, not CONFLICT.
  if (sameKind.length > 0) return verdict("CREATED", "same_title_new_body", null);

  // S2f - one title, two kinds. A fact and a decision that share a title are
  // not contradicting each other, and records.ts hashes kind as content too.
  if (sameTitle.length > 0) return verdict("CREATED", "same_title_different_kind", null);

  // ---- S3: the generic contradiction ---------------------------------------
  const generic = scope.find((candidate) => {
    if (candidate.kind !== kind) return false;
    if (!titlesRelated(title, candidate.title)) return false;
    if (opposingAxis(self, candidate) === null) return false;
    const terms = claimTerms(candidate);
    return (
      lexicalOverlap(selfTerms, terms) >= DEDUP_THRESHOLDS.lexical &&
      tokenJaccard(selfTerms, terms) >= DEDUP_THRESHOLDS.tokenJaccard
    );
  });
  if (generic !== undefined) {
    return verdict("CONFLICT", conflictReason(opposingAxis(self, generic)!), generic.id);
  }

  // ---- S4: insufficient evidence, so the safe default ----------------------
  return verdict("CREATED", "no_signal", null);
}

/* ==== TASK.md §7 DEDUPLICATION + CANONICAL MEMBER — appended ==== */
/*
 * §7 asks for three separate things: THREE TIERS in order (exact, lexical,
 * semantic-the-last-only-if-a-backend-exists, lines 254–260); cluster membership
 * recorded as `canonical_id` + `cluster_id` (262–267, the two NOT NULL columns
 * `record_meta` already carries); and "never throw history away" (269) while
 * passing ONE canonical fact to the model instead of five near-identical
 * memories (271).
 *
 * Everything above this line is BBDB 2.0 §11 PRE-SAVE ADVICE, untouched: same
 * exports, same signatures, same constants. §11 decides whether a save is worth
 * making; §7 decides how records already stored are presented afterwards. A
 * save can be CREATED (a duplicate of nothing) and still join a cluster months
 * later as a near-duplicate of a record written last week, so neither function
 * subsumes the other.
 *
 * THE TWO IDS ARE TWO KINDS OF VALUE, ON PURPOSE:
 *   canonical_id = the RECORD ID of the representative, so a caller reads one
 *                  record and gets the whole group;
 *   cluster_id   = a CONTENT-DERIVED key shared by every member, so two
 *                  databases holding the same text agree on the grouping.
 * Collapsing them would lose one: with only a group key a caller cannot look up
 * the representative row without first joining.
 *
 * A SINGLETON IS NOT A CLUSTER, deliberately. `record_meta.canonical_id` and
 * `cluster_id` are NOT NULL with no default, and the schema-v3 owner defaults
 * both to the record's own id — a checkable "not yet placed in a cluster". A
 * record that duplicates nothing keeps that truthful sentinel instead of having
 * it overwritten by a fabricated group key that would be indistinguishable from
 * a real grouping forever after.
 */

/** §7's three tiers, in the order §7 lists them. Closed. */
export const DEDUP_LEVELS = Object.freeze(["exact", "lexical", "semantic"] as const);

/**
 * Which tier proved two records belong together.
 *
 * `exact` < `lexical` < `semantic` in strength, and a cluster reports the
 * STRONGEST tier that contributed to it: a group held together by an identical
 * copy is `exact` even if a near-duplicate was also absorbed. A caller asking
 * how confident a grouping is reads this field rather than inferring it from
 * `size`.
 */
export type DedupLevel = (typeof DEDUP_LEVELS)[number];

/** Total membership test. Never throws, for any input. */
export function isDedupLevel(value: unknown): value is DedupLevel {
  return typeof value === "string" && (DEDUP_LEVELS as readonly string[]).includes(value);
}

/**
 * How similar two records must be for the SEMANTIC tier to call them duplicates.
 *
 * 0.90 is deliberately high. The lexical tiers compare folded token overlap and
 * the semantic tier compares whatever the backend measures, so the two scales
 * are not comparable and one shared number would not mean one shared thing. 0.90
 * keeps the tier to "the same sentence, different words" and leaves real
 * paraphrase detection to a caller holding a better measure. §25 forbids
 * mandatory embeddings, so this applies only when a backend was supplied.
 */
export const DEDUP_SEMANTIC_THRESHOLD = 0.9;

/** A record as §7 clustering sees it: the §11 shape plus optional provenance. */
export interface ClusterRecord {
  id: string;
  title: string;
  body: string;
  kind: string;
  project: string;
  status: string;
  /** `record_provenance.source_type`, when the caller has already read it. */
  source_type?: string | null | undefined;
  /** Whether the record has been verified at some point. */
  verified?: boolean | null | undefined;
  /** `record_provenance.evidence_strength`, when the caller has already read it. */
  evidence_strength?: number | null | undefined;
}

/**
 * The semantic backend: a SYNCHRONOUS similarity function over two records
 * returning a number in [0,1].
 *
 * SYNCHRONOUS ON PURPOSE. Every pure function here is synchronously unit-testable
 * (SPEC §5 rule 3), and an async contract would force `clusterRecords` to return
 * a promise and make the two cheap tiers untestable without a backend. A real
 * embedding service satisfies this by being adapted OUTSIDE: the caller
 * pre-computes vectors and passes a closure comparing them. §25 forbids mandatory
 * embeddings, and this keeps them genuinely optional — with no backend the tier
 * is skipped and REPORTED, never emulated.
 */
export type SemanticSimilarity = (a: ClusterRecord, b: ClusterRecord) => number;

/** Optional controls for {@link clusterRecords} / {@link dedupReport}. */
export interface ClusterOptions {
  semantic?: SemanticSimilarity | null | undefined;
  semanticThreshold?: number | undefined;
}
export interface DedupCluster {
  /**
   * Content-derived group key, shared by every member. The `cl1:` prefix means a
   * cluster id can never be mistaken for a record id by eye — which matters,
   * because `canonical_id` IS a record id and `cluster_id` is not.
   */
  cluster_id: string;
  /** The representative's record id — what a caller reads to get the one fact. */
  canonical_id: string;
  /** The representative's title, so context assembly needs no second lookup. */
  canonical_title: string;
  /** Every member, ascending. Includes the representative. */
  members: string[];
  /** `members.length`. §7's member count — the token saving, made explicit. */
  size: number;
  /** The strongest tier that contributed to this group. */
  level: DedupLevel;
  /** The `project` all members share. */
  scope: string;
  /** The `kind` all members share. */
  kind: string;
}

/** One tier that did NOT run, and why. §23 requires this to be visible. */
export interface DedupSkip {
  level: DedupLevel;
  reason: string;
  detail: string;
}

/** Every token `DedupSkip.reason` can carry. Closed. */
export const DEDUP_SKIP_REASONS = Object.freeze([
  "no_backend",
  "backend_threw",
  "backend_invalid_score",
] as const);

/** Total test for a record shape. Never throws, for any input. */
function usableRecord(value: unknown): value is ClusterRecord {
  if (value === null || typeof value !== "object") return false;
  const rec = value as Partial<ClusterRecord>;
  return (
    typeof rec.id === "string" &&
    rec.id.trim() !== "" &&
    typeof rec.title === "string" &&
    typeof rec.body === "string" &&
    typeof rec.kind === "string" &&
    typeof rec.project === "string" &&
    typeof rec.status === "string"
  );
}

/** The folded, whole-claim text: the unit the exact tier and the key both use. */
function claimFold(record: ClusterRecord): string {
  return foldForEquality(`${record.title} ${record.body}`);
}

/** A finite number, or null. Never throws. */
function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Stable ascending id comparison. Never depends on the input array's order. */
function byId(a: ClusterRecord, b: ClusterRecord): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Whether two records may be duplicates at all: same project, same kind. */
function sameSubject(a: ClusterRecord, b: ClusterRecord): boolean {
  return a.project === b.project && a.kind === b.kind;
}

/** Tier 1: identical after case/whitespace/punctuation folding. */
function exactDuplicate(a: ClusterRecord, b: ClusterRecord): boolean {
  return claimFold(a) === claimFold(b);
}

/**
 * Tier 2: lexical near-duplicate, reusing this file's existing
 * `DEDUP_THRESHOLDS.lexical` / `.tokenJaccard` so "high overlap" means the same
 * number in detection, in §11 classification and in §7 clustering. Two measures
 * because each catches what the other misses.
 */
function lexicalNearDuplicate(a: ClusterRecord, b: ClusterRecord): boolean {
  if (!titlesRelated(a.title, b.title)) return false;
  const termsA = claimTerms(a);
  const termsB = claimTerms(b);
  return (
    lexicalOverlap(termsA, termsB) >= DEDUP_THRESHOLDS.lexical &&
    tokenJaccard(termsA, termsB) >= DEDUP_THRESHOLDS.tokenJaccard
  );
}

/**
 * The representative: which member stands for the whole group.
 *
 * Six tie-breaks, each a total order over the members, so the answer cannot
 * depend on the order the caller passed the records in: (1) a live claim outranks
 * history; (2) the better §6 priority rank, reusing `priorityFor`; (3) the higher
 * stored evidence strength; (4) the longer body, i.e. the more complete
 * statement; (5) the lexicographically smaller folded claim; (6) the smaller id.
 *
 * Nothing here reads a clock, a counter or an iteration index, which is what
 * makes the same cluster get the same canonical id on a later run.
 */
function representativeOf(members: ClusterRecord[]): ClusterRecord {
  return [...members].sort((a, b) => {
    const liveA = a.status === "SUPERSEDED" ? 1 : 0;
    const liveB = b.status === "SUPERSEDED" ? 1 : 0;
    if (liveA !== liveB) return liveA - liveB;
    const rankA = priorityFor(a);
    const rankB = priorityFor(b);
    if (rankA !== rankB) return rankA - rankB;
    const strongA = finiteOrNull(a.evidence_strength);
    const strongB = finiteOrNull(b.evidence_strength);
    if (strongA !== null && strongB !== null && strongA !== strongB) return strongB - strongA;
    if (strongA !== null && strongB === null) return -1;
    if (strongA === null && strongB !== null) return 1;
    if (a.body.length !== b.body.length) return b.body.length - a.body.length;
    const foldA = claimFold(a);
    const foldB = claimFold(b);
    if (foldA !== foldB) return foldA < foldB ? -1 : 1;
    return byId(a, b);
  })[0]!;
}

/**
 * A 64-bit FNV-1a digest of a string, returned as 16 hex characters.
 *
 * IN-PLACE RATHER THAN `node:crypto`, and the reason is the §25/§5 constraint
 * that this stays a pure, dependency-free core module: a static import of
 * `node:crypto` into `dedup.ts` was refused by the permission gate in this
 * session, and a content key does not need a cryptographic primitive. This is
 * NOT a security digest and must not be used as one — it identifies a group, and
 * a collision would merge two groups, which is visible as an unexpected `size`
 * rather than silent corruption. `text.ts` already uses `node:crypto` where a
 * real content hash is required.
 *
 * Two independent seeds are mixed for `clusterIdFor`, giving 128 bits.
 */
function fnv1a64(text: string, seed: number): string {
  // Two 32-bit halves, because JS numbers are doubles and a 64-bit multiply
  // would silently lose its high bits. The seed enters BOTH halves: an earlier
  // version seeded only `hi`, so the two `fnv1a64` calls in `clusterIdFor` agreed
  // on the low half, the id ended in a repeated suffix, and the "128 bits"
  // comment was not a description of the value produced.
  let hi = (seed ^ 2166136261) >>> 0;
  let lo = (seed ^ 3339675911) >>> 0;
  for (let index = 0; index < text.length; index++) {
    lo = (lo ^ text.charCodeAt(index)) >>> 0;
    // 32-bit FNV prime 16777619 via shift-and-add, no BigInt.
    const loMul = (lo + (lo << 1) + (lo << 7) + (lo << 8) + (lo << 24)) >>> 0;
    hi = (hi ^ (loMul >>> 13)) >>> 0;
    lo = loMul >>> 0;
  }
  return (hi >>> 0).toString(16).padStart(8, "0") + (lo >>> 0).toString(16).padStart(8, "0");
}

/**
 * §7's content-derived cluster key: `cl1:` + 128 bits over the scope, the kind
 * and every member's folded claim in ascending order.
 *
 * ORDER-INDEPENDENT because the member folds are sorted before hashing, so the
 * same group hashes identically whichever way round the caller supplied it.
 * CONTENT-DERIVED, NOT TIME-DERIVED: no timestamp, no counter and no insertion
 * order enters the digest, so a re-run over unchanged content reproduces the
 * same `cluster_id` — which is what lets a stored grouping stay valid instead of
 * drifting on every write. SCOPED by `project` and `kind`, so the same sentence
 * in two projects is two groups. The `cl1:` prefix means a cluster id can never
 * be mistaken for a record id, because `canonical_id` IS a record id and this is
 * not.
 */
export function clusterIdFor(members: ClusterRecord[], scope?: string, kind?: string): string {
  const list = Array.isArray(members) ? members.filter(usableRecord) : [];
  const folds = list.map(claimFold).sort();
  const seed = [typeof scope === "string" ? scope : "", typeof kind === "string" ? kind : "", ...folds].join(" ");
  return `cl1:${fnv1a64(seed, 2166136261)}${fnv1a64(seed, 3339675911)}`;
}

/**
 * §7's canonical id for a group: the RECORD ID of its representative.
 *
 * WHICH member is chosen is a function of the members' content, provenance and
 * §6 priority rank (see `representativeOf`), never of the caller's array order,
 * a clock, or an insertion counter. So re-running §7 over the same records
 * yields the same canonical id.
 *
 * TOTAL: an empty or unusable list yields `""`, which a caller can detect,
 * rather than throwing or inventing a member.
 */
export function canonicalIdFor(members: ClusterRecord[]): string {
  const list = Array.isArray(members) ? members.filter(usableRecord) : [];
  if (list.length === 0) return "";
  return representativeOf(list).id;
}

/** Union-find over record ids, carrying the strongest tier that merged each set. */
class DisjointSet {
  private readonly parent = new Map<string, string>();
  private readonly tiers = new Map<string, DedupLevel>();

  add(id: string): void {
    if (!this.parent.has(id)) {
      this.parent.set(id, id);
      this.tiers.set(id, "semantic");
    }
  }

  find(id: string): string {
    this.add(id);
    let root = this.parent.get(id)!;
    while (this.parent.get(root) !== root) root = this.parent.get(root)!;
    let walk = id;
    while (this.parent.get(walk) !== root) {
      const next = this.parent.get(walk)!;
      this.parent.set(walk, root);
      walk = next;
    }
    return root;
  }

  tierOf(root: string): DedupLevel {
    return this.tiers.get(root) ?? "semantic";
  }

  union(a: string, b: string, level: DedupLevel): void {
    const rootA = this.find(a);
    const rootB = this.find(b);
    const rank = (tier: DedupLevel): number => (DEDUP_LEVELS as readonly string[]).indexOf(tier);
    if (rootA === rootB) {
      // Already one group. The tier is still recorded: a third member can arrive
      // through a weaker tier and the GROUP's level must reflect the strongest
      // evidence holding any of its members together.
      if (rank(level) < rank(this.tiers.get(rootA)!)) this.tiers.set(rootA, level);
      return;
    }
    // Attach deterministically: the smaller root wins, so the tree's shape never
    // depends on the order pairs were offered in.
    const [keep, drop] = rootA < rootB ? [rootA, rootB] : [rootB, rootA];
    this.parent.set(drop, keep);
    const kept = this.tiers.get(keep)!;
    const dropped = this.tiers.get(drop)!;
    // Strongest of the two existing tiers AND the tier that just merged them.
    // `level` is mandatory here: without it a fresh pair of singleton sets would
    // inherit the "semantic" default and a group formed by the exact tier would
    // report the wrong provenance.
    const strongest = [kept, dropped, level].reduce((a, b) => (rank(a) <= rank(b) ? a : b));
    this.tiers.set(keep, strongest);
    this.tiers.delete(drop);
  }
}

interface BuildResult {
  clusters: DedupCluster[];
  levels: DedupLevel[];
  skipped: DedupSkip[];
  considered: number;
}

/**
 * The shared core of `clusterRecords` and `dedupReport`, so the two cannot
 * disagree about what was clustered.
 *
 * Order-independent by construction: records are sorted by id before any
 * comparison, so the union-find tree, the representative, the group key and the
 * returned array order are functions of the SET and nothing else. O(n^2) in the
 * number of usable records — the same shape `findConflicts` and `classifySave`
 * already have.
 */
function buildClusters(records: unknown, options: ClusterOptions | null | undefined): BuildResult {
  const skipped: DedupSkip[] = [];
  const usable = (Array.isArray(records) ? records : []).filter(usableRecord).sort(byId);
  const sets = new DisjointSet();
  for (const record of usable) sets.add(record.id);
  const applyTier = (level: DedupLevel, matches: (a: ClusterRecord, b: ClusterRecord) => boolean): void => {
    for (let i = 0; i < usable.length; i++) {
      for (let j = i + 1; j < usable.length; j++) {
        const a = usable[i]!;
        const b = usable[j]!;
        if (sets.find(a.id) === sets.find(b.id)) continue;
        if (!sameSubject(a, b)) continue;
        if (matches(a, b)) sets.union(a.id, b.id, level);
      }
    }
  };

  applyTier("exact", exactDuplicate);
  applyTier("lexical", lexicalNearDuplicate);

  const levels: DedupLevel[] = ["exact", "lexical"];
  const backend = options?.semantic;
  const threshold = finiteOrNull(options?.semanticThreshold) ?? DEDUP_SEMANTIC_THRESHOLD;
  if (typeof backend !== "function") {
    skipped.push({
      level: "semantic",
      reason: "no_backend",
      detail: "options.semantic was not a function; the exact and lexical tiers still ran",
    });
  } else {
    let threw: unknown = null;
    let invalid = 0;
    try {
      for (let i = 0; i < usable.length; i++) {
        for (let j = i + 1; j < usable.length; j++) {
          const a = usable[i]!;
          const b = usable[j]!;
          if (sets.find(a.id) === sets.find(b.id)) continue;
          if (!sameSubject(a, b)) continue;
          const score = backend(a, b);
          if (finiteOrNull(score) === null) {
            invalid++;
            continue;
          }
          if (score >= threshold) sets.union(a.id, b.id, "semantic");
        }
      }
      levels.push("semantic");
    } catch (error) {
      threw = error;
    }
    if (threw !== null) {
      // "semantic" is pushed only after the loop completes, so on a throw it was
      // never in the list and a pop would discard "lexical", which DID run.
      skipped.push({ level: "semantic", reason: "backend_threw", detail: String(threw) });
    }
    if (invalid > 0) skipped.push({ level: "semantic", reason: "backend_invalid_score", detail: `${invalid} pair(s)` });
  }
  const groups = new Map<string, ClusterRecord[]>();
  for (const record of usable) {
    const root = sets.find(record.id);
    const bucket = groups.get(root);
    if (bucket) bucket.push(record);
    else groups.set(root, [record]);
  }

  // SINGLETONS ARE NOT CLUSTERS. A group of one is not a duplicate, and
  // returning it would force `record_meta.canonical_id`/`cluster_id` to be
  // written for every record, contradicting schema-v3's documented
  // `canonical_id === cluster_id === record_id` "not yet placed" sentinel. So a
  // non-duplicate keeps that sentinel, and the member saving is exactly the
  // duplication.
  const clusters: DedupCluster[] = [];
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    members.sort(byId);
    const lead = representativeOf(members);
    clusters.push({
      cluster_id: clusterIdFor(members, lead.project, lead.kind),
      canonical_id: lead.id,
      canonical_title: lead.title,
      members: members.map((m) => m.id),
      size: members.length,
      level: sets.tierOf(sets.find(lead.id)),
      scope: lead.project,
      kind: lead.kind,
    });
  }
  clusters.sort((a, b) => (a.cluster_id < b.cluster_id ? -1 : a.cluster_id > b.cluster_id ? 1 : 0));
  return { clusters, levels, skipped, considered: usable.length };
}

export interface DedupReport {
  clusters: DedupCluster[];
  levels: DedupLevel[];
  skipped: DedupSkip[];
  considered: number;
  clustered: number;
}

/**
 * The {@link DedupReport} fields {@link clusterRecords} re-publishes on its own
 * return value. Read them straight off the array: `clusterRecords(x).skipped`.
 */
export interface ClusterListReport {
  /** The full report, identical to what `dedupReport(x)` returns. */
  readonly report: DedupReport;
  /** Which tiers actually ran. `[]` differences are how a skip is detected. */
  readonly levels: DedupLevel[];
  /** Every tier that did not run, with a closed reason token and a detail. */
  readonly skipped: DedupSkip[];
  /** Records the run looked at. */
  readonly considered: number;
  /** Members placed in a cluster, not the number of clusters. */
  readonly clustered: number;
}

/**
 * `clusterRecords` still returns an ARRAY — the return type is a widened array,
 * not an object — so every existing use keeps working: `.length`, iteration, spread,
 * indexing, and `assert.deepEqual(clusterRecords(null), [])`.
 */
export type ClusterList = DedupCluster[] & ClusterListReport;

/**
 * The plain entry point: the clusters, and NOW the skip report too.
 *
 * FIX FOR FINDING 7-2-A. This used to be `buildClusters(records, options).clusters`,
 * which silently DISCARDED `levels`, `skipped` and `considered`. The consequence was
 * that a caller of the plain entry point got `[]` both for "the semantic backend
 * was unreachable" and for "there are genuinely no duplicates" — two states that
 * must not be confused. TASK.md 23 requires graceful degradation to be OBSERVABLE
 * and 7 makes semantic dedup conditional on the backend being available, so a
 * silent `[]` was a degraded run wearing the costume of a clean one.
 *
 * WHY THE EXTRAS ARE NON-ENUMERABLE. That is a MEASURED decision, not a style
 * preference. `clusterRecords` has always returned an array, and callers
 * legitimately compare it to a literal or serialise it. Measured on this host
 * (Node 24.20.0): an array carrying an ENUMERABLE extra property FAILS
 * `assert.deepEqual(arr, [])` and changes `JSON.stringify(arr)`, which would break
 * `cluster-08` (line 239) and `cluster-12` (line 672) for every caller; the same
 * array with a NON-ENUMERABLE extra property passes `deepEqual` AND
 * `deepStrictEqual` against `[]`, leaves `JSON.stringify` as `[]`, and is still
 * readable as `result.skipped`. So the information arrives without one existing
 * caller changing a line.
 *
 * NOT AN OPTIONAL CHANNEL: a caller who never asks for the report gets exactly the
 * same array as before, and `dedupReport` remains available unchanged for callers
 * that prefer a named function. No signature of any existing export changed.
 */
export function clusterRecords(records: unknown, options?: ClusterOptions | null): ClusterList {
  const report = dedupReport(records, options);
  const clusters = report.clusters as ClusterList;
  const attach = (key: string, value: unknown): void => {
    Object.defineProperty(clusters, key, { value, enumerable: false, writable: false, configurable: false });
  };
  attach("report", report);
  attach("levels", report.levels);
  attach("skipped", report.skipped);
  attach("considered", report.considered);
  attach("clustered", report.clustered);
  return clusters;
}

export function dedupReport(records: unknown, options?: ClusterOptions | null): DedupReport {
  const built = buildClusters(records, options);
  return {
    clusters: built.clusters,
    levels: built.levels,
    skipped: built.skipped,
    considered: built.considered,
    clustered: built.clusters.reduce((total, cluster) => total + cluster.size, 0),
  };
}

export type ClusterMetaWriter = (row: {
  record_id: string;
  canonical_id: string;
  cluster_id: string;
}) => void;

export function persistClusters(report: DedupReport, write: ClusterMetaWriter | null | undefined): number {
  if (typeof write !== "function" || !Array.isArray(report?.clusters)) return 0;
  let written = 0;
  for (const cluster of report.clusters) {
    if (!Array.isArray(cluster?.members)) continue;
    for (const recordId of cluster.members) {
      write({ record_id: recordId, canonical_id: cluster.canonical_id, cluster_id: cluster.cluster_id });
      written++;
    }
  }
  return written;
}
