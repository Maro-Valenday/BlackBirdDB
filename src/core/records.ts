/**
 * Record CRUD, superseding and search (SPEC.md §3, §5, §6, §7).
 *
 * One table holds everything: a durable fact and a snapshot differ only by
 * `kind` and by the fact that a snapshot's `body` is the §4 document. That
 * keeps superseding uniform, which is why saveRecord refuses kind='snapshot'
 * and routes it to snapshot.ts instead.
 */

import type { DatabaseSync } from "node:sqlite";

import { BlackBirdError, fail, withTransaction } from "./store.ts";
import type { RecordStatus } from "./evidence.ts";
import { assertStatus, isRecordStatus } from "./evidence.ts";
// R2: the deterministic stability classifier, imported and never modified, so the
// value a record is STORED with and the value freshness.ts later computes a decay
// FROM cannot be produced by two different rules. This adds
// records.ts -> freshness.ts -> {normalize,policy}.ts -> {store,text}.ts, which
// still has no path back to records.ts.
import type { Stability } from "./freshness.ts";
// R2 DEFECT FIX D1. `STABILITY_VALUES` was USED at three places below (the
// STABILITY_CORRUPT message, the STABILITY_INVALID message and its `allowed`
// detail) but never imported, so every code path that built one of those
// messages threw a raw `ReferenceError` instead of the BlackBirdError the caller
// is documented to receive. STABILITY_INVALID and STABILITY_CORRUPT were
// UNREACHABLE as a result - a failure the v1 suite cannot see, because the whole
// value set is new in 2.0. It was found by tests/migration-v2.test.ts
// ("an unknown stability is refused with STABILITY_INVALID and nothing is
// written"), which is the test that exists to prove the code is reachable.
//
// It is imported as a VALUE, not reached through freshness.ts again at each use
// site, so the closed set a caller is told about is literally the same constant
// the validator uses.
import { STABILITY_VALUES, classifyStability, isStability } from "./freshness.ts";
import { classifySave, type DedupCandidate, type SaveClassification } from "./dedup.ts";
import { findConflicts, type ConflictInput, type ConflictPair } from "./conflict.ts";
import { appendChange } from "./sync.ts";
import { recordDependencyMutationIfAvailable } from "./revision-dependencies.ts";
import {
  SEARCH_LIMIT_DEFAULT,
  SEARCH_LIMIT_MAX,
  TITLE_MAX_CHARS,
  charCount,
  contentHash,
  excerpt,
  isPlainObject,
  isoTimestamp,
  newRecordId,
  toFtsMatchExpression,
} from "./text.ts";

/** SPEC.md §3 kinds. 'snapshot' is written only by snapshot.ts. */
export const RECORD_KINDS = ["fact", "decision", "constraint", "failure", "fix", "snapshot"] as const;
export type RecordKind = (typeof RECORD_KINDS)[number];

/** Kinds a caller of saveRecord may choose (see saveRecord for 'snapshot'). */
export const DIRECT_SAVE_KINDS = ["fact", "decision", "constraint", "failure", "fix"] as const;
export type DirectSaveKind = (typeof DIRECT_SAVE_KINDS)[number];

/** Fields excluded from a record's content_hash: bookkeeping, not content. */
export const RECORD_HASH_IGNORED_KEYS: readonly string[] = [];

/**
 * Where a record came from. Closed, because the point of the column is to make
 * provenance assertable instead of folklore.
 *
 *  - "agent"     - written through the MCP tools on the agent's behalf;
 *  - "snapshot"  - written by snapshot.ts from a SPEC.md section 4 document;
 *  - "migration" - written by a migration, i.e. by no writer at all.
 *
 * `null` is a fourth, honest state: NOT RECORDED. It is what every pre-2.0 row
 * reads, and what a direct save that declared nothing reads. The storage core
 * deliberately does NOT default it to "agent": only the caller knows which of
 * those three paths it arrived through, and a default would assert a provenance
 * nobody stated.
 */
export const RECORD_SOURCES = ["agent", "snapshot", "migration"] as const;
export type RecordSource = (typeof RECORD_SOURCES)[number];

export function isRecordSource(value: unknown): value is RecordSource {
  return typeof value === "string" && (RECORD_SOURCES as readonly string[]).includes(value);
}

export interface StoredRecord {
  id: string;
  kind: string;
  project: string;
  session_id: string | null;
  title: string;
  body: string;
  meta: Record<string, unknown>;
  status: RecordStatus;
  supersedes: string | null;
  superseded_by: string | null;
  content_hash: string;
  created_at: string;
  updated_at: string;
  /**
   * R2. Always a member of STABILITY_VALUES, because the column is NOT NULL.
   *
   * On a row written before v2 it reads "normal", and that value means
   * UNCLASSIFIED - nobody measured this record and found it normal. Ranking
   * treats it as ordinary project knowledge, which is the same thing the
   * classifier says about a record with nothing to declare.
   */
  stability: Stability;
  /**
   * R2. Provenance, or null for "not recorded" - every pre-2.0 row, and any save
   * that did not declare one. Never a fabricated default.
   */
  source: string | null;
}

export interface SaveRecordInput {
  title: string;
  body: string;
  kind: string;
  project: string;
  status?: string | undefined;
  evidence?: string | undefined;
  supersedes?: string | null | undefined;
  session_id?: string | null | undefined;
  meta?: Record<string, unknown> | undefined;
  /**
   * R2. Declared as `string`, exactly like `status` above and for the same
   * reason: the value arrives as caller text, and THIS function is the gate that
   * checks it against the closed set, refusing anything else with
   * STABILITY_INVALID. Typed as `Stability` the check would move to a compile
   * error that the MCP boundary does not have.
   *
   * Absent => resolveStability runs the deterministic classifier. Absent is NOT
   * the same as "normal": a decision or a constraint is stored as durable.
   */
  stability?: string | undefined;
  /** R2. One of RECORD_SOURCES; absent, null or "" means "not recorded". */
  source?: string | undefined;
}

/**
 * R3c. ONE proven contradiction between the incoming save and a record that is
 * already stored, already CURRENT, in the same project and the same kind.
 *
 * REPORT-ONLY, by construction: `classifySave` and `findConflicts` are pure and
 * hold no handle, so nothing in this file can act on a conflict. TASK.md §12
 * requires that two silent current claims can never coexist WITHOUT a marker -
 * it does not ask for one of them to be deleted, and nothing here deletes.
 */
