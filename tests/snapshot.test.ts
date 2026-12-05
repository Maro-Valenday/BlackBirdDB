/**
 * Snapshot document validation and deduplicated writes (SPEC.md §4, §5).
 *
 * The dedup proof is row-level: the store is closed and the database file is
 * reopened read-only before every count, so a return value claiming
 * `created:false` cannot make the test pass on its own.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

import { BlackBirdError, openStore, type Store } from "../src/core/store.ts";
import { openMigratedStore } from "./support/migrated-store.ts";
import { portableBase } from "./support/portable.ts";
import { getRecord, searchRecords } from "../src/core/records.ts";
import {
  REQUIRED_SNAPSHOT_FIELDS,
  SNAPSHOT_HASH_IGNORED_KEYS,
  buildSnapshotDocument,
  createSnapshot,
  validateSnapshot,
  type SnapshotInput,
} from "../src/core/snapshot.ts";

interface SnapshotFixture {
  dir: string;
  path: string;
  store: Store;
  readFile(sql: string, ...params: Array<string | number>): Array<Record<string, unknown>>;
  reopen(): void;
}

function fixture(t: { after: (fn: () => void) => void }, label: string): SnapshotFixture {
  const base = portableBase();
  const dir = mkdtempSync(join(base, `bbdb-snapshot-${label}-`));
  const path = join(dir, "blackbird.db");
  let store = openMigratedStore({ path });

  const api: SnapshotFixture = {
    dir,
    path,
    get store() {
      return store;
    },
    readFile(sql, ...params) {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        return db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
      } finally {
        db.close();
      }
    },
    reopen() {
      store.close();
      store = openStore({ path });
    },
  };
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return api;
}

function snapshotCount(f: SnapshotFixture): number {
  return Number(f.readFile("SELECT count(*) AS c FROM records")[0]!["c"]);
}

/** A complete, valid snapshot document; individual tests remove single fields. */
function fullSnapshot(overrides: SnapshotInput = {}): SnapshotInput {
  return {
    objective: "Ship the storage core",
    current_state: "Schema and dedup are in place",
    completed: ["schema", "dedup"],
    in_progress: ["search"],
    blocked: [],
    decisions: ["one table for facts and snapshots"],
    evidence: [
      {
        claim: "FTS5 is available in node:sqlite",
        status: "PROVEN",
        evidence: "probe: match_zebrafish = 1",
        at: "2026-10-01T09:00:00.000Z",
      },
    ],
    important_files: ["src/core/store.ts"],
    next_action: "write the search tests",
    timestamp: "2026-10-01T10:00:00.000Z",
    project: "demo",
    session_id: "ses_abc",
    ...overrides,
  };
}

let fx: SnapshotFixture | undefined;
function snap(overrides: SnapshotInput = {}, context = {}) {
  return createSnapshot(fx!.store.db, fullSnapshot(overrides), context);
}

test("a complete 12-field snapshot is accepted", (t) => {
  fx = fixture(t, "accept");
  const result = snap();
  assert.equal(result.created, true);
  assert.equal(result.reason, undefined);
  assert.equal(result.superseded, null, "the first snapshot supersedes nothing");
  assert.match(result.id, /^rec_[0-9a-f]{16}$/);

  // Stored as a records row of kind='snapshot' whose body is the document.
  const row = fx.readFile("SELECT kind, project, session_id, status, content_hash FROM records WHERE id = ?", result.id)[0]!;
  assert.equal(row["kind"], "snapshot");
  assert.equal(row["project"], "demo");
  assert.equal(row["session_id"], "ses_abc");
  assert.equal(row["status"], "UNPROVEN", "a snapshot row is never PROVEN by itself");
  assert.match(String(row["content_hash"]), /^[0-9a-f]{64}$/);

  // memory_get returns the whole 12-field document.
  const stored = getRecord(fx.store.db, result.id)!;
  const parsed = JSON.parse(stored.body) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed).sort(), [...REQUIRED_SNAPSHOT_FIELDS].sort());
  assert.equal(parsed["objective"], "Ship the storage core");
  assert.equal(snapshotCount(fx), 1);
});

