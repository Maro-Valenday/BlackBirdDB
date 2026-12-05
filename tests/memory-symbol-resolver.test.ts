import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { refreshCodebaseMap } from "../src/core/codebase-map.ts";
import { extractSourceReferences, resolveCodeSymbolLinks, resolveStackSourceLocations } from "../src/core/code-symbol-links.ts";

function fixture(label: string) {
  const base = mkdtempSync(join(tmpdir(), `bbdb-symbol-links-${label}-`));
  const root = join(base, "project");
  const cache = join(base, "cache");
  mkdirSync(join(root, "src"), { recursive: true });
  return { base, root, cache };
}

function cleanup(t: { after(fn: () => void): void }, base: string): void {
  t.after(() => rmSync(base, { recursive: true, force: true }));
}

test("resolves an explicit current symbol with provenance", (t) => {
  const f = fixture("exact"); cleanup(t, f.base);
  writeFileSync(join(f.root, "src/service.ts"), "export function connect() { return true; }\n", "utf8");
  refreshCodebaseMap(f.root, { cacheDir: f.cache });
  const link = resolveCodeSymbolLinks(f.root, [{ path: "src/service.ts", symbol: "connect", evidence: "error code_ref" }], { cacheDir: f.cache })[0]!;
  assert.equal(link.state, "current");
  assert.equal(link.symbol, "connect");
  assert.equal(link.provenance.basis, "error code_ref");
});

test("marks a changed source map stale until refresh", (t) => {
  const f = fixture("stale"); cleanup(t, f.base);
  const path = join(f.root, "src/service.ts");
  writeFileSync(path, "export function connect() { return true; }\n", "utf8");
  refreshCodebaseMap(f.root, { cacheDir: f.cache });
  writeFileSync(path, "export function connect() { return false; }\n", "utf8");
  const link = resolveCodeSymbolLinks(f.root, [{ path: "src/service.ts", symbol: "connect" }], { cacheDir: f.cache })[0]!;
  assert.equal(link.state, "stale");
  assert.equal(link.reason, "map_not_current");
});

test("keeps duplicate symbols ambiguous", (t) => {
  const f = fixture("ambiguous"); cleanup(t, f.base);
  writeFileSync(join(f.root, "src/service.ts"), "export function connect() { return true; }\nexport function connect(value: string) { return value; }\n", "utf8");
  refreshCodebaseMap(f.root, { cacheDir: f.cache });
  const link = resolveCodeSymbolLinks(f.root, [{ path: "src/service.ts", symbol: "connect" }], { cacheDir: f.cache })[0]!;
  assert.equal(link.state, "ambiguous");
  assert.ok(link.candidate_count > 1);
});

test("resolves an unambiguous stack trace source location", (t) => {
  const f = fixture("stack"); cleanup(t, f.base);
  writeFileSync(join(f.root, "src/service.ts"), "export function connect() { return true; }\n", "utf8");
  refreshCodebaseMap(f.root, { cacheDir: f.cache });
  const refs = extractSourceReferences("Error: failed at src/service.ts:1:7");
  assert.deepEqual(refs[0], { path: "src/service.ts", line: 1, evidence: "stack_trace_source_location" });
  const link = resolveStackSourceLocations(f.root, "Error: failed at src/service.ts:1:7", 4, { cacheDir: f.cache })[0]!;
  assert.equal(link.state, "current");
  assert.equal(link.symbol, "connect");
  assert.equal(link.provenance.basis, "stack_trace_source_location");
});

test("does not resolve a reference from another project root", (t) => {
  const a = fixture("cross-a"); const b = fixture("cross-b");
  t.after(() => { rmSync(a.base, { recursive: true, force: true }); rmSync(b.base, { recursive: true, force: true }); });
  writeFileSync(join(a.root, "src/service.ts"), "export function connect() { return true; }\n", "utf8");
  writeFileSync(join(b.root, "src/other.ts"), "export function other() { return true; }\n", "utf8");
  refreshCodebaseMap(a.root, { cacheDir: a.cache });
  refreshCodebaseMap(b.root, { cacheDir: b.cache });
  const link = resolveCodeSymbolLinks(b.root, [{ path: "src/service.ts", symbol: "connect" }], { cacheDir: b.cache })[0]!;
  assert.equal(link.state, "unresolved");
});
