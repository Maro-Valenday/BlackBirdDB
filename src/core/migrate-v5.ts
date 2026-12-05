/**
 * Migration v5 - local sync state (TASK Phase 2, Phase 10, Phase 12).
 *
 * WHY THIS FILE EXISTS SEPARATELY FROM `store.ts`
 * ----------------------------------------------
 * `store.ts` holds the two migrations that were written when the schema was
 * small, plus the migrator itself. From v3 on, each migration's DDL moved into
 * its own file (`migrate-v3.ts`). The measured reason, restated from that file:
 * a migration is a historical artifact of the data at a point in time, it is
 * never edited once shipped, and keeping it apart means a reader auditing "what
 * did this schema look like before v5" is reading the DDL that actually ran,
 * not a reconstruction.
 *
 * This migration is ADDITIVE ONLY
 * ------------------------------
 * It creates two NEW tables and two NEW indexes. It does not `ALTER`, `DROP`,
 * `DELETE` or `UPDATE` anything, and it does not rebuild `records_fts`. That is
 * a hard requirement, not a preference: `data/blackbird.db` holds 146 real
 * records and a destructive step here would destroy working data.
 *
 * Concretely, the things it deliberately does NOT do, each of which would be a
 * plausible-looking mistake:
 *
 *  - no `DROP`/`RENAME` of an existing table to "clean up" a name;
 *  - no `ALTER TABLE records ADD COLUMN` to hang the remote sequence off the
 *    records table. The projection cursor is SHARED STATE for the whole database
 *    and belongs in its own singleton row, not in a per-record column that would
 *    have to be denormalized across 146 rows and re-aggregated on every run;
 *  - no `VACUUM` / `rebuild` of the FTS index. `records_fts` is an
 *    external-content table over `records`; rebuilding it rewrites index rows
 *    for real records, and the win here is zero because no indexed content
 *    changed.
 *
 * WHY `seq` IS `TEXT` AND NOT `INTEGER`
 * -------------------------------------
 * The sync cursor is persisted as SQLite TEXT so it remains safe across runtimes. That
 * range exceeds `Number.MAX_SAFE_INTEGER`, so a round trip through a JS `number`
 * is lossy: the projected cursor would silently differ from the outbox cursor,
 * and the sync worker would either re-read forever or skip events. `TEXT` costs
 * a few bytes per row and makes the value exact. Conversion happens at the one
 * place that does arithmetic on it (`nextSeqText` / `isSeqAfter` in sync-state.ts
 * and converted through the local cursor helpers, always via `BigInt`.
 *
 * `central_sync_state` is a SINGLETON, enforced by `CHECK (singleton = 1)`, not by
 * convention. A second row there would give the worker two cursors for one
 * database and it would apply the same batch twice - the exact duplicate-row bug
 * the whole protocol exists to prevent. A constraint is the only thing that
 * makes that impossible regardless of caller.
 */

import type { DatabaseSync } from "node:sqlite";

import type { Migration } from "./store.ts";

const STATEMENTS: readonly string[] = [
  /**
     * Singleton sync cursor and last-known remote facts.
     *
     * `last_seq` and `remote_version` are TEXT: cursors may exceed JS safe integer
     * (see the file header), and `remote_version` is a schema-version STRING
     * because the contract names the central schema `bb-central-1` - a version
     * identifier, not a number. Storing it as an integer would force a
     * convention of `1` meaning `bb-central-1` and would break the moment a
     * second central schema version existed.
     *
     * `local_projection` records the projection's own content hash so
     * `bb_hash_mismatches` can be computed by comparing two comparable values
     * rather than by re-reading and re-hashing every row on every status call.
     */
    `CREATE TABLE IF NOT EXISTS central_sync_state (
       singleton        INTEGER PRIMARY KEY CHECK (singleton = 1),
       agent_id         TEXT NOT NULL,
       last_seq         TEXT NOT NULL DEFAULT '0',
       remote_schema    TEXT,
       local_schema     TEXT,
       sync_status      TEXT NOT NULL DEFAULT 'IDLE',
       last_sync_at     TEXT,
       remote_version   TEXT,
       local_projection TEXT,
       content_hash     TEXT,
       projected_at     TEXT,
       error_code       TEXT,
       updated_at       TEXT NOT NULL
     )`,

    /**
     * Per-memory projection bookkeeping.
     *
     * This is what makes re-delivery a no-op. A row here says "local record R
     * currently reflects central memory M at content_hash H, remote version V".
     * When the worker sees the same hash and a version no greater than the one
     * already applied, it does nothing - so a crash after the local commit but
     * before the ACK costs one wasted poll, not a duplicate row.
     *
     * `local_record_id` is `ON DELETE SET NULL`, not `CASCADE`: deleting the
     * projected `records` row must NOT delete this row, or the worker would lose
     * the record that it had already applied the event and would re-apply it.
     * The projection would then re-create a record the user deliberately
     * deleted. A NULL here means "this central memory has no local row right
     * now" and is the correct, recoverable state.
     *
     * `UNIQUE (local_record_id)` prevents two central memories from projecting
     * onto one local record. Without it two events could each claim the same
     * SQLite id and the second write would silently replace the first.
     */
    `CREATE TABLE IF NOT EXISTS local_memory_state (
       memory_id       TEXT PRIMARY KEY,
       local_record_id TEXT REFERENCES records(id) ON DELETE SET NULL,
       content_hash    TEXT NOT NULL,
       remote_version  INTEGER NOT NULL DEFAULT 0,
       local_version   INTEGER NOT NULL DEFAULT 0,
       sync_state      TEXT NOT NULL DEFAULT 'PROJECTED',
       origin          TEXT NOT NULL DEFAULT 'central',
       projected_at    TEXT NOT NULL,
       last_seq        TEXT,
       UNIQUE (local_record_id)
     )`,

    /** Index for "which memories still need work" queries (status / repair). */
  `CREATE INDEX IF NOT EXISTS idx_local_memory_state_state
     ON local_memory_state(sync_state)`,

  /**
   * Index for hash comparison. `bb_hash_mismatches` and the verify path both
   * look rows up BY hash, and without this every one of those is a full scan
   * that grows with the memory store.
   */
  `CREATE INDEX IF NOT EXISTS idx_local_memory_state_hash
     ON local_memory_state(content_hash)`,
];

/**
 * The DDL is exported separately from the `Migration` so a test can read and
 * assert on the shipped statements WITHOUT executing them. That is how
 * `tests/migration-v5.test.ts` proves the migration is additive by inspecting the
 * text for `ALTER` / `DROP` / `DELETE` / `REBUILD` - a property that is invisible
 * in a database round-trip, because an `ALTER` that happens to be harmless on a
 * fixture can still corrupt a populated real file.
 */
export const MIGRATION_V5_STATEMENTS: readonly string[] = STATEMENTS;

export const MIGRATION_V5: Migration = {
  version: 5,
  name: "sync_state",
  up(db: DatabaseSync): void {
    for (const statement of STATEMENTS) db.exec(statement);
  },
};
