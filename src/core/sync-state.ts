/**
 * Local sync-state accessors (TASK Phase 2, Phase 10, Phase 11, Phase 12).
 *
 * The ONLY module that reads or writes `central_sync_state` and
 * `local_memory_state`. Both tables exist to make one guarantee cheap to keep:
 *
 *   A central memory is projected into the local `records` table AT MOST ONCE per
 *   real change, no matter how many times its event is delivered.
 *
 * Delivery is at-least-once (TASK Phase 6 - the contract explicitly rules out
 * network-level exactly-once). Exactly-once EFFECT is achieved by making every
 * write idempotent, and the state in these tables is what a write consults to
 * decide whether it would change anything. Concretely, a worker that commits
 * locally and then dies before its ACK re-reads the same batch on restart and
 * finds `content_hash` already equal and `remote_version` not greater, so the
 * second application is a no-op instead of a duplicate row.
 *
 * That guarantee only holds if the comparison is done against COMMITTED state
 * inside the same transaction as the write. Hence every mutator here takes the
 * caller's `DatabaseSync` and runs inside `withTransaction`, and no function in
 * this module opens its own connection.
 *
 * SEQ IS TEXT, ALWAYS
 * -------------------
 * `last_seq` mirrors the remote SQLite change-log cursor, whose range
 * exceeds `Number.MAX_SAFE_INTEGER`. Arithmetic on it therefore happens in
 * `BigInt` and only inside `nextSeqText` / `isSeqAfter`. Nothing else in the
 * codebase may do `Number(lastSeq) + 1`; that is precisely the lossy conversion
 * that would make the cursor drift from the outbox without any error being
 * raised. `textToBigSeq` is the single conversion point and it rejects
 * anything that is not a plain run of digits.
 */

import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";

import { isoTimestamp } from "./text.ts";
import { withTransaction } from "./store.ts";

/* ========================================================================== */
/* Vocabulary                                                                   */
/* ========================================================================== */

/**
 * Coarse health of the sync loop, as opposed to the CACHE freshness of an
 * individual read (`FRESH`/`STALE`/`MISSING` in `src/sync/cache.ts`).
 *
 * These answer "how is the replication loop doing", not "is this answer
 * current". Keeping them separate is deliberate: a stale read served from a
 * perfectly healthy local projection is a normal, expected outcome of
 * deliberately keeping the remote SQLite store out of the local write hot path, and
 * reporting it as `DEGRADED` would train operators to ignore the field.
 *
 * - `IDLE`       - the loop has never run, or was stopped cleanly.
 * - `BOOTSTRAP`  - a full rebuild is in progress, not incremental catch-up.
 * - `SYNCING`    - an incremental run is in flight.
 * - `HEALTHY`    - the last run applied events and the cursor is current.
 * - `DEGRADED`   - running, but serving stale reads or skipping work (gap, hash
 *                  mismatch, repeated failures) - visible, not hidden.
 * - `ERROR`      - the last run failed outright; `error_code` says why.
 */
export const SYNC_STATES = ["IDLE", "SYNCING", "HEALTHY", "DEGRADED", "ERROR", "BOOTSTRAP"] as const;
export type SyncState = (typeof SYNC_STATES)[number];

/** One memory's local projection state. */
export const PROJECTION_STATES = [
  /** Local row reflects the central row. The only steady-state value. */
  "PROJECTED",
  /** Central says deleted; tombstone applied, local row archived not destroyed. */
  "DELETED",
  /** Local row was created here and has not yet been pushed upstream. */
  "LOCAL_ONLY",
  /** Local and central disagree and a human/verify pass is needed. */
  "DIVERGED",
  /** Applying the event failed; the transaction rolled back, cursor not advanced. */
  "FAILED",
] as const;
export type ProjectionState = (typeof PROJECTION_STATES)[number];

/** Where a row's authority came from. `migrated` rows keep their original SQLite id. */
export const PROJECTION_ORIGINS = ["central", "migrated", "local"] as const;
export type ProjectionOrigin = (typeof PROJECTION_ORIGINS)[number];

export interface SyncStateRow {
  /** Always 1. Present as a column so the CHECK constraint is reachable. */
  singleton: number;
  agent_id: string;
  /** Highest outbox seq durably applied locally, as decimal TEXT. */
  last_seq: string;
  remote_schema: string | null;
  local_schema: string | null;
  sync_status: SyncState;
  last_sync_at: string | null;
  /** Central schema version string, e.g. `bb-central-1`. NOT a number. */
  remote_version: string | null;
  /** Digest over the local projection, for `bb_hash_mismatches`. */
  local_projection: string | null;
  content_hash: string | null;
  projected_at: string | null;
  error_code: string | null;
  updated_at: string;
}

