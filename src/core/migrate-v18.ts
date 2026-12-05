import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./store.ts";

/** Canonical bounded causal investigation state for the primary Lite/UI store. */
export const MIGRATION_V18: Migration = {
  version: 18,
  name: "causal_investigation_primary_state",
  up(db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS causal_investigations (
        investigation_id TEXT PRIMARY KEY,
        project TEXT NOT NULL,
        root TEXT NOT NULL,
        session_id TEXT NOT NULL,
        state_json TEXT NOT NULL CHECK(json_valid(state_json)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS causal_investigations_scope ON causal_investigations(project, root, session_id, updated_at);
      CREATE TABLE IF NOT EXISTS causal_investigation_activation (
        project TEXT NOT NULL,
        root TEXT NOT NULL,
        session_id TEXT NOT NULL,
        investigation_id TEXT NOT NULL REFERENCES causal_investigations(investigation_id) ON DELETE CASCADE,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(project, root, session_id)
      );
      CREATE INDEX IF NOT EXISTS causal_activation_updated ON causal_investigation_activation(updated_at);
    `);
  },
};
