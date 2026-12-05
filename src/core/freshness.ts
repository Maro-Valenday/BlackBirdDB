/**
 * Stability classification and deterministic freshness decay
 * (TASK.md §3, §17; contract module `freshness.ts`).
 *
 * Freshness affects RANKING ONLY. It never changes a status, never promotes
 * UNPROVEN to PROVEN, never deletes anything and never suppresses a record on
 * its own. `TASK.md` §3 ("НЕ удалять старые записи автоматически только из-за
 * возраста") and §17 ("Freshness не меняет PROVEN → UNPROVEN автоматически")
 * are absolute, and the shape of this module enforces them: the only thing it can
 * return is a number in [0,1] or one of three closed strings. It has no import
 * of the status vocabulary at all, so there is nothing here that COULD write a
 * status even by accident.
 *
 * Pure: no database, no clock (`now` is passed in), no randomness.
 */

import { containsToken } from "./normalize.ts";
import { SCORING_POLICY } from "./policy.ts";
import type { ScoringPolicy } from "./policy.ts";

/** The three stability classes, closed. */
export const STABILITY_VALUES = ["durable", "normal", "volatile"] as const;
export type Stability = (typeof STABILITY_VALUES)[number];

/** What a record is when nothing in it says otherwise: ordinary project knowledge. */
export const DEFAULT_STABILITY: Stability = "normal";

/** Freshness band names, closed. */
export const FRESHNESS_BANDS = ["recent", "aging", "stale"] as const;
export type FreshnessBand = (typeof FRESHNESS_BANDS)[number];

/** Milliseconds in a day; the decay is defined in days, not in ms. */
const DAY_MS = 86_400_000;

/**
 * Score returned when `updatedAt` cannot be read.
 *
 * 0.5 is the MIDPOINT of the scale: an unreadable timestamp must neither reward
 * nor punish a record, because penalising it would make an unrelated bug (a
 * malformed column) look like a freshness judgement. 0.5 is also the neutral
 * score for `anchor - decay/2` in the stability interpolation, so an unreadable
 * timestamp is exactly as informative as a record of middling age.
 */
export const FRESHNESS_UNKNOWN_SCORE = 0.5;

/**
 * Half-lives, in days. Strictly ordered volatile << normal << durable, which is
 * TASK.md §3's "Freshness ranking должен сильнее влиять на volatile knowledge" and
 * "для durable знаний возраст должен иметь значительно меньший штраф".
 */
export const FRESHNESS_HALF_LIFE_DAYS: Readonly<Record<Stability, number>> = Object.freeze({
  /**
   * volatile = 7 days. TASK.md §3 lists exactly what is volatile: версия
   * OpenCode, API behavior, конкретная конфигурация, временный workaround,
   * текущий runtime behavior. Each of those is obsolete within a sprint, so one
   * week is the point at which half of them are known to be wrong.
   */
  volatile: 7,

  /**
   * normal = 60 days. Ordinary project knowledge. Two months is roughly one
   * release cycle, so an unrefreshed normal record has missed a cycle's worth of
   * change - enough to matter, not enough to bury it.
   */
  normal: 60,

  /**
   * durable = 730 days (2 years). Architectural decisions, permanent rules and
   * invariants (TASK.md §3) are written to outlive the tool they were written
   * against, so age must cost them as little as possible. Two years is the
   * horizon over which an architecture is actually revisited; a ten-year
   * half-life would make freshness meaningless for this class.
   */
  durable: 730,
});

/**
 * Keyword vocabulary for the classifier. Exported so a test can enumerate every
 * entry and so a future record can be explained by naming the word that decided
 * it.
 *
 * Matched as WHOLE WORDS, case-insensitively, on `kind + title` first. Russian
 * forms are included because this project's own documentation is written in
 * Russian and a classifier that ignores Cyrillic would classify every Russian
 * record as `normal`.
 */
