import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { openCoordinationStore } from "../src/core/coordination-store.ts";
import { MIGRATIONS, migrate, openStore, SCHEMA_VERSION } from "../src/core/store.ts";
import { runCoordinationSessionHook } from "../src/codex/coordination-session-hook.ts";

test("default coordination opener uses the migrated primary SQLite file", () => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-single-sqlite-"));
  const primaryPath = join(base, "blackbird.db");
  try {
    const seed = openStore({ path: primaryPath, schemaCheck: "skip" });
    migrate(seed.db);
    seed.close();

    const coordination = openCoordinationStore({
      env: {
        BLACKBIRD_DB: primaryPath,
        BLACKBIRD_COORDINATION_DB: join(base, "must-not-be-created.db"),
      },
    });
    try {
      assert.equal(MIGRATIONS.at(-1)?.version, SCHEMA_VERSION);
      assert.equal(coordination.path, primaryPath);
      for (const table of ["coordination_projects", "coordination_sessions", "coordination_tasks", "coordination_events", "coordination_claims", "coordination_handoffs"]) {
        assert.ok(coordination.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table), table);
      }
      for (const table of ["bb_coordination_presence", "bb_coordination_sequences", "bb_coordination_events", "bb_coordination_claims", "bb_coordination_handoffs"]) {
        assert.equal(coordination.db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type='table' AND name=?").get(table)?.count, 0, table);
      }
      assert.equal(coordination.db.prepare("SELECT count(*) AS count FROM schema_migrations WHERE version=11").get()?.count, 1);
      assert.equal(coordination.db.prepare("SELECT count(*) AS count FROM schema_migrations WHERE version=13").get()?.count, 1);
      assert.equal(coordination.db.prepare("SELECT count(*) AS count FROM schema_migrations WHERE version=14").get()?.count, 1);
    } finally {
      coordination.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

test("Codex coordination hook defaults to the migrated primary without creating a sidecar", () => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-single-sqlite-hook-"));
  const primaryPath = join(base, "blackbird.db");
  const sidecarPath = join(base, "legacy-coordination.db");
  try {
    const seed = openStore({ path: primaryPath, schemaCheck: "skip" });
    migrate(seed.db);
    seed.close();

    const result = runCoordinationSessionHook({
      event: "SessionStart",
      session_id: "single-store-session",
      cwd: base,
      source: "startup",
    }, {
      BLACKBIRD_DB: primaryPath,
      BLACKBIRD_COORDINATION_DB: sidecarPath,
      BLACKBIRD_PROJECT: "single-store-project",
    });
    assert.equal(result.status, "REGISTERED");
    assert.equal(existsSync(sidecarPath), false);

    const check = openCoordinationStore({ env: { BLACKBIRD_DB: primaryPath }, cwd: base });
    try {
      assert.equal(check.db.prepare("SELECT count(*) AS count FROM coordination_sessions WHERE session_id=?").get("single-store-session")?.count, 1);
    } finally {
      check.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});
