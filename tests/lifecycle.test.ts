import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

import { BlackBirdError, type Store } from "../src/core/store.ts";
import { openMigratedStore } from "./support/migrated-store.ts";
import { portableBase } from "./support/portable.ts";
import { getRecord, saveRecord } from "../src/core/records.ts";
import { addLink } from "../src/core/cluster-meta.ts";
import { retrieve } from "../src/core/retrieval.ts";
import { readDependencyRevision, registerCacheEntry } from "../src/core/revision-dependencies.ts";
import {
  archiveRecord,
  mergeRecords,
  readLifecycle,
  reinforceRecord,
  retractRecord,
  supersedeRecord,
} from "../src/core/lifecycle.ts";

interface Fixture {
  dir: string;
  store: Store;
}

function fixture(t: { after: (fn: () => void) => void }, label: string): Fixture {
  const dir = mkdtempSync(join(portableBase(), `bbdb-lifecycle-${label}-`));
  const store = openMigratedStore({ path: join(dir, "blackbird.db") });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store };
}

function save(store: Store, input: Partial<Parameters<typeof saveRecord>[1]> = {}) {
  return saveRecord(store.db, {
    title: "Lifecycle fact",
    body: "The lifecycle harness uses a temporary SQLite database.",
    kind: "fact",
    project: "lifecycle-project",
    ...input,
  });
}

function code(error: unknown): string {
  assert.ok(error instanceof BlackBirdError, `expected BlackBirdError, got ${String(error)}`);
  return error.code;
}

test("lifecycle provenance mutation advances the V23 record dependency and dirties dependent cache", (t) => {
  const fx = fixture(t, "revision-dependency");
  const record = save(fx.store, { title: "Dependency tracked lifecycle fact", body: "The lifecycle mutation must invalidate its context." }).record;
  const before = readDependencyRevision(fx.store.db, { project: record.project, scope: "project", type: "record", id: record.id });
  assert.ok(before !== null);
  registerCacheEntry(fx.store.db, {
    cacheKeyHash: "lifecycle-dependent-cache",
    project: record.project,
    root: fx.dir,
    session: "lifecycle-session",
    dependencies: [{ project: record.project, scope: "project", type: "record", id: record.id, revision: before }],
  });
  reinforceRecord(fx.store.db, { recordId: record.id, sourceType: "test", sourceRef: "revision-dependency" });
  const after = readDependencyRevision(fx.store.db, { project: record.project, scope: "project", type: "record", id: record.id });
  assert.equal(after, before! + 1);
  const dirty = fx.store.db.prepare("SELECT status FROM bb_context_cache_entries WHERE cache_key_hash=?").get("lifecycle-dependent-cache") as { status: string };
  assert.equal(dirty.status, "DIRTY");
  reinforceRecord(fx.store.db, { recordId: record.id, sourceType: "test", sourceRef: "revision-dependency" });
  const repeated = readDependencyRevision(fx.store.db, { project: record.project, scope: "project", type: "record", id: record.id });
  assert.equal(repeated, after);
});

test("create and reinforce preserve one record and add idempotent provenance", (t) => {
  const fx = fixture(t, "reinforce");
  const created = save(fx.store).record;
  const first = reinforceRecord(fx.store.db, { recordId: created.id, sourceType: "test", sourceRef: "lifecycle-suite" });
  assert.equal(first.lifecycle_status, "ACTIVE");
  assert.equal(first.provenance_added, true);
  assert.equal(getRecord(fx.store.db, created.id)?.status, "UNPROVEN");
  const second = reinforceRecord(fx.store.db, { recordId: created.id, sourceType: "test", sourceRef: "lifecycle-suite" });
  assert.equal(second.changed, false);
  assert.equal(fx.store.db.prepare("SELECT COUNT(*) AS c FROM records").get().c, 1);
  assert.equal(readLifecycle(fx.store.db, created.id).provenance.length, 1);
});