export interface SaveConflictReport {
  /** The STORED record that contradicts the incoming save. Never a synthetic id. */
  conflicting_record_id: string;
  /** One of conflict.ts's CONFLICT_REASONS - the axis that fired. */
  reason: string;
  /** The measured overlap that passed the gate, reported rather than omitted. */
  lexical: number;
  project: string;
  kind: string;
}

/**
 * R3c. The 2.0 advisory verdict for one save, produced BEFORE the write.
 *
 * ADVISORY in the strict sense: `deduplicated` and `superseded` are still
 * decided by v1's exact `content_hash` guard, and the save is written exactly as
 * before whatever this says. It exists so a caller learns WHY a write looked the
 * way it did - above all so a CONFLICT can never pass silently (TASK.md §12).
 */
export interface SaveVerdict {
  classification: SaveClassification;
  /** A stable machine token from dedup.ts's DEDUP_REASONS. Never prose. */
  reason: string;
  /** The stored record the classifier matched, or null. */
  match_id: string | null;
  /** Every stored record that provably contradicts this save. */
  conflicts: SaveConflictReport[];
  /** How many live same-scope rows the classifier actually saw. */
  inspected: number;
}

export interface SaveRecordResult {
  record: StoredRecord;
  /** Id of the record this one superseded, if any. */
  superseded: string | null;
  /** True when an identical record already existed and NOTHING was written. */
  deduplicated: boolean;
  /** R3c: the 2.0 advisory verdict. It never decides whether anything is written. */
  verdict: SaveVerdict;
}

/**
 * R3c. How many live same-scope rows the pre-save classifier is shown.
 *
 * Bounded for the same reason the candidate pool is: the classifier compares the
 * incoming claim against everything it is given, so an unbounded read would make
 * one `memory_save` cost a full table scan of the project. Newest first
 * (`updated_at DESC, rowid DESC`), which is both the useful order and a
 * deterministic one - two identical calls see the same set.
 *
 * A record outside this window is invisible to the VERDICT only. It is still a
 * normal row: nothing is skipped, no write is suppressed, and `inspected` is
 * reported so a caller can see how much the classifier actually weighed.
 */
export const SAVE_VERDICT_PROBE_LIMIT = 200;

/** The synthetic id the incoming save carries while findConflicts compares it. */
const INCOMING_SAVE_ID = "incoming_save";

/**
 * R3c. The live, same-scope rows one save is classified against.
 *
 * "Live" is spelled out rather than left to the reader: `superseded_by IS NULL`
 * AND `status <> 'SUPERSEDED'`. Both matter, because records.ts sets status
 * SUPERSEDED inside the same transaction that fills `superseded_by`, and a
 * hand-restored row can carry one without the other. History is not a current
 * claim and must never classify a save.
 */
function verdictScope(db: DatabaseSync, project: string, kind: string): DedupCandidate[] {
  const rows = db
    .prepare(
      `SELECT id, title, body, kind, project, status FROM records
       WHERE project = ? AND kind = ? AND superseded_by IS NULL AND status <> 'SUPERSEDED'
       ORDER BY updated_at DESC, rowid DESC
       LIMIT ?`,
    )
    .all(project, kind, SAVE_VERDICT_PROBE_LIMIT) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    id: String(row["id"]),
    title: String(row["title"]),
    body: String(row["body"]),
    kind: String(row["kind"]),
    project: String(row["project"]),
    status: String(row["status"]),
  }));
}

/**
 * R3c. The pre-save verdict, computed from the rows that are live RIGHT NOW.
 *
 * Two deterministic detectors run over the same input:
 *
 *  - `classifySave` (dedup.ts) decides CREATED / UNCHANGED / SUPERSEDE /
 *    CONFLICT for the claim as a whole. It is the primary verdict.
 *  - `findConflicts` (conflict.ts) then enumerates every PAIR in the scope that
 *    provably contradicts, so the report names each stored record involved
 *    rather than only the one the classifier happened to reach first.
 *
 * The incoming save is given the synthetic id `incoming_save` so it can take part
 * in pair comparison, and only pairs that INCLUDE it are reported - the report is
 * about this save, not a census of the project's pre-existing disagreements.
 *
 * Nothing here throws and nothing here writes, so a detection problem can never
 * turn into a failed save.
 */
function verdictFor(
  db: DatabaseSync,
  input: { title: string; body: string; kind: string; project: string; status: string; supersedes: string | null },
): SaveVerdict {
  const scope = verdictScope(db, input.project, input.kind);

  const classified = classifySave({
    title: input.title,
    body: input.body,
    kind: input.kind,
    project: input.project,
    status: input.status,
    supersedes: input.supersedes,
    candidates: scope,
  });

  const withIncoming: ConflictInput[] = [
    {
      id: INCOMING_SAVE_ID,
      title: input.title,
      body: input.body,
      kind: input.kind,
      project: input.project,
      status: input.status,
    },
    ...scope,
  ];
  const pairs: ConflictPair[] = findConflicts(withIncoming);

  const conflicts: SaveConflictReport[] = [];
  for (const pair of pairs) {
    const other = pair.a === INCOMING_SAVE_ID ? pair.b : pair.b === INCOMING_SAVE_ID ? pair.a : null;
    if (other === null) continue;
    if (other === INCOMING_SAVE_ID) continue;
    const stored = scope.find((row) => row.id === other);
    if (stored === undefined) continue;
    conflicts.push({
      conflicting_record_id: other,
      reason: pair.reason,
      lexical: pair.lexical,
      project: stored.project,
      kind: stored.kind,
    });
  }

  return {
    classification: classified.classification,
    reason: classified.reason,
    match_id: classified.matchId,
    conflicts,
    inspected: scope.length,
  };
}

export interface UpdateRecordPatch {
  title?: string | undefined;
  body?: string | undefined;
  meta?: Record<string, unknown> | undefined;
  status?: string | undefined;
  evidence?: string | undefined;
}

