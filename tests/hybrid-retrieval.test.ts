import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { buildContextBridge } from "../src/core/context-bridge.ts";
import { saveRecord } from "../src/core/records.ts";
import { openMigratedStore } from "./support/migrated-store.ts";
import { hybridRetriever, resolveHybridConfig, retrieveHybrid } from "../src/core/hybrid-retrieval.ts";
import { VectorIndex, type VectorEmbedder } from "../src/core/vector-retrieval.ts";
import { SCORING_POLICY } from "../src/core/policy.ts";

function fixture(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-hybrid-"));
  const store = openMigratedStore({ path: join(dir, "fixture.sqlite") });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return store;
}

function embedder(): VectorEmbedder {
  return { model: "fixture", version: "1", dimension: 2, semantic: true, embed: (text) => text.includes("needle") || text.includes("semantic") ? [1, 0] : [0, 1] };
}

function add(store: ReturnType<typeof openMigratedStore>, title: string, body: string, project = "p", status = "PROVEN", session_id?: string) {
  return saveRecord(store.db, { title, body, kind: "fact", project, status, session_id, evidence: status === "PROVEN" ? "fixture" : undefined, meta: status === "PROVEN" ? { evidence_kind: "test_run" } : undefined }).record;
}

test("flags are opt-in and invalid values do not enable hybrid", () => {
  assert.equal(resolveHybridConfig({}).enabled, false);
  assert.equal(resolveHybridConfig({ BBDB_HYBRID_RETRIEVAL: "true", BBDB_HYBRID_VECTOR_LIMIT: "999" }).vectorLimit, 100);
  assert.equal(resolveHybridConfig({ BBDB_HYBRID_RETRIEVAL: "maybe" }).enabled, false);
});

test("disabled hybrid is byte-compatible with the canonical baseline", (t) => {
  const store = fixture(t);
  add(store, "needle title", "needle body");
  const index = new VectorIndex({ embedder: embedder() });
  index.upsert({ id: "missing", project: "p", text: "semantic concept", provenanceRefs: ["source:1"] });
  const baseline = retrieveHybrid(store.db, { query: "needle", project: "p", scope: "project", limit: 5 }, { index, config: { enabled: false } });
  assert.equal(baseline.hits.length, 1);
  assert.equal(baseline.diagnostics.hybrid.fallbackReason, "DISABLED");
});

test("hybrid admits a vector-only candidate without crossing project scope", (t) => {
  const store = fixture(t);
  const vector = add(store, "semantic only", "semantic concept");
  add(store, "foreign semantic", "semantic concept", "other");
  const index = new VectorIndex({ embedder: embedder() });
  index.upsert({ id: vector.id, project: "p", text: "semantic concept", contentHash: vector.content_hash, provenanceRefs: ["memory:1"] });
  index.upsert({ id: "foreign", project: "other", text: "semantic concept", provenanceRefs: ["memory:2"] });
  const result = retrieveHybrid(store.db, { query: "needle", project: "p", scope: "project", limit: 5 }, { index, config: { enabled: true } });
  assert.deepEqual(result.hits.map((hit) => hit.id), [vector.id]);
  assert.deepEqual(result.diagnostics.hybrid.vectorProvenance, [{ id: vector.id, refs: ["memory:1"] }]);
});

test("RRF deduplicates baseline and vector channels and unavailable vector falls back", (t) => {
  const store = fixture(t);
  const row = add(store, "needle title", "needle semantic");
  const index = new VectorIndex({ embedder: embedder() });
  index.upsert({ id: row.id, project: "p", text: "needle semantic", contentHash: row.content_hash, provenanceRefs: ["r"] });
  const result = retrieveHybrid(store.db, { query: "needle", project: "p", scope: "project", limit: 5 }, { index, config: { enabled: true } });
  assert.deepEqual(result.hits.map((hit) => hit.id), [row.id]);
  assert.equal(result.diagnostics.hybrid.channels.fts5, 1);
  assert.equal(result.diagnostics.hybrid.channels.vector, 1);
  const fallback = retrieveHybrid(store.db, { query: "needle", project: "p", scope: "project", limit: 5 }, { config: { enabled: true } });
  assert.equal(fallback.diagnostics.hybrid.fallback, true);
  assert.equal(fallback.diagnostics.hybrid.fallbackReason, "VECTOR_INDEX_MISSING");
});

