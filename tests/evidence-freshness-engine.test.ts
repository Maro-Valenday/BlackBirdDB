import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import {
  inspectEvidenceSource,
  readEvidenceFreshness,
  readEvidenceFreshnessHistory,
  verifyEvidenceSource,
} from "../src/core/evidence-freshness-engine.ts";

function fixture(): { root: string; db: DatabaseSync; file: string } {
  const root = mkdtempSync(join(tmpdir(), "bbdb-evidence-freshness-"));
  const file = join(root, "module.ts");
  writeFileSync(file, "export function alpha() { return 1; }\nexport function beta() { return 2; }\n", "utf8");
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE records(id TEXT PRIMARY KEY, status TEXT NOT NULL); INSERT INTO records VALUES ('r1','PROVEN');");
  return { root, db, file };
}

test("symbol fingerprint stays current across unrelated edits and becomes stale on relevant edits", () => {
  const fx = fixture();
  try {
    const initial = inspectEvidenceSource({ recordId: "r1", project: "p", root: fx.root, sourcePath: "module.ts", symbol: "alpha" });
    assert.equal(initial.state, "UNVERIFIABLE");
    writeFileSync(fx.file, "export function alpha() { return 1; }\nexport function beta() { return 99; }\n", "utf8");
    const unrelated = verifyEvidenceSource(fx.db, { ...initial, root: fx.root, sourcePath: "module.ts", expectedFileHash: initial.observedFileHash, expectedFragmentHash: initial.observedFragmentHash });
    assert.equal(unrelated.state, "CURRENT");
    assert.equal(unrelated.reason, "unrelated_source_change");
    writeFileSync(fx.file, "export function alpha() { return 7; }\nexport function beta() { return 99; }\n", "utf8");
    const stale = verifyEvidenceSource(fx.db, { recordId: "r1", project: "p", root: fx.root, sourcePath: "module.ts", symbol: "alpha", expectedFileHash: initial.observedFileHash, expectedFragmentHash: initial.observedFragmentHash });
    assert.equal(stale.state, "STALE");
    assert.equal(stale.reason, "relevant_source_changed");
    assert.equal((fx.db.prepare("SELECT status FROM records WHERE id='r1'").get() as { status: string }).status, "PROVEN");
  } finally { fx.db.close(); rmSync(fx.root, { recursive: true, force: true }); }
});

test("file-level evidence treats any file hash change as stale", () => {
  const fx = fixture();
  try {
    const initial = inspectEvidenceSource({ recordId: "r1", project: "p", root: fx.root, sourcePath: "module.ts" });
    writeFileSync(fx.file, "export function alpha() { return 1; }\nexport function beta() { return 99; }\n", "utf8");
    const result = verifyEvidenceSource(fx.db, {
      recordId: "r1", project: "p", root: fx.root, sourcePath: "module.ts",
      expectedFileHash: initial.observedFileHash,
    });
    assert.equal(result.state, "STALE");
    assert.equal(result.reason, "relevant_source_changed");
  } finally { fx.db.close(); rmSync(fx.root, { recursive: true, force: true }); }
});