/**
 * The one project name that holds GLOBAL knowledge: operational rules that are
 * true of every project (how this host behaves, what the tool chain is, which
 * failures recur). It is an ordinary `records.project` value, so writing into it
 * needs nothing new - `memory_save` already takes an explicit `project` - and
 * searching it is the only new thing `scope` adds.
 *
 * A hit from this project is identifiable without widening `SearchHit`: the hit
 * already carries `project`, and a caller compares it to this constant.
 */
export const GLOBAL_PROJECT = "OpenCode-Global";

/** What `memory_search` may be asked to search. "project" is the pre-existing behaviour. */
export const SEARCH_SCOPES = ["project", "global", "both"] as const;
export type SearchScope = (typeof SEARCH_SCOPES)[number];

export interface SearchParams {
  query: string;
  project?: string | undefined;
  kind?: string | undefined;
  limit?: number | undefined;
  include_superseded?: boolean | undefined;
  /**
   * Absent and "project" mean exactly the same thing and produce exactly the
   * SQL this function produced before the scope existed. "global" searches only
   * GLOBAL_PROJECT and ignores `project`. "both" searches `project` together
   * with GLOBAL_PROJECT, every project hit strictly before every global hit.
   */
  scope?: SearchScope | undefined;
}

/**
 * SPEC.md §6 hit shape. Exactly these keys, by construction: the row's `body`
 * is used to compute `excerpt` and then dropped, so a full body cannot leak
 * into a search result even by accident.
 */
export interface SearchHit {
  id: string;
  kind: string;
  title: string;
  status: RecordStatus;
  project: string;
  updated_at: string;
  excerpt: string;
}

export interface SearchResult {
  hits: SearchHit[];
  truncated: boolean;
}

/**
 * The ONE column list every `records` read in this file goes through.
 *
 * The thirteen v1 columns come first, in v1 order, and the two v2 columns are
 * APPENDED - so there is no second SELECT anywhere that could populate
 * `stability`/`source` for one query and forget them for the next. `rowToRecord`
 * refuses a row whose `stability` is missing or unknown, which turns "somebody
 * added a query that does not select the new columns" into a loud failure
 * instead of a silently 'normal' record.
 */
const ROW_COLUMNS =
  "id, kind, project, session_id, title, body, meta, status, supersedes, superseded_by, content_hash, created_at, updated_at, stability, source";

function rowToRecord(row: Record<string, unknown>): StoredRecord {
  let meta: Record<string, unknown> = {};
  const rawMeta = row["meta"];
  if (typeof rawMeta === "string" && rawMeta !== "") {
    try {
      const parsed: unknown = JSON.parse(rawMeta);
      if (isPlainObject(parsed)) meta = parsed;
    } catch {
      fail("META_CORRUPT", `record ${String(row["id"])} has a non-JSON meta column`, { id: row["id"] });
    }
  }
  const storedStatus = String(row["status"]);
  if (!isRecordStatus(storedStatus)) {
    fail("STATUS_CORRUPT", `record ${String(row["id"])} holds an unknown status ${JSON.stringify(storedStatus)}`, {
      id: row["id"],
      status: storedStatus,
    });
  }
  const errorMemoryMeta = meta["error_memory"];
  const legacyErrorMemory = String(row["kind"]) === "failure" && isPlainObject(errorMemoryMeta) && errorMemoryMeta["version"] === 1;
  const status = legacyErrorMemory && storedStatus === "PROVEN" ? "UNPROVEN" : storedStatus;
  // Same rule as `status` above, for the same reason: a value outside the closed
  // set is a fact about the FILE, not about this caller, and must not be smoothed
  // into a plausible value. `undefined` lands here too - that means the query did
  // not select the column at all, which is a bug worth failing on rather than
  // reporting as 'normal'.
  const stability = String(row["stability"]);
  if (!isStability(stability)) {
    fail(
      "STABILITY_CORRUPT",
      `record ${String(row["id"])} holds an unknown stability ${JSON.stringify(stability)}; allowed values are ${STABILITY_VALUES.join(", ")}`,
      { id: row["id"], stability },
    );
  }
  const rawSource = row["source"];
  const source = rawSource === null || rawSource === undefined ? null : String(rawSource);
  if (source !== null && !isRecordSource(source)) {
    fail(
      "SOURCE_CORRUPT",
      `record ${String(row["id"])} holds an unknown source ${JSON.stringify(source)}; allowed values are ${RECORD_SOURCES.join(", ")}`,
      { id: row["id"], source },
    );
  }
  return {
    id: String(row["id"]),
    kind: String(row["kind"]),
    project: String(row["project"]),
    session_id: row["session_id"] === null || row["session_id"] === undefined ? null : String(row["session_id"]),
    title: String(row["title"]),
    body: String(row["body"]),
    meta,
    status,
    supersedes: row["supersedes"] === null || row["supersedes"] === undefined ? null : String(row["supersedes"]),
    superseded_by:
      row["superseded_by"] === null || row["superseded_by"] === undefined ? null : String(row["superseded_by"]),
    content_hash: String(row["content_hash"]),
    created_at: String(row["created_at"]),
    updated_at: String(row["updated_at"]),
    stability,
    source,
  };
}

function selectRecord(db: DatabaseSync, id: string): StoredRecord | null {
  const row = db.prepare(`SELECT ${ROW_COLUMNS} FROM records WHERE id = ?`).get(id) as
    | Record<string, unknown>
    | undefined;
  return row === undefined ? null : rowToRecord(row);
}

/** Full record including the body. This is what memory_get returns. */
export function getRecord(db: DatabaseSync, id: string): StoredRecord | null {
  if (typeof id !== "string" || id.trim() === "") {
    fail("ID_REQUIRED", "id is required and must be a non-empty string");
  }
  return selectRecord(db, id);
}

function requireText(value: unknown, field: string, code: string): string {
  if (typeof value !== "string") {
    fail(code, `${field} is required and must be a string`, { field });
  }
  const trimmed = value.trim();
  if (trimmed === "") {
    fail(code, `${field} must not be empty`, { field });
  }
  return value;
}