test("superseded vector rows are filtered and ContextBridge accepts the adapter", (t) => {
  const store = fixture(t);
  const old = add(store, "needle old", "semantic old");
  const fresh = add(store, "needle fresh", "semantic fresh");
  // Keep the fixture deterministic without invoking a second write transition.
  store.db.prepare("UPDATE records SET superseded_by = ? WHERE id = ?").run(fresh.id, old.id);
  const index = new VectorIndex({ embedder: embedder() });
  index.upsert({ id: old.id, project: "p", text: "semantic old", contentHash: old.content_hash });
  index.upsert({ id: fresh.id, project: "p", text: "semantic fresh", contentHash: fresh.content_hash });
  const adapter = hybridRetriever(index, { enabled: true });
  const bridge = buildContextBridge(store.db, { query: "needle", project: "p", maxRecords: 3, retrieveFn: adapter });
  assert.equal(bridge.source_record_ids.includes(old.id), false);
  assert.equal(bridge.source_record_ids.includes(fresh.id), true);
});

test("vector-only stale, unproven, and superseded rows cannot outrank a current proven result", (t) => {
  const store = fixture(t);
  const current = add(store, "needle current", "needle current result");
  const stale = add(store, "stale semantic", "semantic stale result", "p", "PROVEN");
  const unproven = add(store, "unproven semantic", "semantic unproven result", "p", "UNPROVEN");
  const superseded = add(store, "superseded semantic", "semantic superseded result", "p", "PROVEN");
  store.db.prepare("UPDATE records SET status = 'SUPERSEDED' WHERE id = ?").run(superseded.id);
  store.db.prepare("UPDATE records SET updated_at = ? WHERE id = ?").run("2020-01-01T00:00:00.000Z", stale.id);
  const index = new VectorIndex({ embedder: embedder() });
  for (const record of [stale, unproven, superseded]) index.upsert({ id: record.id, project: "p", text: "semantic concept", contentHash: record.content_hash, provenanceRefs: [`source:${record.id}`] });
  const result = retrieveHybrid(store.db, { query: "needle", project: "p", scope: "project", now: "2026-12-01T00:00:00.000Z", limit: 10 }, { index, config: { enabled: true } });
  assert.equal(result.hits.some((hit) => hit.id === stale.id), false);
  assert.equal(result.hits.some((hit) => hit.id === unproven.id), false);
  assert.equal(result.hits.some((hit) => hit.id === superseded.id), false);
  assert.equal(result.hits[0]?.id, current.id);
});

test("session fencing and an available content hash reject stale vector entries", (t) => {
  const store = fixture(t);
  const current = add(store, "needle current", "needle current result");
  const sessionRow = add(store, "session semantic", "semantic session result");
  const fake = {
    embedder: { model: "fixture", version: "1", semantic: true },
    status: () => ({ available: true, backend: "memory", model: "fixture", modelVersion: "1", dimension: 2, semantic: true, reason: null }),
    search: () => [
      { id: sessionRow.id, project: "p", sessionId: "other", score: 1, source: "vector", provenanceRefs: [], model: "fixture", modelVersion: "1", contentHash: "wrong" },
    ],
  } as never;
  const result = retrieveHybrid(store.db, { query: "needle", project: "p", scope: "project", limit: 5 }, { index: fake, sessionId: "current", config: { enabled: true } });
  assert.equal(result.hits.some((hit) => hit.id === sessionRow.id), false);
  assert.equal(result.hits.some((hit) => hit.id === current.id), true);
  assert.equal(result.diagnostics.hybrid.rejectedVectorCount, 1);
  assert.deepEqual(result.diagnostics.hybrid.rejectedVectorReasons, ["SESSION_SCOPE"]);
});

