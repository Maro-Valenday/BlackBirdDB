import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./store.ts";

/** Preserve the exact policy versions used by each recommendation. */
export const MIGRATION_V14: Migration = {
  version: 14,
  name: "experience_brain_policy_versions",
  up(db: DatabaseSync) {
    const columns = (table: string): Set<string> => new Set(
      (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>).map((row) => String(row.name)),
    );
    const addColumn = (table: string, name: string, definition: string): void => {
      if (!columns(table).has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    };

    addColumn("experience_brain_recommendations", "policy_versions_json", "TEXT NOT NULL DEFAULT '{}'");
    addColumn("experience_brain_decision_traces", "policy_versions_json", "TEXT NOT NULL DEFAULT '{}'");
    db.exec("INSERT OR REPLACE INTO experience_brain_meta(key,value) VALUES ('schema_version','6')");
  },
};
