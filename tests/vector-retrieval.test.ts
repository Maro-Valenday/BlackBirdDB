import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

import {
  VectorIndex,
  createHashEmbedder,
  safeVectorSearch,
  syncVectorIndexFromRecords,
  type VectorEmbedder,
} from "../src/core/vector-retrieval.ts";
import { openMigratedStore } from "./support/migrated-store.ts";
import { portableBase } from "./support/portable.ts";

test("hash vector index is deterministic, idempotent, and preserves provenance", () => {
  const index = new VectorIndex({ embedder: createHashEmbedder(32) });
  assert.equal(index.status().available, true);
  assert.equal(index.status().semantic, false);
  const first = index.upsert({ id: "a", project: "p1", text: "SQLite revision cache", contentHash: "h1", provenanceRefs: ["evidence:1"] });
  assert.equal(first.indexed, true);
  const second = index.upsert({ id: "a", project: "p1", text: "SQLite revision cache", contentHash: "h1", provenanceRefs: ["evidence:1"] });
  assert.equal(second.unchanged, true);
  const result = index.search("revision cache", { project: "p1", limit: 5 });
  assert.equal(result.length, 1);
  assert.equal(result[0]!.id, "a");
  assert.deepEqual(result[0]!.provenanceRefs, ["evidence:1"]);
  assert.equal(index.integrity().ok, true);
});

test("project and session scope are enforced and deletion is synchronized", () => {
  const index = new VectorIndex({ embedder: createHashEmbedder(16) });
  index.upsert({ id: "same", project: "p1", sessionId: "s1", text: "temporal event", provenanceRefs: ["t1"] });
  index.upsert({ id: "same", project: "p1", sessionId: "s2", text: "temporal event", provenanceRefs: ["t2"] });
  index.upsert({ id: "other", project: "p2", sessionId: "s1", text: "temporal event", provenanceRefs: ["t3"] });
  assert.deepEqual(index.search("temporal", { project: "p1", sessionId: "s1" }).map((x) => x.id), ["same"]);
  assert.deepEqual(index.search("temporal", { project: "p1", sessionId: "s1" })[0]!.provenanceRefs, ["t1"]);
  assert.equal(index.search("temporal", { project: "p2" })[0]!.id, "other");
  assert.equal(index.remove({ id: "same", project: "p1", sessionId: "s1" }), true);
  assert.equal(index.search("temporal", { project: "p1", sessionId: "s1" }).length, 0);
});

test("SQLite persistence is opt-in and model changes rebuild the active index", () => {
  const db = new DatabaseSync(":memory:");
  const blocked = new VectorIndex({ db, persist: true, embedder: createHashEmbedder(16) });
  assert.equal(blocked.status().available, false);
  assert.throws(() => db.prepare("SELECT 1 FROM vector_poc_embeddings").get(), /no such table/i);

  const embedder = createHashEmbedder(16);
  const index = new VectorIndex({ db, persist: true, allowSchemaWrite: true, embedder });
  index.upsert({ id: "r1", project: "p", text: "freshness evidence", contentHash: "v1" });
  const restored = new VectorIndex({ db, persist: true, allowSchemaWrite: true, embedder });
  assert.equal(restored.search("freshness", { project: "p" })[0]!.id, "r1");
  const changed = createHashEmbedder(24);
  const rebuilt = new VectorIndex({ db, persist: true, allowSchemaWrite: true, embedder: changed });
  assert.equal(rebuilt.rebuild([{ id: "r2", project: "p", text: "new model", contentHash: "v2" }]).indexed, 1);
  assert.equal(rebuilt.search("new model", { project: "p" })[0]!.id, "r2");
});

test("direct upsert hashes content and sanitizes bounded provenance before persistence", () => {
  const db = new DatabaseSync(":memory:");
  const index = new VectorIndex({ db, persist: true, allowSchemaWrite: true, embedder: createHashEmbedder(16) });
  const sentinel = "SENTINEL_SECRET_7f9c";
  index.upsert({
    id: "secret-row",
    project: "p",
    text: `safe body token=${sentinel}`,
    contentHash: `raw-${sentinel}`,
    provenanceRefs: [`Bearer ${sentinel}`, `token=${sentinel}`, "safe-ref", ...Array.from({ length: 40 }, (_, i) => `ref-${i}`)],
  });
  const row = db.prepare("SELECT content_hash, provenance_json, vector_json FROM vector_poc_embeddings WHERE record_id = ?").get("secret-row") as Record<string, unknown>;
  assert.ok(!String(row.content_hash).includes(sentinel));
  assert.ok(!String(row.provenance_json).includes(sentinel));
  assert.ok(!String(row.vector_json).includes(sentinel));
  const refs = JSON.parse(String(row.provenance_json)) as string[];
  assert.ok(refs.length <= 32);
  assert.ok(refs.some((ref) => ref.includes("redacted")));
});