test("a snapshot missing several required fields is rejected naming all of them", (t) => {
  fx = fixture(t, "missing");
  const complete = fullSnapshot();
  // Remove six of the twelve fields, in an order unrelated to the document.
  const missingNames = [
    "objective",
    "blocked",
    "important_files",
    "timestamp",
    "evidence",
    "session_id",
  ];
  const partial: Record<string, unknown> = { ...complete };
  for (const name of missingNames) delete partial[name];

  const validation = validateSnapshot(partial);
  assert.equal(validation.ok, false);
  assert.equal(validation.ok === false && validation.code, "SNAPSHOT_INVALID");
  // Named in SPEC.md section 4 document order, not in the order they were found.
  assert.deepEqual(
    validation.ok === false ? validation.missing : [],
    ["objective", "blocked", "evidence", "important_files", "timestamp", "session_id"],
  );
  assert.deepEqual(
    [...new Set(validation.ok === false ? validation.missing : [])].sort(),
    [...missingNames].sort(),
    "exactly the six removed fields are named, nothing more",
  );
  assert.deepEqual(validation.ok === false ? validation.invalid : null, [], "missing is not reported as invalid");

  // The message itself names them all, not just the first.
  const message = validation.ok === false ? validation.message : "";
  for (const name of missingNames) assert.match(message, new RegExp(name));

  // createSnapshot refuses the same document, and writes nothing. The fields the
  // server derives (timestamp, session_id) are filled in first, so only the four
  // genuinely absent fields are reported missing.
  assert.throws(
    () => createSnapshot(fx!.store.db, partial as SnapshotInput),
    (error: unknown) => {
      assert.ok(error instanceof BlackBirdError);
      assert.equal(error.code, "SNAPSHOT_INVALID");
      assert.deepEqual(error.details["missing"], ["objective", "blocked", "evidence", "important_files"]);
      assert.match(error.message, /missing required fields/);
      assert.match(error.message, /objective/);
      return true;
    },
  );
  fx.reopen();
  assert.equal(snapshotCount(fx), 0, "a rejected snapshot must not create a row");

  // Positive twin: the complete document is accepted on the same fixture.
  assert.equal(snap().created, true);
  fx.reopen();
  assert.equal(snapshotCount(fx), 1);
});

test("REQUIRED_SNAPSHOT_FIELDS is exactly the 12 fields of SPEC.md section 4", () => {
  assert.deepEqual(
    [...REQUIRED_SNAPSHOT_FIELDS].sort(),
    [
      "blocked",
      "completed",
      "current_state",
      "decisions",
      "evidence",
      "important_files",
      "in_progress",
      "next_action",
      "objective",
      "project",
      "session_id",
      "timestamp",
    ],
  );
});

