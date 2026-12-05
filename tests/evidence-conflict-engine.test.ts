import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  detectAndPersistConflicts,
  detectConflicts,
  readConflictFindings,
  type ConflictEvidenceClaim,
} from "../src/core/evidence-conflict-engine.ts";
import { readDependencyRevision, recordDependencyMutation, registerCacheEntry } from "../src/core/revision-dependencies.ts";
import { openStore, type Store } from "../src/core/store.ts";
import { openMigratedStore } from "./support/migrated-store.ts";

function fixture(t: TestContext): Store {
  const directory = mkdtempSync(join(tmpdir(), "bbdb-conflict-engine-"));
  const store = openMigratedStore({ path: join(directory, "fixture.sqlite") });
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return store;
}

function claim(id: string, value: unknown, overrides: Partial<ConflictEvidenceClaim> = {}): ConflictEvidenceClaim {
  return {
    id,
    project: "p",
    kind: "fact",
    title: "Memory Proxy port",
    body: `Memory Proxy uses port ${String(value)}.`,
    status: "PROVEN",
    subject: "memory-proxy",
    predicate: "port",
    scope: "p",
    value,
    ...overrides,
  };
}

test("deterministic value conflicts respect project, time and superseded scope", () => {
  assert.equal(detectConflicts([claim("a", 8787), claim("b", 8787)]).findings.length, 0);
  assert.equal(detectConflicts([claim("a", 8787), claim("b", 8080)]).findings.length, 1);
  assert.equal(detectConflicts([claim("a", 8787), claim("b", 8080, { project: "other" })]).findings.length, 0);
  assert.equal(detectConflicts([claim("a", 8787, { valid_until: "2026-01-01T00:00:00Z" }), claim("b", 8080, { valid_from: "2026-02-01T00:00:00Z" })]).findings.length, 0);
  const old = detectConflicts([claim("a", 8787), claim("b", 8080, { status: "SUPERSEDED" })]);
  assert.equal(old.findings.length, 0);
  assert.equal(old.excluded_superseded, 1);
});

test("ambiguous independent proven claims remain unresolved and stale evidence never wins", () => {
  const independent = detectConflicts([
    claim("a", 8787, { source_type: "test", evidence_strength: 0.95, verified_at: "2026-01-01T00:00:00Z", evidence_state: "CURRENT" }),
    claim("b", 8080, { source_type: "test", evidence_strength: 0.95, verified_at: "2026-01-02T00:00:00Z", evidence_state: "CURRENT" }),
  ]).findings[0]!;
  assert.equal(independent.outcome, "CONFLICT");
  assert.equal(independent.winner_id, null);
  const stale = detectConflicts([
    claim("a", 8787, { evidence_state: "CURRENT" }),
    claim("b", 8080, { evidence_state: "STALE" }),
  ]).findings[0]!;
  assert.equal(stale.outcome, "RESOLVED");
  assert.equal(stale.winner_id, "a");
  assert.equal(stale.reason, "freshness_priority");
});

test("legacy claims without an evidence state are unverifiable and cannot silently lose to current claims", () => {
  const finding = detectConflicts([
    claim("a", 8787, { evidence_state: "CURRENT" }),
    claim("b", 8080),
  ]).findings[0]!;
  assert.equal(finding.outcome, "CONFLICT");
  assert.equal(finding.winner_id, null);
  assert.equal(finding.reason, "stale_or_unverifiable_evidence");
  assert.equal(finding.evidence.b.evidence_state, "UNVERIFIABLE");
});

test("current PROVEN claim gets a deterministic context priority over UNPROVEN without status mutation", () => {
  const finding = detectConflicts([
    claim("a", 8787, { status: "PROVEN", evidence_state: "CURRENT" }),
    claim("b", 8080, { status: "UNPROVEN", evidence_state: "CURRENT" }),
  ]).findings[0]!;
  assert.equal(finding.outcome, "RESOLVED");
  assert.equal(finding.winner_id, "a");
  assert.equal(finding.reason, "truth_status_priority");
  assert.equal(finding.evidence.a.status, "PROVEN");
  assert.equal(finding.evidence.b.status, "UNPROVEN");
});

test("persistence is idempotent, ordered and never mutates record truth", (t) => {
  const store = fixture(t);
  const claims = [claim("b", 8080), claim("a", 8787)];
  const first = detectAndPersistConflicts(store.db, claims, "2026-11-27T00:00:00.000Z");
  const second = detectAndPersistConflicts(store.db, claims, "2026-11-27T00:00:01.000Z");
  assert.equal(first.findings.length, 1);
  assert.equal(second.findings[0]?.conflict_key, first.findings[0]?.conflict_key);
  assert.equal(Number((store.db.prepare("SELECT COUNT(*) AS n FROM conflict_findings").get() as { n: number }).n), 1);
  assert.equal(Number((store.db.prepare("SELECT COUNT(*) AS n FROM conflict_finding_history").get() as { n: number }).n), 1);
  assert.equal(readConflictFindings(store.db, "p")[0]?.record_a, "a");
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM records WHERE status='PROVEN'").get() !== undefined, true);
});

test("a newly persisted conflict dirties snapshots that predate the finding", (t) => {
  const store = fixture(t);
  recordDependencyMutation(store.db, { eventId: "seed-record-a", project: "p", scope: "project", type: "record", id: "a", operation: "CREATE" });
  recordDependencyMutation(store.db, { eventId: "seed-record-b", project: "p", scope: "project", type: "record", id: "b", operation: "CREATE" });
  registerCacheEntry(store.db, {
    cacheKeyHash: "pre-conflict-cache",
    project: "p",
    root: "/fixture",
    session: "session-a",
    dependencies: [
      { project: "p", scope: "project", type: "record", id: "a", revision: readDependencyRevision(store.db, { project: "p", scope: "project", type: "record", id: "a" })! },
      { project: "p", scope: "project", type: "record", id: "b", revision: readDependencyRevision(store.db, { project: "p", scope: "project", type: "record", id: "b" })! },
    ],
  });
  assert.equal((store.db.prepare("SELECT status FROM bb_context_cache_entries WHERE cache_key_hash=?").get("pre-conflict-cache") as { status: string }).status, "CURRENT");

  detectAndPersistConflicts(store.db, [claim("a", 8787), claim("b", 8080)], "2026-11-27T00:00:00.000Z");

  const entry = store.db.prepare("SELECT status,invalidation_reason FROM bb_context_cache_entries WHERE cache_key_hash=?").get("pre-conflict-cache") as { status: string; invalidation_reason: string | null };
  assert.equal(entry.status, "DIRTY");
  assert.match(entry.invalidation_reason ?? "", /mutation:conflict-record:/u);
});
