import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  acquireCacheLease,
  acknowledgeDirtyNotification,
  dependencyClosure,
  invalidateByDependency,
  listDirtyNotifications,
  publishCacheEntry,
  readDependencyRevision,
  recordDependencyMutation,
  registerCacheEntry,
  releaseCacheLease,
  revisionDependencySchema,
  validateCacheEntry,
  type DependencyRef,
} from "../src/core/revision-dependencies.ts";

function fixture(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  revisionDependencySchema(db);
  return db;
}

function dependency(project: string, id: string, revision?: number): DependencyRef {
  return { project, scope: "project", type: "record", id, ...(revision === undefined ? {} : { revision }) };
}

test("dependency revisions are monotonic and duplicate mutation events are idempotent", () => {
  const db = fixture();
  try {
    const first = recordDependencyMutation(db, { eventId: "evt-1", project: "a", scope: "project", type: "record", id: "r1", operation: "CREATE", payload: { value: 1 }, at: "2026-11-27T00:00:00.000Z" });
    const duplicate = recordDependencyMutation(db, { eventId: "evt-1", project: "a", scope: "project", type: "record", id: "r1", operation: "CREATE", payload: { value: 1 }, at: "2026-11-27T00:00:01.000Z" });
    const second = recordDependencyMutation(db, { eventId: "evt-2", project: "a", scope: "project", type: "record", id: "r1", operation: "UPDATE", payload: { value: 2 }, at: "2026-11-27T00:00:02.000Z" });
    assert.deepEqual(first, { eventId: "evt-1", revision: 1, duplicate: false });
    assert.deepEqual(duplicate, { eventId: "evt-1", revision: 1, duplicate: true });
    assert.equal(second.revision, 2);
    assert.equal(readDependencyRevision(db, dependency("a", "r1")), 2);
    assert.equal(listDirtyNotifications(db).length, 2);
    assert.equal(acknowledgeDirtyNotification(db, "evt-1", "2026-11-27T00:00:03.000Z"), true);
    assert.equal(acknowledgeDirtyNotification(db, "evt-1", "2026-11-27T00:00:04.000Z"), false);
  } finally { db.close(); }
});

test("mutation event collisions fail closed and projects stay isolated", () => {
  const db = fixture();
  try {
    recordDependencyMutation(db, { eventId: "evt-a", project: "a", scope: "project", type: "record", id: "r1", operation: "UPDATE", payload: { value: 1 } });
    assert.throws(() => recordDependencyMutation(db, { eventId: "evt-a", project: "a", scope: "project", type: "record", id: "r1", operation: "UPDATE", payload: { value: 9 } }), /MUTATION_EVENT_COLLISION/);
    recordDependencyMutation(db, { eventId: "evt-b", project: "b", scope: "project", type: "record", id: "r1", operation: "UPDATE", payload: { value: 1 } });
    assert.equal(readDependencyRevision(db, dependency("a", "r1")), 1);
    assert.equal(readDependencyRevision(db, dependency("b", "r1")), 1);
    registerCacheEntry(db, { cacheKeyHash: "cache-a", project: "a", root: "C:/a", session: "s-a", dependencies: [dependency("a", "r1", 1)] });
    registerCacheEntry(db, { cacheKeyHash: "cache-b", project: "b", root: "C:/b", session: "s-b", dependencies: [dependency("b", "r1", 1)] });
    assert.deepEqual(invalidateByDependency(db, dependency("a", "r1")), ["cache-a"]);
    assert.equal(validateCacheEntry(db, "cache-b"), true);
    assert.equal(validateCacheEntry(db, "cache-a"), false);
  } finally { db.close(); }
});

test("lost dirty notification is detected by exact dependency revision validation", () => {
  const db = fixture();
  try {
    recordDependencyMutation(db, { eventId: "evt-1", project: "a", scope: "project", type: "evidence", id: "ev-1", operation: "CREATE", payload: { hash: "before" } });
    registerCacheEntry(db, { cacheKeyHash: "cache-1", project: "a", root: "C:/a", session: "s", dependencies: [{ project: "a", scope: "project", type: "evidence", id: "ev-1", revision: 1 }] });
    assert.equal(validateCacheEntry(db, "cache-1"), true);
    recordDependencyMutation(db, { eventId: "evt-2", project: "a", scope: "project", type: "evidence", id: "ev-1", operation: "UPDATE", payload: { hash: "after" } });
    db.prepare("DELETE FROM bb_context_dirty_notifications WHERE event_id=?").run("evt-2");
    assert.equal(validateCacheEntry(db, "cache-1"), false);
    assert.equal((db.prepare("SELECT status FROM bb_context_cache_entries WHERE cache_key_hash=?").get("cache-1") as { status: string }).status, "DIRTY");
  } finally { db.close(); }
});

