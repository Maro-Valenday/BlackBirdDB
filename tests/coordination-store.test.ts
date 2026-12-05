import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { deriveCoordinationProjectIdentity, listCoordinationSessions, registerCoordinationSession } from "../src/core/coordination-control-plane.ts";
import { openCoordinationStore } from "../src/core/coordination-store.ts";
import { migrate, openStore } from "../src/core/store.ts";

test("coordination uses the migrated primary SQLite file and ignores the retired sidecar setting", () => {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-coordination-primary-"));
  const primaryPath = join(dir, "blackbird.db");
  const ignoredSidecar = join(dir, "must-not-be-created.db");
  const root = join(dir, "project");
  mkdirSync(root, { recursive: true });
  const primary = openStore({ path: primaryPath, schemaCheck: "skip" });
  migrate(primary.db);
  const memoryRows = Number((primary.db.prepare("SELECT count(*) AS count FROM records").get() as { count: number }).count);
  const coordination = openCoordinationStore({
    env: { BLACKBIRD_DB: primaryPath, BLACKBIRD_COORDINATION_DB: ignoredSidecar },
  });
  try {
    assert.equal(coordination.path, primary.path);
    assert.equal((coordination.db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode.toLowerCase(), "wal");
    assert.equal(Number((coordination.db.prepare("PRAGMA busy_timeout").get() as { timeout: number }).timeout), 5_000);
    assert.equal(Number((coordination.db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys), 1);
    for (const table of ["coordination_projects", "coordination_sessions", "coordination_tasks", "coordination_events", "coordination_claims", "coordination_handoffs"]) {
      assert.ok(coordination.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table), table);
    }
    for (const table of ["bb_coordination_presence", "bb_coordination_sequences", "bb_coordination_events", "bb_coordination_claims", "bb_coordination_handoffs", "coordination_schema_migrations"]) {
      assert.equal(coordination.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table), undefined, table);
    }
    const identity = deriveCoordinationProjectIdentity(root, "shared-label");
    registerCoordinationSession(coordination.db, identity, { session_id: "durable-session", declared_task: "persist" });
    assert.equal(listCoordinationSessions(primary.db, { project_id: identity.project_id })[0]?.session_id, "durable-session");
    assert.equal(Number((primary.db.prepare("SELECT count(*) AS count FROM records").get() as { count: number }).count), memoryRows);
    assert.equal(existsSync(ignoredSidecar), false);
  } finally {
    coordination.close();
    primary.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("coordination refuses to create a missing primary database", () => {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-coordination-missing-"));
  const primaryPath = join(dir, "not-created.db");
  try {
    assert.throws(
      () => openCoordinationStore({ env: { BLACKBIRD_DB: primaryPath } }),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "COORDINATION_STORE_UNAVAILABLE",
    );
    assert.equal(existsSync(primaryPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("coordination requires the primary database migrations and never bootstraps a second schema", () => {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-coordination-unmigrated-"));
  const primaryPath = join(dir, "blackbird.db");
  const primary = openStore({ path: primaryPath, schemaCheck: "skip" });
  primary.close();
  try {
    assert.throws(
      () => openCoordinationStore({ env: { BLACKBIRD_DB: primaryPath } }),
      (error: unknown) => error instanceof Error && "code" in error && error.code === "COORDINATION_SCHEMA_REQUIRED",
    );
    const check = openStore({ path: primaryPath, schemaCheck: "skip" });
    try {
      assert.equal(check.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='coordination_sessions'").get(), undefined);
      assert.equal(check.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='coordination_schema_migrations'").get(), undefined);
    } finally {
      check.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
