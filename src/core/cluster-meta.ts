/**
 * The ONE owner of schema-v3 side-table access for record meta, provenance and
 * links (TASK.md §4 Memory freshness, §5 Provenance / Evidence;
 * SPEC-3.0-CLUSTER.md §2 DDL, §3 vocabulary reconciliation).
 *
 * WHY THIS FILE EXISTS AND WHY IT IS THE ONLY ONE
 * ------------------------------------------------
 * SPEC §2 puts every piece of v3 state into side tables keyed by `record_id`,
 * because `records` is FTS5-content-backed and an added column would force the
 * table rebuild §25 forbids. Nine tables appeared in migration v3; three of them
 * belong to §4/§5 and this file is the single module allowed to read or write
 * them. One owner is the point: if two modules each wrote `record_meta`, a
 * lifecycle status written by one and a `last_verified_at` written by the other
 * would be two statements about the same row with no place that knows both
 * exist. Nothing here selects `records` columns other than the `id` needed for
 * the foreign-key pre-check, and nothing here writes `records` at all.
 *
 * THE VOCABULARIES ARE DEFINED HERE, NOT IMPORTED FROM ANYWHERE
 * -----------------------------------------------------------
 * SPEC §3: `records.status` (`PROVEN/UNPROVEN/BLOCKED/SUPERSEDED`, evidence.ts)
 * and `record_meta.lifecycle_status` (`ACTIVE/…`, below) collide by NAME and
 * differ in MEANING. `SOURCE_TYPES` below is likewise NOT `records.source`
 * (`agent/snapshot/migration`, records.ts `RECORD_SOURCES`) — that one is a
 * different column, a different table and a different question.
 *
 * `freshness.ts` and `evidence.ts` RE-EXPORT the tables declared here (that is
 * what SPEC §4 row 4/row 5 name), so there is exactly one definition of each
 * vocabulary and two import paths onto it. The cost of that decision is
 * measured and stated in those files' headers: the lifecycle table is now a
 * runtime import of a DB-adjacent module from inside the pure freshness module.
 * The alternative (declaring the lifecycle table in freshness.ts and importing
 * it downward) was rejected because the brief for this file names it the SINGLE
 * owner of side-table state, and a vocabulary that belongs to a table should be
 * declared next to the table's DDL.
 *
 * NO CLOCK, NO GLOBALS, NO HANDLE (SPEC §5 rule 3)
 * -----------------------------------------------
 * Every function takes an explicit `db: DatabaseSync`. There is no module-level
 * mutable state, no `openStore()` call, no `process.env` read. The one clock
 * read in the file is `addLink`'s `created_at` default, and it is INJECTABLE
 * through an optional argument so a link row's timestamp is a parameter of the
 * test rather than of the machine.
 *
 * FAILURES ARE TYPED, OR THEY ARE NOT HAPPENING (SPEC §5 rule 4, TASK §23)
 * ---------------------------------------------------------------------
 * Every rejection is a `BlackBirdError` with a stable `code` — the convention
 * `records.ts` / `store.ts` already use. A raw `node:sqlite` error escaping this
 * module would reach an MCP caller as an opaque "database is not open" with no
 * code to branch on, so `wrapDbError` converts anything that is not already a
 * BlackBirdError. Every guard below is TOTAL: it accepts `unknown` and returns a
 * boolean instead of throwing, so a validator can never be the thing that breaks
 * a caller's normal path.
 *
 * IMPORT DIRECTION (SPEC §5 rule 1)
 * ---------------------------------
 * This file imports `node:sqlite` as a TYPE only (erased by native type
 * stripping) and `./store.ts` for `fail` / `withTransaction`. It imports
 * NOTHING from `src/cluster/**`, so core does not know the cluster layer exists.
 */

import type { DatabaseSync } from "node:sqlite";

import { BlackBirdError, fail, withTransaction } from "./store.ts";
import { recordDependencyMutationIfAvailable } from "./revision-dependencies.ts";
import { sha256Hex } from "./text.ts";

/* ========================================================================== */
/* §4 lifecycle vocabulary — `record_meta.lifecycle_status` ONLY              */
/* ========================================================================== */

/**
 * TASK.md §4 lines 167–173, verbatim and in the order the brief lists them.
 *
 * NOT `RECORD_STATUSES`. `SUPERSEDED` appears in both sets and means the same
 * thing in both — SPEC §3 calls that "a coincidence of the word, not a merge" —
 * and it is the ONLY member the two sets share. Nothing here is ever written to
 * `records.status`, and `RECORD_STATUSES` is not widened (see
 * `tests/cluster-06-provenance.test.ts`).
 */
export const LIFECYCLE_STATUSES = Object.freeze(["ACTIVE", "SUPERSEDED", "EXPIRED", "ARCHIVED", "CONTESTED"] as const);
export type LifecycleStatus = (typeof LIFECYCLE_STATUSES)[number];

/**
 * Total membership test. Never throws, for ANY input including `undefined`,
 * `null`, numbers, objects and symbols — a validator that can throw is a
 * validator that can take down a caller's normal path (§23).
 */
export function isLifecycleStatus(value: unknown): value is LifecycleStatus {
  return typeof value === "string" && (LIFECYCLE_STATUSES as readonly string[]).includes(value);
}

/* ========================================================================== */
/* §5 provenance vocabulary — `record_provenance.source_type` ONLY            */
/* ========================================================================== */

/**
 * TASK.md §5 lines 193–198, verbatim: `user|file|tool|test|model|system`.
 *
 * NOT `records.source` (`agent|snapshot|migration`). That column answers "which
 * code path wrote this row"; this one answers "where did the KNOWLEDGE in this
 * row come from". They are different columns on different tables with different
 * questions, and `tests/cluster-06-provenance.test.ts` asserts each vocabulary
 * rejects every member of the other.
 */
export const SOURCE_TYPES = Object.freeze(["user", "file", "tool", "test", "model", "system"] as const);
export type SourceType = (typeof SOURCE_TYPES)[number];

/** Total membership test. Never throws, for any input. */
export function isSourceType(value: unknown): value is SourceType {
  return typeof value === "string" && (SOURCE_TYPES as readonly string[]).includes(value);
}

/* ========================================================================== */
/* §5 evidence strength                                                        */
/* ========================================================================== */