test("missing, unavailable, traversal, secret, oversized and invalid UTF-8 sources fail closed", () => {
  const fx = fixture();
  try {
    assert.equal(inspectEvidenceSource({ recordId: "r1", project: "p", root: fx.root, sourcePath: "gone.ts", expectedFileHash: "a".repeat(64) }).state, "MISSING");
    assert.equal(inspectEvidenceSource({ recordId: "r1", project: "p", root: fx.root, sourcePath: "../outside.ts", expectedFileHash: "a".repeat(64) }).state, "UNVERIFIABLE");
    writeFileSync(join(fx.root, ".env"), "SECRET=x", "utf8");
    assert.equal(inspectEvidenceSource({ recordId: "r1", project: "p", root: fx.root, sourcePath: ".env", expectedFileHash: "a".repeat(64) }).reason, "secret_source");
    mkdirSync(join(fx.root, ".ssh"));
    writeFileSync(join(fx.root, ".ssh", "known_hosts"), "host", "utf8");
    assert.equal(inspectEvidenceSource({ recordId: "r1", project: "p", root: fx.root, sourcePath: ".ssh/known_hosts", expectedFileHash: "a".repeat(64) }).reason, "secret_source");
    writeFileSync(join(fx.root, "id_rsa"), "PRIVATE KEY", "utf8");
    assert.equal(inspectEvidenceSource({ recordId: "r1", project: "p", root: fx.root, sourcePath: "id_rsa", expectedFileHash: "a".repeat(64) }).reason, "secret_source");
    writeFileSync(join(fx.root, "bad.ts"), Buffer.from([0xff, 0xfe]));
    assert.equal(inspectEvidenceSource({ recordId: "r1", project: "p", root: fx.root, sourcePath: "bad.ts", expectedFileHash: "a".repeat(64) }).reason, "invalid_utf8");
    writeFileSync(join(fx.root, "huge.ts"), Buffer.alloc(1_048_577, 65));
    assert.equal(inspectEvidenceSource({ recordId: "r1", project: "p", root: fx.root, sourcePath: "huge.ts", expectedFileHash: "a".repeat(64) }).reason, "source_too_large");
  } finally { fx.db.close(); rmSync(fx.root, { recursive: true, force: true }); }
});

