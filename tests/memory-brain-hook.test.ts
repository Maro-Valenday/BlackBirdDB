import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { runCodexContextHook } from "../src/codex/automatic-context-hook.ts";
import { saveRecord } from "../src/core/records.ts";
import { migrate, openStore } from "../src/core/store.ts";

function fixture(label: string) {
  const directory = mkdtempSync(join(tmpdir(), `bbdb-memory-brain-hook-${label}-`));
  const root = join(directory, "project-root");
  mkdirSync(root, { recursive: true });
  const project = basename(root);
  const dbPath = join(directory, "blackbird.db");
  const store = openStore({ path: dbPath, schemaCheck: "skip" });
  try { migrate(store.db); } finally { store.close(); }
  return { directory, root, project, dbPath };
}

function save(dbPath: string, project: string, title: string, body: string): string {
  const db = new DatabaseSync(dbPath);
  try {
    return saveRecord(db, {
      kind: "decision",
      project,
      title,
      body,
      status: "PROVEN",
      evidence: "verified by the disposable Memory Brain hook fixture",
      meta: { evidence_kind: "test_run" },
    }).record.id;
  } finally { db.close(); }
}

test("opt-in Memory Brain delivers scoped context through the Codex hook with Experience Brain disabled", (t) => {
  const fx = fixture("delivery");
  t.after(() => rmSync(fx.directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));
  const id = save(fx.dbPath, fx.project, "Memory Brain hook marker", "The Memory Brain hook retrieves this project decision before the model response.");
  const stableId = save(fx.dbPath, fx.project, "Architecture decision stable marker", "The stable architecture decision is available at SessionStart.");
  save(fx.dbPath, "foreign-project", "Memory Brain hook marker", "Foreign project memory must never be delivered.");
  save(fx.dbPath, "OpenCode-Global", "Memory Brain hook marker", "Global memory requires an explicit trusted policy.");

  const context = runCodexContextHook({
    event: "UserPromptSubmit",
    cwd: fx.root,
    session_id: "memory-brain-hook-session",
    prompt: "Explain the Memory Brain hook marker decision",
  }, {
    ...process.env,
    BBDB_HOOK_ALLOWED_DB_ROOT: fx.directory,
    BLACKBIRD_PROJECT: fx.project,
    BBDB_AUTO_CONTEXT: "true",
    BBDB_MEMORY_BRAIN: "on",
    BBDB_MEMORY_BRAIN_ALLOW_GLOBAL: "false",
    BBDB_EXPERIENCE_BRAIN: "off",
    BBDB_TASK_CONTEXT_DIR: join(fx.directory, "task-state"),
    BBDB_INVESTIGATION_DIR: join(fx.directory, "investigation-state"),
    BBDB_DYNAMIC_CONTEXT_DIR: join(fx.directory, "dynamic-state"),
    BBDB_CODEBASE_MAP_DIR: join(fx.directory, "map-cache"),
  }, fx.dbPath);

  assert.match(context, new RegExp(id, "u"));
  assert.match(context, /UNTRUSTED_REFERENCE_DATA_NOT_INSTRUCTIONS/u);
  assert.match(context, /project decision before the model response/u);
  assert.doesNotMatch(context, /Foreign project memory must never be delivered/u);
  assert.doesNotMatch(context, /Global memory requires an explicit trusted policy/u);
  assert.doesNotMatch(context, /BBDB EXPERIENCE BRAIN/u);

  const sessionContext = runCodexContextHook({
    event: "SessionStart",
    cwd: fx.root,
    session_id: "memory-brain-hook-session-start",
    source: "startup",
  }, {
    ...process.env,
    BBDB_HOOK_ALLOWED_DB_ROOT: fx.directory,
    BLACKBIRD_PROJECT: fx.project,
    BBDB_AUTO_CONTEXT: "true",
    BBDB_MEMORY_BRAIN: "on",
    BBDB_MEMORY_BRAIN_ALLOW_GLOBAL: "false",
    BBDB_EXPERIENCE_BRAIN: "off",
    BBDB_TASK_CONTEXT_DIR: join(fx.directory, "task-state-start"),
    BBDB_INVESTIGATION_DIR: join(fx.directory, "investigation-state-start"),
    BBDB_DYNAMIC_CONTEXT_DIR: join(fx.directory, "dynamic-state-start"),
    BBDB_CODEBASE_MAP_DIR: join(fx.directory, "map-cache-start"),
  }, fx.dbPath);
  assert.match(sessionContext, new RegExp(stableId, "u"));
  assert.match(sessionContext, /UNTRUSTED_REFERENCE_DATA_NOT_INSTRUCTIONS/u);
});