test("malformed persisted vectors are reported by integrity", () => {
  const db = new DatabaseSync(":memory:");
  const embedder = createHashEmbedder(16);
  const index = new VectorIndex({ db, persist: true, allowSchemaWrite: true, embedder });
  index.upsert({ id: "corrupt", project: "p", text: "known row", contentHash: "v1" });
  db.prepare("UPDATE vector_poc_embeddings SET vector_json = ? WHERE record_id = ?").run("[1,2]", "corrupt");
  const restored = new VectorIndex({ db, persist: true, allowSchemaWrite: true, embedder });
  assert.equal(restored.integrity().ok, false);
  assert.ok(restored.integrity().invalid.some((value) => value.includes("corrupt")));
});

test("SQLite upsert rolls back DELETE when INSERT fails", () => {
  const db = new DatabaseSync(":memory:");
  const embedder = createHashEmbedder(16);
  const index = new VectorIndex({ db, persist: true, allowSchemaWrite: true, embedder });
  index.upsert({ id: "atomic", project: "p", text: "old value", contentHash: "old" });
  const oldHash = String(db.prepare("SELECT content_hash FROM vector_poc_embeddings WHERE record_id = ?").get("atomic")?.content_hash);
  db.exec(`CREATE TRIGGER vector_poc_injected_failure BEFORE INSERT ON vector_poc_embeddings
    BEGIN SELECT RAISE(ABORT, 'injected vector failure'); END`);
  assert.throws(() => index.upsert({ id: "atomic", project: "p", text: "new value", contentHash: "new" }), /injected vector failure/i);
  const row = db.prepare("SELECT content_hash FROM vector_poc_embeddings WHERE record_id = ?").get("atomic") as Record<string, unknown>;
  assert.equal(String(row.content_hash), oldHash);
  assert.equal(index.search("old value", { project: "p" })[0]!.id, "atomic");
});

test("rebuild stages embeddings and preserves the old index when embedding fails", () => {
  const embedder: VectorEmbedder = {
    ...createHashEmbedder(16),
    embed(text: string) {
      if (text.includes("FAIL_EMBED")) throw new Error("injected embed failure");
      return createHashEmbedder(16).embed(text);
    },
  };
  const index = new VectorIndex({ embedder });
  index.upsert({ id: "old", project: "p", text: "old value", contentHash: "old" });
  assert.throws(() => index.rebuild([
    { id: "new", project: "p", text: "new value" },
    { id: "bad", project: "p", text: "FAIL_EMBED" },
  ]), /injected embed failure/);
  assert.deepEqual(index.indexedDocuments().map((row) => row.id), ["old"]);
  assert.equal(index.search("old value", { project: "p" })[0]!.id, "old");
  assert.equal(index.integrity().ok, true);
});

test("SQLite rebuild rolls back replacement rows when insertion fails", () => {
  const db = new DatabaseSync(":memory:");
  const embedder = createHashEmbedder(16);
  const index = new VectorIndex({ db, persist: true, allowSchemaWrite: true, embedder });
  index.upsert({ id: "old", project: "p", text: "old value", contentHash: "old" });
  db.exec(`CREATE TRIGGER vector_poc_rebuild_failure BEFORE INSERT ON vector_poc_embeddings
    BEGIN SELECT RAISE(ABORT, 'injected rebuild failure'); END`);
  assert.throws(() => index.rebuild([{ id: "new", project: "p", text: "new value" }]), /injected rebuild failure/i);
  assert.deepEqual(index.indexedDocuments().map((row) => row.id), ["old"]);
  assert.equal(index.search("old value", { project: "p" })[0]!.id, "old");
  const rows = db.prepare("SELECT record_id FROM vector_poc_embeddings WHERE model = ? AND model_version = ?")
    .all(embedder.model, embedder.version) as Array<Record<string, unknown>>;
  assert.deepEqual(rows.map((row) => String(row.record_id)), ["old"]);
  assert.equal(index.integrity().ok, true);
});

