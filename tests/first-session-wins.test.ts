/**
 * N4: the deterministic "first session wins" conflict policy for deduplicated
 * snapshots (SPEC.md §5).
 *
 * `createSnapshot` hashes the §4 document EXCLUDING `timestamp` and
 * `session_id` (`SNAPSHOT_HASH_IGNORED_KEYS`), so the same state observed again
 * by a different session at a later instant collides with the row already
 * stored. The pinned consequence is that the FIRST observation owns every
 * persisted value - id, session_id column, the timestamp inside the stored
 * body, created_at AND updated_at - and the second write touches nothing at
 * all, "not even an updated_at touch" (snapshot.ts:339). A later session that
 * genuinely disagrees is a SUPERSEDE, never a rewrite.
 *
 * The last test is the mandatory positive twin: without it, a suite that
 * refused every change would pass the first four.
 *
 * Every count and every column value below is read by `readFile()`, which opens
 * its own `DatabaseSync(path, { readOnly: true })` connection instead of going
 * through the store handle, so a return value claiming `created:false` cannot
 * make these tests pass on its own. Note that `reopen()` opens a new WRITABLE
 * store: it is a fixture helper for advancing a test, not a read path.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

import { openStore, type Store } from "../src/core/store.ts";
import { openMigratedStore } from "./support/migrated-store.ts";
import { portableBase } from "./support/portable.ts";
import { latestSnapshot } from "../src/core/records.ts";
import {
  SNAPSHOT_HASH_IGNORED_KEYS,
  createSnapshot,
  type CreateSnapshotResult,
  type SnapshotInput,
} from "../src/core/snapshot.ts";

/** The FIRST observation: session A at T1. */
const T1 = "2026-10-01T10:00:00.000Z";
/** The later observation: session B at T2, unambiguously after T1. */
const T2 = "2026-10-03T12:30:00.000Z";
const SESSION_A = "ses_first_A";
const SESSION_B = "ses_second_B";
const PROJECT = "demo";

const ROW_COLUMNS =
  "id, session_id, status, superseded_by, content_hash, created_at, updated_at, body";

interface PolicyFixture {
  dir: string;
  path: string;
  store: Store;
  readFile(sql: string, ...params: Array<string | number>): Array<Record<string, unknown>>;
  reopen(): void;
}