test("evidence entries are validated field by field, including nested missing keys", (t) => {
  fx = fixture(t, "evidence-shape");

  // An entry missing two of its four keys names both, with their index.
  const validation = validateSnapshot({
    ...fullSnapshot(),
    evidence: [{ claim: "only a claim" }],
  });
  assert.equal(validation.ok, false);
  assert.deepEqual(
    validation.ok === false ? validation.missing : [],
    ["evidence[0].status", "evidence[0].evidence", "evidence[0].at"],
  );

  // A claim that asserts PROVEN without evidence is refused: the same §7 rule
  // that governs memory_save governs the snapshot's own evidence array.
  const unproven = validateSnapshot({
    ...fullSnapshot(),
    evidence: [{ claim: "it works", status: "PROVEN", evidence: "  ", at: "2026-10-01T09:00:00.000Z" }],
  });
  assert.equal(unproven.ok, false);
  assert.match(unproven.ok === false ? unproven.invalid.join(" ") : "", /claims PROVEN but carries no evidence text/);

  // Bad types and bad statuses.
  const badList = validateSnapshot({ ...fullSnapshot(), completed: "not a list" });
  assert.equal(badList.ok, false);
  assert.match(badList.ok === false ? badList.invalid.join(" ") : "", /completed must be an array of strings/);

  const badTime = validateSnapshot({ ...fullSnapshot(), timestamp: "yesterday" });
  assert.equal(badTime.ok, false);
  assert.match(badTime.ok === false ? badTime.invalid.join(" ") : "", /ISO-8601/);

  const badStatus = validateSnapshot({
    ...fullSnapshot(),
    evidence: [{ claim: "c", status: "DEFINITELY", evidence: "x", at: "2026-10-01T09:00:00.000Z" }],
  });
  assert.equal(badStatus.ok, false);
  assert.match(badStatus.ok === false ? badStatus.invalid.join(" ") : "", /status must be one of/);

  assert.equal(validateSnapshot([]).ok, false, "a non-object document is rejected naming all 12 fields");
  assert.equal(validateSnapshot(null).ok, false);
  assert.equal(validateSnapshot("nope").ok, false);

  // Positive twin: a claim that is honestly marked UNPROVEN may carry an empty
  // evidence string. Recording a CLAIM without evidence is the point of
  // CLAIM != EVIDENCE; only PROVEN demands the evidence.
  const fine = validateSnapshot({
    ...fullSnapshot(),
    evidence: [{ claim: "not checked yet", status: "UNPROVEN", evidence: "", at: "2026-10-01T09:00:00.000Z" }],
  });
  assert.equal(fine.ok, true, fine.ok ? "" : fine.message);
  assert.equal(snap({ evidence: [] }).created, true, "an empty evidence array is valid state");
});

test("identical snapshot writes no second row (row count read from the file)", (t) => {
  fx = fixture(t, "dedup");
  const first = snap();
  fx.reopen();
  assert.equal(snapshotCount(fx), 1);
  const hashBefore = fx.readFile("SELECT content_hash, updated_at FROM records")[0]!;

  // Same state, a later timestamp and a different session: still unchanged.
  const second = snap(
    { timestamp: "2026-10-01T11:11:11.111Z", session_id: "ses_other" },
    { now: new Date("2026-10-02T12:00:00.000Z") },
  );
  fx.reopen();

  assert.equal(second.created, false);
  assert.equal(second.reason, "unchanged");
  assert.equal(second.id, first.id, "the existing snapshot id is returned");
  assert.equal(snapshotCount(fx), 1, "THE PROOF: the file still holds exactly one snapshot row");
  assert.deepEqual(
    fx.readFile("SELECT content_hash, updated_at FROM records")[0],
    hashBefore,
    "the stored row was not touched at all - not even updated_at",
  );

  // Positive twin on the same fixture: one changed field does write a row.
  snap({ next_action: "write the search tests, then the report" });
  fx.reopen();
  assert.equal(snapshotCount(fx), 2);
});

test("a changed field creates a second row AND supersedes the first", (t) => {
  fx = fixture(t, "supersede");
  const first = snap();

  const second = snap({ current_state: "Schema, dedup and search are in place" });
  fx.reopen();

  assert.equal(second.created, true);
  assert.equal(second.superseded, first.id);

  const rows = fx.readFile(
    "SELECT id, supersedes, superseded_by, status, kind FROM records ORDER BY created_at, rowid",
  );
  assert.equal(rows.length, 2, "the changed state produced a second row");
  assert.equal(rows[0]!["id"], first.id);
  assert.equal(rows[0]!["superseded_by"], second.id, "the old snapshot points at the new one");
  assert.equal(rows[0]!["status"], "SUPERSEDED", "the old snapshot is SUPERSEDED, set only by this operation");
  assert.equal(rows[1]!["supersedes"], first.id, "the new snapshot points back");
  assert.equal(rows[1]!["superseded_by"], null);
  assert.equal(rows[1]!["status"], "UNPROVEN");

  // Search reflects the current state only, by default.
  const hits = searchRecords(fx!.store.db, { query: "storage" }).hits;
  assert.deepEqual(hits.map((h) => h.id), [second.id]);
  assert.equal(
    searchRecords(fx.store.db, { query: "storage", include_superseded: true }).hits.length,
    2,
  );
});

