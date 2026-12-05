import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./store.ts";

/** Persist the observed parent process identity used during run reconciliation. */
export const MIGRATION_V21: Migration = {
  version: 21,
  name: "agent_process_parent_identity",
  up(db: DatabaseSync) {
    const columns = db.prepare("PRAGMA table_info(agent_processes)").all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "parent_process_created_at")) {
      db.exec("ALTER TABLE agent_processes ADD COLUMN parent_process_created_at TEXT");
    }
  },
};