/** A throwaway database under portableBase(); never under data/. */
function fixture(t: { after: (fn: () => void) => void }, label: string): PolicyFixture {
  const dir = mkdtempSync(join(portableBase(), `bbdb-first-wins-${label}-`));
  const path = join(dir, "blackbird.db");
  let store = openMigratedStore({ path });

  const api: PolicyFixture = {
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

/** A complete, valid 12-field snapshot document with only the 10 state fields. */
function state(overrides: SnapshotInput = {}): SnapshotInput {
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
    project: PROJECT,
    ...overrides,
  };
}

/**
 * One snapshot write with an EXPLICIT observation instant and an EXPLICIT
 * session id, so the outcome never depends on the wall clock.
 */
function write(
  f: PolicyFixture,
  at: string,
  session: string,
  overrides: SnapshotInput = {},
): CreateSnapshotResult {
  return createSnapshot(
    f.store.db,
    state({ timestamp: at, session_id: session, ...overrides }),
    { now: new Date(at), project: PROJECT },
  );
}

function snapshotCount(f: PolicyFixture): number {
  return Number(
    f.readFile(
      "SELECT count(*) AS c FROM records WHERE kind = 'snapshot' AND project = ?",
      PROJECT,
    )[0]!["c"],
  );
}

function rowOf(f: PolicyFixture, id: string): Record<string, unknown> {
  return f.readFile(`SELECT ${ROW_COLUMNS} FROM records WHERE id = ?`, id)[0]!;
}

/** What a first-write-then-collide pair leaves behind on disk. */
interface PolicyObservation {
  firstId: string;
  first: CreateSnapshotResult;
  second: CreateSnapshotResult;
  rowBefore: Record<string, unknown>;
  rowAfter: Record<string, unknown>;
  countAfterFirst: number;
  countAfterSecond: number;
  latestId: string | undefined;
}

/** Session A writes the state at T1; session B writes the SAME state at T2. */
function observeFirstSessionWins(f: PolicyFixture): PolicyObservation {
  const first = write(f, T1, SESSION_A);
  f.reopen();
  const countAfterFirst = snapshotCount(f);
  const rowBefore = rowOf(f, first.id);

  const second = write(f, T2, SESSION_B);
  f.reopen();

  return {
    firstId: first.id,
    first,
    second,
    rowBefore,
    rowAfter: rowOf(f, first.id),
    countAfterFirst,
    countAfterSecond: snapshotCount(f),
    latestId: latestSnapshot(f.store.db, PROJECT)?.id,
  };
}

/** THE POLICY. Every claim N4 requires, asserted for whichever database is handed in. */
function assertFirstWriteWins(o: PolicyObservation, label: string): void {
  const at = (msg: string): string => `[${label}] ${msg}`;

  // The first write is a real write.
  assert.equal(o.first.created, true, at("the first write creates a row"));
  assert.equal(o.first.reason, undefined, at("nothing is 'unchanged' about the first write"));
  assert.equal(o.first.superseded, null, at("the first snapshot supersedes nothing"));
  assert.match(o.firstId, /^rec_[0-9a-f]{16}$/, at("the first write minted a record id"));
  assert.equal(o.countAfterFirst, 1, at("the first write leaves exactly one snapshot row"));

  // The colliding second write is not a write at all.
  assert.equal(o.second.created, false, at("the colliding write must not create a row"));
  assert.equal(o.second.reason, "unchanged", at("and it says why"));
  assert.equal(o.second.id, o.firstId, at("the FIRST row's id is returned; no new id is minted"));
  assert.equal(o.second.superseded, null, at("a deduplicated write supersedes nothing"));
  assert.equal(o.second.record.id, o.firstId, at("the returned record is the FIRST writer's row"));
  assert.equal(o.countAfterSecond, 1, at("THE PROOF: the file holds exactly one snapshot row for the project"));

  // FIRST WRITE WINS on every persisted value.
  assert.equal(o.rowAfter["id"], o.firstId);
  assert.equal(o.rowAfter["session_id"], SESSION_A, at("the session_id column is the FIRST session's"));
  assert.equal(o.rowAfter["created_at"], T1, at("created_at is the FIRST observation's"));
  assert.equal(
    o.rowAfter["updated_at"],
    T1,
    at("updated_at is the FIRST observation's"),
  );
  assert.notEqual(
    o.rowAfter["updated_at"],
    T2,
    at("updated_at was NOT advanced to the later `now` - not even touched"),
  );

  const body = JSON.parse(String(o.rowAfter["body"])) as Record<string, unknown>;
  assert.equal(body["session_id"], SESSION_A, at("the timestamp/session inside the stored body: first session"));
  assert.equal(body["timestamp"], T1, at("the timestamp inside the stored body is the FIRST observation's"));

  assert.equal(o.rowAfter["superseded_by"], null, at("a deduplicated row is never superseded"));
  assert.equal(o.rowAfter["status"], "UNPROVEN", at("a snapshot row is never PROVEN by itself"));
  assert.equal(o.latestId, o.firstId, at("latestSnapshot still resolves to the FIRST row"));
}

test("a deduplicated snapshot keeps the FIRST writer's id, session_id, timestamp, created_at and updated_at", (t) => {
  assert.ok(Date.parse(T2) > Date.parse(T1), "T2 must be unambiguously later than T1");
  const f = fixture(t, "keeps-first");
  const o = observeFirstSessionWins(f);

  assertFirstWriteWins(o, "keeps-first");

  // The strongest form of "ZERO writes": the row the first write left is the row
  // the second write found, column for column - content_hash included.
  assert.deepEqual(
    o.rowAfter,
    o.rowBefore,
    "the stored row is byte-for-byte what the first write left; the collision wrote nothing at all",
  );
});

test("changing ONLY session_id does not mint a duplicate snapshot", (t) => {
  const f = fixture(t, "only-session");
  // The mechanism is deliberate, not accidental: session_id is out of the hash.
  assert.ok(
    SNAPSHOT_HASH_IGNORED_KEYS.includes("session_id"),
    "session_id is excluded from the snapshot content hash by design",
  );

  const first = write(f, T1, SESSION_A);
  f.reopen();
  assert.equal(first.created, true);
  assert.equal(snapshotCount(f), 1);
  const before = f.readFile("SELECT content_hash, created_at, updated_at, session_id FROM records");

  // Same instant, same state, different session: only session_id differs.
  const second = write(f, T1, SESSION_B);
  f.reopen();

  assert.equal(second.created, false, "a new session observing an unchanged state is not a change");
  assert.equal(second.reason, "unchanged");
  assert.equal(second.id, first.id);
  assert.equal(snapshotCount(f), 1, "exactly one row: one snapshot per distinct state, not per session");

  const after = f.readFile("SELECT content_hash, created_at, updated_at, session_id FROM records");
  assert.deepEqual(after, before, "content_hash, created_at, updated_at and session_id are all untouched");
  assert.equal(after[0]!["session_id"], SESSION_A, "the row still belongs to the FIRST session");
  assert.notEqual(after[0]!["session_id"], SESSION_B);
  assert.equal(latestSnapshot(f.store.db, PROJECT)!.id, first.id);
});

test("changing ONLY timestamp does not mint a duplicate snapshot", (t) => {
  const f = fixture(t, "only-timestamp");
  assert.ok(
    SNAPSHOT_HASH_IGNORED_KEYS.includes("timestamp"),
    "timestamp is excluded from the snapshot content hash by design",
  );

  const first = write(f, T1, SESSION_A);
  f.reopen();
  assert.equal(first.created, true);
  assert.equal(snapshotCount(f), 1);
  const before = f.readFile("SELECT content_hash, created_at, updated_at, body FROM records");

  // Same session, same state, a much later instant: only timestamp differs.
  const second = write(f, T2, SESSION_A);
  f.reopen();

  assert.equal(second.created, false, "observing the same state again later is not a change");
  assert.equal(second.reason, "unchanged");
  assert.equal(second.id, first.id);
  assert.equal(snapshotCount(f), 1, "exactly one row: re-observing a state does not mint a copy");

  const after = f.readFile("SELECT content_hash, created_at, updated_at, body FROM records");
  assert.deepEqual(after, before, "content_hash, created_at, updated_at and body are all untouched");
  assert.equal(after[0]!["created_at"], T1);
  assert.equal(after[0]!["updated_at"], T1);
  assert.notEqual(after[0]!["updated_at"], T2);
  const body = JSON.parse(String(after[0]!["body"])) as Record<string, unknown>;
  assert.equal(body["timestamp"], T1, "the stored document still reports the FIRST observation's instant");
  assert.notEqual(body["timestamp"], T2);
  assert.equal(latestSnapshot(f.store.db, PROJECT)!.id, first.id);
});

test("the first-write-wins policy is deterministic, not accidental", (t) => {
  // The SAME pair is repeated on a SECOND fresh database. Nothing about the
  // policy may depend on which database, which fixture, or which random id.
  const firstRun = observeFirstSessionWins(fixture(t, "determinism-1"));
  const secondRun = observeFirstSessionWins(fixture(t, "determinism-2"));

  assertFirstWriteWins(firstRun, "determinism-1");
  assertFirstWriteWins(secondRun, "determinism-2");

  // Identical in every persisted value EXCEPT the id, which is minted per write.
  const { id: secondRunId, ...secondRunShape } = secondRun.rowAfter;
  const { id: firstRunId, ...firstRunShape } = firstRun.rowAfter;
  assert.deepEqual(
    secondRunShape,
    firstRunShape,
    "two independent databases hold the same policy-shaped row, differing only in the random id",
  );
  assert.equal(secondRunId, secondRun.firstId, "each database's row carries its own minted id");
  assert.equal(firstRunId, firstRun.firstId, "each database's row carries its own minted id");
  assert.notEqual(
    secondRun.firstId,
    firstRun.firstId,
    "the ids really are random per write, so the assertions above are about the POLICY, not a constant",
  );
});

/**
 * POSITIVE TWIN. Without this test a store that refused every change would pass
 * the four above. A genuine state change must still write a row - and it does so
 * as a SUPERSEDE, which is the other half of the policy: first-write-wins is a
 * conflict rule, not a write ban.
 */
test("an explicit state change creates a new row and supersedes the first", (t) => {
  const f = fixture(t, "positive-twin");

  const first = write(f, T1, SESSION_A);
  f.reopen();
  const id1 = first.id;
  assert.equal(first.created, true);
  assert.equal(snapshotCount(f), 1);

  // One substantive field changes. session_id and timestamp are unchanged here,
  // so `next_action` is the ONLY thing that moves the content hash.
  const second = write(f, T2, SESSION_A, {
    next_action: "write the search tests, then the report",
  });
  f.reopen();

  assert.equal(second.created, true, "a real state change must still write");
  assert.equal(second.reason, undefined, "nothing was 'unchanged'");
  assert.notEqual(second.id, id1, "the change mints a new id rather than reusing the first");
  assert.equal(second.superseded, id1, "and it names the row it supersedes");
  assert.equal(snapshotCount(f), 2, "a changed state is a second row");

  const oldRow = rowOf(f, id1);
  const newRow = rowOf(f, second.id);
  assert.equal(oldRow["status"], "SUPERSEDED", "the first row is retired, never overwritten");
  assert.equal(oldRow["superseded_by"], second.id, "the first row points at the new one");
  assert.equal(
    oldRow["updated_at"],
    T2,
    "a supersede DOES touch updated_at - the exact write that a deduplicated snapshot must not perform",
  );
  assert.equal(newRow["status"], "UNPROVEN");
  assert.equal(newRow["superseded_by"], null);
  assert.equal(newRow["created_at"], T2);
  assert.equal(newRow["updated_at"], T2);
  assert.notEqual(newRow["content_hash"], oldRow["content_hash"], "the changed field moved the hash");
  assert.equal(latestSnapshot(f.store.db, PROJECT)!.id, second.id, "the newest state is the current one");
});
