/**
 * Conflict detection between knowledge records (TASK.md §12, contract module
 * `conflict.ts`).
 *
 * ---------------------------------------------------------------------------
 * WHY THIS FILE CANNOT MUTATE ANYTHING
 * ---------------------------------------------------------------------------
 * `findConflicts` takes an ARRAY and returns an array. There is no database
 * handle in this module's signature, no SQL string, and no transaction helper -
 * so "a conflict never modifies an existing PROVEN record" is a property of the
 * SHAPE of the function, not a promise made inside a comment and not a
 * convention a later edit could quietly drop. TASK.md §12 requires exactly this:
 * the operator must receive an explicit signal rather than an automatic
 * repair, and the only way to guarantee that over future edits is to make the
 * writing capability physically absent from the file.
 *
 * ---------------------------------------------------------------------------
 * WHY ANTI-FALSE-POSITIVE IS THE PRIMARY REQUIREMENT
 * ---------------------------------------------------------------------------
 * A conflict marker that cries wolf is worse than no marker: it trains the
 * operator to ignore the signal, and then a real contradiction ships silently.
 * So a pair is reported only when FIVE independent gates all pass:
 *
 *   1. same `project`               (a different project answers a different question)
 *   2. same `kind`                  (a decision and a fact are not one claim)
 *   3. not `SUPERSEDED`             (history is not a current claim)
 *   4. related title AND high measured overlap over title+body
 *   5. an opposing claim marker on a published vocabulary, or a proven
 *      single-version disagreement
 *
 * Gate 5 is what separates "these two records disagree" from "these two records
 * are about the same thing", and every gate is individually load-bearing: the
 * near-miss corpus in tests/conflict.test.ts removes each one in turn and
 * requires zero conflicts.
 *
 * DETERMINISM: no clock, no randomness, no I/O. The same array in any order
 * produces the same output in the same order.
 */

import { normalizeQuery } from "./normalize.ts";

/**
 * Case-, whitespace- AND punctuation-folded text, for "is this literally the
 * same string?" comparisons.
 *
 * `normalize.ts`'s own `foldText` folds case and whitespace only, deliberately -
 * it protects a search query from losing its punctuation. Equality of stored
 * CONTENT is a different question and needs the stronger fold, so this function
 * exists here rather than by weakening the query fold for every caller.
 *
 * Folding is punctuation-only: letters and digits survive untouched, so a
 * Cyrillic or CJK claim folds without transliteration and no character is ever
 * replaced by another.
 */
export function foldForEquality(text: string): string {
  if (typeof text !== "string") return "";
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
}

/**
 * The normalized TERM SET used for every overlap measurement in the 2.0
 * write-side modules.
 *
 * Reuses `normalizeQuery`, so the terms compared here are the same terms the
 * search path indexes and there is exactly one tokenizer in the package. The
 * `maxTerms` cap therefore applies: at most `NORMALIZE_LIMITS.maxTerms` terms
 * per side, which is a documented, deterministic limit rather than a silent
 * truncation.
 */
export function textTerms(text: string): Set<string> {
  return new Set(normalizeQuery(typeof text === "string" ? text : "").terms);
}

/**
 * Symmetric Jaccard overlap: |A n B| / |A u B|. Strict - two records of very
 * different lengths that share a few words score low, which is what keeps
 * "related topic, different assertion" from passing the gate.
 */
export function tokenJaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const term of a) if (b.has(term)) shared += 1;
  const union = a.size + b.size - shared;
  return union === 0 ? 0 : shared / union;
}

/**
 * Containment overlap: |A n B| / min(|A|, |B|). Relative to the SMALLER side,
 * so a short title fully contained in a long body scores 1.0. This is the
 * measure that answers "do these two records talk about the same thing", while
 * Jaccard answers "are these two records the same length and composition".
 */
export function lexicalOverlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const term of a) if (b.has(term)) shared += 1;
  const smaller = Math.min(a.size, b.size);
  return smaller === 0 ? 0 : shared / smaller;
}

/** Title + body, which is the whole surface a claim is made on. */
export function claimTerms(record: { title: string; body: string }): Set<string> {
  return textTerms(`${record.title} ${record.body}`);
}

// ---------------------------------------------------------------------------
// The opposing-claim marker vocabulary.
// ---------------------------------------------------------------------------

/**
 * One pole of an axis: the surface forms that place a record on this side.
 *
 * A form may be several words ("not deprecated"). Matching is whole-word and
 * Unicode-aware in both directions, so `unsupported` never counts as
 * `supported` and `naïve` never matches `naive`.
 */
export interface MarkerPole {
  readonly id: string;
  readonly forms: readonly string[];
}

