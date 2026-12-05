import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { findCodebaseSymbol, refreshCodebaseMap } from "../src/core/codebase-map.ts";

function fixture(): { base: string; root: string; cache: string } {
  const base = mkdtempSync(join(tmpdir(), "bbdb-codebase-continuity-"));
  const root = join(base, "project");
  const cache = join(base, "cache");
  mkdirSync(root, { recursive: true });
  return { base, root, cache };
}

function write(root: string, path: string, value: string): void {
  const absolute = join(root, path);
  mkdirSync(join(absolute, ".."), { recursive: true });
  writeFileSync(absolute, value, "utf8");
}

function symbols(root: string, cache: string, name: string): Array<Record<string, unknown>> {
  return (findCodebaseSymbol(root, name, { cacheDir: cache, limit: 20 }) as { results: Array<Record<string, unknown>> }).results;
}

test("rename continuity is recorded only for a unique normalized declaration", (t) => {
  const f = fixture();
  t.after(() => rmSync(f.base, { recursive: true, force: true }));
  write(f.root, "src/service.ts", "export function connect(value: string): string { return value.trim(); }\n");
  assert.equal(refreshCodebaseMap(f.root, { cacheDir: f.cache }).status, "PASS");
  const before = symbols(f.root, f.cache, "connect")[0]!;
  write(f.root, "src/service.ts", "export function open(value: string): string { return value.trim(); }\n");
  assert.equal(refreshCodebaseMap(f.root, { cacheDir: f.cache }).status, "PASS");
  const after = symbols(f.root, f.cache, "open")[0]!;
  assert.notEqual(after["id"], before["id"]);
  const continuity = after["continuity"] as Array<Record<string, unknown>>;
  assert.ok(continuity.some((row) => row["relation"] === "renamed" && row["previous_name"] === "connect"));
  assert.equal(after["stable_id"], before["id"]);
  assert.equal(after["identity_scope"], "continuity_candidate");
  assert.equal(after["identity_confidence"], "candidate");
});

test("move continuity survives deletion and reindex in a new path", (t) => {
  const f = fixture();
  t.after(() => rmSync(f.base, { recursive: true, force: true }));
  write(f.root, "src/old.ts", "export function save(value: string): string { return value.trim(); }\n");
  refreshCodebaseMap(f.root, { cacheDir: f.cache });
  const before = symbols(f.root, f.cache, "save")[0]!;
  rmSync(join(f.root, "src/old.ts"));
  write(f.root, "src/new.ts", "export function save(value: string): string { return value.trim(); }\n");
  refreshCodebaseMap(f.root, { cacheDir: f.cache });
  const after = symbols(f.root, f.cache, "save").find((row) => row["path"] === "src/new.ts")!;
  assert.notEqual(after["id"], before["id"]);
  const continuity = after["continuity"] as Array<Record<string, unknown>>;
  assert.ok(continuity.some((row) => row["relation"] === "moved" && row["previous_path"] === "src/old.ts"));
  assert.equal(after["stable_id"], before["id"]);
  assert.equal(after["identity_scope"], "continuity_candidate");
});

test("ambiguous identical declarations remain unmerged", (t) => {
  const f = fixture();
  t.after(() => rmSync(f.base, { recursive: true, force: true }));
  const body = "export function run(value: string): string { return value.trim(); }\n";
  write(f.root, "src/a.ts", body);
  write(f.root, "src/b.ts", body);
  refreshCodebaseMap(f.root, { cacheDir: f.cache });
  rmSync(join(f.root, "src/a.ts"));
  write(f.root, "src/c.ts", body);
  refreshCodebaseMap(f.root, { cacheDir: f.cache });
  const rows = symbols(f.root, f.cache, "run");
  const moved = rows.find((row) => row["path"] === "src/c.ts")!;
  const continuity = moved["continuity"] as Array<Record<string, unknown>>;
  assert.equal(continuity.some((row) => row["relation"] === "moved"), false);
  assert.equal(existsSync(join(f.root, "src/b.ts")), true);
});

test("unchanged refresh is idempotent for continuity metadata", (t) => {
  const f = fixture();
  t.after(() => rmSync(f.base, { recursive: true, force: true }));
  write(f.root, "src/idempotent.ts", "export function run(): boolean { return true; }\n");
  refreshCodebaseMap(f.root, { cacheDir: f.cache });
  write(f.root, "src/idempotent.ts", "export function open(): boolean { return true; }\n");
  refreshCodebaseMap(f.root, { cacheDir: f.cache });
  const first = symbols(f.root, f.cache, "open")[0]!;
  refreshCodebaseMap(f.root, { cacheDir: f.cache });
  const second = symbols(f.root, f.cache, "open")[0]!;
  assert.deepEqual(second["continuity"], first["continuity"]);
});
