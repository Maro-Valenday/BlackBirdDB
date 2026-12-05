import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { addProvenance } from "../src/core/cluster-meta.ts";
import { buildContextBridge, buildContextBridgeInWorker } from "../src/core/context-bridge.ts";
import { inspectEvidenceSource, verifyEvidenceSource } from "../src/core/evidence-freshness-engine.ts";
import { saveRecord } from "../src/core/records.ts";
import { openMigratedStore } from "./support/migrated-store.ts";

test("Context Bridge annotates freshness, orders current evidence first, and retains conflicts", (t) => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-context-evidence-"));
  const store = openMigratedStore({ path: join(root, "fixture.sqlite") });
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const project = "context-evidence-project";
  const currentPath = join(root, "current.ts");
  const stalePath = join(root, "stale.ts");
  writeFileSync(currentPath, "export const current = true;\n", "utf8");
  writeFileSync(stalePath, "export const stale = true;\n", "utf8");
  const current = saveRecord(store.db, {
    title: "proxy mode enabled",
    body: "The memory proxy mode is enabled for this project.",
    kind: "fact",
    project,
    status: "PROVEN",
    evidence: "isolated context test",
    meta: { evidence_kind: "test_run" },
  }).record;
  const stale = saveRecord(store.db, {
    title: "proxy mode disabled",
    body: "The memory proxy mode is disabled for this project.",
    kind: "fact",
    project,
    status: "PROVEN",
    evidence: "isolated context test",
    meta: { evidence_kind: "test_run" },
  }).record;
  addProvenance(store.db, current.id, { source_type: "test", source_ref: "current.ts", verified_at: "2026-11-27T00:00:00.000Z" });
  addProvenance(store.db, stale.id, { source_type: "test", source_ref: "stale.ts", verified_at: "2026-11-27T00:00:00.000Z" });
  const currentSeed = inspectEvidenceSource({ recordId: current.id, project, root, sourcePath: "current.ts" });
  verifyEvidenceSource(store.db, { recordId: current.id, project, root, sourcePath: "current.ts", expectedFileHash: currentSeed.observedFileHash, checkedAt: "2026-11-27T00:00:00.000Z" });
  const staleSeed = inspectEvidenceSource({ recordId: stale.id, project, root, sourcePath: "stale.ts" });
  writeFileSync(stalePath, "export const stale = false;\n", "utf8");
  verifyEvidenceSource(store.db, { recordId: stale.id, project, root, sourcePath: "stale.ts", expectedFileHash: staleSeed.observedFileHash, checkedAt: "2026-11-27T00:01:00.000Z" });

  const result = buildContextBridge(store.db, { query: "proxy mode", project, maxRecords: 6, maxTokens: 1200 });
  assert.equal(result.status, "ready");
  assert.equal(result.source_record_ids[0], current.id);
  assert.ok(result.source_record_ids.includes(stale.id));
  assert.ok(result.evidence_conflicts?.some((finding) =>
    (finding.record_a === current.id && finding.record_b === stale.id)
    || (finding.record_a === stale.id && finding.record_b === current.id)));
  assert.match(result.context ?? "", /"evidence_freshness":\{"state":"STALE"/u);
  assert.match(result.context ?? "", /"evidence_conflicts"/u);
  assert.equal(new Set(result.source_record_ids).size, result.source_record_ids.length);
  const persisted = store.db.prepare("SELECT COUNT(*) AS count FROM conflict_findings").get() as { count: number };
  const persistedHistory = store.db.prepare("SELECT COUNT(*) AS count FROM conflict_finding_history").get() as { count: number };
  assert.equal(persisted.count, 1);
  assert.equal(persistedHistory.count, 1);
  buildContextBridge(store.db, { query: "proxy mode", project, maxRecords: 6, maxTokens: 1200 });
  const repeatedHistory = store.db.prepare("SELECT COUNT(*) AS count FROM conflict_finding_history").get() as { count: number };
  assert.equal(repeatedHistory.count, 1);
});

test("legacy records without freshness rows remain retrievable without a false CURRENT claim", (t) => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-context-legacy-"));
  const store = openMigratedStore({ path: join(root, "fixture.sqlite") });
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const record = saveRecord(store.db, {
    title: "legacy evidence record",
    body: "This record predates source fingerprint checks.",
    kind: "fact",
    project: "legacy-project",
  }).record;
  const result = buildContextBridge(store.db, { query: "legacy evidence", project: "legacy-project", maxTokens: 800 });
  assert.equal(result.status, "ready");
  assert.ok(result.source_record_ids.includes(record.id));
  assert.doesNotMatch(result.context ?? "", /"evidence_freshness":/u);
});

test("read-only Context Bridge worker can consume provisioned freshness rows", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-context-worker-evidence-"));
  const store = openMigratedStore({ path: join(root, "fixture.sqlite") });
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const project = "context-worker-evidence";
  const source = join(root, "source.ts");
  writeFileSync(source, "export const workerEvidence = true;\n", "utf8");
  const record = saveRecord(store.db, {
    title: "worker evidence record",
    body: "The read only context worker can use current evidence.",
    kind: "fact",
    project,
    status: "PROVEN",
    evidence: "isolated context worker test",
    meta: { evidence_kind: "test_run" },
  }).record;
  addProvenance(store.db, record.id, { source_type: "test", source_ref: "source.ts", verified_at: "2026-11-27T00:00:00.000Z" });
  const seed = inspectEvidenceSource({ recordId: record.id, project, root, sourcePath: "source.ts" });
  verifyEvidenceSource(store.db, { recordId: record.id, project, root, sourcePath: "source.ts", expectedFileHash: seed.observedFileHash, checkedAt: "2026-11-27T00:00:00.000Z" });

  const result = await buildContextBridgeInWorker(store.path, { query: "worker evidence", project, maxTokens: 800 });
  assert.equal(result.status, "ready");
  assert.match(result.context ?? "", /"evidence_freshness":\{"state":"CURRENT"/u);
});