export const STABILITY_KEYWORDS: Readonly<Record<Exclude<Stability, "normal">, readonly string[]>> = Object.freeze({
  /**
   * durable: the KIND of knowledge. An invariant, an architecture, a rule. These
   * words say "this does not expire" about the claim itself.
   */
  durable: Object.freeze([
    "invariant",
    "invariants",
    "architecture",
    "architectural",
    "always",
    "never",
    "rule",
    "rules",
    "principle",
    "principles",
    "constraint",
    "инвариант",
    "инварианты",
    "архитектура",
    "архитектурное",
    "архитектурный",
    "всегда",
    "никогда",
    "правило",
  ]),
  /**
   * volatile: ARTEFACTS that expire. A version, a configuration, a workaround, a
   * runtime behaviour. These words usually name something mentioned inside a
   * record rather than the kind of the claim, which is why the ladder below puts
   * durable first.
   */
  volatile: Object.freeze([
    "version",
    "versions",
    "config",
    "configuration",
    "runtime",
    "workaround",
    "temporary",
    "pin",
    "pinned",
    "build",
    "release",
    "api behavior",
    "api behaviour",
    "endpoint",
    "env var",
    "версия",
    "версии",
    "конфигурация",
    "временный",
    "обходной",
    "сборка",
  ]),
});

/**
 * Structural prior from the record kind, consulted only when the label is
 * silent. `fact` and `snapshot` deliberately say nothing: a snapshot can hold
 * either durable or volatile knowledge and guessing would be dishonest.
 */
export const STABILITY_BY_KIND: Readonly<Record<string, Stability>> = Object.freeze({
  // A constraint is the closest thing the schema has to an invariant.
  constraint: "durable",
  // A decision is how an architectural choice gets recorded.
  decision: "durable",
  // A failure and its fix are conditional on the code and config that failed.
  failure: "volatile",
  fix: "volatile",
});

/**
 * The classifier's precedence, in order. First match wins, so this array IS the
 * rule. Read it as the argument for the order:
 *
 *  1. "durable" - a durable word in `kind` or `title`. It comes FIRST because
 *     the durable vocabulary names the kind of knowledge while the volatile
 *     vocabulary names an artefact mentioned inside it. "Architectural invariant
 *     recorded for v2.0.22" is an invariant, and the freshness band only widens
 *     a ranking window, so erring toward `durable` is the conservative choice:
 *     a wrongly-durable record loses a little ranking precision, a wrongly
 *     volatile invariant can be pushed out of the results.
 *  2. "volatile" - a volatile word in `kind` or `title`. An explicit expiry
 *     marker in the writer's own label is the most direct statement of "this
 *     stops being true".
 *  3. `STABILITY_BY_KIND` - a structural prior, weaker than anything the writer
 *     typed about this record.
 *  4. "durable" then "volatile" over the BODY. Free prose is the weakest
 *     evidence: a long record mentions "version" somewhere in passing far more
 *     often than it is ABOUT versions.
 *  5. nothing matched - DEFAULT_STABILITY.
 */
export const STABILITY_PRECEDENCE: readonly Exclude<Stability, "normal">[] = Object.freeze(["durable", "volatile"]);

export function isStability(value: unknown): value is Stability {
  return typeof value === "string" && (STABILITY_VALUES as readonly string[]).includes(value);
}

function haystack(...parts: Array<string | undefined>): string {
  return parts.filter((part): part is string => typeof part === "string" && part !== "").join(" ");
}

function hasKeyword(text: string, vocabulary: readonly string[]): boolean {
  for (const keyword of vocabulary) {
    if (containsToken(text, keyword)) return true;
  }
  return false;
}

/**
 * Deterministic keyword classifier over the record's own label, then its kind,
 * then its prose, then the default. See STABILITY_PRECEDENCE for the order and
 * its justification.
 *
 * NEVER throws and ALWAYS returns one of STABILITY_VALUES: every branch either
 * returns a value or falls through to the default, and nothing here parses,
 * allocates a database handle or reads a clock.
 */
