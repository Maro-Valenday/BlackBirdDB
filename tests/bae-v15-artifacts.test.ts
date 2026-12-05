import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { createBaeV151ArtifactDirectories, createBaeV151Workspace, resolveBaeV151ArtifactRoot } from "../scripts/bae-v15-artifacts.ts";

test("BAE V1.5.1 run artifacts use unique separated directories below the configured root", () => {
  const repository = mkdtempSync(join(tmpdir(), "bae-v151-artifact-root-"));
  try {
    const run = createBaeV151ArtifactDirectories(repository, "run-1");
    assert.equal(run.root, resolve(repository, ".tmp", "bae-v1.5.1", "run-1"));
    for (const directory of [run.validation, run.databases, run.logs, run.snapshots, run.lab]) assert.equal(existsSync(directory), true);
    assert.throws(() => createBaeV151ArtifactDirectories(repository, "run-1"), /already exists|EEXIST/u);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("BAE V1.5.1 artifact root rejects traversal and defaults workspaces below the repository run root", () => {
  const repository = mkdtempSync(join(tmpdir(), "bae-v151-artifact-guard-"));
  try {
    assert.throws(() => resolveBaeV151ArtifactRoot(repository, "../../outside"), /below .tmp\/bae-v1.5.1/u);
    const workspace = createBaeV151Workspace(repository, "probe", undefined);
    assert.equal(workspace.startsWith(resolve(repository, ".tmp", "bae-v1.5.1")), true);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("BAE V1.5.1 artifact workspaces remain inside the run lab and receive unique paths", () => {
  const repository = mkdtempSync(join(tmpdir(), "bae-v151-artifact-workspace-"));
  try {
    const run = createBaeV151ArtifactDirectories(repository, "run-2");
    const first = createBaeV151Workspace(repository, "codex-smoke", run.root);
    const second = createBaeV151Workspace(repository, "codex-smoke", run.root);
    assert.notEqual(first, second);
    assert.equal(first.startsWith(join(run.lab, "codex-smoke")), true);
    assert.equal(second.startsWith(join(run.lab, "codex-smoke")), true);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test("BAE V1.5.1 rejects repository artifact-base junctions before writing outside the repository", (context) => {
  const repository = mkdtempSync(join(tmpdir(), "bae-v151-artifact-base-link-"));
  const outside = mkdtempSync(join(tmpdir(), "bae-v151-artifact-outside-"));
  try {
    try {
      symlinkSync(outside, join(repository, ".tmp"), process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      context.skip(`directory links are unavailable: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    assert.throws(() => createBaeV151ArtifactDirectories(repository, "linked"), /symlink or file/u);
    assert.equal(existsSync(join(outside, "bae-v1.5.1")), false);
  } finally {
    rmSync(repository, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("BAE V1.5.1 rejects configured and workspace junction escapes without creating external children", (context) => {
  const repository = mkdtempSync(join(tmpdir(), "bae-v151-artifact-path-link-"));
  const outside = mkdtempSync(join(tmpdir(), "bae-v151-artifact-path-outside-"));
  try {
    const run = createBaeV151ArtifactDirectories(repository, "linked-paths");
    const configuredLink = join(resolve(repository, ".tmp", "bae-v1.5.1"), "escape");
    try {
      symlinkSync(outside, configuredLink, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      context.skip(`directory links are unavailable: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    assert.throws(() => resolveBaeV151ArtifactRoot(repository, join(".tmp", "bae-v1.5.1", "escape", "child")), /symlink or file/u);
    assert.equal(existsSync(join(outside, "child")), false);

    const labPath = join(run.root, "lab");
    rmSync(labPath, { recursive: true, force: true });
    symlinkSync(outside, labPath, process.platform === "win32" ? "junction" : "dir");
    assert.throws(() => createBaeV151Workspace(repository, "escape", run.root), /symlink or file/u);
    assert.equal(existsSync(join(outside, "escape")), false);
  } finally {
    rmSync(repository, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