/**
 * How well a claim is KNOWN, in [0,1]. A number, deliberately not a branded
 * type: `cluster/scoring.ts` already declares `evidenceStrength?: number` on its
 * candidate input and §5 rule 6 says weights are configuration. A distinct type
 * here would force a cast at that boundary for no safety the validator below
 * does not already provide.
 *
 * This is NOT retrieval confidence (`ranking.ts`, derived at query time and never
 * stored) and NOT `record_meta.declared_confidence` (author-asserted, stored,
 * and a DIFFERENT number). SPEC §3 requires the three stay separate.
 */
export type EvidenceStrength = number;

/**
 * Total range test: a finite number in [0,1]. Never throws.
 *
 * READ-SIDE, and deliberately NOT the write rule. `readProvenance` uses this to
 * judge a row somebody else produced — a raw `INSERT`, a hand edit, a future
 * migration — and a row that holds `1.0` is still a readable row: refusing to
 * describe it would turn a fact about the file into an error about the caller.
 * `tests/cluster-06-provenance.test.ts` pins `isEvidenceStrength(1) === true`,
 * and that pin is why the WRITE rule below is a separate predicate.
 */
export function isEvidenceStrength(value: unknown): value is EvidenceStrength {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

/**
 * THE STRICT UPPER BOUND, as a value.
 *
 * §5's prohibition is not "model claims are weak", it is "model-generated
 * information must not AUTOMATICALLY be treated as MAXIMALLY reliable". The word
 * carrying the requirement is *maximally*, and the only number in [0,1] that
 * means maximally is exactly `1`. Measured on this table: the largest entry is
 * `EVIDENCE_STRENGTH.test` = 0.95, and no entry is `1.0` — so `1.0` is not a
 * strength this system ever assigns to anything. A caller who stores it is
 * writing the one value whose only reading is the one the table refuses to give.
 *
 * This is why the bound is strict (`< 1`) rather than absent: `[0,1]` and
 * `[0,1)` differ by exactly one value, and that value is the whole defect.
 */
export const EVIDENCE_STRENGTH_MAX_EXCLUSIVE = 1;

/**
 * WRITE-SIDE gate: what {@link addProvenance} will accept FROM A CALLER.
 *
 * {@link isEvidenceStrength} plus one strict boundary. Every value in `[0,1)`
 * is accepted, which is every value the shipped table, every existing caller and
 * every existing test uses — the whole accepted set is preserved and only the
 * closed top is removed. Total: never throws, for any input.
 */
export function isWritableEvidenceStrength(value: unknown): value is EvidenceStrength {
  return isEvidenceStrength(value) && value < EVIDENCE_STRENGTH_MAX_EXCLUSIVE;
}

/**
 * THE strength table, and the argument for its order.
 *
 * TASK.md §5 line 201 is a prohibition, not a preference:
 * "Model-generated information без подтверждения не должна автоматически
 * считаться максимально надёжной." So the ordering is built from one question
 * asked of each source — *is there an instrument behind this that could have
 * said no?* — and `model` answers it worst.
 *
 *   test  0.95  Strongest. A test either passed or it did not, and anybody can
 *               re-run it: the instrument is independent of the claim AND
 *               reproducible. This is the only source whose verdict is a fact
 *               about the world rather than a report about the world.
 *   tool  0.85  An instrument, and a real one — it executed and returned
 *               something. Below `test` because a tool reports what it observed
 *               and can be configured to observe the wrong thing, and nobody
 *               re-runs it by habit.
 *   user  0.75  The strongest non-instrument: an explicit human statement, made
 *               on purpose about this exact claim. Below the instruments because
 *               a statement is not a measurement — it can be mistaken, and it
 *               cannot be replayed.
 *   system 0.60  Machine configuration. Authoritative about what the machine is
 *               SET UP to do; silent about whether a claim about the world is
 *               true, and it changes without anyone editing a record.
 *   file  0.55  On-disk text. Real and inspectable, but a file can be stale, a
 *               partial write, or a verbatim copy of somebody else's error.
 *               Below `system` only because a config value is read from the
 *               machine that is running, while a file may describe another one.
 *   model 0.30  Lowest, and deliberately below the neutral 0.5 midpoint. A
 *               model-generated claim has NO instrument behind it — the same
 *               model family produced it and will consume it, so nothing could
 *               contradict it on the way in. TASK §5 names this case explicitly.
 *
 * Two properties are asserted by test rather than trusted:
 *   - the order is STRICTLY descending end to end (no ties, so no "which one?"
 *     question for a caller);
 *   - NO entry is 1.0, and `model` is below the 0.5 midpoint. A table whose top
 *     value were 1.0 would let a caller read "verified" as "maximally trusted",
 *     which is the claim §5 forbids.
 */
export const EVIDENCE_STRENGTH: Readonly<Record<SourceType, EvidenceStrength>> = Object.freeze({
  test: 0.95,
  tool: 0.85,
  user: 0.75,
  system: 0.6,
  file: 0.55,
  model: 0.3,
});

/**
 * The strength for a source type, or a typed refusal.
 *
 * Refuses rather than falling back to a default: there is no honest strength
 * for a source nobody declared, and a silent default would be a fabricated
 * provenance claim attached to a real record. `addProvenance` validates first,
 * so this throw is reachable only by a direct caller that skipped the guard —
 * which is exactly when a named error is more useful than a guess.
 */
export function strengthForSourceType(sourceType: SourceType): EvidenceStrength {
  if (!isSourceType(sourceType)) {
    fail(
      "SOURCE_TYPE_INVALID",
      `source_type ${JSON.stringify(sourceType)} is not one of ${SOURCE_TYPES.join("|")}`,
      { source_type: sourceType, allowed: [...SOURCE_TYPES] },
    );
  }
  return EVIDENCE_STRENGTH[sourceType];
}

/* ========================================================================== */
/* §6 edge vocabulary — `record_links.relation` ONLY                          */
/* ========================================================================== */

/**
 * TASK.md §6's edge kinds, and the six values SPEC §2's `record_links` DDL
 * comment enumerates. Closed: an unknown relation is a data bug, not a new edge
 * type.
 *
 * NAMED `LINK_RELATIONS`, not `RELATIONS`: SPEC §4 row 6 assigns `RELATIONS` to
 * `core/conflict.ts`, which is another implementer's file and is explicitly out
 * of scope here. Two modules exporting the same name for the same vocabulary is
 * a divergence waiting to happen; this file keeps its own name and
 * `tests/cluster-06-provenance.test.ts` pins the six values against the DDL
 * comment. Reconciliation is reported, not performed silently.
 */
export const LINK_RELATIONS = Object.freeze([
  "CONTRADICTS",
  "SUPERSEDES",
  "SUPPORTS",
  "DERIVED_FROM",
  "DUPLICATES",
  "REFINES",
] as const);
export type LinkRelation = (typeof LINK_RELATIONS)[number];

/** Total membership test. Never throws, for any input. */
export function isLinkRelation(value: unknown): value is LinkRelation {
  return typeof value === "string" && (LINK_RELATIONS as readonly string[]).includes(value);
}

/* ========================================================================== */
/* row shapes                                                                  */
/* ========================================================================== */

/**
 * One `record_meta` row, in `PRAGMA table_info(record_meta)` declaration order.
 *
 * The four freshness columns are nullable because "not recorded" is a real
 * state distinct from "recorded as never" — a record with `last_verified_at IS
 * NULL` has NOT been verified, which is not the same as having been verified
 * long ago. The five NOT NULL columns come back as real values, never
 * `undefined`: a corrupt one is refused by `rowToMeta` rather than smoothed.
 */
export interface RecordMetaRow {
  record_id: string;
  last_verified_at: string | null;
  valid_from: string | null;
  valid_until: string | null;
  importance: number;
  declared_confidence: number;
  lifecycle_status: LifecycleStatus;
  tier: string;
  canonical_id: string;
  cluster_id: string;
}

/** The subset a caller may write. `record_id` is the key, never part of a patch. */
export interface RecordMetaPatch {
  last_verified_at?: string | null | undefined;
  valid_from?: string | null | undefined;
  valid_until?: string | null | undefined;
  importance?: number | undefined;
  declared_confidence?: number | undefined;
  lifecycle_status?: LifecycleStatus | undefined;
  tier?: string | undefined;
  canonical_id?: string | undefined;
  cluster_id?: string | undefined;
}

/** One `record_provenance` row, in declaration order. */
export interface ProvenanceRow {
  record_id: string;
  source_type: SourceType;
  source_ref: string | null;
  verified_at: string | null;
  evidence_strength: EvidenceStrength;
}

/** What a caller supplies to {@link addProvenance}. */
export interface ProvenanceInput {
  source_type: SourceType;
  /**
   * Optional. When supplied the row is identified by (record_id, source_type,
   * source_ref) and a repeat write UPDATES it. When omitted, NULL is stored and
   * {@link addProvenance} still behaves idempotently — see the DEFECT 1 note on
   * that function for why the schema cannot do this on its own.
   */
  source_ref?: string | null | undefined;
  /** Optional; stored verbatim, never parsed. See the timestamp note below. */
  verified_at?: string | null | undefined;
  /**
   * Optional. When omitted, `strengthForSourceType(source_type)` is stored, which
   * is how the §5 rule about model-generated information is enforced at the WRITE
   * point and not only in the table's documentation.
   *
   * When supplied it must be a finite number in `[0,1)` — {@link
   * isWritableEvidenceStrength}. The upper bound is STRICT and it is the one
   * deliberate difference from {@link isEvidenceStrength}: `1` is refused with
   * `EVIDENCE_STRENGTH_NOT_MAXIMAL`, because `1` is the only number in the range
   * that reads as "maximally trusted" and no entry of {@link EVIDENCE_STRENGTH} is
   * it. Omission is NOT the same as `null`: `undefined` takes the default, and an
   * explicit `null` is a caller bug and is refused with `EVIDENCE_STRENGTH_INVALID`.
   */
  evidence_strength?: number | undefined;
}

/** One `record_links` row, plus the direction relative to the record asked about. */
export interface LinkRow {
  from_id: string;
  to_id: string;
  relation: LinkRelation;
  reason: string | null;
  created_at: string;
  /** `"out"` when the queried record is `from_id`, `"in"` when it is `to_id`. */
  direction: "out" | "in";
}

/** Optional controls for {@link addLink}. */
export interface AddLinkOptions {
  /** ISO stamp for `created_at`. Defaults to the wall clock; inject to be deterministic. */
  now?: string | undefined;
}

/* ========================================================================== */
/* error plumbing                                                              */
/* ========================================================================== */

/**
 * Convert anything that is not already a `BlackBirdError` into one.
 *
 * Measured on this host (node v24.20.0): a handle used after `close()` raises a
 * bare `Error` with `code: 'ERR_INVALID_STATE'` and the message "database is not
 * open" — a code from `node:sqlite`, not from this project, and one an MCP
 * caller cannot map. Wrapping keeps every refusal inside the module's own
 * vocabulary while preserving the original as `cause` and its message verbatim in
 * `details`.
 */
function wrapDbError(operation: string, error: unknown): never {
  if (error instanceof BlackBirdError) throw error;
  const message = error instanceof Error ? error.message : String(error);
  const nativeCode = (error as { code?: unknown })?.["code"];
  fail(`META_DB_ERROR`, `${operation} failed: ${message}`, {
    operation,
    cause: message,
    native_code: typeof nativeCode === "string" ? nativeCode : null,
  });
}

/** Run a DB closure with every non-BlackBirdError converted to a typed refusal. */
function guarded<T>(operation: string, body: () => T): T {
  try {
    return body();
  } catch (error) {
    wrapDbError(operation, error);
  }
}

/* ========================================================================== */
/* small validators                                                            */
/* ========================================================================== */

function requireRecordId(value: unknown, field: string): string {
  if (typeof value !== "string") {
    fail("RECORD_ID_REQUIRED", `${field} must be a record id string`, { field });
  }
  if (value.trim() === "") {
    fail("RECORD_ID_REQUIRED", `${field} must not be empty`, { field });
  }
  return value;
}

/** Optional text: `undefined`/`null` become SQL NULL, anything else must be a string. */
function optionalText(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    fail("META_FIELD_INVALID", `${field} must be a string or null`, { field });
  }
  return value;
}