test("supersede is evidence-gated, atomic, linked and searchable as current/history", (t) => {
  const fx = fixture(t, "supersede");
  const old = save(fx.store, { status: "PROVEN", evidence: "initial test", meta: { evidence_kind: "test_run" } }).record;
  assert.throws(
    () => supersedeRecord(fx.store.db, { recordId: old.id, title: "Current lifecycle fact", body: "The replacement is current." }),
    (error: unknown) => code(error) === "SUPERSEDE_UNEVIDENCED",
  );
  assert.equal(fx.store.db.prepare("SELECT COUNT(*) AS c FROM records").get().c, 1);

  const replacement = supersedeRecord(fx.store.db, {
    recordId: old.id,
    title: "Current lifecycle fact",
    body: "The replacement is current.",
    status: "PROVEN",
    evidence: "replacement test",
    meta: { evidence_kind: "test_run" },
  }).record;
  assert.equal(getRecord(fx.store.db, old.id)?.status, "SUPERSEDED");
  assert.equal(fx.store.db.prepare("SELECT lifecycle_status FROM record_meta WHERE record_id=?").get(old.id).lifecycle_status, "SUPERSEDED");
  assert.equal(fx.store.db.prepare("SELECT relation FROM record_links WHERE from_id=? AND to_id=?").get(replacement.id, old.id).relation, "SUPERSEDES");
  assert.deepEqual(retrieve(fx.store.db, { query: "replacement current", project: "lifecycle-project", now: "2026-10-18T00:00:00.000Z" }).hits.map((hit) => hit.id), [replacement.id]);
  assert.deepEqual(retrieve(fx.store.db, { query: "lifecycle", project: "lifecycle-project", includeHistory: true, now: "2026-10-18T00:00:00.000Z" }).hits.map((hit) => new Set([old.id, replacement.id]).has(hit.id)), [true, true]);
});

test("retract and archive hide current retrieval but remain visible in history", (t) => {
  const fx = fixture(t, "retire");
  const retracted = save(fx.store, { title: "Retracted claim", body: "retractprobe old claim" }).record;
  const archived = save(fx.store, { title: "Archived claim", body: "archiveprobe old claim" }).record;
  const retract = retractRecord(fx.store.db, { recordId: retracted.id, reason: "verification disproved the claim", sourceType: "test", sourceRef: "retract-case" });
  const archive = archiveRecord(fx.store.db, { recordId: archived.id, reason: "kept only for project history", sourceType: "test", sourceRef: "archive-case" });
  assert.equal(retract.lifecycle_status, "CONTESTED");
  assert.equal(archive.lifecycle_status, "ARCHIVED");
  assert.equal(retractRecord(fx.store.db, { recordId: retracted.id, reason: "verification disproved the claim", sourceType: "test", sourceRef: "retract-case" }).changed, false);
  assert.equal(retrieve(fx.store.db, { query: "retractprobe", project: "lifecycle-project" }).hits.length, 0);
  assert.equal(retrieve(fx.store.db, { query: "archiveprobe", project: "lifecycle-project" }).hits.length, 0);
  assert.equal(retrieve(fx.store.db, { query: "retractprobe", project: "lifecycle-project", includeHistory: true }).hits[0]?.id, retracted.id);
  assert.equal(readLifecycle(fx.store.db, retracted.id).provenance.some((row) => String((row as Record<string, unknown>).source_ref).includes("verification disproved")), true);
});