export interface MarkerAxis {
  /** Stable reason token, also used verbatim in the conflict report. */
  readonly id: string;
  readonly a: MarkerPole;
  readonly b: MarkerPole;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Whole-word, Unicode-aware matcher for one surface form. Built per call and
 * not memoised, because a RegExp carries `lastIndex` state that would make a
 * shared instance order-dependent - exactly the kind of hidden state this module
 * must not have.
 */
function formMatches(haystack: string, form: string): boolean {
  const body = form
    .trim()
    .split(/\s+/)
    .map(escapeRegExp)
    .join("\\s+");
  if (body === "") return false;
  return new RegExp(`(?<![\\p{L}\\p{N}_])${body}(?![\\p{L}\\p{N}_])`, "iu").test(haystack);
}

/**
 * THE VOCABULARY. Deliberately small and conservative.
 *
 * Every entry is a pair of terms that genuinely cannot both be true of the same
 * subject. What is NOT here matters as much: bare `true`/`false` (they occur in
 * "false positive"), bare `on`/`off` (they occur inside "office"), `current`
 * (it occurs in "current state" on almost every record in this database), and
 * `can`/`cannot` (they occur in ordinary prose). A marker word that shows up in
 * unrelated sentences is not a marker, it is a false-positive generator.
 *
 * ORDER IS PART OF THE CONTRACT. When more than one axis fires for a pair the
 * FIRST one here is the reported reason, so the report is deterministic rather
 * than dependent on iteration order.
 */
export const OPPOSING_MARKER_AXES: readonly MarkerAxis[] = Object.freeze([
  {
    id: "enabled_disabled",
    a: { id: "a", forms: Object.freeze(["enabled"]) },
    b: { id: "b", forms: Object.freeze(["disabled"]) },
  },
  {
    id: "always_never",
    a: { id: "a", forms: Object.freeze(["always"]) },
    b: { id: "b", forms: Object.freeze(["never"]) },
  },
  {
    id: "allow_deny",
    a: { id: "a", forms: Object.freeze(["allow", "allows", "allowed"]) },
    b: { id: "b", forms: Object.freeze(["deny", "denies", "denied", "forbid", "forbids", "forbidden"]) },
  },
  {
    id: "required_optional",
    a: { id: "a", forms: Object.freeze(["required", "requires"]) },
    b: { id: "b", forms: Object.freeze(["optional"]) },
  },
  {
    id: "supported_unsupported",
    a: { id: "a", forms: Object.freeze(["supported", "supports"]) },
    b: { id: "b", forms: Object.freeze(["unsupported", "does not support"]) },
  },
  {
    id: "deprecated_not_deprecated",
    a: { id: "a", forms: Object.freeze(["deprecated"]) },
    b: { id: "b", forms: Object.freeze(["not deprecated", "no longer deprecated"]) },
  },
]);

/**
 * The version axis, declared apart from `OPPOSING_MARKER_AXES` because it is not
 * a polarity: there is no word to match, only a value to compare.
 *
 * It fires ONLY when each record states exactly one version and the two differ.
 * A record that lists several versions mentions versions for unrelated reasons
 * and proves nothing, so "the sets differ" would be a false positive on ordinary
 * prose; requiring one-per-record keeps the signal high-signal.
 */
export const VERSION_AXIS_ID = "version_mismatch";

const VERSION_PATTERN = /\bv?(\d+(?:\.\d+){1,3})\b/gu;

/** Distinct version strings stated by a text, in first-appearance order. */
export function versionsIn(text: string): string[] {
  if (typeof text !== "string") return [];
  const out: string[] = [];
  for (const match of text.matchAll(VERSION_PATTERN)) {
    const value = match[1]!;
    if (!out.includes(value)) out.push(value);
  }
  return out;
}

/** Every surface form in the vocabulary, exported so it can be enumerated. */
export const CONFLICT_MARKERS: readonly string[] = Object.freeze(
  OPPOSING_MARKER_AXES.flatMap((axis) => [...axis.a.forms, ...axis.b.forms]),
);

/** Every token `findConflicts` can report in `ConflictPair.reason`. */
export const CONFLICT_REASONS: readonly string[] = Object.freeze([
  ...OPPOSING_MARKER_AXES.map((axis) => axis.id),
  VERSION_AXIS_ID,
]);

/**
 * How similar two titles must be before two records are considered to be about
 * the same subject.
 *
 * 0.5 means "half of the shorter title's terms appear in the longer one".
 * `Rate limiter toggle` vs `Rate limiter configuration` scores 2/3 and is
 * related; `Rate limiter toggle` vs `Billing export schedule` scores 0 and is
 * not. Titles that fold to the same string are always related, whatever the
 * number says.
 */
export const RELATED_TITLE_MIN = 0.5;

// ---------------------------------------------------------------------------
// Inputs and results.
// ---------------------------------------------------------------------------

export interface ConflictInput {
  id: string;
  title: string;
  body: string;
  kind: string;
  project: string;
  status: string;
}

export interface ConflictPair {
  /** The two ids, ordered, reported ONCE regardless of iteration direction. */
  a: string;
  b: string;
  scope: string;
  kind: string;
  /** One of `CONFLICT_REASONS`: the axis that fired. */
  reason: string;
  /** The measured overlap that passed the gate. Reported, never omitted. */
  lexical: number;
}

/** A record that is history, not a current claim, can never be in conflict. */
function isLive(record: ConflictInput): boolean {
  return record.status !== "SUPERSEDED";
}

export function titlesRelated(titleA: string, titleB: string): boolean {
  if (foldForEquality(titleA) === foldForEquality(titleB)) return true;
  const ta = textTerms(titleA);
  const tb = textTerms(titleB);
  if (ta.size === 0 || tb.size === 0) return false;
  return lexicalOverlap(ta, tb) >= RELATED_TITLE_MIN;
}

/**
 * The polarity a record takes on one axis, as "a", "b" or null.
 *
 * null covers BOTH "no pole" and "both poles". A record that says the billing
 * flag is enabled AND the shipping flag is disabled is self-contradicting on
 * this axis, and treating that as a polarity would let it manufacture a conflict
 * with any record at all. An axis a record contradicts itself on is unusable.
 */
function poleOf(record: ConflictInput, axis: MarkerAxis): "a" | "b" | null {
  const haystack = foldForEquality(`${record.title} ${record.body}`);
  // A MULTI-WORD form is the more specific statement and decides the pole on
  // its own, without the single-word form of the same axis also being read.
  //
  // This step is not cosmetic. "not deprecated" CONTAINS "deprecated", so a
  // record saying "not deprecated" matches BOTH poles at once, and the naive
  // pole test would call it self-contradicting (null) - silently disabling the
  // whole deprecated axis for every correctly-worded record that denies
  // deprecation. The specific statement wins; the substring inside it does not
  // get a second, contradictory vote.
  for (const form of [...axis.a.forms, ...axis.b.forms]) {
    if (form.trim().split(/\s+/).length <= 1) continue;
    if (!formMatches(haystack, form)) continue;
    return axis.b.forms.includes(form) ? "b" : "a";
  }

  const onA = axis.a.forms.some((form) => formMatches(haystack, form));
  const onB = axis.b.forms.some((form) => formMatches(haystack, form));
  if (onA === onB) return null;
  return onA ? "a" : "b";
}

/** The markers a record commits to: `"<axis>=a"` / `"<axis>=b"` strings. */
export function conflictMarkerFor(record: ConflictInput): string[] {
  const out: string[] = [];
  for (const axis of OPPOSING_MARKER_AXES) {
    const pole = poleOf(record, axis);
    if (pole !== null) out.push(`${axis.id}=${pole}`);
  }
  return out;
}

/**
 * The first axis on which two records take OPPOSING positions, or null.
 *
 * Polarity axes are tried in `OPPOSING_MARKER_AXES` order so the answer is
 * deterministic; the version axis is tried last because a stated version is
 * weaker evidence about intent than an explicit polarity word.
 */
export function opposingAxis(a: { title: string; body: string }, b: { title: string; body: string }): string | null {
  for (const axis of OPPOSING_MARKER_AXES) {
    const pa = poleOf(a, axis);
    if (pa === null) continue;
    const pb = poleOf(b, axis);
    if (pb === null) continue;
    if (pa !== pb) return axis.id;
  }
  if (versionsIn(`${a.title} ${a.body}`).length === 1 && versionsIn(`${b.title} ${b.body}`).length === 1) {
    const va = versionsIn(`${a.title} ${a.body}`)[0]!;
    const vb = versionsIn(`${b.title} ${b.body}`)[0]!;
    if (va !== vb) return VERSION_AXIS_ID;
  }
  return null;
}

// ---------------------------------------------------------------------------
// The detector.
// ---------------------------------------------------------------------------

/**
 * Every opposing pair among `records`, each reported once, in a deterministic
 * order. Read-only: this function cannot write, because it has no means to.
 *
 * @param records same-scope current records. Records from another `project` are
 *   never compared with anything, and `SUPERSEDED` records never participate.
 * @param policy   the overlap gate. Optional; the default is the module's own
 *   `DEFAULT_OVERLAP_GATE`, so a caller cannot accidentally lower the bar below
 *   what this module's own tests pin.
 */
export function findConflicts(
  records: ConflictInput[],
  policy?: { lexical: number; tokenJaccard: number },
): ConflictPair[] {
  if (!Array.isArray(records)) return [];

  const gate = {
    lexical: policy?.lexical ?? DEFAULT_OVERLAP_GATE.lexical,
    tokenJaccard: policy?.tokenJaccard ?? DEFAULT_OVERLAP_GATE.tokenJaccard,
  };

  const live = records.filter(isLive);
  const out: ConflictPair[] = [];

  for (let i = 0; i < live.length; i++) {
    for (let j = i + 1; j < live.length; j++) {
      const a = live[i]!;
      const b = live[j]!;
      // Gate 1 and 2: never compare across a project or a kind boundary.
      if (a.project !== b.project) continue;
      if (a.kind !== b.kind) continue;

      const reason = opposingAxis(a, b);
      if (reason === null) continue;

      // Gate 4: related subject, measured on title+body. Both measures must
      // pass, because each catches what the other misses - Jaccard rejects a
      // short record padded out by a long unrelated one, containment rejects
      // two records of different composition that share only their rarest term.
      if (!titlesRelated(a.title, b.title)) continue;
      const termsA = claimTerms(a);
      const termsB = claimTerms(b);
      const lexical = lexicalOverlap(termsA, termsB);
      if (lexical < gate.lexical) continue;
      const jaccard = tokenJaccard(termsA, termsB);
      if (jaccard < gate.tokenJaccard) continue;

      // Ordered ids: the pair is one fact, not two, so it is reported once.
      const [first, second] = a.id <= b.id ? [a.id, b.id] : [b.id, a.id];
      out.push({ a: first, b: second, scope: a.project, kind: a.kind, reason, lexical });
    }
  }

  // Deterministic: scope, then kind, then the ordered ids, then the reason.
  out.sort((x, y) => {
    if (x.scope !== y.scope) return x.scope < y.scope ? -1 : 1;
    if (x.kind !== y.kind) return x.kind < y.kind ? -1 : 1;
    if (x.a !== y.a) return x.a < y.a ? -1 : 1;
    if (x.b !== y.b) return x.b < y.b ? -1 : 1;
    return x.reason < y.reason ? -1 : x.reason > y.reason ? 1 : 0;
  });
  return out;
}

/**
 * The overlap gate, kept here so `conflict.ts` and `dedup.ts` cannot drift
 * apart on what "high overlap" means. `dedup.ts` re-exports the same numbers
 * inside its own threshold table; this is the single definition.
 *
 * - `lexical` 0.60: containment over title+body. Above half, and a record that
 *   merely mentions the same topic in a longer body lands under it.
 * - `tokenJaccard` 0.50: the stricter symmetric measure. Together the two
 *   require the pair to be about the same thing AND comparably shaped.
 */
export const DEFAULT_OVERLAP_GATE: { lexical: number; tokenJaccard: number } = Object.freeze({
  lexical: 0.6,
  tokenJaccard: 0.5,
});

/* ========================================================================== */
/* TASK.md §6 CONTRADICTION RESOLUTION — the resolver                          */
/* ========================================================================== */
/*
 * APPENDED, NOT REWRITTEN. Everything above this line is BBDB 2.0 conflict
 * DETECTION and is untouched: same exports, same signatures, same constants,
 * same behaviour. §6 adds a second, separate question — DETECTION asks "do
 * these two records disagree?" and the resolver above answers it; RESOLUTION
 * asks "which one stands?" and the code below answers that.
 *
 * ---------------------------------------------------------------------------
 * §6'S HARDEST REQUIREMENT, AND WHY IT IS A TYPE, NOT A FIELD
 * ---------------------------------------------------------------------------
 * §6 line 248: "Если конфликт невозможно надёжно разрешить — передавать модели
 * явный CONFLICT вместо молчаливого выбора" — if a conflict cannot be reliably
 * resolved, hand the model an explicit CONFLICT instead of a silent choice.
 *
 * A boolean `resolved: true|false` cannot carry that, because the caller has to
 * remember which of the two states means "use the winner" and which means "stop
 * and tell the model". Forgetting is the failure the brief is guarding against,
 * and a boolean offers nothing to stop it. So the outcome is a DISCRIMINATED
 * UNION on `outcome`, and the two arms disagree structurally:
 *
 *   DecidedConflict    outcome "RESOLVED"  decided true   winner: string  loser: string
 *   UndecidedConflict  outcome "CONFLICT"  decided false  winner: null    loser: null
 *
 * Reading `winner` on the undecided arm yields `null`, not a record id, so the
 * question "what did we decide?" cannot be answered with a guess. The two arms
 * are separate interfaces rather than one interface with nullable fields,
 * because a single interface with `winner: string | null` would let a future
 * edit construct `{ outcome: "CONFLICT", winner: "rec_x" }` and the compiler
 * would be silent about it. tests/cluster-07-conflict.test.ts pins the
 * invariant at RUNTIME as well, because type-stripping does not type-check (see
 * that file's header) and a runtime invariant is the only one actually enforced
 * on this host.
 *
 * ---------------------------------------------------------------------------
 * NO WALL CLOCK (SPEC §5 rule 5)
 * ---------------------------------------------------------------------------
 * Every timestamp compared below is read from the INPUT. There is no
 * `new Date()` in this section, no default that reads the machine's clock, and
 * therefore no result that depends on when the code was run. Two records with
 * no `verified_at` simply do not get the recency rule — they reach the CONFLICT
 * arm, which is the §6-prescribed answer for a decision that cannot be made
 * reliably.
 *
 * ---------------------------------------------------------------------------
 * WHY `RELATIONS` IS A LITERAL HERE AND NOT AN IMPORT
 * ---------------------------------------------------------------------------
 * `cluster-meta.ts` already publishes the identical six values as
 * `LINK_RELATIONS`, and SPEC §4 row 6 assigns the name `RELATIONS` to THIS
 * module. So the vocabulary is declared once, here, in the module the spec names
 * for it, and `cluster-meta.ts` keeps its own name.
 *
 * Importing `LINK_RELATIONS` from `cluster-meta.ts` would have been the shorter
 * answer, and it was rejected for a measured reason: `cluster-meta.ts` imports
 * `./store.ts`, so a static import would make this purely lexical module load
 * the storage layer transitively, on every import, for every caller — including
 * callers that only want `findConflicts`. This file is imported by `dedup.ts`
 * and sits on the read path of the retrieval pipeline; it has no storage handle
 * today and the test "the module contains no write path at all" exists precisely
 * to keep it that way.
 *
 * The cost of a local literal is that the two lists could drift. That cost is
 * paid by a TEST instead: tests/cluster-07-conflict.test.ts asserts this array
 * and `LINK_RELATIONS` are deeply equal, and that their union equals the six
 * values the schema-v3 link table's DDL comment enumerates. A divergence fails
 * the suite on the next run instead of shipping. That is the honest trade: a
 * duplicated literal plus an enforced equality, rather than a dependency the
 * dependency direction does not want.
 */

/**
 * TASK.md §6 lines 221–230, verbatim and in order: the six relations a
 * contradiction may carry.
 *
 * This is the CLOSED vocabulary for a conflict edge. `resolveConflict` below
 * emits only two of the six (`SUPERSEDES` when it decides, `CONTRADICTS` when
 * it cannot); the other four describe relationships that are true without a
 * winner being chosen, which is why they are part of the vocabulary and not
 * outcomes of a resolver.
 */
export const RELATIONS = Object.freeze([
  "CONTRADICTS",
  "SUPERSEDES",
  "SUPPORTS",
  "DERIVED_FROM",
  "DUPLICATES",
  "REFINES",
] as const);

export type Relation = (typeof RELATIONS)[number];

/** Total membership test. Never throws, for any input. */
export function isRelation(value: unknown): value is Relation {
  return typeof value === "string" && (RELATIONS as readonly string[]).includes(value);
}

/* -------------------------------------------------------------------------
 * §6's priority ladder, mapped onto the source vocabulary that actually exists
 * ------------------------------------------------------------------------- */

/**
 * The six `source_type` values of `record_provenance` — the same six
 * `SOURCE_TYPES` that `cluster-meta.ts` declares next to the DDL. Mirrored here
 * as a LITERAL rather than imported, for the reason given above
 * (`cluster-meta.ts` pulls in the storage layer); the equality with the real
 * table is asserted by test on every run.
 *
 * It is deliberately NOT exported. A second exported vocabulary would be a
 * second thing a caller could import by mistake and get a divergent answer
 * from. It is reachable through {@link SOURCE_PRIORITY}, which is the only way
 * a caller needs it.
 */
const SOURCE_VOCABULARY = Object.freeze(["user", "file", "tool", "test", "model", "system"] as const);

type SourceName = (typeof SOURCE_VOCABULARY)[number];

/**
 * One rung of §6's ladder. `rank` 1 is the strongest and `rank` 5 the weakest;
 * lower is stronger, so a comparison is a subtraction.
 */
export interface PriorityRung {
  /** 1 (strongest) … 5 (weakest). Strictly decreasing in array order. */
  readonly rank: number;
  /** Stable machine token. Never prose, so a caller can switch on it. */
  readonly id: string;
  /**
   * The `source_type` values that reach this rung directly. Empty for the
   * "older verified fact" rung, which is a STATE (the record was verified) and
   * not a source: it is reached by a record whose declared source is not in a
   * higher rung.
   */
  readonly sources: readonly SourceName[];
  /** Whether this rung requires the record to have been verified. */
  readonly requiresVerified: boolean;
  /** §6's own words for the rung, kept verbatim so the mapping stays auditable. */
  readonly statement: string;
}

/**
 * §6 lines 236–246, the ladder, TOP TO BOTTOM, mapped onto the real source
 * vocabulary. The array order IS the priority order and `rank` restates it, so
 * the two cannot disagree without a test noticing.
 *
 * THE MAPPING, rung by rung, and why each source lands where it does:
 *
 *  1  user_statement        ← `user`
 *     "explicit user statement". Highest, and unconditionally so: §6 makes the
 *     statement itself the authority, and a rung-1 claim never needs to be
 *     verified to win. `evidence_strength` cannot demote it.
 *
 *  2  verified_tool_test    ← `tool`, `test`, and ONLY when verified
 *     "verified tool/test". The word "verified" is part of the rung, not
 *     decoration, so an instrument claim nobody verified has no authority to
 *     claim and falls to rank 5. That is a deliberate reading: §6 grants the
 *     rung to a measurement, and an unverified measurement is a report about a
 *     measurement.
 *
 *  3  project_config        ← `file`, `system`
 *     "project/config source". A project file and machine configuration are the
 *     two things §6 means by a source the project itself supplies. §6 does not
 *     condition this rung on verification, so it is reachable unverified.
 *
 *  4  older_verified_fact   ← no source of its own
 *     "older verified fact". This rung has NO source type, which is the honest
 *     encoding: it is a property of the record (it was verified at some point)
 *     rather than of where it came from. It is reachable exactly when a record
 *     is verified and its source is not in rungs 1–3 — including when it
 *     declares no source at all. An empty `sources` list therefore means
 *     "reached by verification state", not "unreachable".
 *
 *  5  model_inference       ← `model`, plus anything unverified
 *     "model inference". TASK §5 line 201 and §25 both forbid treating
 *     model-generated information as maximally reliable, so `model` is pinned to
 *     the bottom rung with no path out of it: no verification and no evidence
 *     strength promotes a model claim out of rank 5, and the recency rule below
 *     is deliberately NOT available inside rank 5.
 *
 * A source outside the six (a hand-edited row, a future value) is never trusted
 * into a higher rung: an unrecognised source falls through to rank 4 when the
 * record is verified and rank 5 when it is not.
 */
export const SOURCE_PRIORITY: readonly PriorityRung[] = Object.freeze([
  Object.freeze<PriorityRung>({
    rank: 1,
    id: "user_statement",
    sources: Object.freeze(["user"] as const),
    requiresVerified: false,
    statement: "explicit user statement",
  }),
  Object.freeze<PriorityRung>({
    rank: 2,
    id: "verified_tool_test",
    sources: Object.freeze(["tool", "test"] as const),
    requiresVerified: true,
    statement: "verified tool/test",
  }),
  Object.freeze<PriorityRung>({
    rank: 3,
    id: "project_config",
    sources: Object.freeze(["file", "system"] as const),
    requiresVerified: false,
    statement: "project/config source",
  }),
  Object.freeze<PriorityRung>({
    rank: 4,
    id: "older_verified_fact",
    sources: Object.freeze([] as const),
    requiresVerified: true,
    statement: "older verified fact",
  }),
  Object.freeze<PriorityRung>({
    rank: 5,
    id: "model_inference",
    sources: Object.freeze(["model"] as const),
    requiresVerified: false,
    statement: "model inference",
  }),
]);

/** The five rung tokens, strongest first. For `switch` and for tests. */
export const PRIORITY_LADDER_IDS: readonly string[] = Object.freeze(SOURCE_PRIORITY.map((rung) => rung.id));

/**
 * The ranks in which "the later verified statement supersedes the earlier one" is
 * an acceptable answer.
 *
 * Ranks 1–4 are all §6's authoritative rungs: an explicit statement, a verified
 * instrument reading, a project/config source, a previously verified fact. When
 * two claims of the SAME such rank contradict each other and both carry a
 * readable verification time, the later one is the one the project has most
 * recently confirmed — which is what SUPERSEDES means, and what §6's phrase
 * "older verified fact" presupposes.
 *
 * RANK 5 IS EXCLUDED, and that exclusion is the whole reason the list is
 * exported rather than inlined. §5 and §25 forbid treating model output as
 * reliable; letting the most recent model claim silently win a contradiction
 * between two model claims is that failure with a timestamp on it. Two
 * disagreeing model claims reach the CONFLICT arm and go to the model as an
 * explicit conflict, which is §6 line 248's instruction rather than a workaround.
 */
export const RECENCY_ELIGIBLE_RANKS: readonly number[] = Object.freeze([1, 2, 3, 4]);

/**
 * The ranks in which the caller's stored `evidence_strength` may break a tie.
 *
 * FIX FOR FINDING §6-2-A (security-relevant). SAME EXCLUSION AS ABOVE, APPLIED TO
 * THE SECOND SEPARATOR. Before this constant existed, step 3 compared stored
 * strengths with NO rank guard, so a pair that step 2 left tied on rung 5 was
 * separated by a self-asserted number — and `addProvenance` will store ANY
 * strength in [0,1] for `source_type:"model"`, its 0.30 default applying only
 * when the field is OMITTED. See the long note at {@link EVIDENCE_STRENGTH_NOTE}.
 */
export const EVIDENCE_STRENGTH_ELIGIBLE_RANKS: readonly number[] = Object.freeze([1, 2, 3, 4]);

/** The long form of {@link EVIDENCE_STRENGTH_ELIGIBLE_RANKS}'s reasoning. */
export const EVIDENCE_STRENGTH_NOTE = Object.freeze(
  [
    "Rung 5 is excluded from the evidence-strength separator for the same reason it is",
    "excluded from recency: a strength stored ON a model claim is a number the claim",
    "itself supplied about itself, so letting it decide would make model output",
    "maximally reliable (TASK.md 5 line 201, 25). Measured before the fix: a `model`",
    "record of stored strength 1.0 was reported as the WINNER over an unverified tool",
    "claim of stored strength 0.0, with winner_rank 5 -- the weakest rung. The ladder",
    "runs first, so the model claim always lost to every rung above 5; it won only",
    "against other rung-5 rivals. Within rungs 1-4 evidence_strength is UNCHANGED and",
    "remains the within-rung separator for the `tool`/`test` and `file`/`system` pairs",
    "the schema-v3 strength table orders differently. A refused rank-5 pair now falls",
    "through to the CONFLICT arm with its own reason token instead of picking a winner.",
  ].join(" "),
);

/** What {@link priorityFor} reads. Every field is optional and total. */
export interface PriorityInput {
  /** `record_provenance.source_type`, or null/undefined when none was declared. */
  source_type?: string | null | undefined;
  /** Whether the record has been verified at some point. */
  verified?: boolean | null | undefined;
}

/**
 * How a claim reached the rung it reached, and whether its declared source was
 * one this ladder actually knows.
 *
 * `status` is the diagnostic half of FINDING §6-2-B. `priorityFor` answered
 * "which rung" and said nothing about "I did not recognise that source", so an
 * invented `source_type` — a hand-edited row, a typo, a value from a future
 * schema — was silently numbered exactly like a source the ladder does know.
 * The SAFETY half was already correct (an unrecognised source is never promoted
 * into an authoritative rung: it lands on 4 when verified and 5 when not, see
 * {@link priorityFor}), so this is not a promotion bug. What was missing is the
 * statement, and §23 asks for exactly that: the degradation has to be
 * OBSERVABLE rather than folded into a number that looks like an answer.
 *
 * A SEPARATE entry point rather than a throw, and that is deliberate. `priorityFor`
 * is total by contract — cluster-07's "NEGATIVE CONTROL: priorityFor is total
 * and never throws" feeds it `null`, `0`, `""`, `[]`, `{source_type: 7}` — and a
 * validator that can throw is a validator that can take down a caller's normal
 * path. A new diagnostic must never become a single point of failure, so nothing
 * here throws, nothing here is called by {@link priorityFor}, and a caller that
 * does not care about the diagnostic keeps the old total function untouched.
 */
export type SourceRecognition = "recognised" | "absent" | "unrecognised";

/** Why a claim landed on the rung it landed on. Closed. */
export type PriorityBasis =
  /** A rung whose `sources` list names the declared token, and any gate passed. */
  "declared_source"
  /** Verified, but no rung claimed the declared token: rung 4 by verification alone. */
  "verified_without_recognised_source"
  /** Neither recognised nor verified: rung 5, the floor. */
  "floor_unverified";

/** What {@link describePriority} reports. Every field is set; nothing is null. */
export interface PriorityDiagnostic {
  /** The token the caller supplied, or null when none was declared. */
  source_type: string | null;
  /** Whether the declared token was recognised, absent, or invented. */
  status: SourceRecognition;
  /** The rank {@link priorityFor} returns for this very input. Always 1..5. */
  rank: number;
  /** The rung's token, e.g. `model_inference`. Always present. */
  rung: string;
  /** How the rung was reached. */
  basis: PriorityBasis;
  /**
   * Empty when `basis` is `declared_source` — the rung that was reached actually
   * claims the declared token. Otherwise a human-readable sentence saying what was
   * not understood or which gate failed, so a caller can log it verbatim.
   */
  note: string;
}

/** The classification behind both {@link priorityRungFor} and {@link describePriority}. */
interface Classification {
  rung: PriorityRung;
  status: SourceRecognition;
  basis: PriorityBasis;
  note: string;
}

/**
 * ONE classification, two readers. `priorityRungFor` and `describePriority` must
 * never disagree about a rung, and the only way to guarantee that is for them to
 * read the same function rather than to restate the ladder's rules twice.
 */
function classifyPriority(input: PriorityInput | null | undefined): Classification {
  const wanted = typeof input?.source_type === "string" ? input.source_type : null;
  const verified = input?.verified === true;
  const ladder = SOURCE_PRIORITY;
  const inRung = (rung: PriorityRung): boolean => (rung.sources as readonly string[]).includes(wanted ?? "");
  const recognised = wanted !== null && ladder.some((rung) => (rung.sources as readonly string[]).includes(wanted));

  // Rungs 1..3 are claimed by an explicit source; rung 4 is claimed by the
  // verification state alone; rung 5 is the floor.
  for (const rung of ladder) {
    if (rung.rank === 4) continue;
    if (!inRung(rung)) continue;
    if (rung.requiresVerified && !verified) continue;
    return { rung, status: "recognised", basis: "declared_source", note: "" };
  }

  // RECOGNITION IS ABOUT THE VOCABULARY, NOT ABOUT THE RUNG REACHED. A `tool`
  // claim that is not verified is a source this ladder KNOWS — it simply failed
  // rung 2's `requiresVerified` gate and fell to the floor. Reporting that as
  // "unrecognised" would be a lie about the vocabulary and would send a
  // caller hunting for a schema bug that does not exist, so the two questions
  // are answered separately here and in `basis`.
  const status: SourceRecognition = wanted === null ? "absent" : recognised ? "recognised" : "unrecognised";
  const named = wanted === null ? "no source_type was declared" : `source_type=${JSON.stringify(wanted)}`;
  if (verified) {
    return {
      rung: ladder[3]!,
      status,
      basis: "verified_without_recognised_source",
      note: `${named}; rung 4 was reached by the verified flag alone, NOT by the source`,
    };
  }
  const why =
    recognised && wanted !== null
      ? `${named} IS a source this ladder knows, but the rung that claims it requires verified:true and this record is not verified`
      : wanted === null
        ? "no source_type was declared and the record is not verified"
        : `${named} is not a source_type this ladder recognises, and the record is not verified`;
  return { rung: ladder[4]!, status, basis: "floor_unverified", note: `${why}; rung 5 is the floor` };
}

/** A rung by its token. Null for a token this ladder does not contain. */
export function priorityRungFor(input: PriorityInput | null | undefined): PriorityRung | null {
  return classifyPriority(input).rung;
}

/**
 * The reporting half of the ladder, added for FINDING §6-2-B.
 *
 * Returns the SAME rank {@link priorityFor} returns, for every input, plus the
 * recognition verdict that the bare integer could not carry. Total and
 * clock-free, like every other function in this section: no input reaches a
 * `throw`, including the hostile shapes cluster-07 already pins.
 *
 * The refusal is REPORTED, not enforced here: an unrecognised source is not
 * trusted into a higher rung anywhere in this module, so nothing about the
 * existing ranking changes. What changes is that a caller can now find out.
 */
export function describePriority(input: PriorityInput | null | undefined): PriorityDiagnostic {
  const { rung, status, basis, note } = classifyPriority(input);
  return {
    source_type: typeof input?.source_type === "string" ? input.source_type : null,
    status,
    rank: rung.rank,
    rung: rung.id,
    basis,
    note,
  };
}

/**
 * §6's priority for one claim: `1` is strongest, `5` is weakest.
 *
 * TOTAL and clock-free: it reads only the object it is given, never throws for
 * any input including `undefined`, `null`, a number, or an object with a
 * non-string `source_type`. A validator that can throw is a validator that can
 * take down a caller's normal path, which is the rule the rest of this file
 * already follows.
 */
export function priorityFor(input: PriorityInput | null | undefined): number {
  return priorityRungFor(input)!.rank;
}

/* -------------------------------------------------------------------------
 * §6's conflict definition, and the resolver
 * ------------------------------------------------------------------------- */

/**
 * §6 lines 211–219 define a conflict by FIVE facets at once:
 *
 *     same subject / same predicate / same scope / overlapping validity /
 *     different value
 *
 * A resolver that never looks at these facets would happily rank two records
 * that disagree about entirely different questions, so a caller MAY state them
 * and be held to them. Omitting `subject` entirely is also allowed and means
 * "the caller asserts all five hold" — which is what `findConflicts` already
 * establishes for a pair it reported.
 */
export interface ConflictSubject {
  subject?: string | null | undefined;
  predicate?: string | null | undefined;
  scope?: string | null | undefined;
  /** `false` proves the validity windows do not overlap, so this is not a conflict. */
  validity_overlap?: boolean | null | undefined;
}

/** One side of a contradiction, as far as resolution is concerned. */
export interface ConflictSide {
  id: string;
  source_type?: string | null | undefined;
  verified?: boolean | null | undefined;
  /**
   * The caller's evidence strength, normally read from
   * `record_provenance.evidence_strength`. Optional, and NOT defaulted here: a
   * strength this module invented would be a fabricated provenance claim, and
   * §5's rule about model output not being automatically trusted is enforced by
   * the value the caller actually stored, not by a guess made at resolve time.
   */
  evidence_strength?: number | null | undefined;
  /** ISO stamp of the verification, stored verbatim by the schema-v3 writer. */
  verified_at?: string | null | undefined;
}

export interface ConflictResolutionInput {
  a: ConflictSide;
  b: ConflictSide;
  /** Optional. When given, §6's five facets are checked before anything is ranked. */
  subject?: ConflictSubject | null | undefined;
}

/** The two outcomes, and nothing else. A caller cannot invent a third. */
export const CONFLICT_OUTCOMES = Object.freeze(["RESOLVED", "CONFLICT"] as const);
export type ConflictOutcome = (typeof CONFLICT_OUTCOMES)[number];

/** Every token `ResolvedConflict.reason` can carry. Closed. */
export const RESOLUTION_REASONS = Object.freeze([
  /** §6's ladder separated the two rungs. */
  "priority_ladder",
  /** Same rung; the stored evidence strength separated them. */
  "evidence_strength",
  /** Same rung and same strength; the later verification supersedes the earlier. */
  "recency_within_verified_rank",
  /** §6's five facets were supplied and could not be proven. */
  "conflict_definition_unproven",
  /** A side carried no usable identity or no usable provenance at all. */
  "insufficient_evidence",
  /** A record was compared with itself. */
  "same_record_on_both_sides",
  /** Same rung, same strength, and no verification time to separate them. */
  "equal_priority_equal_evidence",
  /** Same rung 5: recency is not an acceptable answer between model claims. */
  "model_inference_recency_refused",
  /** Same rung 5: a self-asserted evidence_strength is not an acceptable answer either. */
  "model_inference_evidence_refused",
] as const);

/** Which rule actually decided it, or null when nothing did. */
export const RESOLUTION_TIEBREAKS = Object.freeze(["priority_ladder", "evidence_strength", "recency"] as const);
export type ResolutionTiebreak = (typeof RESOLUTION_TIEBREAKS)[number];

/** §6 decided: one side supersedes the other. `winner` is always a real id. */
export interface DecidedConflict {
  outcome: "RESOLVED";
  decided: true;
  /** The id that stands. Never null on this arm — that is the point of the union. */
  winner: string;
  /** The id that is contradicted. Never null on this arm. */
  loser: string;
  /** Always `SUPERSEDES`: a decision is a supersession. */
  relation: "SUPERSEDES";
  reason: (typeof RESOLUTION_REASONS)[number];
  winner_rank: number;
  loser_rank: number;
  tiebreak: ResolutionTiebreak;
}

/** §6 could not decide: surface a CONFLICT. No winner exists on this arm. */
export interface UndecidedConflict {
  outcome: "CONFLICT";
  decided: false;
  /** Always null here. Reading it cannot return a record id. */
  winner: null;
  /** Always null here: with no winner there is no loser either. */
  loser: null;
  /** Always `CONTRADICTS`: the edge records the disagreement, not a decision. */
  relation: "CONTRADICTS";
  reason: (typeof RESOLUTION_REASONS)[number];
  winner_rank: number | null;
  loser_rank: number | null;
  tiebreak: null;
}

/**
 * The result of {@link resolveConflict}: EITHER a decision with a winner, OR an
 * explicit CONFLICT with none. There is no third shape and no representation in
 * which "we could not decide" looks like "we decided".
 */
export type ResolvedConflict = DecidedConflict | UndecidedConflict;

function undecided(reason: (typeof RESOLUTION_REASONS)[number], a?: number | null, b?: number | null): UndecidedConflict {
  return {
    outcome: "CONFLICT",
    decided: false,
    winner: null,
    loser: null,
    relation: "CONTRADICTS",
    reason,
    winner_rank: a === undefined ? null : a,
    loser_rank: b === undefined ? null : b,
    tiebreak: null,
  };
}

function decided(
  winner: ConflictSide,
  loser: ConflictSide,
  reason: (typeof RESOLUTION_REASONS)[number],
  winnerRank: number,
  loserRank: number,
  tiebreak: ResolutionTiebreak,
): DecidedConflict {
  return {
    outcome: "RESOLVED",
    decided: true,
    winner: winner.id,
    loser: loser.id,
    relation: "SUPERSEDES",
    reason,
    winner_rank: winnerRank,
    loser_rank: loserRank,
    tiebreak,
  };
}

/** A side is usable only if it names itself with a non-empty string id. */
function usableSide(side: unknown): side is ConflictSide {
  if (side === null || typeof side !== "object") return false;
  const id = (side as { id?: unknown }).id;
  return typeof id === "string" && id.trim() !== "";
}

/** A finite number, or null. Never throws, whatever it is handed. */
function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Milliseconds for a readable timestamp, or null. Never throws. */
function instantOf(value: unknown): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value !== "string" || value.trim() === "") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** A non-empty trimmed string, or null. */
function textOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/**
 * §6's five facets, checked when the caller supplies them. Total: returns true
 * or false, never throws.
 */