/**
 * Optional timestamp: stored VERBATIM, never parsed and never rejected.
 *
 * This is a deliberate degradation decision, and it is the whole reason the
 * graceful-degradation test can be an end-to-end path rather than a mock. §4
 * forbids destroying information; a column nobody can parse is still a fact about
 * what was written, and the readers in this project already define what an
 * unreadable timestamp means (`FRESHNESS_UNKNOWN_SCORE` for freshness,
 * "not expired" for `isExpired`). Rejecting the write would move that decision
 * to the one place that cannot show the operator what was there.
 */
function optionalTimestamp(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    fail("META_FIELD_INVALID", `${field} must be an ISO timestamp string or null`, { field });
  }
  return value;
}

/**
 * Render an arbitrary caller value for a refusal MESSAGE. Total, by construction.
 *
 * MEASURED, not assumed: `JSON.stringify` is NOT total over `unknown` here.
 * `JSON.stringify(BigInt(1))` THROWS `TypeError: Do not know how to serialize a
 * BigInt`, and `JSON.stringify(Symbol("x"))` returns `undefined`. Both are values
 * a caller can legally put in `evidence_strength`, so interpolating them directly
 * into the refusal text made the GUARD ITSELF throw a bare `TypeError` from
 * inside the error path — the one place that must never fail, and a violation of
 * this file's own header rule that every guard accepts `unknown` and returns a
 * boolean "so a validator can never be the thing that breaks a caller's normal
 * path". `tests/cluster-18-evidence-strength.test.ts` passes a BigInt and a
 * Symbol through `addProvenance` and requires a typed `BlackBirdError` back.
 *
 * `null` stays literal because that is the value the caller actually passed; only
 * the un-serializable shapes get a named rendering.
 */