test("merge archives only an exact duplicate, copies provenance and refuses similar claims", (t) => {
  const fx = fixture(t, "merge");
  const canonical = save(fx.store, { source: "agent" }).record;
  const duplicate = save(fx.store, { status: "BLOCKED", source: "migration" }).record;
  const supporting = save(fx.store, { title: "Supporting lifecycle evidence", body: "The duplicate was observed during migration." }).record;
  const secondSupporting = save(fx.store, { title: "Second supporting lifecycle evidence", body: "The duplicate was independently observed again." }).record;
  const originalLink = addLink(fx.store.db, duplicate.id, supporting.id, "SUPPORTS", "duplicate observation", { now: "2026-10-18T00:00:00.000Z" });
  const secondOriginalLink = addLink(fx.store.db, duplicate.id, secondSupporting.id, "SUPPORTS", "second duplicate observation", { now: "2026-10-18T00:00:01.000Z" });
  reinforceRecord(fx.store.db, { recordId: duplicate.id, sourceType: "test", sourceRef: "duplicate-evidence" });
  const merged = mergeRecords(fx.store.db, { canonicalId: canonical.id, duplicateId: duplicate.id, reason: "same claim and same scope", sourceType: "test", sourceRef: "merge-case" });
  assert.equal(merged.record.id, canonical.id);
  assert.equal(readLifecycle(fx.store.db, duplicate.id).meta?.lifecycle_status, "ARCHIVED");
  assert.equal(fx.store.db.prepare("SELECT relation FROM record_links WHERE from_id=? AND to_id=?").get(canonical.id, duplicate.id).relation, "DUPLICATES");
  const copiedLink = fx.store.db.prepare("SELECT relation,reason,created_at FROM record_links WHERE from_id=? AND to_id=?").get(canonical.id, supporting.id) as Record<string, unknown>;
  assert.equal(copiedLink.relation, "SUPPORTS");
  assert.equal(copiedLink.reason, "duplicate observation");
  assert.equal(copiedLink.created_at, originalLink.created_at);
  const copiedSecondLink = fx.store.db.prepare("SELECT relation,reason,created_at FROM record_links WHERE from_id=? AND to_id=?").get(canonical.id, secondSupporting.id) as Record<string, unknown>;
  assert.equal(copiedSecondLink.relation, "SUPPORTS");
  assert.equal(copiedSecondLink.reason, "second duplicate observation");
  assert.equal(copiedSecondLink.created_at, secondOriginalLink.created_at);
  assert.equal(readLifecycle(fx.store.db, canonical.id).provenance.some((row) => String((row as Record<string, unknown>).source_ref) === "duplicate-evidence"), true);
  assert.equal(readLifecycle(fx.store.db, duplicate.id).provenance.some((row) => String((row as Record<string, unknown>).source_ref).includes("merge-case")), true);

  const different = save(fx.store, { title: "Lifecycle fact", body: "The lifecycle harness has a different condition." }).record;
  assert.throws(
    () => mergeRecords(fx.store.db, { canonicalId: canonical.id, duplicateId: different.id, reason: "looks similar" }),
    (error: unknown) => code(error) === "MERGE_NOT_IDENTICAL",
  );
  assert.equal(readLifecycle(fx.store.db, different.id).meta, null);
});

test("merge remains idempotent when copied provenance has a null source reference", (t) => {
  const fx = fixture(t, "merge-null-provenance");
  const canonical = save(fx.store, { source: "agent" }).record;
  const duplicate = save(fx.store, { source: "migration", meta: { duplicate_marker: "null-provenance" } }).record;
  reinforceRecord(fx.store.db, { recordId: canonical.id, sourceType: "test" });
  reinforceRecord(fx.store.db, { recordId: duplicate.id, sourceType: "test" });

  const first = mergeRecords(fx.store.db, {
    canonicalId: canonical.id,
    duplicateId: duplicate.id,
    reason: "same claim and scope",
    sourceType: "test",
  });
  const second = mergeRecords(fx.store.db, {
    canonicalId: canonical.id,
    duplicateId: duplicate.id,
    reason: "same claim and scope",
    sourceType: "test",
  });

  assert.equal(first.changed, true);
  assert.equal(second.changed, false);
  assert.equal(fx.store.db.prepare("SELECT COUNT(*) AS c FROM record_provenance WHERE record_id=? AND source_type=? AND source_ref IS NULL").get(canonical.id, "test").c, 1);
  assert.equal(readLifecycle(fx.store.db, canonical.id).provenance.length, 2);
  assert.equal(readLifecycle(fx.store.db, duplicate.id).provenance.length, 2);
});

test("lifecycle operations enforce scope and preserve state after refusal", (t) => {
  const fx = fixture(t, "scope");
  const local = save(fx.store).record;
  const global = save(fx.store, { project: "other-project", title: "Other scope", body: "Other scope body" }).record;
  assert.throws(
    () => supersedeRecord(fx.store.db, { recordId: local.id, project: "other-project", title: "bad", body: "bad" }),
    (error: unknown) => code(error) === "LIFECYCLE_SCOPE_MISMATCH",
  );
  assert.throws(
    () => mergeRecords(fx.store.db, { canonicalId: local.id, duplicateId: global.id, reason: "cross project" }),
    (error: unknown) => code(error) === "MERGE_SCOPE_MISMATCH",
  );
  assert.equal(getRecord(fx.store.db, local.id)?.superseded_by, null);
  assert.equal(readLifecycle(fx.store.db, local.id).meta, null);
});