/** Validate the fields every stored record needs, independently of status rules. */
function validateCommon(input: { title: unknown; body: unknown; project: unknown; kind: string }): void {
  const title = requireText(input.title, "title", "TITLE_REQUIRED");
  const titleChars = charCount(title);
  if (titleChars > TITLE_MAX_CHARS) {
    fail(
      "TITLE_TOO_LONG",
      `title is ${titleChars} characters; the maximum is ${TITLE_MAX_CHARS}. Shorten the title instead of storing a title that cannot be shown in search results.`,
      { chars: titleChars, max: TITLE_MAX_CHARS },
    );
  }
  requireText(input.body, "body", "BODY_REQUIRED");
  requireText(input.project, "project", "PROJECT_REQUIRED");
}

/**
 * Resolve `input.stability` to a stored value, or refuse it.
 *
 * Why an ABSENT stability is classified instead of being hardcoded to "normal":
 * a hardcoded default would be a lie about the majority of records. freshness.ts
 * already publishes one deterministic classifier over exactly the three fields a
 * save has in hand (kind, title, body), with a documented precedence, and ranking
 * multiplies by a stability factor computed from this same column. If the stored
 * value were a constant while the ranking-time value were the classifier's
 * verdict, the two would disagree for every record whose title or kind says
 * anything - a decision stored as "normal" and ranked as "durable". Running the
 * SAME function at write time makes the stored column the single source of truth
 * and keeps it honest: the classifier has no database, no clock and no randomness,
 * so the same save produces the same value forever, which is what makes v1 dedup
 * (§5) still work.
 *
 * A value that IS supplied is never overridden: the caller knows something the
 * classifier cannot see, and a value outside the closed set is refused rather
 * than repaired, because a silently repaired stability is a ranking decision made
 * by nobody.
 */
function resolveStability(input: {
  stability: string | undefined;
  kind: string;
  title: string;
  body: string;
}): Stability {
  const supplied = input.stability;
  if (supplied === undefined || supplied === null || supplied === "") {
    return classifyStability({ kind: input.kind, title: input.title, body: input.body });
  }
  if (!isStability(supplied)) {
    fail(
      "STABILITY_INVALID",
      `unknown stability ${JSON.stringify(supplied)}; allowed values are ${STABILITY_VALUES.join(", ")}. Omit it to let the deterministic classifier decide. Nothing was written.`,
      { stability: supplied, allowed: [...STABILITY_VALUES] },
    );
  }
  return supplied;
}

/**
 * Resolve `input.source` to a stored value, or refuse it.
 *
 * null means "not recorded" and stays the default: see RECORD_SOURCES. An empty
 * string is treated as "not supplied", exactly as `session_id` is handled in
 * saveRecord, because an MCP client that sends an empty optional string meant
 * "nothing to say", not "a source called the empty string".
 */
function resolveSource(source: string | undefined): string | null {
  if (source === undefined || source === null || source === "") return null;
  if (!isRecordSource(source)) {
    fail(
      "SOURCE_INVALID",
      `unknown source ${JSON.stringify(source)}; allowed values are ${RECORD_SOURCES.join(", ")}. Omit it to record no provenance. Nothing was written.`,
      { source, allowed: [...RECORD_SOURCES] },
    );
  }
  return source;
}

/**
 * Merge caller meta with the evidence fields the storage layer owns, so
 * `evidence` / `evidence_kind` cannot be spoofed out of existence by a later
 * write of the same key.
 */
function buildMeta(
  meta: Record<string, unknown> | undefined,
  evidence: string | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(meta ?? {}) };
  if (typeof evidence === "string" && evidence.trim() !== "") {
    out["evidence"] = evidence;
  }
  return out;
}

/**
 * Content of a record for hashing purposes: content only, no bookkeeping.
 *
 * R2: `stability` is part of the hash. Two records that differ ONLY in stability
 * are different claims - "this is permanent" and "this expires in a sprint" are
 * not the same memory, and collapsing them would make the survivor's class a
 * function of which one happened to be saved first. Dedup is keyed on
 * project + kind + content_hash, so without stability in the hash the dedup probe
 * would return the wrong class for the second record.
 *
 * `source` is NOT part of the hash, and that asymmetry is deliberate: stability
 * is a property OF the claim, provenance is a property of the PATH it arrived by.
 * Including `source` would mean the same knowledge stops deduplicating the moment
 * it is also written by a migration, which is the opposite of what dedup is for.
 * It belongs with created_at/updated_at in the "bookkeeping, not content" half of
 * this function.
 */
function hashableContent(fields: {
  kind: string;
  project: string;
  session_id: string | null;
  title: string;
  body: string;
  meta: Record<string, unknown>;
  status: string;
  stability: Stability;
}): Record<string, unknown> {
  return {
    kind: fields.kind,
    project: fields.project,
    session_id: fields.session_id,
    title: fields.title,
    body: fields.body,
    meta: fields.meta,
    status: fields.status,
    stability: fields.stability,
  };
}

function findByContentHash(db: DatabaseSync, project: string, hash: string, kind: string): StoredRecord | null {
  const row = db
    .prepare(
      `SELECT ${ROW_COLUMNS} FROM records
       WHERE project = ? AND kind = ? AND content_hash = ?
         AND superseded_by IS NULL AND status <> 'SUPERSEDED'
       ORDER BY rowid DESC LIMIT 1`,
    )
    .get(project, kind, hash) as Record<string, unknown> | undefined;
  return row === undefined ? null : rowToRecord(row);
}

/**
 * Insert a row and mark the record it supersedes, in ONE transaction.
 *
 * Either both halves land or neither does: the new row carries `supersedes`
 * and the old row carries `superseded_by` + status SUPERSEDED, or the old row
 * is left exactly as it was. The caller must already be inside withTransaction.
 */