function describeValue(value: unknown): string {
  if (typeof value === "bigint") return `${value}n (bigint)`;
  if (typeof value === "symbol") return String(value);
  if (typeof value === "function") return `[function ${value.name || "anonymous"}]`;
  if (value === undefined) return "undefined";
  try {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? String(value) : encoded;
  } catch {
    return Object.prototype.toString.call(value);
  }
}

/** A probability column: finite and inside [0,1]. Out of range is a caller bug. */
function unitInterval(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    fail("META_FIELD_INVALID", `${field} must be a finite number in [0,1], got ${JSON.stringify(value)}`, { field });
  }
  return value;
}

function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    fail("META_FIELD_INVALID", `${field} must be a non-empty string`, { field });
  }
  return value;
}

/** Timestamp parse shared by the readers. Returns null for anything unreadable. */
function parseInstant(value: unknown): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value !== "string" || value.trim() === "") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function text(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function realNumber(value: unknown, field: string, id: string): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) {
    fail("META_FIELD_CORRUPT", `record_meta row ${id} holds a non-numeric ${field}: ${JSON.stringify(value)}`, {
      id,
      field,
    });
  }
  return n;
}

/**
 * Assert the parent record exists, before any write.
 *
 * The DDL already declares `REFERENCES records(id)`, so with
 * `PRAGMA foreign_keys = ON` the insert would be refused anyway — but that pragma
 * is per-connection, and a caller holding a raw `DatabaseSync` may not have set
 * it (measured in `tests/cluster-01-schema-v3.test.ts`, which has to switch it
 * off explicitly to see the difference). An explicit pre-check makes
 * `RECORD_NOT_FOUND` the answer on every connection instead of a
 * constraint-violation message on some of them.
 */
function requireExistingRecord(db: DatabaseSync, recordId: string, operation: string): void {
  const row = db.prepare("SELECT 1 AS present FROM records WHERE id = ?").get(recordId) as { present: number } | undefined;
  if (row === undefined) {
    fail("RECORD_NOT_FOUND", `${operation} names record ${recordId}, which is not in this database`, {
      record_id: recordId,
      operation,
    });
  }
}

/* ========================================================================== */
/* row mapping                                                                 */
/* ========================================================================== */

function rowToMeta(row: Record<string, unknown>): RecordMetaRow {
  const id = String(row["record_id"]);

  // A value outside the closed set is a fact about the FILE, not about this
  // caller. records.ts does exactly this for `status`/`stability`
  // (STATUS_CORRUPT / STABILITY_CORRUPT); the lifecycle column gets the same
  // treatment. Coercing it to ACTIVE here would overwrite a data defect with a
  // plausible value, and an ACTIVE record is a claim that the record is current.
  const rawLifecycle = row["lifecycle_status"];
  if (!isLifecycleStatus(rawLifecycle)) {
    fail("LIFECYCLE_STATUS_CORRUPT", `record_meta row ${id} holds an unknown lifecycle_status ${JSON.stringify(rawLifecycle)}; allowed values are ${LIFECYCLE_STATUSES.join("|")}`, {
      id,
      lifecycle_status: rawLifecycle,
    });
  }

  const tier = row["tier"];
  if (typeof tier !== "string" || tier.trim() === "") {
    fail("META_FIELD_CORRUPT", `record_meta row ${id} holds an empty tier`, { id, field: "tier" });
  }
  const canonicalId = row["canonical_id"];
  const clusterId = row["cluster_id"];
  if (typeof canonicalId !== "string" || canonicalId.trim() === "") {
    fail("META_FIELD_CORRUPT", `record_meta row ${id} holds an empty canonical_id`, { id, field: "canonical_id" });
  }
  if (typeof clusterId !== "string" || clusterId.trim() === "") {
    fail("META_FIELD_CORRUPT", `record_meta row ${id} holds an empty cluster_id`, { id, field: "cluster_id" });
  }

  return {
    record_id: id,
    last_verified_at: text(row["last_verified_at"]),
    valid_from: text(row["valid_from"]),
    valid_until: text(row["valid_until"]),
    importance: realNumber(row["importance"], "importance", id),
    declared_confidence: realNumber(row["declared_confidence"], "declared_confidence", id),
    lifecycle_status: rawLifecycle,
    tier,
    canonical_id: canonicalId,
    cluster_id: clusterId,
  };
}

const META_COLUMNS = [
  "record_id",
  "last_verified_at",
  "valid_from",
  "valid_until",
  "importance",
  "declared_confidence",
  "lifecycle_status",
  "tier",
  "canonical_id",
  "cluster_id",
] as const;

const META_SELECT = `SELECT ${META_COLUMNS.join(", ")} FROM record_meta WHERE record_id = ?`;

/* ========================================================================== */
/* record_meta                                                                 */
/* ========================================================================== */

/**
 * Read one `record_meta` row, or null when the record has none.
 *
 * `null` means exactly "no row", never "the read failed": a failed read raises a
 * typed `META_DB_ERROR`. Collapsing the two would turn a closed handle into a
 * silent claim that nothing is known about a record.
 */
export function readRecordMeta(db: DatabaseSync, recordId: string): RecordMetaRow | null {
  const id = requireRecordId(recordId, "recordId");
  return guarded("readRecordMeta", () => {
    const row = db.prepare(META_SELECT).get(id) as Record<string, unknown> | undefined;
    return row === undefined ? null : rowToMeta(row);
  });
}

