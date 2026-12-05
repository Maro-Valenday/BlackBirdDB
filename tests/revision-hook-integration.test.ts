import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

import { openMigratedStore } from "./support/migrated-store.ts";
import { saveRecord, updateRecord } from "../src/core/records.ts";

const HOOK_ENTRY = join(process.cwd(), "scripts", "codex-context-hook.ts");

test("automatic hook registers exact dependencies and authoritative mutation marks only the dependent cache entry dirty", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "bbdb-revision-hook-"));
  const root = join(directory, "project");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "fixture.md"), "isolated hook fixture\n", "utf8");
  const gitInit = spawnSync("git", ["init", "-q"], { cwd: root, encoding: "utf8", windowsHide: true });
  assert.equal(gitInit.status, 0, gitInit.stderr);
  const gitCommit = spawnSync("git", ["-c", "user.name=BBDB Test", "-c", "user.email=bbdb@example.invalid", "add", "fixture.md"], { cwd: root, encoding: "utf8", windowsHide: true });
  assert.equal(gitCommit.status, 0, gitCommit.stderr);
  const gitCommitResult = spawnSync("git", ["-c", "user.name=BBDB Test", "-c", "user.email=bbdb@example.invalid", "commit", "-qm", "fixture"], { cwd: root, encoding: "utf8", windowsHide: true });
  assert.equal(gitCommitResult.status, 0, gitCommitResult.stderr);
  const dbPath = join(directory, "memory.sqlite");
  const store = openMigratedStore({ path: dbPath });
  let inspect: DatabaseSync | null = null;
  t.after(() => {
    try { store.close(); } catch { /* already closed before the snapshot probe */ }
    try { inspect?.close(); } catch { /* best-effort cleanup before Windows removes the fixture */ }
    rmSync(directory, { recursive: true, force: true });
  });
  const project = basename(root);
  // Keep the fixture representative of the normal retrieval corpus. With a
  // single matching row SQLite's BM25 degenerates and the hook intentionally
  // filters low-relevance hits; unrelated rows make the selected record's
  // ranking observable without weakening that production threshold.
  for (let index = 0; index < 10; index += 1) {
    saveRecord(store.db, {
      kind: "fact",
      project,
      title: `Unrelated cache note ${index}`,
      body: "This separate storage adapter note contains no target terms.",
      status: "PROVEN",
      evidence: "isolated test",
      meta: { evidence_kind: "test_run" },
    });
  }
  const first = saveRecord(store.db, {
    kind: "fact",
    project,
    title: "Dependency graph cycle failure",
    body: "The dependency graph error comes from an unbounded cycle. This selected record owns the addressed cache dependency.",
    status: "PROVEN",
    evidence: "isolated test",
    meta: { evidence_kind: "test_run" },
  });
  const unrelated = saveRecord(store.db, {
    kind: "fact",
    project,
    title: "Storage adapter scope isolation",
    body: "The storage adapter scope isolation result is independent and deterministic.",
    status: "PROVEN",
    evidence: "isolated test",
    meta: { evidence_kind: "test_run" },
  });
  const env = {
    ...process.env,
    BLACKBIRD_PROJECT: project,
    BLACKBIRD_COORDINATION_DB: join(directory, "coordination.sqlite"),
    BBDB_AUTO_CONTEXT: "true",
    BBDB_AUTO_CONTEXT_DELIVERY_CACHE: "true",
    BBDB_AUTO_CONTEXT_CACHE_DIR: join(directory, "delivery-cache"),
    BBDB_TASK_CONTEXT_DIR: join(directory, "tasks"),
    BBDB_CODEBASE_MAP_DIR: join(directory, "map"),
    BBDB_AUTO_CONTEXT_DIAGNOSTICS: "true",
  };
  const input = {
    hook_event_name: "UserPromptSubmit",
    cwd: root,
    session_id: "revision-hook-session",
    turn_id: "turn-1",
    prompt: "dependency graph cycle failure",
  };
  const run = (sessionId = input.session_id, turnId = input.turn_id, prompt = input.prompt) => spawnSync(process.execPath, [HOOK_ENTRY, "--event", "UserPromptSubmit", "--db", dbPath], {
    cwd: root,
    input: `${JSON.stringify({ ...input, session_id: sessionId, turn_id: turnId, prompt })}\n`,
    encoding: "utf8",
    windowsHide: true,
    timeout: 20_000,
    env,
  });
  // The hook intentionally reads a SQLite snapshot. Close the provisioning
  // writer first so its WAL contents are visible to the snapshot copy.
  store.close();
  const firstRun = run();
  assert.equal(firstRun.status, 0, firstRun.stderr);
  assert.match(firstRun.stdout, /Dependency graph cycle failure/u);

  inspect = new DatabaseSync(dbPath);
  const cacheRows = inspect.prepare("SELECT cache_key_hash,status,session FROM bb_context_cache_entries WHERE project=?").all(project) as Array<{ cache_key_hash: string; status: string; session: string }>;
  assert.equal(cacheRows.length, 1, `one selected context must register one durable cache entry; stderr=${firstRun.stderr}; stdout=${firstRun.stdout}`);
  const dependencyRows = inspect.prepare("SELECT dependency_type,dependency_id FROM bb_context_cache_dependencies WHERE cache_key_hash=?").all(cacheRows[0]!.cache_key_hash) as Array<{ dependency_type: string; dependency_id: string }>;
  assert.ok(dependencyRows.some((row) => row.dependency_type === "record" && row.dependency_id === first.record.id));
  assert.equal(dependencyRows.some((row) => row.dependency_id === unrelated.record.id), false);
  assert.equal(cacheRows[0]!.status, "CURRENT");

  const unrelatedRun = run("revision-hook-unrelated-session", "turn-unrelated", "storage adapter scope isolation");
  assert.equal(unrelatedRun.status, 0, unrelatedRun.stderr);
  assert.match(unrelatedRun.stdout, /Storage adapter scope isolation/u);
  const rowsBeforeMutation = inspect.prepare("SELECT cache_key_hash,status,session FROM bb_context_cache_entries WHERE project=? ORDER BY rowid").all(project) as Array<{ cache_key_hash: string; status: string; session: string }>;
  assert.equal(rowsBeforeMutation.length, 2, `expected two independent same-project snapshots; stderr=${unrelatedRun.stderr}; stdout=${unrelatedRun.stdout}`);
  const unrelatedRow = rowsBeforeMutation.find((row) => row.session === "revision-hook-unrelated-session");
  assert.ok(unrelatedRow);
  assert.equal(unrelatedRow.status, "CURRENT");

  const updateStore = new DatabaseSync(dbPath);
  try { updateRecord(updateStore, first.record.id, { body: "The selected record changed." }); } finally { updateStore.close(); }
  const after = inspect.prepare("SELECT status,invalidation_reason FROM bb_context_cache_entries WHERE cache_key_hash=?").get(cacheRows[0]!.cache_key_hash) as { status: string; invalidation_reason: string | null };
  assert.equal(after.status, "DIRTY");
  assert.match(after.invalidation_reason ?? "", /mutation:/u);
  const unrelatedAfter = inspect.prepare("SELECT status FROM bb_context_cache_entries WHERE cache_key_hash=?").get(unrelatedRow.cache_key_hash) as { status: string };
  assert.equal(unrelatedAfter.status, "CURRENT", "an unrelated same-project snapshot must not be dirtied");
  assert.equal(Number((inspect.prepare("SELECT COUNT(*) AS n FROM bb_context_dirty_notifications WHERE processed_at IS NULL").get() as { n: number }).n) > 0, true);
});