test("dedup hashes state, not bookkeeping", (t) => {
  fx = fixture(t, "hash-scope");
  assert.deepEqual([...SNAPSHOT_HASH_IGNORED_KEYS], ["timestamp", "session_id"]);

  snap();
  // Timestamp and session_id differences do not create rows.
  assert.equal(snap({ timestamp: "2030-01-01T00:00:00.000Z" }).created, false);
  assert.equal(snap({ session_id: null }).created, false);
  fx.reopen();
  assert.equal(snapshotCount(fx), 1, "bookkeeping differences must not create snapshots");

  // Every state field does, one at a time.
  const stateChanges: Array<SnapshotInput> = [
    { objective: "A different objective" },
    { current_state: "A different state" },
    { completed: ["schema"] },
    { in_progress: [] },
    { blocked: ["waiting for review"] },
    { decisions: ["two tables"] },
    { important_files: ["src/core/records.ts"] },
    { next_action: "ship" },
    { evidence: [{ claim: "c", status: "UNPROVEN", evidence: "", at: "2026-10-01T09:00:00.000Z" }] },
  ];
  let expected = 1;
  for (const change of stateChanges) {
    const result = snap(change);
    assert.equal(result.created, true, `change ${JSON.stringify(change)} must create a snapshot`);
    expected += 1;
    fx.reopen();
    assert.equal(snapshotCount(fx), expected);
  }
});

test("dedup is scoped per project", (t) => {
  fx = fixture(t, "per-project");
  const first = createSnapshot(fx.store.db, fullSnapshot({ project: "alpha" }));
  const sameStateOtherProject = createSnapshot(fx.store.db, fullSnapshot({ project: "beta" }));

  assert.equal(first.created, true);
  assert.equal(sameStateOtherProject.created, true, "another project must not dedup against this one");
  assert.equal(sameStateOtherProject.superseded, null, "snapshots of different projects never supersede each other");

  fx.reopen();
  assert.equal(snapshotCount(fx), 2);
  assert.equal(
    createSnapshot(fx.store.db, fullSnapshot({ project: "beta" })).created,
    false,
    "the beta snapshot now dedups against itself",
  );
});

test("server-derived fields are filled once per operation", (t) => {
  fx = fixture(t, "derived");
  const now = new Date("2026-10-02T08:30:00.000Z");
  const document = buildSnapshotDocument({ ...fullSnapshot(), timestamp: undefined, project: undefined, session_id: undefined }, {
    now,
    project: "from-session",
    sessionId: "ses_derived",
  });

  assert.equal(document["timestamp"], now.toISOString());
  assert.equal(document["project"], "from-session");
  assert.equal(document["session_id"], "ses_derived");

  // The stored row carries the same instant in created_at and updated_at.
  const result = createSnapshot(fx.store.db, fullSnapshot({ timestamp: undefined }), {
    now,
    project: "from-session",
    sessionId: "ses_derived",
  });
  fx.reopen();
  const row = fx.readFile("SELECT created_at, updated_at FROM records WHERE id = ?", result.id)[0]!;
  assert.equal(row["created_at"], now.toISOString());
  assert.equal(row["updated_at"], now.toISOString());
});

test("an oversized objective is refused rather than silently truncated", (t) => {
  fx = fixture(t, "objective-length");
  const long = "o".repeat(121);
  assert.throws(() => snap({ objective: long }), /at most 120/);
  fx.reopen();
  assert.equal(snapshotCount(fx), 0, "nothing was written");

  // Positive twin: exactly 120 characters is accepted.
  const ok = snap({ objective: "o".repeat(120) });
  assert.equal(ok.created, true);
  assert.equal(getRecord(fx.store.db, ok.id)?.title.length, 120);
});
