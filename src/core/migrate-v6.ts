import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./store.ts";

/** Durable local replication metadata. Existing records/FTS tables are untouched. */
export const MIGRATION_V6: Migration = {
  version: 6,
  name: "sqlite_remote_sync",
  up(db: DatabaseSync): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS bb_node_identity (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        node_id TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bb_change_log (
        log_seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        node_id TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        origin_node TEXT NOT NULL,
        operation TEXT NOT NULL CHECK (operation IN ('CREATE','UPDATE','DELETE')),
        payload TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bb_change_log_cursor ON bb_change_log(log_seq);
      CREATE INDEX IF NOT EXISTS idx_bb_change_log_revision ON bb_change_log(entity_id, revision, event_id);
      CREATE INDEX IF NOT EXISTS idx_bb_change_log_entity ON bb_change_log(entity_id, revision);
      CREATE TABLE IF NOT EXISTS bb_tombstones (
        entity_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL,
        origin_node TEXT NOT NULL,
        deleted_at TEXT NOT NULL,
        event_id TEXT NOT NULL UNIQUE
      );
      CREATE TABLE IF NOT EXISTS bb_sync_conflicts (
        conflict_id TEXT PRIMARY KEY,
        entity_id TEXT NOT NULL,
        local_event_id TEXT,
        remote_event_id TEXT NOT NULL,
        local_revision INTEGER,
        remote_revision INTEGER NOT NULL,
        local_payload TEXT,
        remote_payload TEXT NOT NULL,
        detected_at TEXT NOT NULL,
        resolved INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_bb_conflicts_entity ON bb_sync_conflicts(entity_id, resolved);
    `);
  },
};
