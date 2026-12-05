import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  appendTemporalEvent,
  appendTemporalRelation,
  ensureTemporalKnowledgeSchema,
  queryTemporalKnowledge,
} from "../src/core/temporal-knowledge.ts";
import { MIGRATION_V24 } from "../src/core/migrate-v24.ts";
import { readDependencyRevision, registerCacheEntry, validateCacheEntry } from "../src/core/revision-dependencies.ts";
import { openMigratedStoreAtVersion } from "./support/migrated-store.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

function temporalDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  ensureTemporalKnowledgeSchema(db);
  return db;
}

function eventId(value: unknown): string {
  const id = (value as { event?: { event_id?: unknown } }).event?.event_id;
  assert.equal(typeof id, "string");
  return id;
}

test("receipt time is server-derived and test clocks are explicit", () => {
  const db = temporalDb();
  const result = appendTemporalEvent(db, {
    project: "p",
    root: "r",
    session: "s",
    eventType: "TASK_STARTED",
    entityId: "task:1",
    recordedAt: "2000-01-01T00:00:00Z",
    idempotencyKey: "server-time",
  });
  const recorded = String((result as { event: Record<string, unknown> }).event.recorded_at);
  assert.notEqual(recorded, "2000-01-01T00:00:00.000Z");
  assert.ok(Date.parse(recorded) > Date.parse("2020-01-01T00:00:00Z"));

  const clocked = appendTemporalEvent(db, {
    project: "p",
    root: "r",
    session: "s",
    eventType: "TASK_STARTED",
    entityId: "task:2",
    recordedAt: "1999-01-01T00:00:00Z",
    idempotencyKey: "test-time",
  }, { testClock: true, now: "2020-01-02T00:00:00Z" });
  assert.equal((clocked as { event: Record<string, unknown> }).event.recorded_at, "2020-01-02T00:00:00.000Z");
  db.close();
});

test("causal relations require scoped evidence and reject self/cycles", () => {
  const db = temporalDb();
  const source = eventId(appendTemporalEvent(db, {
    project: "p", root: "r", session: "s", eventType: "ERROR_OCCURRED", entityId: "event:a", idempotencyKey: "a",
  }));
  const cause = eventId(appendTemporalEvent(db, {
    project: "p", root: "r", session: "s", eventType: "DECISION_MADE", entityId: "event:b", idempotencyKey: "b",
  }));
  assert.throws(() => appendTemporalRelation(db, {
    project: "p", root: "r", session: "s", relationType: "CAUSES", fromEntity: "event:a", toEntity: "event:a",
    sourceEventId: source, causationId: cause, evidenceRef: "test:evidence", evidenceState: "VERIFIED",
  }), /SELF_RELATION_INVALID|CAUSAL_SELF_EDGE/u);

  const first = appendTemporalRelation(db, {
    project: "p", root: "r", session: "s", relationType: "CAUSES", fromEntity: "event:a", toEntity: "event:b",
    sourceEventId: source, causationId: cause, evidenceRef: "test:evidence", evidenceState: "VERIFIED",
  });
  assert.equal(first.relation.status, "ACTIVE");
  assert.throws(() => appendTemporalRelation(db, {
    project: "p", root: "r", session: "s", relationType: "CAUSES", fromEntity: "event:b", toEntity: "event:a",
    sourceEventId: source, causationId: cause, evidenceRef: "test:evidence-2", evidenceState: "VERIFIED",
  }), /CAUSAL_CYCLE/u);

  const foreignEvent = eventId(appendTemporalEvent(db, {
    project: "other", root: "r", session: "s", eventType: "ERROR_OCCURRED", entityId: "event:foreign", idempotencyKey: "foreign",
  }));
  assert.throws(() => appendTemporalRelation(db, {
    project: "p", root: "r", session: "s", relationType: "CAUSES", fromEntity: "event:c", toEntity: "event:d",
    sourceEventId: foreignEvent, causationId: cause, evidenceRef: "test:evidence-3", evidenceState: "VERIFIED",
  }), /SOURCE_EVENT_SCOPE_INVALID/u);
  db.close();
});

