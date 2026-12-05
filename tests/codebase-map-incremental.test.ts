import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { codebaseMapCachePath, getCodebaseMapStats, refreshCodebaseMap } from "../src/core/codebase-map.ts";

function fixture(): { base: string; root: string; cache: string } {
  const base = mkdtempSync(join(tmpdir(), "bbdb-codebase-incremental-"));
  const root = join(base, "project");
  const cache = join(base, "cache");
  mkdirSync(root, { recursive: true });
  return { base, root, cache };
}

function write(root: string, path: string, content: string): void {
  const absolute = join(root, path);
  mkdirSync(join(absolute, ".."), { recursive: true });
  writeFileSync(absolute, content, "utf8");
}

function edgeSnapshot(root: string, cache: string): { edges: string[]; scope: string } {
  const db = new DatabaseSync(codebaseMapCachePath(root, cache), { readOnly: true });
  try {
    const edges = (db.prepare("SELECT source_id || '|' || target_id || '|' || type || '|' || evidence AS value FROM map_edges ORDER BY value").all() as Array<{ value: string }>).map((row) => row.value);
    const scope = String((db.prepare("SELECT value FROM map_meta WHERE key='last_edge_rebuild_scope'").get() as { value?: unknown } | undefined)?.value ?? "");
    return { edges, scope };
  } finally { db.close(); }
}

test("unchanged refresh skips edge publication and changed imports remove stale targets", (t) => {
  const f = fixture();
  t.after(() => rmSync(f.base, { recursive: true, force: true }));
  write(f.root, "src/provider.ts", "export function oldTarget(): string { return 'old'; }\n");
  write(f.root, "src/client.ts", "import { oldTarget } from './provider'; export function callTarget(): string { return oldTarget(); }\n");
  assert.equal(refreshCodebaseMap(f.root, { cacheDir: f.cache }).status, "PASS");
  const first = edgeSnapshot(f.root, f.cache);
  assert.equal(first.scope, "incremental");
  const unchanged = refreshCodebaseMap(f.root, { cacheDir: f.cache });
  assert.equal(unchanged.changes.unchanged, 2);
  assert.equal(edgeSnapshot(f.root, f.cache).scope, "unchanged");

  write(f.root, "src/provider.ts", "export function newTarget(): string { return 'new'; }\n");
  write(f.root, "src/client.ts", "import { newTarget } from './provider'; export function callTarget(): string { return newTarget(); }\n");
  assert.equal(refreshCodebaseMap(f.root, { cacheDir: f.cache }).status, "PASS");
  const updated = edgeSnapshot(f.root, f.cache);
  assert.equal(updated.scope, "incremental");
  assert.equal(updated.edges.some((edge) => edge.includes("oldTarget")), false);
  assert.equal(updated.edges.some((edge) => edge.includes("newTarget")), true);

  rmSync(join(f.root, "src/provider.ts"));
  assert.equal(refreshCodebaseMap(f.root, { cacheDir: f.cache }).status, "PASS");
  const deleted = edgeSnapshot(f.root, f.cache);
  assert.equal(deleted.edges.some((edge) => edge.includes("src/provider.ts")), false);
  assert.equal(getCodebaseMapStats(f.root, { cacheDir: f.cache }).index.edge_rebuild_scope, "incremental");
});

function runChild(root: string, cache: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const sourcePath = resolve("src/core/codebase-map.ts").replace(/\\/g, "/");
  const script = [
    `const { refreshCodebaseMap } = await import(${JSON.stringify(`file:///${sourcePath}`)});`,
    "const result = refreshCodebaseMap(process.argv[1], { cacheDir: process.argv[2] });",
    "process.stdout.write(JSON.stringify(result));",
  ].join("\n");
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, root, cache], {
      cwd: resolve("."), windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("close", (code) => resolvePromise({ code, stdout, stderr }));
  });
}

test("two concurrent refreshes converge on one committed snapshot", async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.base, { recursive: true, force: true }));
  write(f.root, "src/value.ts", "export function value(): string { return 'one'; }\n");
  // Exercise the first-cache initialization race as well as the ordinary
  // refresh race. Both processes must publish a complete derived snapshot.
  const [initialFirst, initialSecond] = await Promise.all([runChild(f.root, f.cache), runChild(f.root, f.cache)]);
  assert.equal(initialFirst.code, 0, initialFirst.stderr);
  assert.equal(initialSecond.code, 0, initialSecond.stderr);
  assert.equal(getCodebaseMapStats(f.root, { verifyFreshness: true, cacheDir: f.cache }).freshness_check?.freshness, "current_at_check");
  write(f.root, "src/value.ts", "export function value(): string { return 'two'; }\n");
  const [first, second] = await Promise.all([runChild(f.root, f.cache), runChild(f.root, f.cache)]);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(second.code, 0, second.stderr);
  const snapshot = edgeSnapshot(f.root, f.cache);
  assert.ok(["incremental", "unchanged"].includes(snapshot.scope));
  const stats = getCodebaseMapStats(f.root, { verifyFreshness: true, cacheDir: f.cache }) as { freshness_check?: { freshness?: string } };
  assert.equal(stats.freshness_check?.freshness, "current_at_check");
});