test("invalid vectors and unavailable runtime fail closed to fallback", () => {
  const bad: VectorEmbedder = {
    model: "bad",
    version: "1",
    dimension: 2,
    semantic: true,
    embed: () => [Number.NaN, 1],
  };
  const index = new VectorIndex({ embedder: bad });
  assert.throws(() => index.upsert({ id: "x", project: "p", text: "bad" }), /VECTOR_DIMENSION_INVALID/);
  const fallback = safeVectorSearch(undefined, "q", { project: "p" });
  assert.equal(fallback.fallback, true);
  assert.deepEqual(fallback.candidates, []);
});

test("records sync is incremental and removes deleted or superseded rows", (t) => {
  const dir = mkdtempSync(join(portableBase(), "bbdb-vector-sync-"));
  const store = openMigratedStore({ path: join(dir, "blackbird.db") });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const db = store.db;
  db.prepare(`INSERT INTO records
    (id, kind, project, session_id, title, body, meta, status, supersedes, superseded_by, content_hash, created_at, updated_at, stability, source)
    VALUES (?, 'fact', ?, NULL, ?, ?, ?, 'UNPROVEN', NULL, NULL, ?, ?, ?, 'normal', ?)`)
    .run("r1", "sync-project", "Revision cache", "fresh evidence", JSON.stringify({ provenance_refs: ["decision:1"] }), "h1", "2026-12-02", "2026-12-02", "agent");
  const index = new VectorIndex({ embedder: createHashEmbedder(16) });
  const first = syncVectorIndexFromRecords(index, db, { project: "sync-project" });
  assert.deepEqual(first, { scanned: 1, indexed: 1, unchanged: 0, removed: 0, skipped: 0 });
  const second = syncVectorIndexFromRecords(index, db, { project: "sync-project" });
  assert.deepEqual(second, { scanned: 1, indexed: 0, unchanged: 1, removed: 0, skipped: 0 });
  db.prepare(`INSERT INTO records
    (id, kind, project, session_id, title, body, meta, status, supersedes, superseded_by, content_hash, created_at, updated_at, stability, source)
    VALUES (?, 'fact', ?, NULL, ?, ?, '{}', 'UNPROVEN', ?, NULL, ?, ?, ?, 'normal', ?)`)
    .run("replacement", "sync-project", "Replacement", "new evidence", "r1", "h2", "2026-12-02", "2026-12-02", "agent");
  db.prepare("UPDATE records SET superseded_by = ?, status = 'SUPERSEDED' WHERE id = ?").run("replacement", "r1");
  const third = syncVectorIndexFromRecords(index, db, { project: "sync-project" });
  assert.equal(third.removed, 1);
  assert.deepEqual(index.search("revision", { project: "sync-project" }).map((hit) => hit.id), ["replacement"]);
});

test("bounded sync batches do not delete entries outside the scanned page", (t) => {
  const dir = mkdtempSync(join(portableBase(), "bbdb-vector-bounded-sync-"));
  const store = openMigratedStore({ path: join(dir, "blackbird.db") });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const db = store.db;
  for (const [id, title] of [["a", "first"], ["b", "second"]]) {
    db.prepare(`INSERT INTO records
      (id, kind, project, session_id, title, body, meta, status, supersedes, superseded_by, content_hash, created_at, updated_at, stability, source)
      VALUES (?, 'fact', ?, NULL, ?, ?, '{}', 'UNPROVEN', NULL, NULL, ?, ?, ?, 'normal', ?)`)
      .run(id, "bounded-project", title, `${title} body`, `${id}-hash`, "2026-12-02", "2026-12-02", "agent");
  }
  const index = new VectorIndex({ embedder: createHashEmbedder(16) });
  assert.equal(syncVectorIndexFromRecords(index, db, { project: "bounded-project" }).indexed, 2);
  const batch = syncVectorIndexFromRecords(index, db, { project: "bounded-project", limit: 1 });
  assert.deepEqual(batch, { scanned: 1, indexed: 0, unchanged: 1, removed: 0, skipped: 0 });
  assert.equal(index.integrity().count, 2);
});