function subjectProven(subject: ConflictSubject | null | undefined): boolean {
  if (subject === null || subject === undefined) return true;
  if (typeof subject !== "object") return false;
  if (textOrNull(subject.subject) === null) return false;
  if (textOrNull(subject.predicate) === null) return false;
  if (textOrNull(subject.scope) === null) return false;
  // Only an explicit `false` refutes; an absent flag is the caller asserting it.
  if (subject.validity_overlap === false) return false;
  return true;
}

/**
 * Decide which of two contradicting records stands — or say plainly that it
 * cannot be decided.
 *
 * DETERMINISTIC BY CONSTRUCTION, in three separate senses, each tested:
 *   - no clock, no randomness, no I/O: same input, same output, forever;
 *   - ORDER-INDEPENDENT: the winner is chosen by comparing the two sides, never
 *     by which one arrived first, so `{a,b}` and `{b,a}` name the same winner;
 *   - no hidden state: nothing at module scope is written, and the input is
 *     never mutated (a deep-frozen input is asserted byte-identical afterwards).
 *
 * THE LADDER, applied in this fixed order. Each step can only be reached when
 * every step above it was a tie:
 *
 *   1  §6's five facets, if supplied. Unproven facets are NOT ranked at all —
 *      ranking a pair that is not provably the same question would resolve the
 *      wrong conflict.
 *   2  `priorityFor`, the §6 ladder. Lower rank wins.
 *   3  the stored `evidence_strength`, when BOTH sides carry one and they
 *      differ. This is the within-rung separator: §6's rungs group `tool` with
 *      `test` and `file` with `system`, and the schema-v3 strength table orders
 *      the two members of each pair differently, so this step is where that
 *      ordering is honoured. It is read from the input because this module
 *      must not reach into the storage layer to ask for it.
 *   4  `verified_at`, ONLY inside {@link RECENCY_ELIGIBLE_RANKS} and only when
 *      BOTH sides carry a readable one. Later wins: that is what SUPERSEDES
 *      means between two claims of equal standing.
 *   5  otherwise: the CONFLICT arm. Nothing is guessed.
 *
 * Rank 5 is excluded from step 4 on purpose (see
 * {@link RECENCY_ELIGIBLE_RANKS}), so two disagreeing model claims always reach
 * the CONFLICT arm regardless of their timestamps.
 *
 * NOTHING IS EVER REMOVED (§6 line 209). There is no store handle, no write of
 * any kind and no removal anywhere in this section — the resolver describes a
 * decision, and persisting the edge or the lifecycle change belongs to the
 * schema-v3 side-table owner, not here. The losing record remains exactly where
 * it was and remains readable; §6 forbids discarding it and this function has
 * no capability to do so.
 */