test("unavailable code revision bypasses delivery cache instead of reusing a stale snapshot", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "bbdb-revision-hook-no-git-"));
  const root = join(directory, "project");
  mkdirSync(root, { recursive: true });
  const dbPath = join(directory, "memory.sqlite");
  const store = openMigratedStore({ path: dbPath });
  let inspect: DatabaseSync | null = null;
  t.after(() => {
    try { store.close(); } catch { /* best effort */ }
    try { inspect?.close(); } catch { /* best effort */ }
    rmSync(directory, { recursive: true, force: true });
  });
  const project = basename(root);
  for (let index = 0; index < 10; index += 1) {
    saveRecord(store.db, {
      kind: "fact",
      project,
      title: `Unrelated cache note ${index}`,
      body: "This separate storage adapter note contains no target terms.",
      status: "PROVEN",
      evidence: "isolated test",
      meta: { evidence_kind: "test_run" },
    });
  }
  saveRecord(store.db, {
    kind: "fact",
    project,
    title: "Unavailable revision context",
    body: "This selected context must be rebuilt when the source revision cannot be verified.",
    status: "PROVEN",
    evidence: "isolated test",
    meta: { evidence_kind: "test_run" },
  });
  const env = {
    ...process.env,
    BLACKBIRD_PROJECT: project,
    BLACKBIRD_COORDINATION_DB: join(directory, "coordination.sqlite"),
    BBDB_AUTO_CONTEXT: "true",
    BBDB_AUTO_CONTEXT_DELIVERY_CACHE: "true",
    BBDB_AUTO_CONTEXT_CACHE_DIR: join(directory, "delivery-cache"),
    BBDB_TASK_CONTEXT_DIR: join(directory, "tasks"),
    BBDB_CODEBASE_MAP_DIR: join(directory, "map"),
  };
  store.close();
  const run = spawnSync(process.execPath, [HOOK_ENTRY, "--event", "UserPromptSubmit", "--db", dbPath], {
    cwd: root,
    input: `${JSON.stringify({ hook_event_name: "UserPromptSubmit", cwd: root, session_id: "no-git-session", turn_id: "turn-1", prompt: "unavailable revision context" })}\n`,
    encoding: "utf8",
    windowsHide: true,
    timeout: 20_000,
    env,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Unavailable revision context/u);
  inspect = new DatabaseSync(dbPath);
  const count = inspect.prepare("SELECT COUNT(*) AS n FROM bb_context_cache_entries").get() as { n: number };
  assert.equal(Number(count.n), 0, "an unverified code revision must bypass durable cache registration");
});
