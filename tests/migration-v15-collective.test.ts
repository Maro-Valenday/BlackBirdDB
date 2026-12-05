import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { MIGRATIONS, migrate, openStore, SCHEMA_VERSION } from "../src/core/store.ts";

test("V15 creates the bounded collective projection and remains idempotent", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-v15-collective-"));
  const store = openStore({ path: join(dir, "blackbird.db"), schemaCheck: "skip" });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });

  assert.equal(MIGRATIONS.at(-1)?.version, SCHEMA_VERSION);
  assert.deepEqual(migrate(store.db).applied, Array.from({ length: SCHEMA_VERSION }, (_, index) => index + 1));
  const table = store.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='experience_brain_collective_events'").get() as { sql?: string } | undefined;
  assert.ok(table?.sql, "collective projection table exists");

  const columns = store.db.prepare("PRAGMA table_info(experience_brain_collective_events)").all() as Array<{ name: string }>;
  assert.ok(columns.some((column) => column.name === "source_event_id"));
  assert.ok(columns.some((column) => column.name === "source_session_id"));
  assert.ok(columns.some((column) => column.name === "workspace_id"));
  assert.ok(columns.some((column) => column.name === "revision"));
  assert.ok(columns.some((column) => column.name === "evidence_refs_json"));

  for (const index of ["idx_collective_scope", "idx_collective_fusion", "idx_collective_source"]) {
    assert.ok(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?").get(index), index);
  }

  const insert = store.db.prepare(`INSERT INTO experience_brain_collective_events(
    collective_id,source_event_id,source_ref,category,source_session_id,workspace_id,project_id,root_key,canonical_root,
    confidence,status,visibility,fusion_key,payload_json,provenance_json,created_at,updated_at
  ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const values = ["cex-test", "event-test", "source-test", "DISCOVERY", "session-test", "workspace-test", "project-test", "root-test", "C:/fixture", "HIGH", "ACTIVE", "PROJECT_SHARED", "fusion-test", "{}", "{}", "2026-11-12T00:00:00.000Z", "2026-11-12T00:00:00.000Z"];
  insert.run(...values);
  assert.throws(() => insert.run("cex-invalid", ...values.slice(1, 11), "SESSION_PRIVATE", ...values.slice(12)));

  const schemaBefore = store.db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all();
  assert.deepEqual(migrate(store.db).applied, []);
  assert.deepEqual(store.db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all(), schemaBefore);
  assert.equal(store.db.prepare("PRAGMA quick_check").get()?.quick_check, "ok");
});

test("V15 refuses a pre-existing unconstrained collective table and rolls back", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-v15-unconstrained-"));
  const store = openStore({ path: join(dir, "blackbird.db"), schemaCheck: "skip" });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });

  migrate(store.db);
  store.db.exec("DROP TABLE experience_brain_collective_events");
  store.db.exec(`CREATE TABLE experience_brain_collective_events (
    collective_id TEXT PRIMARY KEY, source_event_id TEXT NOT NULL, source_ref TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL, source_session_id TEXT NOT NULL, source_agent_id TEXT, executor_session_id TEXT,
    executor_agent_id TEXT, verifier_session_id TEXT, verifier_agent_id TEXT, participant_roles_json TEXT NOT NULL DEFAULT '[]',
    workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, root_key TEXT NOT NULL, canonical_root TEXT NOT NULL,
    branch TEXT, revision TEXT, task_id TEXT, investigation_id TEXT, source_tool TEXT, evidence_refs_json TEXT NOT NULL DEFAULT '[]',
    confidence TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ACTIVE', visibility TEXT NOT NULL, strategy TEXT, outcome TEXT,
    attribution_method TEXT, attribution_confidence TEXT, fusion_key TEXT NOT NULL, payload_json TEXT NOT NULL DEFAULT '{}',
    provenance_json TEXT NOT NULL DEFAULT '{}', revoked_at TEXT, revocation_reason TEXT, created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL, UNIQUE(source_event_id, source_ref)
  )`);
  store.db.prepare("DELETE FROM schema_migrations WHERE version=15").run();

  assert.throws(() => migrate(store.db), /migration 15 .*V15 constraints/u);
  assert.equal(store.db.prepare("SELECT 1 FROM schema_migrations WHERE version=15").get(), undefined);
  const sql = String((store.db.prepare("SELECT sql FROM sqlite_master WHERE name='experience_brain_collective_events'").get() as { sql: string }).sql);
  assert.doesNotMatch(sql, /CHECK\(category/u);
  assert.equal(store.db.prepare("PRAGMA quick_check").get()?.quick_check, "ok");
});