/**
 * Write a `record_meta` row, or merge a patch into the existing one.
 *
 * IDEMPOTENT by construction: the statement is a single
 * `INSERT … ON CONFLICT(record_id) DO UPDATE`, so two identical calls leave one
 * row with the same values, and a partially-specified patch leaves every column it
 * does not name untouched. The second half needs the base row, so the existing row
 * is read inside the transaction and used as the base for every field the patch
 * omits; BEGIN IMMEDIATE already holds the write lock, so that read and that one
 * write are atomic against every other connection. There is no "insert if absent,
 * else update" branch to get wrong, and no second write statement.
 *
 * MEASURED DEFECT, MINE, FIXED HERE (found by running the tests, not by reading
 * them): the first version bound every column from the patch alone, so
 * `unitInterval(undefined)` refused every PARTIAL patch and every `setLifecycle`
 * call with META_FIELD_INVALID - `setLifecycle` could not succeed at all. Two
 * honest accounts of why reading the code found neither: the statement was
 * plausible at a glance, and both the DDL default and the merge were asserted in
 * prose instead of run.
 *
 * THE TWO THINGS THIS FUNCTION MUST NOT DO, and how each is enforced:
 *
 *  1. It must not mutate `records`. It issues exactly one statement, and that
 *     statement names only `record_meta`. Nothing here is capable of reaching
 *     `records.status`, `records.updated_at` or any other column of the content
 *     table — `tests/cluster-05-freshness.test.ts` measures `records`' column
 *     count and its full row set before and after to show it.
 *
 *  2. It must not write a lifecycle status into `records.status`.
 *     `lifecycle_status` is written to `record_meta.lifecycle_status` and nowhere
 *     else, and `records.status` keeps holding the shipped evidence verdict.
 *     SPEC §3 forbids the merge in both directions.
 *
 * `canonical_id` / `cluster_id` are NOT NULL with NO default in the DDL, so a
 * first write must supply something. This function defaults BOTH to the record's
 * own id rather than to a sentinel such as `"unclustered"`: a sentinel would be
 * indistinguishable from a computed value forever after, whereas
 * `canonical_id === record_id` is a checkable statement — "not yet placed in a
 * cluster" — that §7's deduplication can later overwrite, and a reader can
 * verify.
 */
export function upsertRecordMeta(db: DatabaseSync, recordId: string, patch: RecordMetaPatch = {}): RecordMetaRow {
  const id = requireRecordId(recordId, "recordId");
  if (patch === null || typeof patch !== "object") {
    fail("META_FIELD_INVALID", "patch must be an object", { field: "patch" });
  }

  // Validate everything the CALLER supplied BEFORE opening a transaction: an
  // invalid patch must leave the existing row exactly as it was. The MERGED value
  // cannot be checked here - it is not known until the existing row is read - so
  // only a supplied value is validated, and the inherited one arrives already
  // validated through `rowToMeta`.
  if (patch.lifecycle_status !== undefined && !isLifecycleStatus(patch.lifecycle_status)) {
    fail(
      "LIFECYCLE_STATUS_INVALID",
      `lifecycle_status ${JSON.stringify(patch.lifecycle_status)} is not one of ${LIFECYCLE_STATUSES.join("|")}`,
      { lifecycle_status: patch.lifecycle_status, allowed: [...LIFECYCLE_STATUSES] },
    );
  }

  return guarded("upsertRecordMeta", () => {
    requireExistingRecord(db, id, "upsertRecordMeta");
    return withTransaction(db, () => {
      // MEASURED DEFECT, MINE, FIXED HERE. The first version bound every column
      // from the patch alone. `importance` came from `unitInterval(undefined)`,
      // which is a typed refusal, so a PARTIAL patch and EVERY `setLifecycle` call
      // raised META_FIELD_INVALID - setLifecycle could not succeed at all. Had the
      // validator passed instead, the same code would have written the DDL default
      // over every column the caller did not mention, contradicting this function's
      // own documented promise that "a partially-specified patch leaves every column
      // it does not name untouched". `tests/cluster-05-freshness.test.ts` caught both
      // by running them.
      //
      // The fix is to read the existing row and use it as the base. BEGIN IMMEDIATE
      // (store.ts `withTransaction`) already holds the write lock, so read-then-write
      // is atomic against every other connection and there is still exactly ONE
      // write statement.
      //
      // The base goes through `rowToMeta`, so a CORRUPT stored row is REFUSED here
      // instead of being quietly inherited: overwriting a bad column with a default
      // is how a data defect becomes a plausible-looking value, and it would also
      // make `setLifecycle` able to launder a corrupt lifecycle_status.
      const existing = db.prepare(META_SELECT).get(id) as Record<string, unknown> | undefined;
      const base: RecordMetaRow =
        existing === undefined
          ? {
              record_id: id,
              last_verified_at: null,
              valid_from: null,
              valid_until: null,
              // The DDL's own defaults, named where they are used rather than left
              // implicit in SQL.
              importance: 0.5,
              declared_confidence: 0.5,
              lifecycle_status: "ACTIVE",
              tier: "L1",
              canonical_id: id,
              cluster_id: id,
            }
          : rowToMeta(existing);

      db.prepare(
        `INSERT INTO record_meta
           (record_id, last_verified_at, valid_from, valid_until, importance,
            declared_confidence, lifecycle_status, tier, canonical_id, cluster_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(record_id) DO UPDATE SET
           last_verified_at    = excluded.last_verified_at,
           valid_from          = excluded.valid_from,
           valid_until         = excluded.valid_until,
           importance          = excluded.importance,
           declared_confidence = excluded.declared_confidence,
           lifecycle_status    = excluded.lifecycle_status,
           tier                = excluded.tier,
           canonical_id        = excluded.canonical_id,
           cluster_id          = excluded.cluster_id`,
      ).run(
        id,
        // `=== undefined`, never `??`: an explicit null CLEARS a nullable column,
        // and `??` would silently refuse to let a caller do that.
        patch.last_verified_at === undefined
          ? base.last_verified_at
          : optionalTimestamp(patch.last_verified_at, "last_verified_at"),
        patch.valid_from === undefined ? base.valid_from : optionalTimestamp(patch.valid_from, "valid_from"),
        patch.valid_until === undefined ? base.valid_until : optionalTimestamp(patch.valid_until, "valid_until"),
        patch.importance === undefined ? base.importance : unitInterval(patch.importance, "importance"),
        patch.declared_confidence === undefined
          ? base.declared_confidence
          : unitInterval(patch.declared_confidence, "declared_confidence"),
        patch.lifecycle_status === undefined ? base.lifecycle_status : patch.lifecycle_status,
        patch.tier === undefined ? base.tier : requireNonEmpty(patch.tier, "tier"),
        patch.canonical_id === undefined ? base.canonical_id : requireNonEmpty(patch.canonical_id, "canonical_id"),
        patch.cluster_id === undefined ? base.cluster_id : requireNonEmpty(patch.cluster_id, "cluster_id"),
      );
      const row = db.prepare(META_SELECT).get(id) as Record<string, unknown>;
      const result = rowToMeta(row);
      const owner = db.prepare("SELECT project FROM records WHERE id=?").get(id) as { project?: unknown } | undefined;
      if (typeof owner?.project === "string") {
        recordDependencyMutationIfAvailable(db, {
          eventId: `meta:${id}:${sha256Hex(JSON.stringify(result)).slice(0, 48)}`,
          project: owner.project,
          scope: "project",
          type: "record",
          id,
          operation: "UPDATE",
          payload: result,
        });
      }
      return result;
    });
  });
}