export function resolveConflict(input: ConflictResolutionInput | null | undefined): ResolvedConflict {
  // Total: any malformed input produces the CONFLICT arm rather than an
  // exception, because the caller of a resolver is usually a pipeline that must
  // keep going.
  if (input === null || typeof input !== "object") return undecided("insufficient_evidence");
  const a = input.a;
  const b = input.b;
  if (!usableSide(a) || !usableSide(b)) return undecided("insufficient_evidence");
  if (a.id === b.id) return undecided("same_record_on_both_sides");

  if (!subjectProven(input.subject)) return undecided("conflict_definition_unproven");

  const rankA = priorityFor(a);
  const rankB = priorityFor(b);

  // Step 2 — the ladder. Written as two comparisons against the pair rather than
  // as "rankA < rankB ? a : b", so the two sides are treated symmetrically and
  // the winner cannot depend on argument position.
  if (rankA !== rankB) {
    return rankA < rankB
      ? decided(a, b, "priority_ladder", rankA, rankB, "priority_ladder")
      : decided(b, a, "priority_ladder", rankB, rankA, "priority_ladder");
  }

  // Step 3 — the caller's stored evidence strength, symmetrically again, and now
  // RANK-GUARDED (fix for FINDING 6-2-A). Two guards, both stated rather than implied:
  //   `rankA === rankB` — a CROSS-rung comparison is step 2's job and step 2 already
  //     returned, so this arm separates WITHIN one rung only. Restated inside the step
  //     so that reordering the ladder cannot silently reintroduce a cross-rung
  //     promotion through this path.
  //   `EVIDENCE_STRENGTH_ELIGIBLE_RANKS` — rung 5 is NOT eligible. A strength stored
  //     on a model claim is a number that claim supplied about itself, and letting it
  //     separate two rung-5 claims is exactly what let a model record be reported as
  //     the standing fact. The refusal falls through to step 4 and then to the CONFLICT
  //     arm, which is 6's own instruction rather than a silent pick.
  const strengthA = finiteOrNull(a.evidence_strength);
  const strengthB = finiteOrNull(b.evidence_strength);
  const strengthWouldSeparate = strengthA !== null && strengthB !== null && strengthA !== strengthB;
  if (rankA === rankB && EVIDENCE_STRENGTH_ELIGIBLE_RANKS.includes(rankA) && strengthWouldSeparate) {
    return strengthA > strengthB
      ? decided(a, b, "evidence_strength", rankA, rankB, "evidence_strength")
      : decided(b, a, "evidence_strength", rankB, rankA, "evidence_strength");
  }

  // Step 4 — recency, only where recency is an acceptable answer.
  if (RECENCY_ELIGIBLE_RANKS.includes(rankA)) {
    const atA = instantOf(a.verified_at);
    const atB = instantOf(b.verified_at);
    if (atA !== null && atB !== null && atA !== atB) {
      return atA > atB
        ? decided(a, b, "recency_within_verified_rank", rankA, rankB, "recency")
        : decided(b, a, "recency_within_verified_rank", rankB, rankA, "recency");
    }
  }

  // Step 5 — the honest answer. The rank-5 refusal has its OWN token so a caller
  // can tell WHICH separator was refused: a rung-5 pair that differed in stored
  // strength says `model_inference_evidence_refused`, and a rung-5 pair that did
  // not keeps the pre-existing `model_inference_recency_refused` unchanged, so
  // every reason token this function could already return still means the same thing.
  const refused = rankA === 5 ? (strengthWouldSeparate ? "model_inference_evidence_refused" : "model_inference_recency_refused") : "equal_priority_equal_evidence";
  return undecided(refused, rankA, rankB);
}