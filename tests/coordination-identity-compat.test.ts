import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createCoordinationTask, deriveCoordinationProjectIdentity, listCoordinationSessions, listCoordinationTasks, readCoordinationEvents, registerCoordinationSession } from "../src/core/coordination-control-plane.ts";
import { deriveWorkspaceIdentity } from "../src/core/workspace-coordination.ts";
import { migrate, openStore } from "../src/core/store.ts";

test("legacy and workspace APIs derive one project namespace for the checkout", () => {
  const root = process.cwd();
  const legacy = deriveCoordinationProjectIdentity(root, "legacy-label");
  const rich = deriveWorkspaceIdentity(root, "rich-label");

  assert.equal(legacy.project_id, rich.project_id);
  const normalize = (value: string): string => value.replaceAll("\\", "/").toLocaleLowerCase();
  assert.equal(normalize(legacy.canonical_project_root), normalize(rich.canonical_root));
  assert.equal(legacy.repository_identity !== null, true);
});

test("independent non-Git roots use matching isolated project identities", () => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-identity-compat-"));
  const first = join(base, "first");
  const second = join(base, "second");
  mkdirSync(first);
  mkdirSync(second);
  try {
    const firstLegacy = deriveCoordinationProjectIdentity(first, "first");
    const firstRich = deriveWorkspaceIdentity(first, "first");
    const secondLegacy = deriveCoordinationProjectIdentity(second, "second");
    const secondRich = deriveWorkspaceIdentity(second, "second");

    assert.equal(firstLegacy.project_id, firstRich.project_id);
    assert.equal(secondLegacy.project_id, secondRich.project_id);
    assert.notEqual(firstLegacy.project_id, secondLegacy.project_id);
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("Git canonical roots remain unique inside one repository", () => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-identity-git-"));
  const repository = join(base, "repository");
  const subproject = join(repository, "src");
  mkdirSync(subproject, { recursive: true });
  try {
    execFileSync("git", ["init", "-b", "main", repository], { stdio: "ignore" });
    execFileSync("git", ["-C", repository, "config", "user.name", "Identity Test"], { stdio: "ignore" });
    execFileSync("git", ["-C", repository, "config", "user.email", "identity-test@example.invalid"], { stdio: "ignore" });
    writeFileSync(join(repository, "README.md"), "identity\n", "utf8");
    writeFileSync(join(subproject, ".keep"), "identity\n", "utf8");
    execFileSync("git", ["-C", repository, "add", "README.md"], { stdio: "ignore" });
    execFileSync("git", ["-C", repository, "add", "src/.keep"], { stdio: "ignore" });
    execFileSync("git", ["-C", repository, "commit", "-m", "identity"], { stdio: "ignore" });

    const repositoryIdentity = deriveCoordinationProjectIdentity(repository, "repo");
    const subprojectIdentity = deriveCoordinationProjectIdentity(subproject, "subproject");
    const richSubproject = deriveWorkspaceIdentity(subproject, "subproject");
    assert.notEqual(repositoryIdentity.project_id, subprojectIdentity.project_id);
    assert.equal(subprojectIdentity.project_id, richSubproject.project_id);
    const normalizeRoot = (value: string): string => value.replace(/\\/gu, "/").replace(/\/+$/u, "").toLocaleLowerCase();
    assert.equal(normalizeRoot(subprojectIdentity.canonical_project_root), normalizeRoot(richSubproject.canonical_root));
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("linked worktrees share the repository workspace and same relative project", () => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-identity-worktree-"));
  const repository = join(base, "repository");
  const worktree = join(base, "worktree");
  const subproject = join(repository, "src");
  mkdirSync(subproject, { recursive: true });
  try {
    execFileSync("git", ["init", "-b", "main", repository], { stdio: "ignore" });
    execFileSync("git", ["-C", repository, "config", "user.name", "Identity Test"], { stdio: "ignore" });
    execFileSync("git", ["-C", repository, "config", "user.email", "identity-test@example.invalid"], { stdio: "ignore" });
    writeFileSync(join(repository, "README.md"), "identity\n", "utf8");
    writeFileSync(join(subproject, ".keep"), "identity\n", "utf8");
    execFileSync("git", ["-C", repository, "add", "README.md"], { stdio: "ignore" });
    execFileSync("git", ["-C", repository, "add", "src/.keep"], { stdio: "ignore" });
    execFileSync("git", ["-C", repository, "commit", "-m", "identity"], { stdio: "ignore" });
    execFileSync("git", ["-C", repository, "worktree", "add", "--detach", worktree], { stdio: "ignore" });

    const mainIdentity = deriveWorkspaceIdentity(subproject, "main-subproject");
    const linkedIdentity = deriveWorkspaceIdentity(join(worktree, "src"), "linked-subproject");
    const mainLegacy = deriveCoordinationProjectIdentity(subproject, "main-subproject");
    const linkedLegacy = deriveCoordinationProjectIdentity(join(worktree, "src"), "linked-subproject");

    assert.equal(mainIdentity.workspace_id, linkedIdentity.workspace_id);
    assert.equal(mainIdentity.project_id, linkedIdentity.project_id);
    assert.equal(mainLegacy.project_id, linkedLegacy.project_id);
    assert.equal(mainIdentity.project_id, mainLegacy.project_id);
    assert.notEqual(mainIdentity.root_key, linkedIdentity.root_key);
  } finally {
    try { execFileSync("git", ["-C", repository, "worktree", "remove", "--force", worktree], { stdio: "ignore" }); } catch { /* best effort cleanup */ }
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("legacy sessions register across linked worktrees in one project namespace", () => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-identity-registration-"));
  const repository = join(base, "repository");
  const worktree = join(base, "worktree");
  const dbPath = join(base, "blackbird.db");
  mkdirSync(repository, { recursive: true });
  try {
    execFileSync("git", ["init", "-b", "main", repository], { stdio: "ignore" });
    execFileSync("git", ["-C", repository, "config", "user.name", "Identity Test"], { stdio: "ignore" });
    execFileSync("git", ["-C", repository, "config", "user.email", "identity-test@example.invalid"], { stdio: "ignore" });
    writeFileSync(join(repository, "README.md"), "identity\n", "utf8");
    execFileSync("git", ["-C", repository, "add", "README.md"], { stdio: "ignore" });
    execFileSync("git", ["-C", repository, "commit", "-m", "identity"], { stdio: "ignore" });
    execFileSync("git", ["-C", repository, "worktree", "add", "--detach", worktree], { stdio: "ignore" });
    const main = deriveCoordinationProjectIdentity(repository, "main");
    const linked = deriveCoordinationProjectIdentity(worktree, "linked");
    const store = openStore({ path: dbPath, schemaCheck: "skip" });
    try {
      migrate(store.db);
      registerCoordinationSession(store.db, main, { session_id: "legacy-main" });
      registerCoordinationSession(store.db, linked, { session_id: "legacy-linked" });
      createCoordinationTask(store.db, linked, "legacy-linked", { title: "linked task" });
      assert.deepEqual(listCoordinationSessions(store.db, { project_id: main.project_id }).map((row) => row.session_id).sort(), ["legacy-linked", "legacy-main"]);
      assert.equal(listCoordinationTasks(store.db, { project_id: linked.project_id, canonical_project_root: linked.canonical_project_root }).length, 1);
      assert.ok(readCoordinationEvents(store.db, { project_id: linked.project_id, canonical_project_root: linked.canonical_project_root }).some((row) => row.session_id === "legacy-linked"));
    } finally { store.close(); }
  } finally {
    try { execFileSync("git", ["-C", repository, "worktree", "remove", "--force", worktree], { stdio: "ignore" }); } catch { /* best effort cleanup */ }
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