/**
 * Set `record_meta.lifecycle_status`, and nothing else.
 *
 * Two guarantees, both of them the reason this is a named function rather than a
 * field on `RecordMetaPatch` used ad hoc:
 *   - the value is checked against `LIFECYCLE_STATUSES`, so no caller can store
 *     an invented state;
 *   - `records.status` is NOT touched. §3's "never write §4 status into
 *     `records.status`" is enforced by this function having no code path to
 *     `records` other than the read-only existence pre-check.
 *
 * A record that has no `record_meta` row yet gets one, with the documented
 * `canonical_id = cluster_id = recordId` defaults.
 */
export function setLifecycle(db: DatabaseSync, recordId: string, status: LifecycleStatus): RecordMetaRow {
  const id = requireRecordId(recordId, "recordId");
  if (!isLifecycleStatus(status)) {
    fail(
      "LIFECYCLE_STATUS_INVALID",
      `lifecycle status ${JSON.stringify(status)} is not one of ${LIFECYCLE_STATUSES.join("|")}`,
      { lifecycle_status: status, allowed: [...LIFECYCLE_STATUSES] },
    );
  }
  return upsertRecordMeta(db, id, { lifecycle_status: status });
}

/* ========================================================================== */
/* record_provenance                                                           */
/* ========================================================================== */

const PROVENANCE_COLUMNS = ["record_id", "source_type", "source_ref", "verified_at", "evidence_strength"] as const;

/**
 * Read every provenance row for one record, ordered by (source_type, source_ref).
 *
 * The ORDER is part of the contract, not an accident of the query plan: two calls
 * on the same data must return the same sequence so a caller can diff two reads.
 * `NULL` sorts first, which SQLite's `ASC` already gives NULL.
 */
export function readProvenance(db: DatabaseSync, recordId: string): ProvenanceRow[] {
  const id = requireRecordId(recordId, "recordId");
  return guarded("readProvenance", () => {
    const rows = db
      .prepare(
        `SELECT ${PROVENANCE_COLUMNS.join(", ")} FROM record_provenance
         WHERE record_id = ? ORDER BY source_type ASC, source_ref ASC`,
      )
      .all(id) as Array<Record<string, unknown>>;
    return rows.map((row) => {
      const sourceType = row["source_type"];
      if (!isSourceType(sourceType)) {
        // A hand-edited or foreign-writer row. Refused, not coerced: the
        // returned type promises a SourceType, and returning a string outside
        // the closed set would make that promise a lie at every call site.
        fail(
          "SOURCE_TYPE_CORRUPT",
          `record_provenance row for ${id} holds an unknown source_type ${JSON.stringify(sourceType)}; allowed values are ${SOURCE_TYPES.join("|")}`,
          { record_id: id, source_type: sourceType },
        );
      }
      const strength = realNumber(row["evidence_strength"], "evidence_strength", id);
      if (!isEvidenceStrength(strength)) {
        fail(
          "EVIDENCE_STRENGTH_CORRUPT",
          `record_provenance row for ${id} holds evidence_strength ${strength}, which is outside [0,1]`,
          { record_id: id, evidence_strength: strength },
        );
      }
      return {
        record_id: String(row["record_id"]),
        source_type: sourceType,
        source_ref: text(row["source_ref"]),
        verified_at: text(row["verified_at"]),
        evidence_strength: strength,
      };
    });
  });
}

/**
 * Record that a claim came from a source. Idempotent on
 * (record_id, source_type, source_ref).
 *
 * DEFECT 1 IN THE SHIPPED DDL, AND WHAT IS DONE ABOUT IT HERE
 * ----------------------------------------------------------
 * `record_provenance.source_ref` is nullable AND part of the PRIMARY KEY.
 * Measured on SQLite 3.53.4 (see `tests/cluster-01-schema-v3.test.ts`,
 * "DEFECT 1 (measured)"): NULLs are distinct in a UNIQUE index and SQLite's
 * "PRIMARY KEY implies NOT NULL" legacy does not cover a multi-column key, so
 * `ON CONFLICT(record_id, source_type, source_ref)` NEVER fires for a NULL
 * `source_ref` and two identical rows coexist.
 *
 * The DDL is not this file's to change (`migrate-v3.ts` is out of scope, and the
 * spec author owns the decision). The FUNCTION is, so the write is made
 * idempotent here instead: when `source_ref` is NULL the existing NULL-ref rows
 * for this (record_id, source_type) are removed and one fresh row is inserted,
 * inside ONE transaction. The result is that this function is idempotent on
 * every path, while a raw `INSERT` written by somebody else still reproduces the
 * schema defect — which is why the defect test is left in place rather than
 * "fixed" here.
 *
 * `evidence_strength` defaults to `strengthForSourceType(source_type)`. That is
 * where TASK §5's "model-generated information must not be automatically maximally
 * trusted" becomes an enforced property of the data rather than a sentence in a
 * comment: a caller that says nothing about strength gets the table's value, and
 * for `model` that value is 0.3.
 *
 * AND WHAT HAPPENS WHEN A CALLER DISAGREES WITH THE TABLE
 * --------------------------------------------------------
 * The default is not a ceiling, and this was measured rather than assumed: a
 * caller MAY override the table with any in-range number, including on a `model`
 * claim (`tests/cluster-06-provenance.test.ts` pins `model` at 0.8 for the
 * `after-human-review` case, and asserts in words that "the guard is on range, not
 * on matching the table"). That override is legitimate — a human looked at the
 * claim, which is the instrument §5 asks for — so it is preserved unchanged.
 *
 * What is NOT preserved is the closed top of the interval. Measured before the
 * change: `addProvenance(db, id, { source_type: "model", evidence_strength: 1.0 })`
 * stored a row and read back `1`. That is the one value whose only meaning is
 * "maximally trusted", which is the reading cluster-meta's own §5 note calls the
 * claim §5 forbids, and no entry of `EVIDENCE_STRENGTH` is it (the maximum is
 * `test` at 0.95). So the write gate is `[0,1)` — {@link
 * isWritableEvidenceStrength} — and `1` is refused with
 * `EVIDENCE_STRENGTH_NOT_MAXIMAL` before any statement runs.
 *
 * WHY A THROW, and not a recorded diagnostic or a silently substituted value:
 *   - a recorded diagnostic still STORES the number, which is the defect; and
 *   - substituting the default is worse than the throw: a caller who asked for
 *     `1.0` would receive `0.3` and believe it had been stored, which is the
 *     "fabricated provenance claim" this module's header on
 *     `strengthForSourceType` already names as the reason that function refuses
 *     instead of defaulting.
 * Refusing loudly is also what SPEC §5 rule 4 requires ("failures are typed, or
 * they are not happening") and what every other guard in this function does.
 *
 * NOTE WHAT THIS DOES NOT DO. A refusal is a REFUSAL: it writes no row, creates
 * no `record_meta` row, and never touches `records.status`. Validation is not
 * evidence — a value that arrives here has still asserted itself and proves
 * nothing, so nothing here promotes a record to `PROVEN`.
 */