test("a missing project root is unverifiable while a deleted source in a valid root is missing", () => {
  const missingRoot = inspectEvidenceSource({ recordId: "r-root", project: "p", root: join(tmpdir(), "bbdb-no-such-root"), sourcePath: "module.ts" });
  assert.equal(missingRoot.state, "UNVERIFIABLE");
  assert.equal(missingRoot.reason, "source_unreadable");
  const fx = fixture();
  try {
    rmSync(fx.file);
    const missingSource = inspectEvidenceSource({ recordId: "r-source", project: "p", root: fx.root, sourcePath: "module.ts" });
    assert.equal(missingSource.state, "MISSING");
  } finally {
    fx.db.close();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("symlink escape is rejected when the host permits symlink creation", (t) => {
  const fx = fixture();
  const outside = mkdtempSync(join(tmpdir(), "bbdb-evidence-outside-"));
  try {
    writeFileSync(join(outside, "public.ts"), "export const value = 1;", "utf8");
    try { symlinkSync(outside, join(fx.root, "link"), "junction"); } catch { t.skip("symlink creation is unavailable on this host"); return; }
    const result = inspectEvidenceSource({ recordId: "r1", project: "p", root: fx.root, sourcePath: "link/public.ts", expectedFileHash: "a".repeat(64) });
    assert.equal(result.state, "UNVERIFIABLE");
    assert.equal(result.reason, "source_outside_root");
  } finally { fx.db.close(); rmSync(fx.root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

test("persistence is idempotent and keeps immutable history without changing truth", () => {
  const fx = fixture();
  try {
    const first = inspectEvidenceSource({ recordId: "r1", project: "p", root: fx.root, sourcePath: "module.ts", symbol: "alpha" });
    const input = { recordId: "r1", project: "p", root: fx.root, sourcePath: "module.ts", symbol: "alpha", expectedFileHash: first.observedFileHash, expectedFragmentHash: first.observedFragmentHash, checkedAt: "2026-11-27T00:00:00.000Z" };
    const a = verifyEvidenceSource(fx.db, input);
    const b = verifyEvidenceSource(fx.db, input);
    assert.equal(a.state, "CURRENT");
    assert.equal(b.state, "CURRENT");
    assert.equal(readEvidenceFreshness(fx.db, "r1").length, 1);
    assert.equal(readEvidenceFreshnessHistory(fx.db, a.evidenceId).length, 1);
    assert.equal((fx.db.prepare("SELECT status FROM records WHERE id='r1'").get() as { status: string }).status, "PROVEN");
    writeFileSync(fx.file, "export function alpha() { return 8; }\nexport function beta() { return 2; }\n", "utf8");
    verifyEvidenceSource(fx.db, { ...input, checkedAt: "2026-11-27T00:01:00.000Z" });
    assert.equal(readEvidenceFreshnessHistory(fx.db, a.evidenceId).length, 2);
  } finally { fx.db.close(); rmSync(fx.root, { recursive: true, force: true }); }
});

test("historical claims remain representable when current evidence is stale", () => {
  const fx = fixture();
  try {
    const old = inspectEvidenceSource({ recordId: "r1", project: "p", root: fx.root, sourcePath: "module.ts", symbol: "alpha" });
    writeFileSync(fx.file, "export function alpha() { return 42; }\nexport function beta() { return 2; }\n", "utf8");
    const result = verifyEvidenceSource(fx.db, { recordId: "r1", project: "p", root: fx.root, sourcePath: "module.ts", symbol: "alpha", expectedFileHash: old.observedFileHash, expectedFragmentHash: old.observedFragmentHash });
    assert.equal(result.state, "STALE");
    assert.equal((fx.db.prepare("SELECT status FROM records WHERE id='r1'").get() as { status: string }).status, "PROVEN");
  } finally { fx.db.close(); rmSync(fx.root, { recursive: true, force: true }); }
});

test("file-level checks with a null symbol remain idempotent", () => {
  const fx = fixture();
  try {
    const seed = inspectEvidenceSource({ recordId: "r1", project: "p", root: fx.root, sourcePath: "module.ts" });
    const input = { recordId: "r1", project: "p", root: fx.root, sourcePath: "module.ts", expectedFileHash: seed.observedFileHash, checkedAt: "2026-11-27T00:00:00.000Z" };
    const first = verifyEvidenceSource(fx.db, input);
    const second = verifyEvidenceSource(fx.db, input);
    assert.equal(first.state, "CURRENT");
    assert.equal(second.evidenceId, first.evidenceId);
    assert.equal(readEvidenceFreshness(fx.db, "r1").length, 1);
    assert.equal(readEvidenceFreshnessHistory(fx.db, first.evidenceId).length, 1);
  } finally { fx.db.close(); rmSync(fx.root, { recursive: true, force: true }); }
});

test("a source reverting to an earlier fingerprint records a new transition once", () => {
  const fx = fixture();
  try {
    const original = "export function alpha() { return 1; }\nexport function beta() { return 2; }\n";
    const changed = "export function alpha() { return 7; }\nexport function beta() { return 2; }\n";
    const seed = inspectEvidenceSource({ recordId: "r1", project: "p", root: fx.root, sourcePath: "module.ts", symbol: "alpha" });
    const input = { recordId: "r1", project: "p", root: fx.root, sourcePath: "module.ts", symbol: "alpha", expectedFileHash: seed.observedFileHash, expectedFragmentHash: seed.observedFragmentHash };
    verifyEvidenceSource(fx.db, { ...input, checkedAt: "2026-11-27T00:00:00.000Z" });
    writeFileSync(fx.file, changed, "utf8");
    verifyEvidenceSource(fx.db, { ...input, checkedAt: "2026-11-27T00:01:00.000Z" });
    writeFileSync(fx.file, original, "utf8");
    verifyEvidenceSource(fx.db, { ...input, checkedAt: "2026-11-27T00:02:00.000Z" });
    const row = readEvidenceFreshness(fx.db, "r1")[0]!;
    assert.equal(row.state, "CURRENT");
    assert.equal(readEvidenceFreshnessHistory(fx.db, row.evidenceId).length, 3);
    verifyEvidenceSource(fx.db, { ...input, checkedAt: "2026-11-27T00:03:00.000Z" });
    assert.equal(readEvidenceFreshnessHistory(fx.db, row.evidenceId).length, 3);
  } finally { fx.db.close(); rmSync(fx.root, { recursive: true, force: true }); }
});
