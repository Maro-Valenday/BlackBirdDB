import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { buildAutomaticContext } from "../src/core/automatic-context.ts";
import { verifyEvidenceSource } from "../src/core/evidence-freshness-engine.ts";
import { RevisionStageCache } from "../src/core/revision-cache.ts";
import { DeliveryCoordinator } from "../src/core/delivery-coordinator.ts";
import { saveRecord } from "../src/core/records.ts";
import { migrate, openStore } from "../src/core/store.ts";

function fixture(label: string) {
  const directory = mkdtempSync(join(tmpdir(), `bbdb-incremental-${label}-`));
  const root = join(directory, "project");
  mkdirSync(root, { recursive: true });
  const dbPath = join(directory, "blackbird.db");
  const store = openStore({ path: dbPath, schemaCheck: "skip" });
  migrate(store.db);
  store.close();
  return { directory, root, dbPath, project: "project" };
}

function addRecord(db: DatabaseSync, project: string, title: string): string {
  return saveRecord(db, {
    kind: "decision",
    project,
    title,
    body: `${title} is a scoped revision-aware context fixture.`,
    status: "PROVEN",
    evidence: "isolated incremental rebuild test",
    meta: { evidence_kind: "test_run" },
  }).record.id;
}

test("evidence mutation reuses retrieval/ranking and rebuilds only the affected memory entry", (t) => {
  const fx = fixture("evidence");
  t.after(() => rmSync(fx.directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));
  const db = new DatabaseSync(fx.dbPath);
  try {
    const firstId = addRecord(db, fx.project, "Xylophone evidence");
    const secondId = addRecord(db, fx.project, "Xylophone delivery");
    for (let index = 0; index < 10; index += 1) addRecord(db, fx.project, `Unrelated cache note ${index}`);
    const source = join(fx.root, "evidence.txt");
    writeFileSync(source, "evidence-v1\n", "utf8");
    const sourceHash = createHash("sha256").update("evidence-v1\n").digest("hex");
    verifyEvidenceSource(db, {
      recordId: firstId,
      project: fx.project,
      root: fx.root,
      sourcePath: "evidence.txt",
      expectedFileHash: sourceHash,
      checkedAt: "2026-11-27T00:00:00.000Z",
      operationKey: "incremental-evidence-v1",
    });
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='evidence_freshness'").get());
    assert.ok(db.prepare("SELECT 1 FROM evidence_freshness WHERE record_id=?").get(firstId));

    const stageCache = new RevisionStageCache(32);
    const common = {
      db,
      project: fx.project,
      root: fx.root,
      prompt: "xylophone",
      maxChars: 4_000,
      maxRecords: 4,
      stageCache,
      stageRevision: "records-revision-1",
      now: new Date("2026-11-27T00:00:00.000Z"),
    } as const;
    const first = buildAutomaticContext(common);
    assert.equal(first.stage_metrics?.retrieval, "REBUILT");
    assert.equal(first.stage_metrics?.ranking, "REBUILT");
    assert.ok(first.included_ids.includes(firstId), JSON.stringify(first));
    assert.ok(first.included_ids.includes(secondId), JSON.stringify(first));
    assert.equal(first.stage_metrics?.memory_entries_rebuilt, 2);

    const warm = buildAutomaticContext(common);
    assert.equal(warm.stage_metrics?.retrieval, "REUSED");
    assert.equal(warm.stage_metrics?.ranking, "REUSED");
    assert.equal(warm.stage_metrics?.memory_entries_reused, 2);
    assert.equal(warm.stage_metrics?.memory_entries_rebuilt, 0);
    assert.equal(warm.context, first.context);

    writeFileSync(source, "evidence-v2\n", "utf8");
    const nextHash = createHash("sha256").update("evidence-v2\n").digest("hex");
    verifyEvidenceSource(db, {
      recordId: firstId,
      project: fx.project,
      root: fx.root,
      sourcePath: "evidence.txt",
      expectedFileHash: nextHash,
      checkedAt: "2026-11-27T00:00:00.000Z",
      operationKey: "incremental-evidence-v2",
    });
    const partial = buildAutomaticContext(common);
    assert.equal(partial.stage_metrics?.retrieval, "REUSED");
    assert.equal(partial.stage_metrics?.ranking, "REUSED");
    assert.equal(partial.stage_metrics?.memory_entries_rebuilt, 1);
    assert.equal(partial.stage_metrics?.memory_entries_reused, 1);
    assert.match(partial.context, /"evidence_freshness"/u);
  } finally {
    db.close();
  }
});

test("input mutation during a build rejects stale publication and allows a later rebuild", (t) => {
  const fx = fixture("delivery-guard");
  t.after(() => rmSync(fx.directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));
  const coordinator = new DeliveryCoordinator<{ context: string }>({ enabled: true });
  const source = join(fx.root, "guard.txt");
  writeFileSync(source, "guard-v1\n", "utf8");
  let expectedRevision = createHash("sha256").update(readFileSync(source)).digest("hex");
  const request = (build: () => { context: string }, validate = () => createHash("sha256").update(readFileSync(source)).digest("hex") === expectedRevision, allowStale = false) => coordinator.deliverSync({
    identity: { project: fx.project, root: fx.root, session: "guard-session" },
    scope: "project",
    memoryRevision: "stable-key",
    codeRevision: "code-1",
    lifecyclePolicy: "automatic-context:v1:project",
    modelContextBudget: 2_000,
    focus: "guard",
    layer: "dynamic",
    build,
    validate,
    ...(allowStale ? { allowStale: () => true } : {}),
    suppressDuplicate: false,
  });

  const stale = request(() => {
    writeFileSync(source, "guard-v2\n", "utf8");
    return { context: "stale-build" };
  });
  assert.equal(stale.status, "error");
  assert.equal(stale.value, null);
  assert.equal(coordinator.cache.get(stale.key), null, "stale output must never enter the cache");

  expectedRevision = createHash("sha256").update(readFileSync(source)).digest("hex");
  const fresh = request(() => ({ context: "fresh-build" }));
  assert.equal(fresh.status, "miss");
  assert.equal(fresh.value?.context, "fresh-build");
  const hit = request(() => ({ context: "should-not-run" }));
  assert.equal(hit.status, "hit");
  assert.equal(hit.value?.context, "fresh-build");

  const throwing = request(() => ({ context: "must-not-fallback" }), () => { throw new Error("validator-unavailable"); }, true);
  assert.equal(throwing.status, "error");
  assert.equal(throwing.value, null, "validator failure must not return the invalidated stale entry");
});