export function addProvenance(db: DatabaseSync, recordId: string, input: ProvenanceInput): ProvenanceRow {
  const id = requireRecordId(recordId, "recordId");
  if (input === null || typeof input !== "object") {
    fail("PROVENANCE_INPUT_INVALID", "addProvenance requires an input object", { field: "input" });
  }
  if (!isSourceType(input.source_type)) {
    fail("SOURCE_TYPE_INVALID", `source_type ${JSON.stringify(input.source_type)} is not one of ${SOURCE_TYPES.join("|")}`, {
      source_type: input.source_type,
      allowed: [...SOURCE_TYPES],
    });
  }
  const sourceRef = optionalText(input.source_ref, "source_ref");
  const verifiedAt = optionalTimestamp(input.verified_at, "verified_at");
  const suppliedStrength = input.evidence_strength;
  const strength = suppliedStrength === undefined ? strengthForSourceType(input.source_type) : suppliedStrength;
  if (!isEvidenceStrength(strength)) {
    fail(
      "EVIDENCE_STRENGTH_INVALID",
      `evidence_strength ${describeValue(suppliedStrength)} must be a finite number in [0,1]`,
      { evidence_strength: input.evidence_strength, source_type: input.source_type },
    );
  }
  // The strict top, checked on the value the CALLER supplied and before any
  // statement runs. Checking the supplied value rather than the effective one
  // keeps the diagnostic unambiguous: if this arm fires, the caller wrote `1`.
  // The defaulted path cannot reach it, because every entry of EVIDENCE_STRENGTH
  // is strictly below the bound (the maximum is `test` at 0.95).
  if (suppliedStrength !== undefined && !isWritableEvidenceStrength(suppliedStrength)) {
    fail(
      "EVIDENCE_STRENGTH_NOT_MAXIMAL",
      `evidence_strength ${describeValue(suppliedStrength)} is the maximally-trusted reading ` +
        `(${EVIDENCE_STRENGTH_MAX_EXCLUSIVE}), which is a value no source type carries; ` +
        `supply a strength in [0,${EVIDENCE_STRENGTH_MAX_EXCLUSIVE}) or omit the field to take the table's value`,
      {
        evidence_strength: suppliedStrength,
        source_type: input.source_type,
        max_exclusive: EVIDENCE_STRENGTH_MAX_EXCLUSIVE,
        table_max: Math.max(...Object.values(EVIDENCE_STRENGTH)),
        allowed: [...SOURCE_TYPES].map((source) => ({ source_type: source, table_value: EVIDENCE_STRENGTH[source] })),
      },
    );
  }

  return guarded("addProvenance", () => {
    requireExistingRecord(db, id, "addProvenance");
    return withTransaction(db, () => {
      if (sourceRef === null) {
        db.prepare(
          "DELETE FROM record_provenance WHERE record_id = ? AND source_type = ? AND source_ref IS NULL",
        ).run(id, input.source_type);
      }
      db.prepare(
        `INSERT INTO record_provenance (record_id, source_type, source_ref, verified_at, evidence_strength)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(record_id, source_type, source_ref) DO UPDATE SET
           verified_at      = excluded.verified_at,
           evidence_strength = excluded.evidence_strength`,
      ).run(id, input.source_type, sourceRef, verifiedAt, strength);

      const row = db
        .prepare(
          `SELECT ${PROVENANCE_COLUMNS.join(", ")} FROM record_provenance
           WHERE record_id = ? AND source_type = ? AND source_ref IS ?`,
        )
        .get(id, input.source_type, sourceRef) as Record<string, unknown>;
      const result = {
        record_id: String(row["record_id"]),
        source_type: input.source_type,
        source_ref: text(row["source_ref"]),
        verified_at: text(row["verified_at"]),
        evidence_strength: realNumber(row["evidence_strength"], "evidence_strength", id),
      };
      const owner = db.prepare("SELECT project FROM records WHERE id=?").get(id) as { project?: unknown } | undefined;
      if (typeof owner?.project === "string") {
        recordDependencyMutationIfAvailable(db, {
          eventId: `provenance:${id}:${sha256Hex(JSON.stringify(result)).slice(0, 48)}`,
          project: owner.project,
          scope: "project",
          type: "evidence",
          id: `${id}:${input.source_type}:${sourceRef ?? "null"}`,
          operation: "UPDATE",
          payload: result,
        });
      }
      return result;
    });
  });
}

/* ========================================================================== */
/* record_links                                                                */
/* ========================================================================== */

const LINK_COLUMNS = ["from_id", "to_id", "relation", "reason", "created_at"] as const;

/**
 * Read every edge touching `recordId`, in either direction.
 *
 * `direction` is computed here rather than left to the caller: the two columns
 * mean different things (`from_id CONTRADICTS to_id` is not the same claim as
 * `to_id CONTRADICTS from_id`), and a consumer that forgets to check which side
 * it asked about will invert its contradiction handling. Returning the side makes
 * the inversion impossible to express.
 *
 * Ordered by (from_id, to_id, relation) so two reads are comparable.
 */
