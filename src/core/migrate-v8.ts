import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./store.ts";

/** Cursor state is scoped by remote peer and direction; v7's singleton columns remain legacy. */
export const MIGRATION_V8: Migration = {
  version: 8,
  name: "sync_peer_cursor_state",
  up(db: DatabaseSync): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS bb_sync_peer_cursors (
        peer_id TEXT PRIMARY KEY,
        remote_cursor TEXT NOT NULL DEFAULT '0' CHECK (remote_cursor GLOB '[0-9]*'),
        pushed_cursor TEXT NOT NULL DEFAULT '0' CHECK (pushed_cursor GLOB '[0-9]*'),
        sync_status TEXT NOT NULL DEFAULT 'IDLE',
        updated_at TEXT NOT NULL
      );
    `);
  },
};