test("conditional publication rejects stale revisions and fencing tokens", () => {
  const db = fixture();
  try {
    recordDependencyMutation(db, { eventId: "evt-1", project: "a", scope: "project", type: "record", id: "r1", operation: "CREATE", payload: { value: 1 } });
    const lease = acquireCacheLease(db, "cache-1", "worker-a", 30_000);
    assert.ok(lease);
    recordDependencyMutation(db, { eventId: "evt-2", project: "a", scope: "project", type: "record", id: "r1", operation: "UPDATE", payload: { value: 2 } });
    assert.equal(publishCacheEntry(db, { cacheKeyHash: "cache-1", project: "a", root: "C:/a", session: "s", dependencies: [dependency("a", "r1", 1)] }, lease), false);
    assert.equal((db.prepare("SELECT status FROM bb_context_cache_entries WHERE cache_key_hash=?").get("cache-1") as { status: string } | undefined)?.status, undefined);
    const freshLease = acquireCacheLease(db, "cache-1", "worker-a", 30_000);
    assert.ok(freshLease);
    assert.notEqual(freshLease.fencingToken, lease.fencingToken);
    assert.equal(publishCacheEntry(db, { cacheKeyHash: "cache-1", project: "a", root: "C:/a", session: "s", dependencies: [dependency("a", "r1", 2)] }, lease), false);
    assert.equal(publishCacheEntry(db, { cacheKeyHash: "cache-1", project: "a", root: "C:/a", session: "s", dependencies: [dependency("a", "r1", 2)] }, freshLease), true);
    assert.equal(releaseCacheLease(db, freshLease), true);
  } finally { db.close(); }
});

test("cache registration rechecks captured revisions inside its transaction", () => {
  const db = fixture();
  try {
    recordDependencyMutation(db, { eventId: "register-1", project: "a", scope: "project", type: "record", id: "r1", operation: "CREATE", payload: { value: 1 } });
    registerCacheEntry(db, { cacheKeyHash: "cache-register", project: "a", root: "C:/a", session: "s", dependencies: [dependency("a", "r1", 1)] });
    recordDependencyMutation(db, { eventId: "register-2", project: "a", scope: "project", type: "record", id: "r1", operation: "UPDATE", payload: { value: 2 } });
    assert.throws(() => registerCacheEntry(db, { cacheKeyHash: "cache-register", project: "a", root: "C:/a", session: "s", dependencies: [dependency("a", "r1", 1)] }), /DEPENDENCY_REVISION_MISMATCH/);
    assert.equal((db.prepare("SELECT status FROM bb_context_cache_entries WHERE cache_key_hash=?").get("cache-register") as { status: string }).status, "DIRTY");
  } finally { db.close(); }
});

test("validation preserves a newer publication as CURRENT", () => {
  const db = fixture();
  try {
    recordDependencyMutation(db, { eventId: "publish-v1", project: "a", scope: "project", type: "record", id: "r1", operation: "CREATE", payload: { value: 1 } });
    const lease = acquireCacheLease(db, "cache-validate-publication", "worker-a", 30_000);
    assert.ok(lease);
    assert.equal(publishCacheEntry(db, {
      cacheKeyHash: "cache-validate-publication", project: "a", root: "C:/a", session: "s",
      dependencies: [dependency("a", "r1", 1)],
    }, lease), true);

    recordDependencyMutation(db, { eventId: "publish-v2", project: "a", scope: "project", type: "record", id: "r1", operation: "UPDATE", payload: { value: 2 } });
    const freshLease = acquireCacheLease(db, "cache-validate-publication", "worker-a", 30_000);
    assert.ok(freshLease);
    assert.equal(publishCacheEntry(db, {
      cacheKeyHash: "cache-validate-publication", project: "a", root: "C:/a", session: "s",
      dependencies: [dependency("a", "r1", 2)],
    }, freshLease), true);

    assert.equal(validateCacheEntry(db, "cache-validate-publication"), true);
    assert.equal((db.prepare("SELECT status FROM bb_context_cache_entries WHERE cache_key_hash=?").get("cache-validate-publication") as { status: string }).status, "CURRENT");
  } finally { db.close(); }
});

test("dependency closure is bounded and cycle-safe", () => {
  const a: DependencyRef = { project: "a", scope: "project", type: "record", id: "a" };
  const b: DependencyRef = { project: "a", scope: "project", type: "evidence", id: "b" };
  const cyclic = { ...a, children: [b] } as DependencyRef;
  (b as { children?: readonly DependencyRef[] }).children = [cyclic];
  const closure = dependencyClosure([cyclic], 2);
  assert.equal(closure.length, 2);
  assert.deepEqual(closure.map((item) => item.id), ["a", "b"]);
});