export interface LocalMemoryStateRow {
  memory_id: string;
  local_record_id: string | null;
  content_hash: string;
  remote_version: number;
  local_version: number;
  sync_state: ProjectionState;
  origin: ProjectionOrigin;
  projected_at: string;
  last_seq: string | null;
}

/* ========================================================================== */
/* Sequence arithmetic - the ONLY place a seq becomes a number                 */
/* ========================================================================== */

/**
 * Parse a decimal seq into a `BigInt`.
 *
 * Strict on purpose. Accepting `""`, `" 42"`, `"0x2a"`, `"4.2"` or `"1e3"` would
 * mean the cursor had been written by something that is not this module, and the
 * resulting comparison would be wrong in a way that only shows up as a duplicate
 * row hours later. A throw here is loud and immediate.
 */
export function textToBigSeq(value: string): bigint {
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw new TypeError(`textToBigSeq: expected decimal digits, got ${JSON.stringify(value)}`);
  }
  return BigInt(value);
}

/** Render a seq as decimal TEXT for storage or for the wire. */
export function bigSeqToText(value: bigint): string {
  if (typeof value !== "bigint" || value < 0n) {
    throw new TypeError(`bigSeqToText: expected a non-negative bigint, got ${String(value)}`);
  }
  return value.toString(10);
}

/**
 * The seq that follows `lastSeq`. Deliberately string-in / string-out so no
 * caller is tempted to use `+`.
 */
export function nextSeqText(lastSeq: string): string {
  return bigSeqToText(textToBigSeq(lastSeq) + 1n);
}

/** Is `candidate` strictly newer than `base`? Order- and scale-independent. */
export function isSeqAfter(candidate: string, base: string): boolean {
  return textToBigSeq(candidate) > textToBigSeq(base);
}

/**
 * The seq at which a contiguous projection resumes, i.e. `lastSeq + 1`.
 *
 * Used for GAP DETECTION. The outbox assigns `seq` monotonically, so a batch
 * whose first event is beyond `lastSeq + 1` means events were lost between runs
 * (a compaction, a manual purge, a failed run that advanced a cursor it should
 * not have). Applying it anyway would leave a permanent hole, and every later
 * run would then compute a gap again. The applier stops and requires bootstrap.
 */
export function expectedNextSeq(lastSeq: string): string {
  return nextSeqText(lastSeq);
}

/** Largest of two seq strings. `null`/empty means "none yet", so `0` wins. */
export function maxSeqText(a: string | null | undefined, b: string | null | undefined): string {
  const left = a === null || a === undefined || a === "" ? "0" : a;
  const right = b === null || b === undefined || b === "" ? "0" : b;
  return textToBigSeq(left) >= textToBigSeq(right) ? left : right;
}

/* ========================================================================== */
/* Row decoding - SQLite is dynamically typed, the module contract is not      */
/* ========================================================================== */

function asString(value: unknown, field: string): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  throw new TypeError(`sync-state: column ${field} is ${typeof value}, expected text`);
}

function asNullableString(value: unknown, field: string): string | null {
  return value === null || value === undefined ? null : asString(value, field);
}

function asInteger(value: unknown, field: string): number {
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && /^-?\d+$/.test(value)) return Number(value);
  throw new TypeError(`sync-state: column ${field} is ${typeof value}, expected an integer`);
}

function asSyncState(value: unknown): SyncState {
  const raw = asString(value, "sync_status");
  if ((SYNC_STATES as readonly string[]).includes(raw)) return raw as SyncState;
  // An unknown status is a BUG in a writer, not a value to guess at. Throwing
  // keeps it from being silently downgraded to `IDLE`, which would hide a
  // failing sync loop behind a healthy-looking status.
  throw new TypeError(`sync-state: unknown sync_status ${JSON.stringify(raw)}`);
}

function decodeSyncStateRow(row: Record<string, unknown>): SyncStateRow {
  return {
    singleton: asInteger(row.singleton, "singleton"),
    agent_id: asString(row.agent_id, "agent_id"),
    last_seq: asString(row.last_seq, "last_seq"),
    remote_schema: asNullableString(row.remote_schema, "remote_schema"),
    local_schema: asNullableString(row.local_schema, "local_schema"),
    sync_status: asSyncState(row.sync_status),
    last_sync_at: asNullableString(row.last_sync_at, "last_sync_at"),
    remote_version: asNullableString(row.remote_version, "remote_version"),
    local_projection: asNullableString(row.local_projection, "local_projection"),
    content_hash: asNullableString(row.content_hash, "content_hash"),
    projected_at: asNullableString(row.projected_at, "projected_at"),
    error_code: asNullableString(row.error_code, "error_code"),
    updated_at: asString(row.updated_at, "updated_at"),
  };
}

