import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { MIGRATION_V23 } from "../src/core/migrate-v23.ts";
import { openMigratedStoreAtVersion } from "./support/migrated-store.ts";

test("V23 rehearsal adds revision and delivery metadata without changing records", (t) => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-v23-"));
  const store = openMigratedStoreAtVersion(22, { path: join(root, "blackbird.db") });
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });

  store.db.prepare(`INSERT INTO records
    (id,kind,project,session_id,title,body,meta,status,supersedes,superseded_by,content_hash,created_at,updated_at,stability,source)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    "v23-preserved", "fact", "fixture-project", null, "Fixture", "preserve me", "{}", "UNPROVEN", null, null,
    "fixture-hash", "2026-11-27T00:00:00.000Z", "2026-11-27T00:00:00.000Z", "normal", null,
  );
  const before = store.db.prepare("SELECT * FROM records WHERE id=?").get("v23-preserved");

  MIGRATION_V23.up(store.db);
  MIGRATION_V23.up(store.db);

  const after = store.db.prepare("SELECT * FROM records WHERE id=?").get("v23-preserved");
  assert.deepEqual(after, before);

  const tables = new Set((store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((row) => row.name));
  for (const name of [
    "bb_context_dependency_revisions",
    "bb_context_mutation_events",
    "bb_context_dirty_notifications",
    "bb_context_cache_entries",
    "bb_context_cache_dependencies",
    "bb_context_cache_leases",
    "bb_durable_deliveries",
  ]) assert.equal(tables.has(name), true, name);

  const indexes = new Set((store.db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as Array<{ name: string }>).map((row) => row.name));
  for (const name of [
    "bb_context_mutation_dependency_event",
    "bb_context_dirty_ready",
    "bb_context_cache_entries_scope",
    "bb_context_cache_dependencies_lookup",
    "idx_bb_durable_deliveries_scope",
    "idx_bb_durable_deliveries_recovery",
  ]) assert.equal(indexes.has(name), true, name);

  assert.equal(store.db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
  assert.deepEqual(store.db.prepare("PRAGMA foreign_key_check").all(), []);
});
