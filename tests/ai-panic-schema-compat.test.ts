import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AI_PANIC_SCHEMA_VERSION, openAiPanicStore, stats } from "../src/core/ai-panic.ts";

function createV2Store(path: string): void {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE ai_panic_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO ai_panic_meta(key, value) VALUES ('schema_version', '2');
    CREATE TABLE ai_panic_analyses (
      analysis_id TEXT PRIMARY KEY, project TEXT NOT NULL, prompt_hash TEXT NOT NULL,
      analysis_json TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE ai_panic_plans (
      plan_id TEXT PRIMARY KEY, project TEXT NOT NULL, analysis_id TEXT NOT NULL,
      status TEXT NOT NULL, revision INTEGER NOT NULL, created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE ai_panic_tasks (
      task_id TEXT PRIMARY KEY, plan_id TEXT NOT NULL, node_id TEXT NOT NULL,
      title TEXT NOT NULL, description TEXT NOT NULL, owner_role TEXT NOT NULL,
      status TEXT NOT NULL, dependencies_json TEXT NOT NULL, file_scope_json TEXT NOT NULL,
      acceptance_json TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 0,
      claimed_by TEXT, lease_until TEXT, revision INTEGER NOT NULL DEFAULT 0,
      result_json TEXT, checks_json TEXT NOT NULL DEFAULT '[]',
      changed_files_json TEXT NOT NULL DEFAULT '[]', error_json TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE ai_panic_dispatches (
      dispatch_id TEXT PRIMARY KEY, project TEXT NOT NULL, plan_id TEXT NOT NULL,
      task_id TEXT NOT NULL, agent_id TEXT NOT NULL, attempt INTEGER NOT NULL,
      state TEXT NOT NULL, brief_json TEXT NOT NULL, brief_hash TEXT NOT NULL,
      executor_id TEXT, receipt_id TEXT, result_hash TEXT, verification_id TEXT,
      integration_id TEXT, reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(plan_id, task_id, attempt)
    );
    INSERT INTO ai_panic_analyses(analysis_id, project, prompt_hash, analysis_json, created_at)
      VALUES ('analysis-v2', 'compat-project', 'hash-v2', '{}', '2026-01-01T00:00:00.000Z');
    INSERT INTO ai_panic_plans(plan_id, project, analysis_id, status, revision, created_at, updated_at)
      VALUES ('plan-v2', 'compat-project', 'analysis-v2', 'ACTIVE', 7, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    INSERT INTO ai_panic_tasks(task_id, plan_id, node_id, title, description, owner_role, status,
      dependencies_json, file_scope_json, acceptance_json, updated_at)
      VALUES ('task-v2', 'plan-v2', 'implementation', 'old task', 'kept during migration',
      'bbdb.typescript-javascript.v1', 'READY', '[]', '[]', '[]', '2026-01-01T00:00:00.000Z');
    INSERT INTO ai_panic_dispatches(dispatch_id, project, plan_id, task_id, agent_id, attempt,
      state, brief_json, brief_hash, executor_id, receipt_id, result_hash, verification_id,
      integration_id, reason, created_at, updated_at)
      VALUES ('dispatch-v2', 'compat-project', 'plan-v2', 'task-v2', 'agent-v2', 1,
      'UNKNOWN', '{"legacy":true}', 'brief-v2', 'executor-v2', 'receipt-v2', 'result-v2',
      NULL, NULL, 'legacy unknown run', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  `);
  db.close();
}

test("AI Panic v2 control stores migrate additively to v3 without losing dispatch identity", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-ai-panic-schema-v2-"));
  const dbPath = join(root, "panic.sqlite");
  const primaryPath = join(root, "primary.sqlite");
  createV2Store(dbPath);
  try {
    const store = openAiPanicStore({ path: dbPath, env: { BLACKBIRD_DB: primaryPath }, cwd: root });
    try {
      assert.equal(AI_PANIC_SCHEMA_VERSION, 3);
      assert.equal((stats(store, "compat-project").schema_version), 3);
      const meta = store.db.prepare("SELECT value FROM ai_panic_meta WHERE key='schema_version'").get() as { value: string };
      assert.equal(meta.value, "3");
      const columns = new Set((store.db.prepare("PRAGMA table_info(ai_panic_dispatches)").all() as Array<{ name: string }>).map((row) => row.name));
      for (const column of ["plan_revision", "host", "session_id", "correlation_id", "cancel_request_id", "cancel_requested_at"]) {
        assert.ok(columns.has(column), `v3 migration must add ${column}`);
      }
      const dispatch = store.db.prepare("SELECT dispatch_id, state, brief_json, executor_id, receipt_id, plan_revision FROM ai_panic_dispatches WHERE dispatch_id='dispatch-v2'").get() as Record<string, unknown>;
      assert.deepEqual({ ...dispatch }, {
        dispatch_id: "dispatch-v2",
        state: "UNKNOWN",
        brief_json: '{"legacy":true}',
        executor_id: "executor-v2",
        receipt_id: "receipt-v2",
        plan_revision: 7,
      });
    } finally {
      store.close();
    }
    assert.equal(existsSync(primaryPath), false, "schema compatibility must not open the primary memory DB");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("AI Panic refuses a future control-store schema without mutating it", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-ai-panic-schema-future-"));
  const dbPath = join(root, "panic.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE ai_panic_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO ai_panic_meta(key, value) VALUES ('schema_version', '4');
  `);
  db.close();
  try {
    assert.throws(
      () => openAiPanicStore({ path: dbPath, cwd: root }),
      /unsupported schema version/u,
    );
    const reopened = new DatabaseSync(dbPath);
    try {
      const meta = reopened.prepare("SELECT value FROM ai_panic_meta WHERE key='schema_version'").get() as { value: string };
      assert.equal(meta.value, "4");
      assert.equal(reopened.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ai_panic_plans'").get(), undefined);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
