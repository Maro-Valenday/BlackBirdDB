import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./store.ts";

/** Stores the side-table projection carried by a replicated record event. */
export const MIGRATION_V9: Migration = {
  version: 9,
  name: "sync_event_metadata",
  up(db: DatabaseSync): void {
    const columns = db.prepare("PRAGMA table_info(bb_change_log)").all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "metadata_json")) {
      db.exec("ALTER TABLE bb_change_log ADD COLUMN metadata_json TEXT");
    }
  },
};
