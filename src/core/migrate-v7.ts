import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./store.ts";

/** Per-peer cursors. The old last_seq column remains for compatibility. */
export const MIGRATION_V7: Migration = {
  version: 7,
  name: "sync_peer_cursors",
  up(db: DatabaseSync): void {
    const columns = new Set((db.prepare("PRAGMA table_info(central_sync_state)").all() as Array<{ name: string }>).map((r) => r.name));
    if (!columns.has("remote_cursor")) db.exec("ALTER TABLE central_sync_state ADD COLUMN remote_cursor TEXT NOT NULL DEFAULT '0'");
    if (!columns.has("pushed_cursor")) db.exec("ALTER TABLE central_sync_state ADD COLUMN pushed_cursor TEXT NOT NULL DEFAULT '0'");
  },
};
