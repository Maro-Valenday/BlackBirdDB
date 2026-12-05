import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { loadTaskContext, restoreTaskContext, saveTaskContext, taskContextStorePath, type TaskContextInput } from "../src/core/task-context.ts";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "bbdb-task-context-test-"));
  const root = join(directory, "project");
  const stateDir = join(directory, "state");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "index.ts"), "export const current = true;\n");
  const input: TaskContextInput = {
    project: "task-context-fixture",
    root,
    session_id: "session-one",
    objective: "Preserve the actual task goal.",
    acceptance_criteria: ["The task state round trips."],
    constraints: ["Do not infer unobserved results."],
    confirmed_facts: [{ text: "The entry file exists.", sources: ["file:src/index.ts"] }],
    hypotheses: [{ text: "A later edit may change the file hash.", status: "UNPROVEN" }],
    rejected_hypotheses: [{ text: "The file was never created.", reason: "The file was read.", source: "test fixture" }],
    completed_actions: [{ text: "Created the fixture file.", source: "test setup" }],
    checks: [{ command: "test fixture setup", result: "file exists", status: "PROVEN", source: "test setup" }],
    blockers: [],
    next_action: "Load the saved checkpoint.",
    changed_files: ["src/index.ts"],
    branch: "fixture-branch",
  };
  return { directory, root, stateDir, input };
}

test("task checkpoint preserves root and data with a verifiable stable hash", (t) => {
  const h = fixture();
  t.after(() => rmSync(h.directory, { recursive: true, force: true }));
  const first = saveTaskContext(h.input, { stateDir: h.stateDir, now: new Date("2026-10-26T00:00:00.000Z") });
  const second = saveTaskContext(h.input, { stateDir: h.stateDir, now: new Date("2026-10-27T00:00:00.000Z") });
  assert.equal(first.id, second.id);
  assert.equal(first.root, h.root);
  assert.equal(first.confirmed_facts[0]?.sources[0], "file:src/index.ts");
  const restored = loadTaskContext({ project: h.input.project, root: h.root, session_id: h.input.session_id }, { stateDir: h.stateDir });
  assert.ok(restored);
  assert.equal(restored.state.content_hash, first.content_hash);
  assert.equal(restored.freshness, "UNVERIFIED", "no git revision is not treated as a verified current revision");
});

test("task context detects changed files and isolates project and session scope", (t) => {
  const h = fixture();
  t.after(() => rmSync(h.directory, { recursive: true, force: true }));
  saveTaskContext(h.input, { stateDir: h.stateDir });
  const otherProject = loadTaskContext({ project: "other-project", root: h.root, session_id: h.input.session_id }, { stateDir: h.stateDir });
  const otherSession = loadTaskContext({ project: h.input.project, root: h.root, session_id: "session-two" }, { stateDir: h.stateDir });
  assert.equal(otherProject, null);
  assert.equal(otherSession, null);
  writeFileSync(join(h.root, "src", "index.ts"), "export const current = false;\n");
  const stale = loadTaskContext({ project: h.input.project, root: h.root, session_id: h.input.session_id }, { stateDir: h.stateDir });
  assert.equal(stale?.freshness, "STALE");
  assert.ok(stale?.stale_reasons.some((reason) => reason.startsWith("changed_file_modified:")));
});

test("restore creates a linked immutable checkpoint instead of overwriting its source version", (t) => {
  const h = fixture();
  t.after(() => rmSync(h.directory, { recursive: true, force: true }));
  const original = saveTaskContext(h.input, { stateDir: h.stateDir, now: new Date("2026-10-27T00:00:00.000Z") });
  const originalHashes = { ...original.changed_file_hashes };
  const scopedPath = taskContextStorePath({ project: h.input.project, root: h.root, session_id: h.input.session_id }, { stateDir: h.stateDir });
  const sourcePath = join(scopedPath, `${original.id}.json`);
  const sourceBytes = readFileSync(sourcePath);
  writeFileSync(join(h.root, "src", "index.ts"), "export const current = false;\n");
  const loaded = loadTaskContext({ project: h.input.project, root: h.root, session_id: h.input.session_id }, { stateDir: h.stateDir });
  assert.ok(loaded);
  assert.equal(loaded.freshness, "STALE");
  const restored = restoreTaskContext(original.id, { project: h.input.project, root: h.root, session_id: h.input.session_id }, { stateDir: h.stateDir, now: new Date("2026-10-28T00:00:00.000Z") });
  assert.notEqual(restored.id, original.id);
  assert.equal(restored.restored_from, original.id);
  assert.equal(restored.git_revision, original.git_revision);
  assert.deepEqual(restored.changed_file_hashes, originalHashes);
  assert.deepEqual(readFileSync(sourcePath), sourceBytes);
  assert.equal(readFileSync(join(h.root, "src", "index.ts"), "utf8"), "export const current = false;\n");
  const restoredView = loadTaskContext({ project: h.input.project, root: h.root, session_id: h.input.session_id }, { stateDir: h.stateDir });
  assert.equal(restoredView?.state.id, restored.id);
  assert.equal(restoredView?.freshness, "STALE", "restore must not make observations from an old revision look current");
});

test("task checkpoint rejects path traversal and refuses a state directory inside the project", (t) => {
  const h = fixture();
  t.after(() => rmSync(h.directory, { recursive: true, force: true }));
  assert.throws(() => saveTaskContext({ ...h.input, changed_files: ["../secret.txt"] }, { stateDir: h.stateDir }), /TASK_CONTEXT_FILE_INVALID/u);
  assert.throws(() => saveTaskContext(h.input, { stateDir: join(h.root, "state") }), /TASK_CONTEXT_STORE_INSIDE_PROJECT/u);
});