function decodeProjectionRow(row: Record<string, unknown>): LocalMemoryStateRow {
  return {
    memory_id: asString(row.memory_id, "memory_id"),
    local_record_id: asNullableString(row.local_record_id, "local_record_id"),
    content_hash: asString(row.content_hash, "content_hash"),
    remote_version: asInteger(row.remote_version, "remote_version"),
    local_version: asInteger(row.local_version, "local_version"),
    sync_state: asString(row.sync_state, "sync_state") as ProjectionState,
    origin: asString(row.origin, "origin") as ProjectionOrigin,
    projected_at: asString(row.projected_at, "projected_at"),
    last_seq: asNullableString(row.last_seq, "last_seq"),
  };
}

/* ========================================================================== */
/* Agent identity                                                               */
/* ========================================================================== */

/**
 * Stable per-machine agent id.
 *
 * Derived from the local database path, NOT from a random value: the cursor row
 * lives IN the database, so a random id regenerated on every process start would
 * make `bb_agents` churn and would make "which machine is this row from?"
 * unanswerable from the data alone. Hashing the absolute path also keeps the
 * path itself - which can contain a username - out of a table that gets reported
 * on.
 */
export function deriveAgentId(dbPath: string): string {
  return "agent_" + createHash("sha256").update(dbPath, "utf8").digest("hex").slice(0, 16);
}

/* ========================================================================== */
/* Singleton sync state                                                         */
/* ========================================================================== */

const SELECT_SYNC_STATE = "SELECT * FROM central_sync_state WHERE singleton = 1";

/**
 * Read the singleton cursor row, creating it on first use.
 *
 * Lazy creation rather than seeding in the migration: the migration cannot know
 * the database path, and `agent_id` is derived from it. `INSERT OR IGNORE` plus
 * a re-SELECT makes this safe under concurrency - two callers racing here both
 * end up reading the same single row rather than one of them failing on the PK.
 */
export function readSyncState(db: DatabaseSync, agentId?: string): SyncStateRow {
  const existing = db.prepare(SELECT_SYNC_STATE).get() as Record<string, unknown> | undefined;
  if (existing) return decodeSyncStateRow(existing);
  const id = agentId ?? "agent_local";
  db.prepare(
    `INSERT OR IGNORE INTO central_sync_state
       (singleton, agent_id, last_seq, sync_status, updated_at)
     VALUES (1, ?, '0', 'IDLE', ?)`,
  ).run(id, isoTimestamp());
  const created = db.prepare(SELECT_SYNC_STATE).get() as Record<string, unknown> | undefined;
  if (!created) throw new Error("sync-state: singleton row is missing immediately after creation");
  return decodeSyncStateRow(created);
}

/**
 * Patch the singleton row and return the stored result.
 *
 * Runs in a transaction with `updated_at` refreshed, because a status row that
 * reports a stale time is worse than one that is briefly inconsistent - it would
 * make `recordSyncLag` compute a lag from the wrong instant.
 *
 * `singleton` is not patchable: the column exists only to carry the CHECK, and
 * letting a caller move it would either fail the constraint or, worse, be
 * "fixed" later by a migration that drops the singleton idea.
 */
export function writeSyncState(db: DatabaseSync, patch: Partial<SyncStateRow>): SyncStateRow {
  if (patch.singleton !== undefined && patch.singleton !== 1) {
    throw new TypeError(`sync-state: singleton is fixed at 1, refusing ${String(patch.singleton)}`);
  }
  return withTransaction(db, () => {
    const current = readSyncState(db);
    const next: SyncStateRow = {
      ...current,
      ...patch,
      singleton: 1,
      updated_at: isoTimestamp(),
    };
    db.prepare(
      `UPDATE central_sync_state SET
         agent_id = ?, last_seq = ?, remote_schema = ?, local_schema = ?,
         sync_status = ?, last_sync_at = ?, remote_version = ?,
         local_projection = ?, content_hash = ?, projected_at = ?,
         error_code = ?, updated_at = ?
       WHERE singleton = 1`,
    ).run(
      next.agent_id,
      next.last_seq,
      next.remote_schema,
      next.local_schema,
      next.sync_status,
      next.last_sync_at,
      next.remote_version,
      next.local_projection,
      next.content_hash,
      next.projected_at,
      next.error_code,
      next.updated_at,
    );
    const stored = db.prepare(SELECT_SYNC_STATE).get() as Record<string, unknown>;
    return decodeSyncStateRow(stored);
  });
}

/**
 * Advance the cursor.
 *
 * Separate from `writeSyncState` on purpose: the cursor may only move FORWARD.
 * A caller that computed a smaller seq - because it applied an older batch, or
 * because a retry carried a stale value - must not be able to rewind the
 * projection and cause those events to be applied a second time. `maxSeqText`
 * enforces the monotonicity, so the only way this can move is forward.
 */