function insertAndSupersede(
  db: DatabaseSync,
  fields: {
    id: string;
    kind: string;
    project: string;
    session_id: string | null;
    title: string;
    body: string;
    meta: Record<string, unknown>;
    status: string;
    content_hash: string;
    supersedes: string | null;
    stability: Stability;
    source: string | null;
    now: string;
  },
): StoredRecord | null {
  // The two v2 columns are named explicitly rather than left to their defaults,
  // because saveRecord already decided both values (the classifier or the
  // caller's declaration, and "not recorded") and a DEFAULT would throw that
  // decision away.
  db.prepare(
    `INSERT INTO records
       (id, kind, project, session_id, title, body, meta, status, supersedes, superseded_by, content_hash, stability, source, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
  ).run(
    fields.id,
    fields.kind,
    fields.project,
    fields.session_id,
    fields.title,
    fields.body,
    JSON.stringify(fields.meta),
    fields.status,
    fields.supersedes,
    fields.content_hash,
    fields.stability,
    fields.source,
    fields.now,
    fields.now,
  );

  if (fields.supersedes !== null) {
    const result = db
      .prepare(
        `UPDATE records SET superseded_by = ?, status = 'SUPERSEDED', updated_at = ?
         WHERE id = ? AND superseded_by IS NULL`,
      )
      .run(fields.id, fields.now, fields.supersedes);
    if (Number(result.changes) !== 1) {
      fail(
        "ALREADY_SUPERSEDED",
        `record ${fields.supersedes} could not be superseded; it already points at another record. Nothing was written.`,
        { supersedes: fields.supersedes, newId: fields.id },
      );
    }
  }

  const record = selectRecord(db, fields.id);
  if (record === null) {
    fail("INSERT_INVISIBLE", `record ${fields.id} was not readable immediately after insert`, { id: fields.id });
  }
  return record;
}

/** Keep v3 lifecycle projections in step with an explicit supersede. */
function projectSupersedeLifecycle(db: DatabaseSync, replacementId: string, targetId: string, now: string): void {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('record_meta','record_links')")
    .all() as Array<{ name: string }>;
  const names = new Set(tables.map((row) => String(row.name)));
  if (!names.has("record_meta") || !names.has("record_links")) return;

  for (const id of [replacementId, targetId]) {
    db.prepare(
      `INSERT OR IGNORE INTO record_meta
         (record_id,last_verified_at,valid_from,valid_until,importance,declared_confidence,lifecycle_status,tier,canonical_id,cluster_id)
       VALUES (?,NULL,NULL,NULL,0.5,0.5,'ACTIVE','L1',?,?)`,
    ).run(id, id, id);
  }
  db.prepare("UPDATE record_meta SET lifecycle_status='SUPERSEDED' WHERE record_id=?").run(targetId);
  db.prepare(
    `INSERT INTO record_links(from_id,to_id,relation,reason,created_at)
     VALUES(?,?,?,?,?) ON CONFLICT(from_id,to_id,relation) DO UPDATE SET reason=excluded.reason`,
  ).run(replacementId, targetId, "SUPERSEDES", "explicit record supersede", now);
}

/**
 * Save a durable record (fact/decision/constraint/failure/fix).
 *
 * - `kind: 'snapshot'` is rejected here: snapshots must go through
 *   snapshot.ts so the §4 document is always validated before it is stored.
 * - An identical, non-superseded record (same project, kind and content hash)
 *   is NOT written again; the existing row is returned with deduplicated=true.
 *   Same rule as §5 snapshot dedup, applied to the shared table.
 * - `supersedes` OUTRANKS that dedup. `hashableContent` excludes it on
 *   purpose, so a dedup probe can match the TARGET'S OWN row; returning
 *   there would report success while leaving the target live. When a target
 *   is supplied the write always happens. If the identical content belongs
 *   to a DIFFERENT live record the call is refused with
 *   SUPERSEDES_CONTENT_CONFLICT rather than silently dropped.
 * - Timestamps are generated once and reused for created_at/updated_at.
 */
export function saveRecord(db: DatabaseSync, input: SaveRecordInput): SaveRecordResult {
  if (typeof input !== "object" || input === null) {
    fail("SAVE_INPUT_INVALID", "saveRecord requires an input object");
  }
  if (input.kind === "snapshot") {
    fail(
      "SNAPSHOT_REQUIRES_SNAPSHOT_API",
      "kind='snapshot' must be written through createSnapshot so the 12-field snapshot document is validated; use memory_snapshot, not memory_save",
      { kind: input.kind },
    );
  }
  if (!(DIRECT_SAVE_KINDS as readonly string[]).includes(String(input.kind))) {
    fail(
      "KIND_INVALID",
      `unknown kind ${JSON.stringify(input.kind)}; allowed kinds are ${DIRECT_SAVE_KINDS.join(", ")} (snapshot is written by createSnapshot)`,
      { kind: input.kind },
    );
  }
  validateCommon(input);

  // R2: both v2 fields are resolved BEFORE the dedup probe and before the
  // transaction, so an invalid value is refused with nothing written, and so the
  // hash below sees the same stability the row will be written with.
  const stability = resolveStability({
    stability: input.stability,
    kind: String(input.kind),
    title: input.title,
    body: input.body,
  });
  const source = resolveSource(input.source);

  const meta = buildMeta(input.meta, input.evidence);
  const project = String(input.project).trim();

  // Resolve the supersede target BEFORE deciding status: §7 needs its status.
  let supersedesId: string | null = null;
  let supersedesStatus: string | null = null;
  if (input.supersedes !== undefined && input.supersedes !== null) {
    if (typeof input.supersedes !== "string" || input.supersedes.trim() === "") {
      fail("SUPERSEDES_INVALID", "supersedes must be a record id string when supplied");
    }
    const target = selectRecord(db, input.supersedes);
    if (target === null) {
      fail("SUPERSEDES_UNKNOWN", `supersedes names ${input.supersedes}, which is not in this database`, {
        supersedes: input.supersedes,
      });
    }
    if (target.superseded_by !== null) {
      fail(
        "ALREADY_SUPERSEDED",
        `record ${target.id} is already superseded by ${target.superseded_by}; supersede that record instead. Nothing was written.`,
        { supersedes: target.id, superseded_by: target.superseded_by },
      );
    }
    if (target.project !== project || target.kind !== String(input.kind)) {
      fail(
        "SUPERSEDES_SCOPE_MISMATCH",
        `record ${target.id} belongs to project ${target.project} and kind ${target.kind}; a replacement must keep the same project and kind`,
        { supersedes: target.id, target_project: target.project, project, target_kind: target.kind, kind: input.kind },
      );
    }
    supersedesId = target.id;
    supersedesStatus = target.status;
  }

  const decision = assertStatus({
    status: input.status,
    evidence: input.evidence,
    meta,
    supersedesId,
    supersedesStatus,
  });

  const sessionId =
    input.session_id === undefined || input.session_id === null || input.session_id === ""
      ? null
      : String(input.session_id);

  // R3c: the 2.0 verdict is computed HERE - after the status is resolved, before
  // the dedup probe and before the transaction - so it describes the claim as it
  // will be written, and so a detection problem can never leave a half-written
  // save behind. It reads; it decides nothing. The v1 hash guard immediately
  // below still has the last word on whether anything is written.
  const verdict = verdictFor(db, {
    title: input.title,
    body: input.body,
    kind: String(input.kind),
    project,
    status: decision.status,
    supersedes: supersedesId,
  });

  const hash = contentHash(
    hashableContent({
      kind: String(input.kind),
      project,
      session_id: sessionId,
      title: input.title,
      body: input.body,
      meta,
      status: decision.status,
      stability,
    }),
    RECORD_HASH_IGNORED_KEYS,
  );

  const existing = findByContentHash(db, project, hash, String(input.kind));
  if (existing !== null) {
    // An explicit `supersedes` is a REQUESTED TRANSITION, not a second
    // request to store the same bytes, so the dedup economy may not swallow
    // it. Returning `superseded: null` from here is the silent-no-op defect:
    // the call reports success and the target is never retired.
    if (supersedesId === null) {
      // v1's exact-hash economy is UNCHANGED and still decides this branch: an
      // identical, non-superseded record is not written again. The verdict rides
      // along because a caller asking "did my save change anything?" deserves
      // the same reason whether the answer came from the hash or the classifier.
      return { record: existing, superseded: null, deduplicated: true, verdict };
    }
    if (existing.id !== supersedesId) {
      // Genuinely unresolvable: the identical content is a DIFFERENT live
      // record, so inserting would leave two live rows on one content hash
      // and break the very invariant findByContentHash relies on. Refuse.
      fail(
        "SUPERSEDES_CONTENT_CONFLICT",
        `cannot supersede ${supersedesId} with this content: record ${existing.id} already stores identical content in project ${project} (kind ${String(input.kind)}, content_hash ${hash}) and is not the record being superseded. Supersede ${existing.id} instead, change the content, or delete the duplicate. Nothing was written.`,
        {
          supersedes: supersedesId,
          conflicting: existing.id,
          project,
          kind: String(input.kind),
          content_hash: hash,
        },
      );
    }
    // existing.id === supersedesId: the caller is retiring a record with
    // content identical to its replacement. The insert still runs, so the
    // target really does become SUPERSEDED, and exactly one live row keeps
    // this hash.
  }

  const now = isoTimestamp();
  const id = newRecordId();
  return withTransaction(db, () => {
    insertAndSupersede(db, {
      id,
      kind: String(input.kind),
      project,
      session_id: sessionId,
      title: input.title,
      body: input.body,
      meta,
      status: decision.status,
      content_hash: hash,
      supersedes: supersedesId,
      stability,
      source,
      now,
    });
    if (supersedesId !== null) projectSupersedeLifecycle(db, id, supersedesId, now);
    const record = selectRecord(db, id);
    if (record === null) {
      fail("INSERT_INVISIBLE", `record ${id} was not readable immediately after insert`, { id });
    }
    const change = appendChange(db, record, "CREATE");
    recordDependencyMutationIfAvailable(db, {
      eventId: `record:${change.event_id}`,
      project: record.project,
      scope: "project",
      type: "record",
      id: record.id,
      operation: "CREATE",
      payload: { content_hash: record.content_hash, status: record.status, updated_at: record.updated_at },
      at: change.created_at,
    });
    // Retrieval/ranking depends on the complete live record set for the
    // project. Advance one project-level source revision in the same
    // transaction so a stage memo can safely detect a new or removed match
    // without treating evidence-only changes as a corpus rebuild.
    recordDependencyMutationIfAvailable(db, {
      eventId: `project:${change.event_id}`,
      project: record.project,
      scope: "project",
      type: "project",
      id: "records",
      operation: "UPDATE",
      payload: { record_id: record.id, operation: "CREATE", updated_at: record.updated_at },
      at: change.created_at,
    });
    if (supersedesId !== null) {
      recordDependencyMutationIfAvailable(db, {
        eventId: `record:${change.event_id}:superseded:${supersedesId}`,
        project: record.project,
        scope: "project",
        type: "record",
        id: supersedesId,
        operation: "UPDATE",
        payload: { status: "SUPERSEDED", superseded_by: record.id, updated_at: now },
        at: change.created_at,
      });
      recordDependencyMutationIfAvailable(db, {
        eventId: `relation:${change.event_id}:supersedes:${record.id}:${supersedesId}`,
        project: record.project,
        scope: "project",
        type: "relation",
        id: `${record.id}:${supersedesId}:SUPERSEDES`,
        operation: "CREATE",
        payload: { from_id: record.id, to_id: supersedesId, relation: "SUPERSEDES" },
        at: change.created_at,
      });
    }
    return { record, superseded: supersedesId, deduplicated: false, verdict };
  });
}

/**
 * Edit an existing record in place.
 *
 * Superseded records are immutable (history is kept, SPEC.md §6.1), and a
 * status change goes through exactly the same §7 rules as a save.
 */
export function updateRecord(db: DatabaseSync, id: string, patch: UpdateRecordPatch): StoredRecord {
  const current = getRecord(db, id);
  if (current === null) {
    fail("RECORD_NOT_FOUND", `no record with id ${id}`, { id });
  }
  if (current.superseded_by !== null) {
    fail(
      "RECORD_SUPERSEDED_IMMUTABLE",
      `record ${id} is superseded by ${current.superseded_by} and is immutable; superseding history is kept, not rewritten`,
      { id, superseded_by: current.superseded_by },
    );
  }
  if (typeof patch !== "object" || patch === null || Object.keys(patch).length === 0) {
    fail("PATCH_EMPTY", "updateRecord requires at least one field to change");
  }

  const nextTitle = patch.title === undefined ? current.title : patch.title;
  const nextBody = patch.body === undefined ? current.body : patch.body;
  validateCommon({ title: nextTitle, body: nextBody, project: current.project, kind: current.kind });

  const nextMeta =
    patch.meta === undefined && patch.evidence === undefined
      ? current.meta
      : buildMeta({ ...current.meta, ...(patch.meta ?? {}) }, patch.evidence);

  const decision = assertStatus({
    status: patch.status === undefined ? current.status : patch.status,
    evidence: patch.evidence ?? (typeof nextMeta["evidence"] === "string" ? (nextMeta["evidence"] as string) : undefined),
    meta: nextMeta,
  });

  const now = isoTimestamp();
  return withTransaction(db, () => {
    db.prepare(
      `UPDATE records SET title = ?, body = ?, meta = ?, status = ?, content_hash = ?, updated_at = ? WHERE id = ?`,
    ).run(
      nextTitle,
      nextBody,
      JSON.stringify(nextMeta),
      decision.status,
      contentHash(
        hashableContent({
          kind: current.kind,
          project: current.project,
          session_id: current.session_id,
          title: nextTitle,
          body: nextBody,
          meta: nextMeta,
          status: decision.status,
          // An update changes content, not classification: the record keeps the
          // stability it was saved with. Patch carries no stability field, so
          // there is nothing here that could silently reclassify a record - and
          // re-running the classifier over an EDITED title would make the same
          // record's class depend on how much of it someone retyped.
          stability: current.stability,
        }),
        RECORD_HASH_IGNORED_KEYS,
      ),
      now,
      current.id,
    );
    const updated = selectRecord(db, current.id);
    if (updated === null) {
      fail("RECORD_VANISHED", `record ${current.id} disappeared during update`, { id: current.id });
    }
    const change = appendChange(db, updated, "UPDATE");
    recordDependencyMutationIfAvailable(db, {
      eventId: `record:${change.event_id}`,
      project: updated.project,
      scope: "project",
      type: "record",
      id: updated.id,
      operation: "UPDATE",
      payload: { content_hash: updated.content_hash, status: updated.status, superseded_by: updated.superseded_by, updated_at: updated.updated_at },
      at: change.created_at,
    });
    recordDependencyMutationIfAvailable(db, {
      eventId: `project:${change.event_id}`,
      project: updated.project,
      scope: "project",
      type: "project",
      id: "records",
      operation: "UPDATE",
      payload: { record_id: updated.id, operation: "UPDATE", updated_at: updated.updated_at },
      at: change.created_at,
    });
    return updated;
  });
}

/** The newest non-superseded snapshot of a project, or null. */
export function latestSnapshot(db: DatabaseSync, project: string): StoredRecord | null {
  const row = db
    .prepare(
      `SELECT ${ROW_COLUMNS} FROM records
       WHERE kind = 'snapshot' AND project = ? AND superseded_by IS NULL AND status <> 'SUPERSEDED'
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(project) as Record<string, unknown> | undefined;
  return row === undefined ? null : rowToRecord(row);
}

/**
 * Clamp a requested limit into [1, SEARCH_LIMIT_MAX], defaulting to 5.
 * SPEC.md §6: "limit defaults to 5, is capped at 20".
 */
export function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined || limit === null) return SEARCH_LIMIT_DEFAULT;
  if (typeof limit !== "number" || !Number.isFinite(limit)) {
    fail("LIMIT_INVALID", `limit must be a finite number, received ${JSON.stringify(limit)}`, { limit });
  }
  const truncated = Math.trunc(limit);
  if (truncated < 1) return 1;
  if (truncated > SEARCH_LIMIT_MAX) return SEARCH_LIMIT_MAX;
  return truncated;
}