test("ContextBridge adapter can bind a session fence for vector candidates", (t) => {
  const store = fixture(t);
  const current = add(store, "current semantic", "semantic concept", "p", "PROVEN", "current");
  const foreign = add(store, "foreign semantic", "semantic concept", "p", "PROVEN", "other");
  const index = new VectorIndex({ embedder: embedder() });
  index.upsert({ id: current.id, project: "p", sessionId: "current", text: "semantic concept", contentHash: current.content_hash });
  index.upsert({ id: foreign.id, project: "p", sessionId: "other", text: "semantic concept", contentHash: foreign.content_hash });
  const bridge = buildContextBridge(store.db, { query: "needle", project: "p", maxRecords: 5, retrieveFn: hybridRetriever(index, { enabled: true }, "current") });
  assert.deepEqual(bridge.source_record_ids, [current.id]);
});

test("low cosine similarity is still rejected by the canonical Ranking V3 threshold", (t) => {
  const store = fixture(t);
  const current = add(store, "needle current", "needle current result");
  const low = add(store, "semantic low", "semantic low result");
  const lowEmbedder: VectorEmbedder = {
    model: "low-fixture",
    version: "1",
    dimension: 2,
    semantic: true,
    embed: (text) => text === "needle" ? [1, 0] : [-1, 0],
  };
  const index = new VectorIndex({ embedder: lowEmbedder });
  index.upsert({ id: low.id, project: "p", text: "semantic low", contentHash: low.content_hash });
  const result = retrieveHybrid(store.db, { query: "needle", project: "p", scope: "project", limit: 5 }, { index, config: { enabled: true } });
  assert.equal(result.hits.some((hit) => hit.id === low.id), false);
  assert.equal(result.hits.some((hit) => hit.id === current.id), true);
  assert.equal(result.diagnostics.hybrid.rejectedVectorReasons.includes("RANKING_THRESHOLD"), true);
});

test("rejected lexical explanations do not consume hybrid RRF ranks", (t) => {
  const store = fixture(t);
  const accepted = add(store, "accepted result", "needle accepted result");
  const rejected = add(store, "needle rejected", "needle rejected result", "p", "UNPROVEN");
  store.db.prepare("UPDATE records SET updated_at = ? WHERE id = ?").run("2020-01-01T00:00:00.000Z", rejected.id);
  const vectorOnly = add(store, "semantic vector", "semantic vector result");
  for (let i = 0; i < 10; i += 1) add(store, `unrelated filler ${i}`, `filler content ${i}`);
  const index = new VectorIndex({ embedder: embedder() });
  index.upsert({ id: vectorOnly.id, project: "p", text: "semantic concept", contentHash: vectorOnly.content_hash, provenanceRefs: ["vector:1"] });

  const policy = { ...SCORING_POLICY, threshold: { ...SCORING_POLICY.threshold, minFinal: 0.3 } };
  const baseline = retrieveHybrid(store.db, { query: "needle", project: "p", scope: "project", limit: 5, policy }, { config: { enabled: false } });
  assert.deepEqual(baseline.hits.map((hit) => hit.id), [accepted.id]);
  assert.equal(baseline.diagnostics.explanations.some((item) => item.id === rejected.id && item.kept === false), true);

  const result = retrieveHybrid(store.db, { query: "needle", project: "p", scope: "project", limit: 5, policy }, { index, config: { enabled: true } });
  assert.equal(result.hits.some((hit) => hit.id === rejected.id), false);
  store.db.prepare("UPDATE records SET title = ?, body = ? WHERE id = ?").run("ignored", "ignored", rejected.id);
  const withoutRejected = retrieveHybrid(store.db, { query: "needle", project: "p", scope: "project", limit: 5, policy }, { index, config: { enabled: true } });
  assert.deepEqual(result.hits.map((hit) => hit.id), withoutRejected.hits.map((hit) => hit.id));
  assert.equal(result.diagnostics.hybrid.ftsCandidateCount, 1);
  assert.equal(result.diagnostics.hybrid.channels.fts5, 1);
  assert.equal(result.diagnostics.hybrid.fusedCandidateCount, 2);
});