test("self-retract is an explicit, auditable transition without author inference", (t) => {
  const fx = fixture(t, "self-retract");
  const record = save(fx.store, { source: "agent", session_id: "self-session", title: "Self-authored claim", body: "The same caller later withdraws this claim." }).record;
  reinforceRecord(fx.store.db, { recordId: record.id, sourceType: "model", sourceRef: "self-session" });

  const first = retractRecord(fx.store.db, {
    recordId: record.id,
    reason: "the same caller withdrew its unsupported claim",
    sourceType: "model",
    sourceRef: "self-session",
  });
  const second = retractRecord(fx.store.db, {
    recordId: record.id,
    reason: "the same caller withdrew its unsupported claim",
    sourceType: "model",
    sourceRef: "self-session",
  });

  assert.equal(first.lifecycle_status, "CONTESTED");
  assert.equal(second.changed, false);
  assert.equal(getRecord(fx.store.db, record.id)?.status, "UNPROVEN");
  assert.equal(readLifecycle(fx.store.db, record.id).provenance.length, 2);
  assert.equal(retrieve(fx.store.db, { query: "self-authored claim", project: "lifecycle-project" }).hits.length, 0);
  assert.equal(retrieve(fx.store.db, { query: "self-authored claim", project: "lifecycle-project", includeHistory: true }).hits[0]?.id, record.id);
});

test("merge preserves nullable provenance for every side and multiple independent witnesses", (t) => {
  const cases = [
    { label: "canonical-only", canonical: [["test", null]], duplicate: [], expectedCanonical: 2, expectedDuplicate: 1 },
    { label: "duplicate-only", canonical: [], duplicate: [["test", null]], expectedCanonical: 2, expectedDuplicate: 2 },
    { label: "neither", canonical: [], duplicate: [], expectedCanonical: 1, expectedDuplicate: 1 },
    { label: "multiple", canonical: [["test", "canonical-test"], ["file", "canonical-file"]], duplicate: [["test", "duplicate-test"], ["file", "duplicate-file"]], expectedCanonical: 5, expectedDuplicate: 3 },
  ] as const;

  for (const item of cases) {
    const fx = fixture(t, `merge-${item.label}`);
    const canonical = save(fx.store, { title: `Merge ${item.label}`, body: "The same merge claim.", source: "agent" }).record;
    const duplicate = save(fx.store, { title: `Merge ${item.label}`, body: "The same merge claim.", source: "migration", meta: { duplicate_marker: item.label } }).record;
    for (const [sourceType, sourceRef] of item.canonical) reinforceRecord(fx.store.db, { recordId: canonical.id, sourceType, sourceRef });
    for (const [sourceType, sourceRef] of item.duplicate) reinforceRecord(fx.store.db, { recordId: duplicate.id, sourceType, sourceRef });

    mergeRecords(fx.store.db, { canonicalId: canonical.id, duplicateId: duplicate.id, reason: "same claim and scope", sourceType: "system" });

    assert.equal(readLifecycle(fx.store.db, canonical.id).provenance.length, item.expectedCanonical, item.label);
    assert.equal(readLifecycle(fx.store.db, duplicate.id).provenance.length, item.expectedDuplicate, item.label);
    assert.equal(readLifecycle(fx.store.db, duplicate.id).meta?.lifecycle_status, "ARCHIVED");
    assert.equal(fx.store.db.prepare("SELECT 1 FROM record_links WHERE from_id=? AND to_id=? AND relation='DUPLICATES'").get(canonical.id, duplicate.id) !== undefined, true, item.label);
  }
});

test("invalid ids and cross-project related updates fail before mutation", (t) => {
  const fx = fixture(t, "invalid-and-conflicting");
  assert.throws(
    () => archiveRecord(fx.store.db, { recordId: "", reason: "invalid identifier", sourceType: "test" }),
    (error: unknown) => code(error) === "RECORD_ID_REQUIRED",
  );
  const claim = save(fx.store, { title: "Alpha claim", body: "Alpha only." }).record;
  const other = save(fx.store, { project: "other-project", title: "Beta evidence", body: "Beta only." }).record;
  assert.throws(
    () => retractRecord(fx.store.db, { recordId: claim.id, relatedRecordId: other.id, reason: "cross-project conflict", sourceType: "test" }),
    (error: unknown) => code(error) === "LIFECYCLE_SCOPE_MISMATCH",
  );
  assert.equal(getRecord(fx.store.db, claim.id)?.status, "UNPROVEN");
  assert.equal(readLifecycle(fx.store.db, claim.id).meta, null);
  assert.equal(fx.store.db.prepare("SELECT COUNT(*) AS c FROM record_links").get().c, 0);
});