/**
 * `scope` -> the canonical search scope.
 *
 * Absent is "project", which is the whole pre-existing behaviour; an unknown
 * value is refused rather than quietly treated as "project", because a caller
 * that asked for the global scope and silently got its own project back would
 * believe the wrong thing (SPEC 9 item 15).
 *
 * R3c: EXPORTED, because it carries an error code and a message. R3a had to
 * reproduce this function verbatim inside retrieval.ts, since records.ts was
 * outside its scope - which produced two copies of a function that decides what
 * a caller is told when it asks for the wrong thing. There is now exactly one.
 */
export function resolveSearchScope(scope: unknown): SearchScope {
  if (scope === undefined || scope === null) return "project";
  if (!(SEARCH_SCOPES as readonly string[]).includes(String(scope))) {
    fail("SCOPE_INVALID", `unknown scope ${JSON.stringify(scope)}; allowed scopes are ${SEARCH_SCOPES.join(", ")}`, {
      scope,
    });
  }
  return String(scope) as SearchScope;
}

/**
 * Render a string as a SQLite text literal.
 *
 * Needed because SQLite will not take a bound parameter in ORDER BY, and the
 * scope ordering has to name the caller's own project there. SQLite string
 * literals understand no escape character, so doubling the single quote is the
 * complete and correct escape: a project called `a' OR '1'='1` becomes
 * `'a'' OR ''1''=''1'`, which compares equal to itself and nothing else. No raw
 * caller value is ever concatenated into SQL unescaped.
 *
 * R3c: EXPORTED for the same reason as resolveSearchScope - one implementation
 * of the one escape this package has. R3a also needed it in retrieval.ts and
 * copied it; the copy is gone.
 */
