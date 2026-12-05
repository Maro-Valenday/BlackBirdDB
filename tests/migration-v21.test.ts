import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { BlackBirdError, migrate, openStore, SCHEMA_VERSION } from "../src/core/store.ts";
import { openMigratedStore, openMigratedStoreAtVersion } from "./support/migrated-store.ts";

function expectedMigrationVersions(start = 1): number[] {
  return Array.from({ length: SCHEMA_VERSION - start + 1 }, (_, index) => start + index);
}

function temporaryStore(t: { after: (fn: () => void) => void }, version: number) {
  const root = mkdtempSync(join(tmpdir(), `bbdb-v21-from-${version}-`));
  const store = openMigratedStoreAtVersion(version, { path: join(root, "blackbird.db") });
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });
  return store;
}

function upgradeToCurrentThroughV21(store: ReturnType<typeof openMigratedStoreAtVersion>, expectedApplied: number[]): void {
  assert.equal(SCHEMA_VERSION, 23);
  const result = migrate(store.db);
  assert.deepEqual(result.applied, expectedApplied);

  const columns = store.db.prepare("PRAGMA table_info(agent_processes)").all() as Array<{
    name: string;
    type: string;
    notnull: number;
  }>;
  const parentCreatedAt = columns.find((column) => column.name === "parent_process_created_at");
  assert.ok(parentCreatedAt, "parent process creation time column exists");
  assert.equal(parentCreatedAt.type, "TEXT");
  assert.equal(parentCreatedAt.notnull, 0, "parent process creation time is nullable");

  const insert = store.db.prepare(`INSERT INTO agent_processes(
    process_key,pid,process_created_at,ppid,parent_process_created_at,executable_path,working_directory,
    last_seen_at,ended_at,exit_code,status,created_at,updated_at
  ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  insert.run("schema-null-parent", 74101, "2026-01-01T00:00:00.000Z", null, null, null, null,
    "2026-01-01T00:00:00.000Z", null, null, "UNKNOWN", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
  insert.run("schema-known-parent", 74102, "2026-01-01T00:00:01.000Z", 74101, "2026-01-01T00:00:00.000Z", null, null,
    "2026-01-01T00:00:01.000Z", null, null, "UNKNOWN", "2026-01-01T00:00:01.000Z", "2026-01-01T00:00:01.000Z");
  const values = store.db.prepare(`SELECT process_key,parent_process_created_at FROM agent_processes
    WHERE process_key IN ('schema-null-parent','schema-known-parent') ORDER BY process_key`).all()
    .map((row) => ({ ...row as { process_key: string; parent_process_created_at: string | null } }));
  assert.deepEqual(values, [
    { process_key: "schema-known-parent", parent_process_created_at: "2026-01-01T00:00:00.000Z" },
    { process_key: "schema-null-parent", parent_process_created_at: null },
  ]);

  assert.deepEqual(migrate(store.db).applied, []);
  assert.equal(store.db.prepare("SELECT MAX(version) AS version FROM schema_migrations").get()?.version, SCHEMA_VERSION);
  assert.equal(store.db.prepare("PRAGMA quick_check").get()?.quick_check, "ok");
}

test("V20 to current schema adds nullable V21 parent identity and is idempotent", (t) => {
  const store = temporaryStore(t, 20);
  assert.equal(store.db.prepare("SELECT MAX(version) AS version FROM schema_migrations").get()?.version, 20);
  assert.equal(
    (store.db.prepare("PRAGMA table_info(agent_processes)").all() as Array<{ name: string }>).some(
      (column) => column.name === "parent_process_created_at",
    ),
    false,
  );
  upgradeToCurrentThroughV21(store, expectedMigrationVersions(21));
});

test("V19 upgrades through V20 and V21 to current without losing parent identity", (t) => {
  const store = temporaryStore(t, 19);
  assert.equal(store.db.prepare("SELECT MAX(version) AS version FROM schema_migrations").get()?.version, 19);
  upgradeToCurrentThroughV21(store, expectedMigrationVersions(20));
});

test("openStore fails closed when a current ledger is missing the V21 parent identity column", (t) => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-v21-half-schema-"));
  const path = join(root, "blackbird.db");
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));

  const fixture = openMigratedStore({ path });
  fixture.db.exec("ALTER TABLE agent_processes DROP COLUMN parent_process_created_at");
  fixture.close();

  let caught: unknown;
  try {
    openStore({ path });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof BlackBirdError);
  assert.equal(caught.code, "SCHEMA_INCOMPATIBLE");
  assert.equal(caught.details["missingColumn"], "agent_processes.parent_process_created_at");

  const verify = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(verify.prepare("SELECT MAX(version) AS version FROM schema_migrations").get()?.version, SCHEMA_VERSION);
    assert.equal(
      (verify.prepare("PRAGMA table_info(agent_processes)").all() as Array<{ name: string }>).some(
        (column) => column.name === "parent_process_created_at",
      ),
      false,
      "ordinary open must not repair the missing column",
    );
  } finally {
    verify.close();
  }
});