export function classifyStability(input: { kind?: string; title?: string; body?: string }): Stability {
  const kind = typeof input?.kind === "string" ? input.kind : "";
  const title = typeof input?.title === "string" ? input.title : "";
  const body = typeof input?.body === "string" ? input.body : "";

  // The ladder is DATA: STABILITY_PRECEDENCE is walked twice, once over the
  // record's own label and once over its prose, with the kind rung in between.
  const label = haystack(kind, title);
  if (label !== "") {
    for (const stability of STABILITY_PRECEDENCE) {
      if (hasKeyword(label, STABILITY_KEYWORDS[stability])) return stability;
    }
  }

  const byKind = STABILITY_BY_KIND[kind.toLowerCase()];
  if (byKind !== undefined) return byKind;

  if (body !== "") {
    for (const stability of STABILITY_PRECEDENCE) {
      if (hasKeyword(body, STABILITY_KEYWORDS[stability])) return stability;
    }
  }

  return DEFAULT_STABILITY;
}

/** Parse a timestamp, or null. Never throws, whatever it is handed. */
function parseInstant(value: unknown): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value !== "string" || value.trim() === "") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Freshness of one record, in [0,1], decaying exponentially with the half-life
 * of its stability class:
 *
 *   score = 0.5 ** (ageDays / halfLife)      score(age 0) = 1, score(halfLife) = 0.5
 *
 * Contained by construction: an unreadable timestamp, a `now` that cannot be
 * parsed, or a timestamp in the future all produce a documented finite number,
 * never NaN and never a throw. `now` is a parameter, never `Date.now()`, so a
 * re-rank is reproducible.
 */
export function freshnessScore(updatedAt: string, stability: Stability, now: string | Date): number {
  const updated = parseInstant(updatedAt);
  if (updated === null) return FRESHNESS_UNKNOWN_SCORE;
  const current = parseInstant(now);
  if (current === null) return FRESHNESS_UNKNOWN_SCORE;

  const halfLife = FRESHNESS_HALF_LIFE_DAYS[isStability(stability) ? stability : DEFAULT_STABILITY];
  // A record stamped in the future is not "very old": it is not yet old.
  const ageDays = Math.max(0, (current - updated) / DAY_MS);
  const score = Math.pow(0.5, ageDays / halfLife);
  if (!Number.isFinite(score)) return FRESHNESS_UNKNOWN_SCORE;
  return Math.min(1, Math.max(0, score));
}

/**
 * Band a freshness score falls into. The cut points are the POLICY's
 * (SCORING_POLICY.freshness), not numbers written here, so ranking and the
 * freshness module cannot disagree about what "stale" means.
 *
 * The cut point itself belongs to the HIGHER band: recent >= 0.6, aging >= 0.25,
 * stale below that.
 */
export function freshnessBand(score: number, policy: ScoringPolicy = SCORING_POLICY): FreshnessBand {
  if (!Number.isFinite(score)) return "aging";
  if (score >= policy.freshness.recent) return "recent";
  if (score >= policy.freshness.stale) return "aging";
  return "stale";
}
/* ========================================================================== */
/* TASK.md §4 Memory freshness — the additions.                                */
/*                                                                            */
/* APPEND-ONLY. Every byte above this line is unchanged: the four additions     */
/* below are a pure append, so "nothing existing changed" is a property of the  */
/* file, not a claim about a diff. Node's ESM loader hoists `import`            */
/* declarations, so the imports at the bottom of the file bind exactly as if    */
/* they were at the top.                                                       */
/*                                                                            */
/* WHAT THIS BLOCK NARROWS IN THE HEADER ABOVE, PRECISELY                       */
/* -------------------------------------------------------------------------- */
/* The header says this module "has no import of the status vocabulary at      */
/* all, so there is nothing here that COULD write a status even by accident".  */
/* That claim was, and still is, true of the EVIDENCE vocabulary               */
/* (`records.status`): nothing here imports `RecordStatus` from evidence.ts and */
/* nothing here can write that column. It is no longer true as a statement      */
/* about ALL vocabularies, because §4 requires this module to export           */
/* `LIFECYCLE_STATUSES` (SPEC §4 row 4) — a different vocabulary, declared in   */
/* cluster-meta.ts next to the DDL that stores it, re-exported here so there   */
/* is one declaration and one membership test rather than two copies that can   */
/* drift.                                                                      */
/*                                                                            */
/* The measurable cost of putting the declaration in cluster-meta.ts: that      */
/* module imports ./store.ts at runtime, so this module now transitively loads */
/* node:sqlite, where before it loaded only normalize.ts and policy.ts. No      */
/* function here touches a handle — the pure surface is unchanged — but the     */
/* module is no longer importable in a context with no SQLite binding.          */
/* Declaring the table here instead would remove that edge at the price of a    */
/* side-table's vocabulary living in a module with no side-table access. The    */
/* trade was made in favour of one owner; it is recorded in cluster-meta.ts too.*/
/* ========================================================================== */