test("as-of relation queries respect both interval boundaries and reject unsupported depth", () => {
  const db = temporalDb();
  appendTemporalRelation(db, {
    project: "p", root: "r", session: "s", relationType: "RELATED_TO", fromEntity: "a", toEntity: "b",
    validFrom: "2020-01-01T00:00:00Z", validUntil: "2021-01-01T00:00:00Z", evidenceState: "SUPPORTED",
  });
  appendTemporalRelation(db, {
    project: "p", root: "r", session: "s", relationType: "RELATED_TO", fromEntity: "a", toEntity: "c",
    validFrom: "2021-01-01T00:00:00Z", evidenceState: "SUPPORTED",
  });
  assert.equal(queryTemporalKnowledge(db, { project: "p", root: "r", session: "s", asOf: "2020-06-01T00:00:00Z" }).relations.length, 1);
  assert.equal(queryTemporalKnowledge(db, { project: "p", root: "r", session: "s", asOf: "2022-01-01T00:00:00Z" }).relations.length, 1);
  assert.throws(() => queryTemporalKnowledge(db, { project: "p", root: "r", session: "s", maxDepth: 2 }), /TRAVERSAL_SEED_REQUIRED/u);
  db.close();
});

test("V24 rehearsal is additive, idempotent, integrity-safe, and rollbackable on disposable databases", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-temporal-v24-"));
  const store = openMigratedStoreAtVersion(23, { path: join(root, "v23.sqlite") });
  try {
    store.db.prepare(`INSERT INTO records
      (id,kind,project,session_id,title,body,meta,status,supersedes,superseded_by,content_hash,created_at,updated_at,stability,source)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      "temporal-preserved", "fact", "temporal-project", null, "Preserve", "row", "{}", "UNPROVEN", null, null,
      "temporal-hash", "2026-12-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z", "normal", null,
    );
    const before = store.db.prepare("SELECT count(*) AS n FROM records").get() as { n: number };
    MIGRATION_V24.up(store.db);
    MIGRATION_V24.up(store.db);
    const after = store.db.prepare("SELECT count(*) AS n FROM records").get() as { n: number };
    assert.equal(after.n, before.n);
    for (const table of ["bb_temporal_events", "bb_temporal_relations"]) {
      assert.equal(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) !== undefined, true, table);
    }
    assert.equal(store.db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    assert.deepEqual(store.db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }

  const rollbackDb = new DatabaseSync(":memory:");
  rollbackDb.exec("BEGIN");
  MIGRATION_V24.up(rollbackDb);
  rollbackDb.exec("ROLLBACK");
  assert.equal(rollbackDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='bb_temporal_events'").get(), undefined);
  rollbackDb.close();
});

test("relation supersession publishes targeted revision invalidation for dependent context", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-temporal-cache-"));
  const store = openMigratedStoreAtVersion(23, { path: join(root, "v23.sqlite") });
  try {
    ensureTemporalKnowledgeSchema(store.db);
    const first = appendTemporalRelation(store.db, {
      project: "p", root: "/r", session: "s", relationType: "RELATED_TO", fromEntity: "a", toEntity: "b", evidenceState: "SUPPORTED",
    });
    const relationId = String(first.relation.relation_id);
    const revision = readDependencyRevision(store.db, { project: "p", scope: "/r", type: "relation", id: relationId });
    assert.equal(revision, 1);
    registerCacheEntry(store.db, {
      cacheKeyHash: "temporal-cache",
      project: "p",
      root: "/r",
      session: "s",
      dependencies: [{ project: "p", scope: "/r", type: "relation", id: relationId, revision: 1 }],
    });
    assert.equal(validateCacheEntry(store.db, "temporal-cache"), true);
    appendTemporalRelation(store.db, {
      project: "p", root: "/r", session: "s", relationType: "RELATED_TO", fromEntity: "a", toEntity: "b", evidenceState: "VERIFIED",
    });
    assert.equal(validateCacheEntry(store.db, "temporal-cache"), false);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});