export function advanceSyncSeq(db: DatabaseSync, seq: string): SyncStateRow {
  const current = readSyncState(db);
  const next = maxSeqText(current.last_seq, seq);
  return writeSyncState(db, { last_seq: next });
}

/* ========================================================================== */
/* Per-memory projection state                                                  */
/* ========================================================================== */

export function readProjection(db: DatabaseSync, memoryId: string): LocalMemoryStateRow | null {
  const row = db.prepare("SELECT * FROM local_memory_state WHERE memory_id = ?").get(memoryId) as
    | Record<string, unknown>
    | undefined;
  return row ? decodeProjectionRow(row) : null;
}

export interface ProjectionFilter {
  syncState?: ProjectionState | string;
  origin?: ProjectionOrigin | string;
  limit?: number;
  offset?: number;
}

/**
 * List projections with DETERMINISTIC ordering.
 *
 * Ordered by `memory_id`, never by insertion order or rowid: pagination over an
 * unordered query returns overlapping or missing rows between calls, and
 * `bbdb sync verify` paging through this list would then report phantom
 * mismatches. `limit`/`offset` are parameterised, never interpolated.
 */
export function listProjections(db: DatabaseSync, filter: ProjectionFilter = {}): LocalMemoryStateRow[] {
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (filter.syncState !== undefined) {
    where.push("sync_state = ?");
    params.push(filter.syncState);
  }
  if (filter.origin !== undefined) {
    where.push("origin = ?");
    params.push(filter.origin);
  }
  const sql =
    "SELECT * FROM local_memory_state" +
    (where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "") +
    " ORDER BY memory_id ASC" +
    // A LIMIT of -1 means "no limit" in SQLite; only append the clause when the
    // caller actually asked for a finite page, so the full scan stays reachable.
    (filter.limit !== undefined && filter.limit >= 0
      ? ` LIMIT ${Number.isInteger(filter.limit) ? filter.limit : 0}` +
        (filter.offset !== undefined && filter.offset > 0 ? ` OFFSET ${Math.trunc(filter.offset)}` : "")
      : "");
  const rows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
  return rows.map(decodeProjectionRow);
}

/**
 * Insert or update one memory's projection state.
 *
 * The `UNIQUE (local_record_id)` constraint is enforced by the DATABASE, not by
 * a read-then-write check here. Two events for the same central memory can be
 * applied by different code paths (an incremental run and a bootstrap), and a
 * check-then-act in this function would be a TOCTOU window where both believe
 * they own the local record. Letting SQLite refuse the second insert turns that
 * into a constraint error at the moment it happens, inside the caller's
 * transaction, instead of a silently overwritten projection.
 */
export function upsertProjection(db: DatabaseSync, row: LocalMemoryStateRow): void {
  db.prepare(
    `INSERT INTO local_memory_state
       (memory_id, local_record_id, content_hash, remote_version, local_version,
        sync_state, origin, projected_at, last_seq)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(memory_id) DO UPDATE SET
       local_record_id = excluded.local_record_id,
       content_hash    = excluded.content_hash,
       remote_version  = excluded.remote_version,
       local_version   = excluded.local_version,
       sync_state      = excluded.sync_state,
       origin          = excluded.origin,
       projected_at    = excluded.projected_at,
       last_seq        = excluded.last_seq`,
  ).run(
    row.memory_id,
    row.local_record_id,
    row.content_hash,
    row.remote_version,
    row.local_version,
    row.sync_state,
    row.origin,
    row.projected_at,
    row.last_seq,
  );
}

export function countProjections(db: DatabaseSync): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM local_memory_state").get() as { n: number };
  return Number(row.n);
}

/**
 * Look up the projection by the LOCAL record id instead of the central id.
 *
 * Needed by the applier when an event arrives for a memory whose local row was
 * written before central ids existed (`origin = 'migrated'`), where the mapping
 * runs the other way.
 */
export function readProjectionByLocalId(db: DatabaseSync, localRecordId: string): LocalMemoryStateRow | null {
  const row = db.prepare("SELECT * FROM local_memory_state WHERE local_record_id = ?").get(localRecordId) as
    | Record<string, unknown>
    | undefined;
  return row ? decodeProjectionRow(row) : null;
}

/**
 * How many memories sit in each projection state. Cheap enough for the status
 * endpoint because it is a GROUP BY on an indexed column, not a scan.
 */
export function countProjectionsByState(db: DatabaseSync): Record<string, number> {
  const rows = db
    .prepare("SELECT sync_state, COUNT(*) AS n FROM local_memory_state GROUP BY sync_state")
    .all() as Array<{ sync_state: string; n: number }>;
  const out: Record<string, number> = {};
  for (const state of PROJECTION_STATES) out[state] = 0;
  for (const row of rows) out[row.sync_state] = Number(row.n);
  return out;
}
