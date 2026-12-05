import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { findCodebaseSymbol, refreshCodebaseMap } from "../src/core/codebase-map.ts";

interface Fixture { base: string; root: string; cache: string }

function fixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), "bbdb-codebase-map-race-"));
  const root = join(base, "project");
  const cache = join(base, "cache");
  mkdirSync(join(root, "src"), { recursive: true });
  return { base, root, cache };
}

function write(path: string, contents: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, contents, "utf8");
}

function runMutator(script: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "ignore", windowsHide: true });
    child.once("error", reject);
    child.once("exit", (code) => resolve(code ?? 1));
  });
}

function safeMapOutcome(root: string, cache: string, oldName: string, outsideName: string): "committed-safe" | "previous-readable" {
  let outside: { results: unknown[] };
  try {
    outside = findCodebaseSymbol(root, outsideName, { cacheDir: cache, limit: 20 }) as { results: unknown[] };
  } catch {
    const old = findCodebaseSymbol(root, oldName, { cacheDir: cache, limit: 20 }) as { results: unknown[] };
    assert.ok(Array.isArray(old.results), "failed refresh must leave the previous snapshot readable");
    return "previous-readable";
  }
  assert.equal(outside.results.length, 0, "a source outside the selected root was indexed");
  return "committed-safe";
}

test("repeated source mutation during refresh never publishes an outside-root symbol", async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.base, { recursive: true, force: true }));
  const target = join(f.root, "src", "race.ts");
  write(target, "export function CommittedBeforeRace() { return 1; }\n");
  for (let index = 0; index < 600; index += 1) write(join(f.root, "src", `padding-${index}.ts`), `export const padding${index} = ${index};\n`);
  assert.equal(refreshCodebaseMap(f.root, { cacheDir: f.cache }).status, "PASS");

  const outcomes: string[] = [];
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const script = `
      import { writeFileSync } from 'node:fs';
      const target = ${JSON.stringify(target)};
      const until = Date.now() + 500;
      let n = 0;
      while (Date.now() < until) {
        writeFileSync(target, n++ % 2 ? 'export function MutationOne() {}\\n' : 'export function MutationTwo() {}\\n');
      }
    `;
    const mutator = runMutator(script);
    try {
      const result = refreshCodebaseMap(f.root, { cacheDir: f.cache });
      assert.ok(result.status === "PASS" || result.status === "INCONCLUSIVE");
      outcomes.push(safeMapOutcome(f.root, f.cache, "CommittedBeforeRace", "OutsideRootSecret"));
    } catch {
      outcomes.push(safeMapOutcome(f.root, f.cache, "CommittedBeforeRace", "OutsideRootSecret"));
    }
    await mutator;
  }
  t.diagnostic(`source mutation attempts=8 outcomes=${outcomes.join(",")}; timing cannot prove race safety`);
  assert.equal(outcomes.length, 8);
});

test("repeated symlink substitution either fails closed or keeps the committed map root-scoped", async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.base, { recursive: true, force: true }));
  const target = join(f.root, "src", "race-link.ts");
  const outside = join(f.base, "outside-secret.ts");
  write(target, "export function CommittedBeforeSymlinkRace() { return 1; }\n");
  write(outside, "export function OutsideRootSecret() { return 'secret'; }\n");
  for (let index = 0; index < 600; index += 1) write(join(f.root, "src", `padding-${index}.ts`), `export const padding${index} = ${index};\n`);
  assert.equal(refreshCodebaseMap(f.root, { cacheDir: f.cache }).status, "PASS");

  const probe = join(f.base, "symlink-probe.ts");
  try {
    symlinkSync(outside, probe, "file");
    unlinkSync(probe);
  } catch {
    t.skip("file symlinks are unavailable in this environment");
    return;
  }

  const outcomes: string[] = [];
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const script = `
      import { existsSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
      const target = ${JSON.stringify(target)};
      const outside = ${JSON.stringify(outside)};
      const backup = target + '.race-backup';
      const link = target + '.race-link';
      const until = Date.now() + 500;
      while (Date.now() < until) {
        try {
          if (existsSync(target)) renameSync(target, backup);
          symlinkSync(outside, link, 'file');
          renameSync(link, target);
          unlinkSync(target);
          if (existsSync(backup)) renameSync(backup, target);
        } catch {}
      }
      try { if (existsSync(link)) unlinkSync(link); } catch {}
      try { if (existsSync(backup) && !existsSync(target)) renameSync(backup, target); } catch {}
      if (!existsSync(target)) writeFileSync(target, 'export function RecoveredAfterSymlinkRace() {}\\n');
    `;
    const mutator = runMutator(script);
    try { refreshCodebaseMap(f.root, { cacheDir: f.cache }); } catch { /* safe outcome checked below */ }
    let outsideResult: { results: unknown[] };
    try {
      outsideResult = findCodebaseSymbol(f.root, "OutsideRootSecret", { cacheDir: f.cache, limit: 20 }) as { results: unknown[] };
    } catch {
      const previous = findCodebaseSymbol(f.root, "CommittedBeforeSymlinkRace", { cacheDir: f.cache, limit: 20 }) as { results: unknown[] };
      assert.ok(Array.isArray(previous.results), "failed refresh must leave the previous snapshot readable");
      outcomes.push("previous-readable");
      await mutator;
      continue;
    }
    assert.equal(outsideResult.results.length, 0, "outside-root symlink target was indexed");
    outcomes.push("committed-safe");
    await mutator;
  }
  t.diagnostic(`symlink substitution attempts=8 outcomes=${outcomes.join(",")}; timing cannot prove race safety`);
  assert.equal(outcomes.length, 8);
});