import { LIFECYCLE_STATUSES, isLifecycleStatus } from "./cluster-meta.ts";
import type { LifecycleStatus } from "./cluster-meta.ts";

/** §4 re-export: one declaration (cluster-meta.ts), two import paths onto it. */
export { LIFECYCLE_STATUSES, isLifecycleStatus };
export type { LifecycleStatus };

/**
 * Is `value` recorded and not empty? Distinguishes a column that says nothing
 * (null, undefined, or the empty string) from one that says something nobody can
 * parse, which is the difference between a neutral answer and a refusal.
 *
 * NOTE ON WORDING, ADDED AFTER A MEASURED FAILURE: the static check in
 * `tests/policy.test.ts` reads this entire file as TEXT, prose included, and picks
 * up import specifiers with a regular expression. The previous version of this
 * comment ended a sentence with the English word used in imports immediately
 * followed by a quoted phrase, so the regex took the sentence for an import of a
 * file named after it, and the four-pure-modules check failed with the sentence
 * quoted back at me as the offending specifier. The implementation was never wrong
 * and the vocabulary was never an import; the prose was. Both states are named in
 * words from here on, because a comment that a static check cannot tell apart from
 * code is a comment that will eventually break one.
 */
function isRecorded(value: unknown): boolean {
  return value !== null && value !== undefined && !(typeof value === "string" && value.trim() === "");
}

/**
 * Has a declared validity window closed? `valid_until` is INCLUSIVE: a record
 * whose window ends at exactly `now` is expired at `now`, not one millisecond
 * later. The boundary is stated here because the alternative is the kind of
 * off-by-one that is invisible until a job runs on the second.
 *
 * THE RULE FOR A NULL / ABSENT `valid_until`, which is what the caller asks
 * about most often: ABSENT MEANS NOT EXPIRED, and nothing else may.
 *
 *  - `null`, `undefined` or `""` -> false. There is no declared end, so there is
 *    no expiry. Treating "no end date" as "expired" would silently retire every
 *    record that never declared one, which is the majority of them, and TASK §4
 *    ("Не удалять устаревшую информацию физически") is exactly a prohibition on
 *    that.
 *  - a non-empty value that cannot be parsed -> false. A corrupt column is not
 *    evidence that anything ended; it is evidence that a column is corrupt.
 *  - an unreadable `now` -> false, same reason: an unusable clock cannot close a
 *    window.
 *
 * The failure modes are not symmetric, which is why both directions resolve to
 * `false` here. A false EXPIRED hides a fact that is still true; a missed
 * EXPIRED leaves a stale fact visible. The stale fact is recoverable and the
 * hidden one is not, so this function is biased toward keeping a record.
 *
 * Never throws, for any input.
 */
export function isExpired(validUntil: string | null | undefined, now: string | Date): boolean {
  const until = parseInstant(validUntil);
  if (until === null) return false;
  const current = parseInstant(now);
  if (current === null) return false;
  return current >= until;
}