export function sqlTextLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Full-text search over title+body (FTS5), project/kind filtered, never
 * returning a body: each hit carries at most a 200-char `excerpt`.
 *
 * `truncated` is true when more rows matched than the limit allows, so the
 * caller can say so instead of pretending the list was complete.
 *
 * Scope, added on top of the behaviour above without changing any of it:
 *  - absent / "project": untouched. Identical WHERE clause, identical
 *    `ORDER BY rank`, identical binding order.
 *  - "global": `project = GLOBAL_PROJECT` only. A caller `project` is IGNORED
 *    rather than refused, because asking for the global scope explicitly and
 *    then being refused over a leftover argument would be a worse answer than
 *    searching what was asked for; every hit still reports its own `project`.
 *  - "both": `project = <caller project> OR project = GLOBAL_PROJECT`, ordered
 *    so that EVERY project hit precedes EVERY global hit and FTS rank orders
 *    each group internally. It needs a `project`: without one there is no
 *    "current project" to put in front of the global rows, and guessing one
 *    would silently change what a caller sees, so it is refused.
 */
export function searchRecords(db: DatabaseSync, params: SearchParams): SearchResult {
  if (typeof params !== "object" || params === null) {
    fail("SEARCH_PARAMS_INVALID", "searchRecords requires a params object");
  }
  if (typeof params.query !== "string" || params.query.trim() === "") {
    fail("QUERY_REQUIRED", "query is required and must be a non-empty string");
  }
  if (params.kind !== undefined && !(RECORD_KINDS as readonly string[]).includes(String(params.kind))) {
    fail("KIND_INVALID", `unknown kind ${JSON.stringify(params.kind)}; allowed kinds are ${RECORD_KINDS.join(", ")}`, {
      kind: params.kind,
    });
  }

  const scope = resolveSearchScope(params.scope);
  const project = params.project === undefined || params.project === null ? undefined : String(params.project);
  if (scope === "both" && project === undefined) {
    fail(
      "SCOPE_PROJECT_REQUIRED",
      `scope="both" searches the project of the calling session together with ${GLOBAL_PROJECT}, so it cannot be resolved without a project. Pass project, or use scope="project" / scope="global".`,
      { scope, project: null },
    );
  }

  const limit = normalizeLimit(params.limit);
  const match = toFtsMatchExpression(params.query);
  if (match === null) {
    // No searchable term (e.g. "????"): an honest empty result, not an error.
    return { hits: [], truncated: false };
  }

  const where: string[] = ["records_fts MATCH ?"];
  const bindings: Array<string | number> = [match];
  if (scope === "global") {
    where.push("r.project = ?");
    bindings.push(GLOBAL_PROJECT);
  } else if (scope === "both") {
    where.push("(r.project = ? OR r.project = ?)");
    bindings.push(project as string, GLOBAL_PROJECT);
  } else if (project !== undefined) {
    where.push("r.project = ?");
    bindings.push(project);
  }
  if (params.kind !== undefined && params.kind !== null) {
    where.push("r.kind = ?");
    bindings.push(String(params.kind));
  }
  if (params.include_superseded !== true) {
    where.push("r.superseded_by IS NULL");
  }
  // limit+1 rows: the extra row is what proves truncation.
  bindings.push(limit + 1);

  // Only the "both" ordering needs the project in the ORDER BY, because that is
  // the only scope whose two groups may interleave. Every other scope keeps the
  // plain `ORDER BY rank` this function has always emitted.
  const orderBy =
    scope === "both" ? `CASE WHEN r.project = ${sqlTextLiteral(project as string)} THEN 0 ELSE 1 END, rank` : "rank";

  const rows = db
    .prepare(
      `SELECT r.id AS id, r.kind AS kind, r.title AS title, r.status AS status,
              r.project AS project, r.updated_at AS updated_at, r.body AS body,
              bm25(records_fts) AS rank
       FROM records_fts
       JOIN records r ON r.rowid = records_fts.rowid
       WHERE ${where.join(" AND ")}
       ORDER BY ${orderBy}
       LIMIT ?`,
    )
    .all(...bindings) as Array<Record<string, unknown>>;

  const truncated = rows.length > limit;
  const kept = truncated ? rows.slice(0, limit) : rows;

  const hits: SearchHit[] = kept.map((row) => ({
    id: String(row["id"]),
    kind: String(row["kind"]),
    title: String(row["title"]),
    status: String(row["status"]) as RecordStatus,
    project: String(row["project"]),
    updated_at: String(row["updated_at"]),
    // The body is read here and dropped: it never reaches the caller.
    excerpt: excerpt(String(row["body"]), params.query),
  }));

  return { hits, truncated };
}