export function readLinks(db: DatabaseSync, recordId: string): LinkRow[] {
  const id = requireRecordId(recordId, "recordId");
  return guarded("readLinks", () => {
    const rows = db
      .prepare(
        `SELECT ${LINK_COLUMNS.join(", ")} FROM record_links
         WHERE from_id = ? OR to_id = ?
         ORDER BY from_id ASC, to_id ASC, relation ASC`,
      )
      .all(id, id) as Array<Record<string, unknown>>;
    return rows.map((row) => {
      const relation = row["relation"];
      if (!isLinkRelation(relation)) {
        fail(
          "RELATION_CORRUPT",
          `record_links row ${String(row["from_id"])} -> ${String(row["to_id"])} holds an unknown relation ${JSON.stringify(relation)}; allowed values are ${LINK_RELATIONS.join("|")}`,
          { from_id: row["from_id"], to_id: row["to_id"], relation },
        );
      }
      const createdAt = row["created_at"];
      if (typeof createdAt !== "string" || createdAt.trim() === "") {
        fail("META_FIELD_CORRUPT", `record_links row ${String(row["from_id"])} -> ${String(row["to_id"])} holds an empty created_at`, {
          from_id: row["from_id"],
          to_id: row["to_id"],
        });
      }
      return {
        from_id: String(row["from_id"]),
        to_id: String(row["to_id"]),
        relation,
        reason: text(row["reason"]),
        created_at: createdAt,
        direction: row["from_id"] === id ? "out" : "in",
      };
    });
  });
}

/**
 * Record an edge between two records. Idempotent on (from_id, to_id, relation).
 *
 * On conflict, `reason` is updated and `created_at` is NOT: `created_at` is the
 * moment the edge came into existence, and re-stating an edge is not the act of
 * creating it. Rewriting it would make an idempotent second call observably
 * different from the first, which is the property this function promises.
 *
 * `options.now` exists so the one clock read in this module is injectable. It is
 * the ONLY wall-clock read in the file.
 */
export function addLink(
  db: DatabaseSync,
  fromId: string,
  toId: string,
  relation: LinkRelation,
  reason?: string | null,
  options: AddLinkOptions = {},
): LinkRow {
  const from = requireRecordId(fromId, "fromId");
  const to = requireRecordId(toId, "toId");
  if (!isLinkRelation(relation)) {
    fail("RELATION_INVALID", `relation ${JSON.stringify(relation)} is not one of ${LINK_RELATIONS.join("|")}`, {
      relation,
      allowed: [...LINK_RELATIONS],
    });
  }
  if (from === to) {
    fail("LINK_SELF_REFERENCE", `a record cannot be linked to itself (${from})`, { from_id: from, to_id: to });
  }
  const why = optionalText(reason, "reason");
  const createdAt = options?.now ?? new Date().toISOString();
  if (typeof createdAt !== "string" || createdAt.trim() === "") {
    fail("META_FIELD_INVALID", "options.now must be a non-empty ISO timestamp string", { field: "now" });
  }

  return guarded("addLink", () => {
    requireExistingRecord(db, from, "addLink(fromId)");
    requireExistingRecord(db, to, "addLink(toId)");
    return withTransaction(db, () => {
      db.prepare(
        `INSERT INTO record_links (from_id, to_id, relation, reason, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(from_id, to_id, relation) DO UPDATE SET
           reason = excluded.reason`,
      ).run(from, to, relation, why, createdAt);
      const row = db
        .prepare(`SELECT ${LINK_COLUMNS.join(", ")} FROM record_links WHERE from_id = ? AND to_id = ? AND relation = ?`)
        .get(from, to, relation) as Record<string, unknown>;
      const result = {
        from_id: String(row["from_id"]),
        to_id: String(row["to_id"]),
        relation,
        reason: text(row["reason"]),
        created_at: String(row["created_at"]),
        direction: "out" as const,
      };
      const owner = db.prepare("SELECT project FROM records WHERE id=?").get(from) as { project?: unknown } | undefined;
      if (typeof owner?.project === "string") {
        recordDependencyMutationIfAvailable(db, {
          eventId: `relation:${from}:${to}:${relation}:${sha256Hex(JSON.stringify(result)).slice(0, 48)}`,
          project: owner.project,
          scope: "project",
          type: "relation",
          id: `${from}:${to}:${relation}`,
          operation: "UPDATE",
          payload: result,
        });
      }
      return result;
    });
  });
}

/* ========================================================================== */
/* §23 capability check                                                        */
/* ========================================================================== */

/**
 * Can this connection serve `record_meta` / `record_provenance` / `record_links`
 * at all? Asks `sqlite_master` and answers a boolean — it raises nothing, so it
 * is safe to call as a precondition on a path that must continue either way
 * (TASK §23 "capability check").
 *
 * Answers `false` for a database at schema v1 or v2, which is exactly the
 * pre-v3 state a user upgrading from BBDB 2.0 opens.
 */
export function isClusterMetaAvailable(db: DatabaseSync): boolean {
  try {
    const rows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (?, ?, ?)")
      .all("record_meta", "record_provenance", "record_links") as Array<{ name: string }>;
    const present = new Set(rows.map((row) => String(row["name"])));
    return present.has("record_meta") && present.has("record_provenance") && present.has("record_links");
  } catch {
    return false;
  }
}

/* ========================================================================== */
/* measured defect — REPORTED, not patched                                      */
/* ========================================================================== */
/*
 * DEFECT C-META-1 — `record_provenance.source_ref` is nullable AND part of the
 * PRIMARY KEY, so two rows with the same (record_id, source_type, NULL) coexist.
 * Reproduced and pinned by `tests/cluster-01-schema-v3.test.ts` DEFECT 1.
 * `{@link addProvenance}` compensates at the WRITE point (delete-then-insert
 * inside one transaction when source_ref is NULL), because that is the only
 * layer this file owns. The DDL defect itself is unchanged: a `source_ref TEXT
 * NOT NULL DEFAULT ''` would close it, and the empty string would then be
 * indistinguishable from a real reference, so the decision belongs to the spec
 * author.
 *
 * DEFECT C-META-2 — `record_meta.canonical_id` / `cluster_id` are NOT NULL with
 * no default, so a first write MUST name them. migrate-v3.ts argues this is
 * deliberate ("a fabricated 'unclustered' id would be indistinguishable from a
 * computed one forever after"). The cost lands on the writer: `canonical_id` and
 * `cluster_id` are forced parameters of every `record_meta` insert, including
 * hand-written SQL in any future tool. `{@link upsertRecordMeta}` defaults both
 * to the record id, which is a checkable "not yet placed" statement rather than a
 * sentinel; the schema constraint is reported, not changed.
 */