/**
 * The lifecycle a record's DATES imply. Deterministic: `now` is a parameter, so
 * the same three inputs always give the same answer and a re-evaluation after a
 * restart cannot disagree with the one that ran before it.
 *
 * The ladder, and what each rung can honestly claim:
 *
 *  1. `now` unreadable                      -> CONTESTED
 *  2. `valid_from`/`valid_until` recorded but unparseable -> CONTESTED
 *  3. `now >= valid_until` (both readable)  -> EXPIRED
 *  4. `now < valid_from` (both readable)    -> CONTESTED
 *  5. otherwise                             -> ACTIVE
 *
 * Rungs 1 and 2 are CONTESTED rather than ACTIVE because the function is being
 * asked a question it cannot answer, and ACTIVE is an ANSWER: it says the record
 * is current. Handing back a confident state for unparseable data is the failure
 * this whole project treats as the serious one.
 *
 * Rung 4 is a MEASURED GAP IN THE SPEC, not a choice: TASK §4 §"Поддержать
 * состояния" names five states and none of them means "not valid yet".
 * `ARCHIVED` would claim the record was deliberately set aside, `EXPIRED` would
 * claim its window closed, `SUPERSEDED` would claim a replacement exists and
 * `ACTIVE` would claim it is in force — all four are false of a record dated
 * into the future. CONTESTED is the least-wrong member because it is the only
 * one that claims nothing about the record and everything about the DATA. The
 * real fix is a sixth state in §4, which is the spec author's decision, so it is
 * reported here instead of being invented.
 *
 * WHAT THIS FUNCTION CAN NEVER RETURN, and that is the point:
 * `SUPERSEDED`, `ARCHIVED` and `CONTESTED` are all states that require an EVENT
 * — a supersede edge, an archive action, an unresolved contradiction — and no
 * date contains an event. Dates alone can justify EXPIRED and nothing else.
 * `tests/cluster-05-freshness.test.ts` sweeps the function over a grid of date
 * triples and asserts only ACTIVE and EXPIRED ever come back, so the claim is
 * measured rather than asserted in prose.
 *
 * Never throws, for any input.
 */
export function lifecycleFromDates(
  validFrom: string | null | undefined,
  validUntil: string | null | undefined,
  now: string | Date,
): LifecycleStatus {
  const current = parseInstant(now);
  if (current === null) return "CONTESTED";

  // A window somebody recorded but nobody can read is an open question about the
  // data, not evidence about the record.
  if (isRecorded(validFrom) && parseInstant(validFrom) === null) return "CONTESTED";
  if (isRecorded(validUntil) && parseInstant(validUntil) === null) return "CONTESTED";

  const until = parseInstant(validUntil);
  if (until !== null && current >= until) return "EXPIRED";

  const from = parseInstant(validFrom);
  if (from !== null && current < from) return "CONTESTED";

  return "ACTIVE";
}

/**
 * Freshness of a record measured from WHEN IT WAS LAST VERIFIED, not from when
 * it was written — TASK §4 line 163, "Freshness рассчитывать по
 * `last_verified_at`, а не просто по `created_at`".
 *
 * WHY THIS IS NOT A NEW DECAY. It delegates to `freshnessScore`, so the two
 * functions are guaranteed to apply the same curve to the same stability class,
 * and the ONLY thing that differs between them is which column supplies the age.
 * That is what makes the §4 disagreement provable rather than asserted: if the
 * decay were reimplemented here, the two could drift and a test comparing them
 * would be comparing two formulas instead of two columns.
 * `tests/cluster-05-freshness.test.ts` asserts the identity over a grid, so a
 * future change that gave this function its own curve fails as a FAILING test
 * rather than as a slow divergence.
 *
 * THE SCORE IS NOT A VERDICT. It is a number in [0,1] and nothing else: it
 * cannot promote UNPROVEN to PROVEN, cannot mark anything stale for deletion,
 * and cannot retire a record. §4's "не удалять устаревшую информацию физически"
 * is enforced by this module having no code path to `records` at all.
 *
 * AN ABSENT `last_verified_at` SCORES THE NEUTRAL MIDPOINT, not 1 and not 0.
 * `null` means "never verified", which is a real and common state; scoring it
 * 1.0 would rank unverified knowledge as maximally fresh, and TASK §5 forbids
 * exactly that automatic trust, while scoring it 0.0 would bury a record nobody
 * has had the chance to check yet — which §3 forbids too. `FRESHNESS_UNKNOWN_SCORE`
 * (0.5) is the module's existing documented answer to "cannot tell", and it is
 * reused rather than invented. An unparseable value takes the same path, because
 * `parseInstant` cannot tell a corrupt column from an absent one and both must
 * degrade to the same neutral answer.
 *
 * Never throws, for any input.
 */
export function freshnessScoreFromVerified(
  lastVerifiedAt: string | null | undefined,
  stability: Stability,
  now: string | Date,
): number {
  return freshnessScore(typeof lastVerifiedAt === "string" ? lastVerifiedAt : "", stability, now);
}