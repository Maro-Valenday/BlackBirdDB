/**
 * Regression coverage for clients opening the current primary schema and the
 * canonical coordination tables embedded in the primary database.
 *
 * This suite uses only a temporary SQLite file. The live BlackBirdDB file is
 * deliberately never opened, migrated, or otherwise modified.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

import { freshDir } from "./support/portable.ts";
import { MIGRATIONS, SCHEMA_VERSION, migrate, openStore } from "../src/core/store.ts";
import { openCoordinationStore } from "../src/core/coordination-store.ts";

const COORDINATION_TABLES = [
  "coordination_projects",
  "coordination_sessions",
  "coordination_tasks",
  "coordination_events",
  "coordination_claims",
  "coordination_handoffs",
] as const;

test("migration v11 unifies coordination in the canonical primary schema", () => {
  const currentVersions = Array.from({ length: SCHEMA_VERSION }, (_, index) => index + 1);
  assert.equal(MIGRATIONS.at(-1)?.version, SCHEMA_VERSION);

  const root = freshDir("migration-v10-client");
  const path = join(root, "memory.db");
    const coordinationPath = join(root, "coordination.db");
  let store: ReturnType<typeof openStore> | undefined;
  try {
    store = openStore({ path, readonly: false, schemaCheck: "skip" });
    const result = migrate(store.db);
      assert.deepEqual(result.applied, currentVersions);
    const coordination = openCoordinationStore({ env: { BLACKBIRD_DB: path, BLACKBIRD_COORDINATION_DB: coordinationPath } });
    try {
      assert.equal(coordination.path, path);
      for (const table of COORDINATION_TABLES) {
        const row = coordination.db
          .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
          .get(table);
        assert.equal((row as { present?: number } | undefined)?.present, 1, `coordination table is missing: ${table}`);
      }
      const presenceColumns = (coordination.db.prepare("PRAGMA table_info(coordination_sessions)").all() as Array<{ name: string }>).map((row) => row.name);
      for (const column of ["workspace_id", "root_key", "branch", "revision", "working_directory", "agent_id", "presence_status", "visibility", "presence_payload_json", "presence_observed_at", "presence_expires_at"]) {
        assert.ok(presenceColumns.includes(column), `canonical session presence column is missing: ${column}`);
      }
    } finally {
      coordination.close();
    }
    store.close();
    store = undefined;

    const reopened = openStore({ path, readonly: false });
    try {
      const versions = (reopened.db.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as Array<{ version: number }>)
        .map((row) => Number(row.version));
      assert.deepEqual(versions, currentVersions);
      for (const legacyTable of ["bb_coordination_presence", "bb_coordination_sequences", "bb_coordination_events", "bb_coordination_claims", "bb_coordination_handoffs"]) {
        assert.equal((reopened.db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE name=?").get(legacyTable) as { count: number }).count, 0, `legacy coordination table remains: ${legacyTable}`);
      }
      assert.equal(existsSync(coordinationPath), false, "the ignored compatibility env var must not create a sidecar");
    } finally {
      reopened.close();
    }
  } finally {
    store?.close();
    rmSync(root, { recursive: true, force: true });
  }
});
