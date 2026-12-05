import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { codebaseMapCachePath, findCodebaseSymbol, getCodebaseMapStats, refreshCodebaseMap } from "../src/core/codebase-map.ts";

test("schema 3 derived cache upgrades additively on the next writable refresh", (t) => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-codebase-schema-upgrade-"));
  const root = join(base, "project");
  const cache = join(base, "cache");
  t.after(() => rmSync(base, { recursive: true, force: true }));
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "legacy.ts"), "export function legacy(value: string): string { return value.trim(); }\n", "utf8");

  assert.equal(refreshCodebaseMap(root, { cacheDir: cache }).status, "PASS");
  const indexPath = codebaseMapCachePath(root, cache);
  const db = new DatabaseSync(indexPath);
  try {
    db.exec("DROP TABLE map_symbol_history; DROP TABLE map_symbol_relations; UPDATE map_meta SET value='3' WHERE key='schema_version'; UPDATE map_meta SET value='2.0.0' WHERE key='analyzer_version';");
  } finally { db.close(); }

  const upgraded = refreshCodebaseMap(root, { cacheDir: cache });
  assert.equal(upgraded.status, "PASS");
  assert.equal(upgraded.changes.updated, 1);
  const stats = getCodebaseMapStats(root, { cacheDir: cache, verifyFreshness: false }) as { index: Record<string, unknown> };
  assert.equal(stats.index.schema_version, 4);
  const row = (findCodebaseSymbol(root, "legacy", { cacheDir: cache, limit: 20 }) as { results: Array<Record<string, unknown>> }).results[0]!;
  assert.equal(row.signature !== null, true);
  assert.equal(row.parser_version, "token-grammar-v1");
});