export interface DeleteRecordOptions {
  /**
   * Allow deleting a record that is part of a supersede chain, and allow
   * deleting snapshots. TASK.md "DATABASE CLEANUP" asks for maintenance that can remove
   * junk but SPEC.md §6.1 says not to destroy historical snapshots without need, so
   * both are refused unless the caller says so explicitly.
   */
  force?: boolean | undefined;
}

/**
 * Delete one record. The FTS5 index is updated by the AFTER DELETE trigger, so
 * the record's text stops matching immediately.
 *
 * Refused by default when another row points at this one through
 * `supersedes` / `superseded_by`, because that would silently break the chain;
 * `force: true` clears those references first, which keeps the database
 * consistent instead of leaving a dangling link.
 */
export function deleteRecord(db: DatabaseSync, id: string, options: DeleteRecordOptions = {}): StoredRecord {
  const record = getRecord(db, id);
  if (record === null) {
    fail("RECORD_NOT_FOUND", `no record with id ${id}`, { id });
  }
  if (record.kind === "snapshot" && options.force !== true) {
    fail(
      "SNAPSHOT_DELETE_REQUIRES_FORCE",
      `record ${id} is a snapshot; snapshots are project history. Pass force to delete it anyway.`,
      { id, kind: record.kind },
    );
  }

  const referrers = db
    .prepare(
      "SELECT id FROM records WHERE (supersedes = ? OR superseded_by = ?) AND id <> ?",
    )
    .all(id, id, id) as Array<{ id: string }>;
  if (referrers.length > 0 && options.force !== true) {
    fail(
      "RECORD_REFERENCED",
      `record ${id} is referenced by ${referrers.map((r) => r.id).join(", ")}. Supersede it instead of deleting it, or pass force.`,
      { id, referencedBy: referrers.map((r) => r.id) },
    );
  }

  return withTransaction(db, () => {
    if (referrers.length > 0) {
      db.prepare("UPDATE records SET supersedes = NULL WHERE supersedes = ?").run(id);
      db.prepare("UPDATE records SET superseded_by = NULL WHERE superseded_by = ?").run(id);
    }
    db.prepare("DELETE FROM records WHERE id = ?").run(id);
    const change = appendChange(db, record, "DELETE");
    recordDependencyMutationIfAvailable(db, {
      eventId: `record:${change.event_id}`,
      project: record.project,
      scope: "project",
      type: "record",
      id: record.id,
      operation: "DELETE",
      payload: { content_hash: record.content_hash, status: "DELETED", updated_at: change.created_at },
      at: change.created_at,
    });
    recordDependencyMutationIfAvailable(db, {
      eventId: `project:${change.event_id}`,
      project: record.project,
      scope: "project",
      type: "project",
      id: "records",
      operation: "UPDATE",
      payload: { record_id: record.id, operation: "DELETE", updated_at: change.created_at },
      at: change.created_at,
    });
    return record;
  });
}
