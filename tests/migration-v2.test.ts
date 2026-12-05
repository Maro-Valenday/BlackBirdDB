/**
 * Phase R2: the v2 schema migration, the record-field plumbing, and the
 * versioned migration tool (TASK.md §31, SPEC.md §3, §3.1).
 *
 * NOTHING in this file opens the live `data/blackbird.db`. Every test builds its
 * own fixture in its own temp directory:
 *   - `buildV1()` applies `MIGRATIONS[0]` ONLY, so the fixture is v1-shaped by
 *     construction rather than by copying anything;
 *   - rows are then written with raw v1 SQL, which is the only way to have a row
 *     that predates the v2 columns.
 *
 * The load-bearing claims and their instruments:
 *   - v1 rows survive byte-identically  -> JSON of the full v1 tuple list, before
 *     and after, compared as a STRING (deepEqual plus string equality, so the
 *     comparison is not resting on one comparison function).
 *   - migration is idempotent           -> full `sqlite_master` tuples compared
 *     across three consecutive `migrate()` calls (NOT a file hash: a hash of a
 *     WAL-mode file is not an integrity signal).
 *   - records_fts is not disturbed      -> row count AND the ids a real MATCH
 *     returns, compared across the migration (a count alone cannot see a
 *     re-indexed-but-same-size index).
 *   - `verifyBackup` can actually fail  -> a deliberately truncated backup must
 *     be rejected (a verifier that only ever passes proves nothing).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

import { BlackBirdError, MIGRATIONS, SCHEMA_VERSION, migrate } from "../src/core/store.ts";
import { openMigratedStoreAtVersion } from "./support/migrated-store.ts";
import { portableBase } from "./support/portable.ts";
import { RECORD_SOURCES, deleteRecord, getRecord, saveRecord, searchRecords } from "../src/core/records.ts";
import { STABILITY_VALUES, classifyStability } from "../src/core/freshness.ts";
import {
  applyMigration,
  assertSqliteDatabaseFile,
  backupDatabase,
  countRowsOf,
  countTableRows,
  formatCountTable,
  isSqliteDatabaseFile,
  planMigration,
  trimTelemetry,
  verifyBackup,
} from "../src/core/migrate-v2.ts";

const PROJECT_ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(PROJECT_ROOT, "scripts", "migrate.ts");

function expectedMigrationVersions(start = 1): number[] {
  return Array.from({ length: SCHEMA_VERSION - start + 1 }, (_, index) => start + index);
}

/** The v1 (SPEC.md section 3) columns, in v1 order. Deliberately NOT `SELECT *`. */
const V1_COLUMNS = [
  "id",
  "kind",
  "project",
  "session_id",
  "title",
  "body",
  "meta",
  "status",
  "supersedes",
  "superseded_by",
  "content_hash",
  "created_at",
  "updated_at",
] as const;
const V1_SELECT = `SELECT ${V1_COLUMNS.join(", ")} FROM records ORDER BY id`;

/* -------------------------------------------------------------------------- */
/* temp plumbing                                                               */
/* -------------------------------------------------------------------------- */

interface Temp {
  dir: string;
  path(name?: string): string;
  track(handle: { close(): void }): void;
}

function temp(t: { after: (fn: () => void) => void }, label: string): Temp {
  const base = portableBase();
  const dir = mkdtempSync(join(base, `bbdb-v2-${label}-`));
  const opened: Array<{ close(): void }> = [];
  t.after(() => {
    // On Windows an open SQLite file makes rmSync fail with EPERM, so every
    // handle this file opened is closed first.
    for (const handle of opened) {
      try {
        handle.close();
      } catch {
        // Already closed by the test itself; nothing left to release.
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    path: (name = "blackbird.db") => join(dir, name),
    track: (handle) => {
      opened.push(handle);
    },
  };
}

/* -------------------------------------------------------------------------- */
/* fixtures                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * A v1-shaped database: `MIGRATIONS[0]` and nothing else, with the v1
 * bookkeeping row present. `migrate()` will therefore see version 1 as applied
 * and version 2 as pending, which is exactly the v1 -> v2 situation.
 */
function buildV1(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
  MIGRATIONS[0]!.up(db);
  db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(
    1,
    "2026-01-01T00:00:00.000Z",
  );
  return db;
}

const V1_INSERT = `INSERT INTO records
  (id, kind, project, session_id, title, body, meta, status, supersedes, superseded_by, content_hash, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

/**
 * Seed rows with v1-era SQL. Deliberately includes a multi-byte (Cyrillic)
 * body, a JSON meta bag, a session id, a NULL session id and a supersede chain,
 * because a byte-identity claim proved only on ASCII would be a weak claim.
 */
function seedV1Rows(db: DatabaseSync): void {
  const at = (n: number) => `2026-01-0${n}T00:00:00.000Z`;
  const rows: Array<Array<string | null>> = [
    [
      "rec_a1b2c3d4e5f60718",
      "fact",
      "BlackBirdDB",
      null,
      "the ledger stores rows",
      "prose about rows",
      "{}",
      "UNPROVEN",
      null,
      null,
      "hash_a",
      at(1),
      at(1),
    ],
    [
      "rec_b2c3d4e5f6071829",
      "decision",
      "BlackBirdDB",
      "ses_abc",
      "invariant of the ledger",
      "Инвариант: тело записи не изменяется на месте",
      '{"note":"unicode","n":7}',
      "PROVEN",
      null,
      null,
      "hash_b",
      at(2),
      at(3),
    ],
    [
      "rec_c3d4e5f607182930",
      "decision",
      "BlackBirdDB",
      "ses_abc",
      "invariant of the ledger, restated",
      "the same invariant with more words",
      "{}",
      "SUPERSEDED",
      "rec_b2c3d4e5f6071829",
      null,
      "hash_c",
      at(4),
      at(4),
    ],
    [
      "rec_d4e5f60718293041",
      "failure",
      "OpenCode-Global",
      null,
      "the pump stalled",
      "a failure body",
      '{"evidence_kind":"test_run"}',
      "BLOCKED",
      null,
      null,
      "hash_d",
      at(5),
      at(5),
    ],
  ];
  for (const row of rows) db.prepare(V1_INSERT).run(...(row as never));

  // The chain's two edges cannot both hold in one INSERT: rec_c supersedes rec_b,
  // while rec_b is superseded_by rec_c. So rec_b is inserted with a NULL edge and
  // the second edge is written once both rows exist. `PRAGMA foreign_keys` is ON
  // in this fixture, which is why the order is respected rather than turning the
  // check off - a fixture that disables FK enforcement would stop proving that
  // migration 2 preserves referential integrity.
  db.prepare("UPDATE records SET superseded_by = ?, status = 'SUPERSEDED' WHERE id = ?").run(
    "rec_c3d4e5f607182930",
    "rec_b2c3d4e5f6071829",
  );
}

function v1Tuples(db: DatabaseSync): unknown[] {
  return db.prepare(V1_SELECT).all();
}

function sqliteMaster(db: DatabaseSync): unknown[] {
  return db
    .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name, tbl_name, sql")
    .all();
}

function columnsOf(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name);
}

function migrationVersions(db: DatabaseSync): number[] {
  return (
    db.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as Array<{ version: number }>
  ).map((row) => Number(row.version));
}

/** Ids a real FTS5 MATCH returns, so a re-index cannot hide behind a row count. */
function ftsMatchIds(db: DatabaseSync, query: string): string[] {
  return (
    db
      .prepare(
        `SELECT r.id AS id FROM records_fts JOIN records r ON r.rowid = records_fts.rowid
         WHERE records_fts MATCH ? ORDER BY r.id`,
      )
      .all(query) as Array<{ id: string }>
  ).map((row) => row.id);
}

function ftsCount(db: DatabaseSync): number {
  return Number((db.prepare("SELECT COUNT(*) AS c FROM records_fts").get() as { c: number }).c);
}

/* -------------------------------------------------------------------------- */
/* 1. the migration entry itself                                               */
/* -------------------------------------------------------------------------- */

test("MIGRATIONS is append-only: v1-v4 remain stable and current migrations are appended", () => {
  assert.equal(SCHEMA_VERSION, 23, "this build must know how to produce the CURRENT schema, v23");
  assert.deepEqual(
    MIGRATIONS.map((m) => [m.version, m.name]),
    [
      [1, "records_and_fts5"],
      [2, "v2_stability_candidates_telemetry"],
      [3, "v3_cluster_side_tables"],
      [4, "v4_eval_child_foreign_keys"],
      [5, "sync_state"],
      [6, "sqlite_remote_sync"],
      [7, "sync_peer_cursors"],
      [8, "sync_peer_cursor_state"],
      [9, "sync_event_metadata"],
      [10, "coordination_workspace_awareness"],
      [11, "unified_coordination_state"],
      [12, "experience_brain_policy_state"],
      [13, "experience_brain_decision_trace"],
      [14, "experience_brain_policy_versions"],
      [15, "experience_brain_collective_experience"],
      [16, "runtime_trace_events"],
      [17, "unified_experience_ai_panic_subsystems"],
      [18, "causal_investigation_primary_state"],
      [19, "bae_primary_state"],
      [20, "local_agent_runtime_registry"],
      [21, "agent_process_parent_identity"],
      [22, "memory_brain_acquisition_exchange"],
      [23, "revision_aware_context_dependencies_and_delivery"],
    ],
    "migrations remain in version order and sync migrations are appended",
  );
  // v1's DDL must still be the literal v1 DDL: a sample of its distinctive text.
  const v1 = MIGRATIONS[0]!.up.toString();
  assert.ok(v1.includes("CREATE TABLE records ("), "v1 still creates records");
  assert.ok(v1.includes("content='records'"), "v1 still declares records_fts as EXTERNAL content");
  assert.equal(v1.includes("stability"), false, "v1 must not know about v2 columns");
});

test("a v1 database migrates to v3 with every v1 column byte-identical", (t) => {
  const tmp = temp(t, "upgrade");
  const db = buildV1(tmp.path());
  tmp.track(db);
  seedV1Rows(db);

  const before = v1Tuples(db);
  const beforeJson = JSON.stringify(before);
  assert.equal(before.length, 4, "the fixture really holds four rows");
  const unicodeBody = String((before[1] as Record<string, unknown>)["body"]);
  assert.ok(Buffer.byteLength(unicodeBody, "utf8") > unicodeBody.length, "the fixture really holds multi-byte text");

  const result = migrate(db);

  assert.deepEqual(result.applied, expectedMigrationVersions(2), "all migrations after v1 were pending, and only those");
  assert.deepEqual(result.alreadyApplied, [1]);

  const after = v1Tuples(db);
  assert.deepEqual(after, before, "every v1 field of every row is unchanged");
  assert.equal(JSON.stringify(after), beforeJson, "the same, as one byte comparison of the tuple list");

  // The new columns take their honest defaults on a pre-2.0 row.
  const newCols = db.prepare("SELECT stability, source FROM records ORDER BY id").all() as Array<{
    stability: string;
    source: string | null;
  }>;
  assert.equal(newCols.length, 4);
  for (const row of newCols) {
    assert.equal(row.stability, "normal", "a pre-2.0 row is UNCLASSIFIED, not measured as normal");
    assert.equal(row.source, null, "NULL means not recorded; a default would be a lie about provenance");
  }

  assert.deepEqual(migrationVersions(db), expectedMigrationVersions(), "schema_migrations holds exactly one row per version");
  assert.deepEqual(
    columnsOf(db, "records"),
    [...V1_COLUMNS, "stability", "source"],
    "the v2 columns are appended, so the v1 column ORDER is untouched",
  );
});

test("migration is idempotent across three consecutive runs", (t) => {
  const tmp = temp(t, "idempotent");
  const db = buildV1(tmp.path());
  tmp.track(db);
  seedV1Rows(db);

  const run1 = migrate(db);
  const master1 = JSON.stringify(sqliteMaster(db));
  const rows1 = JSON.stringify(v1Tuples(db));
  const cols1 = JSON.stringify(columnsOf(db, "records"));

  const run2 = migrate(db);
  const master2 = JSON.stringify(sqliteMaster(db));
  const run3 = migrate(db);
  const master3 = JSON.stringify(sqliteMaster(db));

  assert.deepEqual(run1.applied, expectedMigrationVersions(2));
  assert.deepEqual(run2.applied, [], "run 2 applies nothing");
  assert.deepEqual(run2.alreadyApplied, expectedMigrationVersions());
  assert.deepEqual(run3.applied, [], "run 3 applies nothing");
  assert.deepEqual(run3.alreadyApplied, expectedMigrationVersions());

  assert.equal(master2, master1, "run 2 left sqlite_master byte-identical");
  assert.equal(master3, master2, "run 3 left sqlite_master byte-identical");
  assert.equal(JSON.stringify(columnsOf(db, "records")), cols1, "no duplicated column");
  assert.equal(JSON.stringify(v1Tuples(db)), rows1, "no duplicated or rewritten row");
  assert.deepEqual(migrationVersions(db), expectedMigrationVersions(), "exactly one bookkeeping row per version");

  // No duplicate schema objects: one row per (type, name).
  const objects = db
    .prepare("SELECT type, name, COUNT(*) AS c FROM sqlite_master GROUP BY type, name HAVING c > 1")
    .all();
  assert.deepEqual(objects, [], "no (type, name) appears twice in sqlite_master");
});

test("a v2 half-applied by hand (columns only, no bookkeeping row) completes", (t) => {
  const tmp = temp(t, "half-columns");
  const db = buildV1(tmp.path());
  tmp.track(db);
  seedV1Rows(db);

  // The half-applied state a crash outside this codebase's per-migration
  // transaction (or a restored file, or hand-run SQL) would leave behind.
  db.exec(`ALTER TABLE records ADD COLUMN stability TEXT NOT NULL DEFAULT 'normal'`);
  db.exec(`ALTER TABLE records ADD COLUMN source TEXT`);
  assert.deepEqual(migrationVersions(db), [1], "the bookkeeping row was never written");

  const result = migrate(db);
  assert.deepEqual(result.applied, expectedMigrationVersions(2), "the pending migrations still run");
  assert.deepEqual(columnsOf(db, "records"), [...V1_COLUMNS, "stability", "source"], "no duplicated column");
  assert.equal(
    columnsOf(db, "records").filter((name) => name === "stability").length,
    1,
    "the column is added exactly once",
  );
  assert.deepEqual(migrationVersions(db), expectedMigrationVersions());

  // The other half of the DDL is now present.
  assert.ok(columnsOf(db, "knowledge_candidates").length > 0, "the tables were created");
  assert.ok(columnsOf(db, "search_telemetry").length > 0);

  const again = migrate(db);
  assert.deepEqual(again.applied, [], "and the completed v2 is not re-run");
});

test("a v2 half-applied by hand (tables only, no columns) completes", (t) => {
  const tmp = temp(t, "half-tables");
  const db = buildV1(tmp.path());
  tmp.track(db);
  seedV1Rows(db);

  db.exec(`CREATE TABLE knowledge_candidates (
    id TEXT PRIMARY KEY, project TEXT NOT NULL, claim TEXT NOT NULL, reason TEXT NOT NULL,
    source_snapshot TEXT REFERENCES records(id), evidence_ref TEXT, status TEXT NOT NULL DEFAULT 'UNPROVEN',
    promoted_record_id TEXT REFERENCES records(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  assert.deepEqual(columnsOf(db, "records"), [...V1_COLUMNS], "the columns were never added");

  const result = migrate(db);
  assert.deepEqual(result.applied, expectedMigrationVersions(2));
  assert.deepEqual(columnsOf(db, "records"), [...V1_COLUMNS, "stability", "source"]);
  assert.deepEqual(migrationVersions(db), expectedMigrationVersions());
  assert.deepEqual(migrate(db).applied, [], "and it is not re-run");
});

test("records_fts is not disturbed by the migration", (t) => {
  const tmp = temp(t, "fts");
  const db = buildV1(tmp.path());
  tmp.track(db);
  seedV1Rows(db);

  const countBefore = ftsCount(db);
  const idsBefore = ftsMatchIds(db, '"invariant"');
  const ledgerBefore = ftsMatchIds(db, '"ledger"');
  const ftsSqlBefore = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'records_fts'").get();
  assert.equal(countBefore, 4, "the v1 triggers indexed every seeded row");
  assert.ok(idsBefore.length > 0, "a real MATCH returns something before the migration");

  migrate(db);

  assert.equal(ftsCount(db), countBefore, "the index row count is unchanged");
  assert.deepEqual(ftsMatchIds(db, '"invariant"'), idsBefore, "the same ids match the same query");
  assert.deepEqual(ftsMatchIds(db, '"ledger"'), ledgerBefore);
  assert.deepEqual(
    db.prepare("SELECT sql FROM sqlite_master WHERE name = 'records_fts'").get(),
    ftsSqlBefore,
    "records_fts is still fts5(body, title, content='records', content_rowid='rowid')",
  );
  assert.deepEqual(
    (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'records_fts_%' ORDER BY name").all() as Array<{
        name: string;
      }>
    ).map((row) => row.name),
    ["records_fts_ad", "records_fts_ai", "records_fts_au"],
    "all three v1 sync triggers survive",
  );
  // The triggers still WORK, not merely still exist: a post-migration write is
  // searchable and a post-migration update drops the old tokens.
  //
  // MEASURED CORRECTION (evidence R2-migration-v2/probe-fts-why.mjs). The first
  // draft of this block put "quokka" in the TITLE as well as the body, then
  // updated only the body and asserted the token stopped matching. That fails on
  // a perfectly correct index, because `records_fts` indexes (body, title): the
  // hit was legitimately the unchanged title. Before rewriting anything the index
  // was read back directly - `SELECT body, title FROM records_fts` returned
  // body="replaced body" - so the delete+re-insert HAD worked and the test was
  // measuring its own fixture.
  //
  // So the tokens are now separated by column, and the UPDATE touches both
  // columns: no assertion below can be satisfied by a term surviving in the other
  // indexed column, which is the defect class the original block could not see.
  db.prepare(V1_INSERT).run(
    "rec_e5f6071829304152",
    "fact",
    "BlackBirdDB",
    null,
    // The token is `quokka` SINGULAR and it is the only occurrence, in the body.
    // The previous revision said "about quokkas", and an FTS5 PHRASE query matches
    // whole tokens - so `"quokka"` never matched the body at all, and the only hit
    // it ever got was the title. That is the same mistake as before, one level
    // down: the fixture has to contain the exact token the assertion searches for,
    // in the exact column the assertion is about.
    "wombat summary",
    "a freshly written body about a quokka",
    "{}",
    "UNPROVEN",
    null,
    null,
    "hash_e",
    "2026-02-01T00:00:00.000Z",
    "2026-02-01T00:00:00.000Z",
  );
  assert.deepEqual(ftsMatchIds(db, '"quokka"'), ["rec_e5f6071829304152"], "INSERT still indexes the body");
  assert.deepEqual(ftsMatchIds(db, '"wombat"'), ["rec_e5f6071829304152"], "INSERT still indexes the title");
  db.prepare("UPDATE records SET body = ?, title = ? WHERE id = ?").run(
    "replaced body",
    "a replaced heading",
    "rec_e5f6071829304152",
  );
  assert.deepEqual(ftsMatchIds(db, '"quokka"'), [], "UPDATE still re-indexes (old BODY token dropped)");
  assert.deepEqual(ftsMatchIds(db, '"wombat"'), [], "UPDATE still re-indexes (old TITLE token dropped)");
  assert.deepEqual(
    ftsMatchIds(db, '"replaced"'),
    ["rec_e5f6071829304152"],
    "UPDATE still re-indexes (new BODY token added)",
  );
  // The new TITLE token is matched too, so "the old title token stopped matching"
  // above cannot be satisfied by the index being emptied: `heading` did not exist
  // in the old title ("wombat summary"), so a hit here proves the re-insert wrote
  // the new content rather than simply deleting.
  assert.deepEqual(
    ftsMatchIds(db, '"heading"'),
    ["rec_e5f6071829304152"],
    "UPDATE still re-indexes (new TITLE token added)",
  );
  // Was `assert.equal(ftsCount(db), 1, ...)` - which is simply wrong: the fixture
  // seeded four rows before this one, so the index holds five. The claim worth
  // making is that the UPDATE CHANGED NOTHING in the index's size, and that is
  // expressed against the count captured at the top of this test plus the one row
  // added here. An assertion that says "1" would have been satisfied by an index
  // that had quietly dropped the four seeded rows.
  assert.equal(
    ftsCount(db),
    countBefore + 1,
    "the index still holds exactly the four seeded rows plus the one written here: a trigger that deleted too much would pass every MATCH assertion above",
  );
});

test("supersede chains, statuses and content hashes survive the migration untouched", (t) => {
  const tmp = temp(t, "chains");
  const db = buildV1(tmp.path());
  tmp.track(db);
  seedV1Rows(db);
  // This is the line the botched patch above deleted: the pre-migration snapshot
  // of every v1 tuple. Without it the "nothing was rewritten" assertion at the end
  // of this test had nothing to compare against and would have passed vacuously.
  const before = JSON.stringify(v1Tuples(db));
  migrate(db);

  const chain = db
    .prepare("SELECT id, supersedes, superseded_by, status, content_hash, project FROM records ORDER BY id")
    .all() as Array<Record<string, unknown>>;
  const byId = new Map(chain.map((row) => [String(row["id"]), row]));
  assert.equal(byId.get("rec_b2c3d4e5f6071829")!["superseded_by"], "rec_c3d4e5f607182930");
  assert.equal(byId.get("rec_b2c3d4e5f6071829")!["status"], "SUPERSEDED");
  assert.equal(byId.get("rec_c3d4e5f607182930")!["supersedes"], "rec_b2c3d4e5f6071829");
  assert.equal(byId.get("rec_a1b2c3d4e5f60718")!["content_hash"], "hash_a");
  assert.equal(byId.get("rec_a1b2c3d4e5f60718")!["status"], "UNPROVEN");
  assert.equal(byId.get("rec_d4e5f60718293041")!["project"], "OpenCode-Global", "scope is unchanged");

  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), [], "no dangling reference was introduced");
  assert.equal(JSON.stringify(v1Tuples(db)), before, "nothing was rewritten");
});

/* -------------------------------------------------------------------------- */
/* 2. records.ts plumbing                                                      */
/* -------------------------------------------------------------------------- */

function v2Store(t: { after: (fn: () => void) => void }, label: string): DatabaseSync {
  const tmp = temp(t, label);
  const store = openMigratedStoreAtVersion(4, { path: tmp.path() });
  tmp.track(store);
  return store.db;
}

test("records round-trip the v2 fields through save and read", (t) => {
  const db = v2Store(t, "roundtrip");

  const saved = saveRecord(db, {
    title: "invariant of the ledger",
    body: "the ledger never rewrites a row in place",
    kind: "decision",
    project: "BlackBirdDB",
    status: "UNPROVEN",
    stability: "durable",
    source: "agent",
  });
  assert.equal(saved.record.stability, "durable");
  assert.equal(saved.record.source, "agent");

  const read = getRecord(db, saved.record.id);
  assert.equal(read!.stability, "durable");
  assert.equal(read!.source, "agent");

  const latest = saveRecord(db, {
    title: "another note",
    body: "plain prose",
    kind: "fact",
    project: "BlackBirdDB",
    stability: "volatile",
  });
  assert.equal(latest.record.stability, "volatile");
  assert.equal(latest.record.source, null, "an undeclared source is recorded as not-recorded, not guessed");

  // searchRecords reads the same rows through a different code path.
  const hits = searchRecords(db, { query: "ledger", project: "BlackBirdDB" });
  assert.equal(hits.hits.length > 0, true);
});

test("an unknown stability is refused with STABILITY_INVALID and nothing is written", (t) => {
  const db = v2Store(t, "bad-stability");
  const before = Number((db.prepare("SELECT COUNT(*) AS c FROM records").get() as { c: number }).c);

  const error = assertBlackBirdError(
    () =>
      saveRecord(db, {
        title: "a title",
        body: "a body",
        kind: "fact",
        project: "BlackBirdDB",
        stability: "extremely-durable",
      }),
    "STABILITY_INVALID",
  );
  assert.match(error.message, /durable, normal, volatile/);
  assert.deepEqual(error.details["allowed"], [...STABILITY_VALUES]);
  assert.equal(
    Number((db.prepare("SELECT COUNT(*) AS c FROM records").get() as { c: number }).c),
    before,
    "the refusal wrote nothing",
  );
});

test("a source outside the closed set is refused with SOURCE_INVALID", (t) => {
  const db = v2Store(t, "bad-source");
  const error = assertBlackBirdError(
    () =>
      saveRecord(db, {
        title: "a title",
        body: "a body",
        kind: "fact",
        project: "BlackBirdDB",
        source: "telepathy",
      }),
    "SOURCE_INVALID",
  );
  assert.match(error.message, /agent, snapshot, migration/);
  assert.deepEqual(error.details["allowed"], [...RECORD_SOURCES]);

  for (const source of RECORD_SOURCES) {
    const saved = saveRecord(db, {
      title: `title for ${source}`,
      body: `body for ${source}`,
      kind: "fact",
      project: "BlackBirdDB",
      source,
    });
    assert.equal(saved.record.source, source, `${source} is accepted`);
  }
});

test("an undeclared stability is classified, not hardcoded to 'normal'", (t) => {
  const db = v2Store(t, "classifier");

  // durable vocabulary in the label
  const durable = saveRecord(db, {
    title: "invariant of the ledger",
    body: "rows are kept",
    kind: "fact",
    project: "BlackBirdDB",
  });
  assert.equal(durable.record.stability, "durable");
  assert.equal(
    durable.record.stability,
    classifyStability({ kind: "fact", title: "invariant of the ledger", body: "rows are kept" }),
    "the stored value is exactly what the deterministic classifier returns",
  );

  // structural prior from the kind
  const volatile = saveRecord(db, {
    title: "the pump stalled",
    body: "a failure body",
    kind: "failure",
    project: "BlackBirdDB",
  });
  assert.equal(volatile.record.stability, "volatile");

  // nothing to say -> the classifier's own default
  const normal = saveRecord(db, {
    title: "Ledger field semantics",
    body: "rows are kept as written",
    kind: "fact",
    project: "BlackBirdDB",
  });
  assert.equal(normal.record.stability, "normal");

  // An explicit value always wins over the classifier.
  const explicit = saveRecord(db, {
    title: "invariant of the ledger",
    body: "rows are kept",
    kind: "fact",
    project: "BlackBirdDB",
    stability: "volatile",
  });
  assert.equal(explicit.record.stability, "volatile");
});

test("stability participates in the content hash, and v1 dedup still holds", (t) => {
  const db = v2Store(t, "hash");
  const base = {
    title: "Ledger field semantics",
    body: "rows are kept as written",
    kind: "fact" as const,
    project: "BlackBirdDB",
  };

  const first = saveRecord(db, { ...base, stability: "durable" });
  const other = saveRecord(db, { ...base, stability: "volatile" });
  assert.notEqual(
    first.record.content_hash,
    other.record.content_hash,
    "two records differing only in stability must not share a content hash",
  );
  assert.equal(other.deduplicated, false, "and must not dedup into one row");
  assert.notEqual(first.record.id, other.record.id);
  assert.equal(Number((db.prepare("SELECT COUNT(*) AS c FROM records").get() as { c: number }).c), 2);

  // The v1 economy: an identical re-save with NO stability supplied still
  // deduplicates, because both saves classify to the same value.
  const a = saveRecord(db, base);
  const b = saveRecord(db, base);
  assert.equal(b.deduplicated, true, "an identical re-save must deduplicate exactly as v1 did");
  assert.equal(b.record.id, a.record.id);
  assert.equal(Number((db.prepare("SELECT COUNT(*) AS c FROM records").get() as { c: number }).c), 3);

  // An update keeps the record's own stability, and the supersede economy still
  // retires the target instead of deduping away from it.
  const hashBefore = getRecord(db, a.record.id)!.content_hash;
  saveRecord(db, { ...base, supersedes: a.record.id, stability: a.record.stability });
  assert.equal(Number((db.prepare("SELECT COUNT(*) AS c FROM records").get() as { c: number }).c), 4);
  assert.equal(getRecord(db, a.record.id)!.status, "SUPERSEDED", "the supersede chain still works");
  assert.equal(getRecord(db, a.record.id)!.content_hash, hashBefore, "the retired row's hash is not rewritten");
});

test("deleting a record keeps working, so the FTS delete trigger survives v2", (t) => {
  const db = v2Store(t, "delete");
  const saved = saveRecord(db, {
    title: "aardvark marker",
    body: "a body about aardvarks",
    kind: "fact",
    project: "BlackBirdDB",
  });
  assert.equal(ftsCount(db), 1, "the new row is indexed");
  assert.deepEqual(ftsMatchIds(db, '"aardvark"'), [saved.record.id]);
  deleteRecord(db, saved.record.id);
  assert.equal(ftsCount(db), 0, "the row is gone from the index too");
});

/* -------------------------------------------------------------------------- */
/* 3. the migration tool                                                       */
/* -------------------------------------------------------------------------- */

test("planMigration reports the current version and what is pending", (t) => {
  const tmp = temp(t, "plan");
  const db = buildV1(tmp.path());
  tmp.track(db);
  seedV1Rows(db);

  const before = planMigration(db);
  assert.equal(before.currentVersion, 1);
  assert.equal(before.targetVersion, SCHEMA_VERSION);
  assert.deepEqual(
    before.pending.map((m) => m.version),
    expectedMigrationVersions(2),
  );
  assert.equal(before.upToDate, false);
  assert.deepEqual(
    before.applied.map((m) => m.version),
    [1],
  );

  migrate(db);
  const after = planMigration(db);
  assert.equal(after.currentVersion, SCHEMA_VERSION);
  assert.deepEqual(after.pending, []);
  assert.equal(after.upToDate, true);
  assert.equal(after.applied.length, SCHEMA_VERSION);
});

test("backupDatabase writes a VACUUM INTO snapshot, records its size and refuses an existing target", (t) => {
  const tmp = temp(t, "backup");
  const db = buildV1(tmp.path());
  tmp.track(db);
  seedV1Rows(db);

  const target = tmp.path("backup.db");
  const info = backupDatabase(db, target);
  assert.equal(info.path, target);
  assert.equal(info.bytes, statSync(target).size, "the recorded size is the size on disk");
  assert.ok(info.bytes > 0);
  assert.equal(existsSync(target + "-wal"), false, "a VACUUM INTO target has no sidecars");
  assert.equal(existsSync(target + "-shm"), false);

  // The refusal is loud and the previous backup survives untouched.
  const sizeBefore = statSync(target).size;
  const error = assertBlackBirdError(() => backupDatabase(db, target), "BACKUP_TARGET_EXISTS");
  assert.equal(error.details["path"], target);
  assert.equal(statSync(target).size, sizeBefore, "the refused call changed nothing");
});

test("verifyBackup proves a good backup semantically and REJECTS a truncated one", (t) => {
  const tmp = temp(t, "verify");
  const db = buildV1(tmp.path());
  tmp.track(db);
  seedV1Rows(db);

  const good = tmp.path("good.db");
  backupDatabase(db, good);
  const okDb = new DatabaseSync(good, { readOnly: true });
  tmp.track(okDb);
  const ok = verifyBackup(db, okDb);
  assert.equal(ok.ok, true, `a good backup must verify: ${JSON.stringify(ok.mismatches)}`);
  assert.deepEqual(ok.mismatches, []);
  assert.ok(ok.checks.length >= 4, "counts, row identity, aggregate and sqlite_master are all checked");
  assert.equal(ok.recordsIdentity.rows, 4);
  assert.equal(
    ok.tableCounts.find((row) => row.table === "records")!.backup,
    4,
    "per-table COUNT(*) is part of the proof",
  );

  // NEGATIVE CONTROL. A verifier that has only ever passed proves nothing, so
  // the same verifier must reject a backup that lost a row.
  const truncated = tmp.path("truncated.db");
  backupDatabase(db, truncated);
  const cut = new DatabaseSync(truncated);
  cut.exec("DELETE FROM records WHERE id = 'rec_a1b2c3d4e5f60718'");
  cut.close();

  const cutDb = new DatabaseSync(truncated, { readOnly: true });
  tmp.track(cutDb);
  const bad = verifyBackup(db, cutDb);
  assert.equal(bad.ok, false, "a backup missing a row must not verify");
  assert.ok(bad.mismatches.length > 0, "and it must say so");
  assert.ok(
    bad.recordsIdentity.ok === false || bad.tableCounts.some((row) => row.equal === false),
    "the failure is located in the row-identity or the per-table count check, not merely asserted",
  );
  assert.match(bad.mismatches.join(" | "), /records/);

  // A second negative control: same row count, different CONTENT. This is the
  // case a COUNT(*)-only verifier would pass.
  const tampered = tmp.path("tampered.db");
  backupDatabase(db, tampered);
  const edit = new DatabaseSync(tampered);
  edit.exec("UPDATE records SET body = 'tampered body' WHERE id = 'rec_a1b2c3d4e5f60718'");
  edit.close();

  const tamperedDb = new DatabaseSync(tampered, { readOnly: true });
  tmp.track(tamperedDb);
  const tamperedResult = verifyBackup(db, tamperedDb);
  assert.equal(tamperedResult.ok, false, "an edited body at an unchanged row count must not verify");
  assert.equal(
    tamperedResult.tableCounts.find((row) => row.table === "records")!.equal,
    true,
    "the count alone would have passed",
  );
  assert.equal(tamperedResult.recordsIdentity.ok, false, "the row-for-row identity check is what caught it");
});

test("applyMigration reports before/after counts for every table and leaves records alone", (t) => {
  const tmp = temp(t, "apply");
  const db = buildV1(tmp.path());
  tmp.track(db);
  seedV1Rows(db);
  const rowsBefore = JSON.stringify(v1Tuples(db));
  db.close();

  const backup = tmp.path("before.db");
  const report = applyMigration(tmp.path(), { backupPath: backup });

  assert.equal(report.ok, true);
  assert.deepEqual(report.migrations!.applied, expectedMigrationVersions(2));
  assert.deepEqual(report.migrations!.alreadyApplied, [1]);
  assert.equal(report.schemaVersionBefore, 1);
  assert.equal(report.schemaVersionAfter, SCHEMA_VERSION);
  assert.ok(report.backup!.bytes > 0);
  assert.equal(
    report.verification!.ok,
    true,
    `the backup must verify: ${JSON.stringify(report.verification!.mismatches)}`,
  );

  const records = report.counts.find((row) => row.table === "records")!;
  assert.equal(records.before, 4);
  assert.equal(records.after, 4, "the records row count is UNCHANGED by the migration");

  for (const name of ["knowledge_candidates", "search_telemetry"]) {
    const row = report.counts.find((entry) => entry.table === name);
    assert.ok(row !== undefined, `${name} must appear in the count table`);
    assert.equal(row!.before, 0, `${name} did not exist before, so it held no rows`);
    assert.equal(row!.after, 0, `${name} exists and is empty after the migration`);
  }
  // `createdObjects` entries are `type:name` (schemaObjectNames), NOT bare
  // names: without the type an index and a table of the same name collide, and
  // "what did this migration create" is a claim about schema OBJECTS. The prefix
  // is asserted rather than stripped, so the report's shape is pinned too.
  assert.ok(
    report.createdObjects.includes("table:knowledge_candidates"),
    "the report names the objects the migration created",
  );
  // (The lone `);` on the next line of the previous revision was the tail of the
  // ORIGINAL assert.ok(...), orphaned because the patch needle covered only three
  // of the block's four lines. It is removed here rather than left to fail the
  // whole file's parse, which is what a syntax error in one test does: node
  // reports "test failed" for the entire file and names no line.)

  // The rows themselves are unchanged on disk, read back through a fresh handle.
  const after = new DatabaseSync(tmp.path(), { readOnly: true });
  tmp.track(after);
  assert.equal(JSON.stringify(v1Tuples(after)), rowsBefore, "every v1 field survived applyMigration");
});

test("applyMigration on a brand new path creates the database and reports the same schema", (t) => {
  const tmp = temp(t, "fresh");
  const target = tmp.path("fresh.db");
  assert.equal(existsSync(target), false, "fresh install: the file does not exist yet");

  const report = applyMigration(target, { backupPath: tmp.path("fresh-backup.db") });
  assert.equal(report.ok, true);
  assert.deepEqual(report.migrations!.applied, expectedMigrationVersions(), "a fresh install applies every migration");
  assert.deepEqual(report.migrations!.alreadyApplied, []);
  assert.equal(report.schemaVersionBefore, 0, "there was no schema version before a fresh install");
  assert.equal(report.schemaVersionAfter, SCHEMA_VERSION);
  assert.equal(report.counts.find((row) => row.table === "records")!.after, 0);
  assert.ok(existsSync(tmp.path("fresh-backup.db")), "the backup stage still ran");
});

test("applyMigration dry-run writes nothing at all", (t) => {
  const tmp = temp(t, "dryrun");
  const db = buildV1(tmp.path());
  tmp.track(db);
  seedV1Rows(db);
  const before = JSON.stringify(sqliteMaster(db));
  db.close();

  const backup = tmp.path("dry.db");
  const report = applyMigration(tmp.path(), { backupPath: backup, dryRun: true });

  assert.equal(report.ok, true);
  assert.deepEqual(report.migrations!.applied, [], "dry-run applies nothing");
  assert.deepEqual(
    report.pending.map((m) => m.version),
    expectedMigrationVersions(2),
    "but it still reports what WOULD be applied",
  );
  assert.equal(existsSync(backup), false, "dry-run does not even create the backup file");
  assert.equal(report.backup, null);

  const after = new DatabaseSync(tmp.path(), { readOnly: true });
  tmp.track(after);
  assert.equal(JSON.stringify(sqliteMaster(after)), before, "the database schema is untouched");
  assert.deepEqual(migrationVersions(after), [1], "no bookkeeping row was written");
});

test("isSqliteDatabaseFile / assertSqliteDatabaseFile accept SQLite and refuse the rest", (t) => {
  const tmp = temp(t, "magic");
  const db = buildV1(tmp.path());
  tmp.track(db);
  db.close();

  assert.equal(isSqliteDatabaseFile(tmp.path()), true, "a real database is recognised");
  assert.doesNotThrow(() => assertSqliteDatabaseFile(tmp.path()));

  // node:sqlite is LAZY: DatabaseSync opens a non-SQLite file without throwing
  // (measured, evidence R2 probe #2 / Q2), so the magic bytes are the only
  // check that can be trusted here.
  const junk = tmp.path("junk.bin");
  writeFileSync(junk, "SQLite format 3 is the claim; this text is not the file");
  assert.equal(isSqliteDatabaseFile(junk), false, "text that merely NAMES the magic is refused");
  assertBlackBirdError(() => assertSqliteDatabaseFile(junk), "NOT_SQLITE");

  const empty = tmp.path("empty.db");
  writeFileSync(empty, "");
  assert.equal(isSqliteDatabaseFile(empty), true, "a zero-byte file is a fresh database, not junk");
});

test("trimTelemetry keeps the newest rows and reports how many it removed", (t) => {
  const db = v2Store(t, "trim");
  db.exec(`INSERT INTO search_telemetry(at, project, scope, query_hash, query_preview, candidate_count, returned_count, pool_size, latency_ms)
    SELECT '2026-01-01T00:00:0' || (i % 10) || '.000Z', 'p', 'project', 'h', 'q', 1, 1, 40, 1.0
    FROM (WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 50) SELECT i FROM n)`);

  const total = Number((db.prepare("SELECT COUNT(*) AS c FROM search_telemetry").get() as { c: number }).c);
  assert.equal(total, 50);

  assert.equal(trimTelemetry(db, 10), 40, "40 rows are removed");
  const left = db.prepare("SELECT id FROM search_telemetry ORDER BY id").all() as Array<{ id: number }>;
  assert.equal(left.length, 10);
  const newest = Number((db.prepare("SELECT MAX(id) AS m FROM search_telemetry").get() as { m: number }).m);
  assert.equal(Number(left[0]!.id), newest - 9, "the rows kept are the NEWEST ones");

  assert.equal(trimTelemetry(db, 10), 0, "a second trim is a no-op");
  assert.equal(trimTelemetry(db, 0), 10, "keep=0 removes everything");
  assert.equal(trimTelemetry(db, -1), 0, "a negative keep is clamped to 0, never read as a subtraction");
});

test("trimTelemetry refuses to invent a table it was not given", (t) => {
  const tmp = temp(t, "trim-v1");
  const db = buildV1(tmp.path());
  tmp.track(db);
  assertBlackBirdError(() => trimTelemetry(db, 10), "TELEMETRY_TABLE_MISSING");
});

test("countRowsOf counts what it can and reports null for what it cannot", (t) => {
  const db = v2Store(t, "counts");
  db.exec(`CREATE TABLE odd_one_out (x TEXT REFERENCES no_such_table(y))`);

  const counts = countTableRows(db);
  const names = counts.map((row) => row.table);
  for (const expected of ["records", "records_fts", "knowledge_candidates", "search_telemetry", "sqlite_sequence"]) {
    assert.ok(names.includes(expected), `${expected} is counted`);
  }
  assert.equal(counts.find((row) => row.table === "records")!.count, 0);

  // The uncountable path returns null instead of throwing: an object SQLite
  // lists but refuses to COUNT must not take the whole report down.
  assert.equal(countRowsOf(db, "no_such_table"), null);
  assert.equal(countRowsOf(db, "records"), 0);
});

test("formatCountTable renders TABLE | BEFORE | AFTER with the new tables at 0", () => {
  const text = formatCountTable([
    { table: "records", before: 73, after: 73 },
    { table: "knowledge_candidates", before: 0, after: 0 },
    { table: "search_telemetry", before: 0, after: 0 },
  ]);
  const lines = text.split("\n");
  assert.match(lines[0]!, /^TABLE\s+BEFORE\s+AFTER$/, `header line was: ${lines[0]}`);
  assert.match(lines[1]!, /^records\s+73\s+73$/, `row line was: ${lines[1]}`);
  assert.match(lines[2]!, /^knowledge_candidates\s+0\s+0$/, `row line was: ${lines[2]}`);
  assert.match(lines[3]!, /^search_telemetry\s+0\s+0$/, `row line was: ${lines[3]}`);
});

/* -------------------------------------------------------------------------- */
/* 4. the CLI                                                                  */
/* -------------------------------------------------------------------------- */

interface CliRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: string[]): CliRun {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: PROJECT_ROOT,
    encoding: "utf8",
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

test("CLI dry-run prints the plan and writes nothing", (t) => {
  const tmp = temp(t, "cli-dry");
  const db = buildV1(tmp.path());
  tmp.track(db);
  seedV1Rows(db);
  const before = JSON.stringify(sqliteMaster(db));
  db.close();

  const backup = tmp.path("cli-dry-backup.db");
  const run = runCli(["--db", tmp.path(), "--backup", backup, "--dry-run"]);
  assert.equal(run.status, 0, `stdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
  assert.match(run.stdout, new RegExp(`schema version: 1 -> ${SCHEMA_VERSION}`));
  assert.match(run.stdout, /v2_stability_candidates_telemetry/);
  assert.match(run.stdout, /v3_cluster_side_tables/);
  assert.equal(existsSync(backup), false, "no backup file was created");

  const after = new DatabaseSync(tmp.path(), { readOnly: true });
  tmp.track(after);
  assert.equal(JSON.stringify(sqliteMaster(after)), before);
});

test("CLI --json emits a machine-readable report with the before/after table", (t) => {
  const tmp = temp(t, "cli-json");
  const db = buildV1(tmp.path());
  tmp.track(db);
  seedV1Rows(db);
  db.close();

  const run = runCli(["--db", tmp.path(), "--backup", tmp.path("b.db"), "--json"]);
  assert.equal(run.status, 0, `stdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
  const payload = JSON.parse(run.stdout) as {
    // R2: the JSON envelope is FLAT. `applied` and `alreadyApplied` sit at the top
    // level; there is no nested `migrations` object. Asserting the flat shape is
    // the point of `--json` - a stable contract a machine can read without knowing
    // the in-process report's layout.
    ok: boolean;
    db: string;
    counts: Array<{ table: string; before: number | null; after: number | null }>;
    // The JSON envelope flattens the migration result to `applied` /
    // `alreadyApplied`; there is no nested `migrations` object. Asserting the
    // flattened shape is the point of `--json`: a stable, flat contract a machine
    // can read without knowing the in-process report's layout.
    applied: number[];
    alreadyApplied: number[];
  };
  assert.equal(payload.ok, true);
  assert.equal(payload.db, tmp.path());
  assert.deepEqual(payload.applied, expectedMigrationVersions(2));
  assert.equal(payload.counts.find((row) => row.table === "records")!.after, 4);
  assert.equal(payload.counts.find((row) => row.table === "knowledge_candidates")!.after, 0);
});

test("CLI names the stage that failed and exits non-zero", (t) => {
  const tmp = temp(t, "cli-stage");
  const db = buildV1(tmp.path());
  tmp.track(db);
  seedV1Rows(db);
  db.close();

  // The backup target already exists, so the backup stage must refuse it.
  const occupied = tmp.path("occupied.db");
  writeFileSync(occupied, "an existing file that is NOT a database");
  const run = runCli(["--db", tmp.path(), "--backup", occupied, "--json"]);
  assert.notEqual(run.status, 0, `the CLI must not exit 0: stdout:\n${run.stdout}`);
  const payload = JSON.parse(run.stdout) as { ok: boolean; error: { code: string; stage: string }; diagnosticPath: string | null };
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, "MIGRATION_FAILED_RECOVERY_REQUIRED");
  assert.equal(payload.error.stage, "backup", "the STAGE is named, not just 'an error happened'");
  assert.ok(payload.diagnosticPath !== null && existsSync(payload.diagnosticPath));
});

test("CLI wraps malformed targets in an attempt diagnostic and keeps dry-run failures write-free", (t) => {
  const tmp = temp(t, "cli-notsqlite");
  const junk = tmp.path("junk.db");
  writeFileSync(junk, "PREPARE THIS DATABASE AND WATCH IT FAIL");

  const run = runCli(["--db", junk, "--backup", tmp.path("b.db"), "--json"]);
  assert.notEqual(run.status, 0);
  const payload = JSON.parse(run.stdout) as {
    ok: boolean;
    error: { code: string; stage: string; message: string };
    diagnosticPath: string | null;
  };
  assert.equal(payload.error.code, "MIGRATION_FAILED_RECOVERY_REQUIRED");
  assert.equal(payload.error.stage, "validate");
  assert.match(payload.error.message, /MIGRATION_FAILED_RECOVERY_REQUIRED/u);
  assert.ok(payload.diagnosticPath !== null && existsSync(payload.diagnosticPath));
  const diagnostic = JSON.parse(readFileSync(payload.diagnosticPath, "utf8")) as {
    status: string;
    attemptId: string;
    stage: string;
    originalError: { code: string | null };
  };
  assert.equal(diagnostic.status, "MIGRATION_FAILED_RECOVERY_REQUIRED");
  assert.ok(diagnostic.attemptId.length > 0);
  assert.equal(diagnostic.stage, "validate");
  assert.equal(diagnostic.originalError.code, "NOT_SQLITE");

  const dryJunk = tmp.path("dry-junk.db");
  writeFileSync(dryJunk, "not sqlite");
  const filesBeforeDryRun = readdirSync(tmp.dir).sort();
  const dryRun = runCli(["--db", dryJunk, "--backup", tmp.path("unused-backup.db"), "--dry-run", "--json"]);
  assert.notEqual(dryRun.status, 0);
  const dryPayload = JSON.parse(dryRun.stdout) as {
    error: { code: string; stage: string };
    diagnosticPath: string | null;
  };
  assert.equal(dryPayload.error.code, "MIGRATION_FAILED_RECOVERY_REQUIRED");
  assert.equal(dryPayload.error.stage, "validate");
  assert.equal(dryPayload.diagnosticPath, null);
  assert.deepEqual(readdirSync(tmp.dir).sort(), filesBeforeDryRun, "dry-run failure created no diagnostic, backup, or other file");
});

test("CLI rejects a malformed invocation with a usage message and exit code 2", (t) => {
  const tmp = temp(t, "cli-usage");
  const noDb = runCli(["--backup", tmp.path("b.db")]);
  assert.equal(noDb.status, 2);
  assert.match(noDb.stderr + noDb.stdout, /--db/);

  const noBackup = runCli(["--db", tmp.path()]);
  assert.equal(noBackup.status, 2);
  assert.match(noBackup.stderr + noBackup.stdout, /--backup/);
});

test("CLI refuses the removed implicit rollback option without changing either file", (t) => {
  const tmp = temp(t, "cli-rollback");
  const db = buildV1(tmp.path());
  tmp.track(db);
  seedV1Rows(db);
  const backup = tmp.path("pre.db");
  backupDatabase(db, backup);
  migrate(db);
  assert.deepEqual(migrationVersions(db), expectedMigrationVersions());
  db.close();
  const before = readFileSync(tmp.path());
  const backupBefore = readFileSync(backup);

  const run = runCli(["--db", tmp.path(), "--rollback-from", backup, "--json"]);
  assert.equal(run.status, 2);
  assert.match(run.stdout, /unrecognised argument.*--rollback-from/u);
  assert.deepEqual(readFileSync(tmp.path()), before);
  assert.deepEqual(readFileSync(backup), backupBefore);
});

/* -------------------------------------------------------------------------- */

function assertBlackBirdError(fn: () => unknown, code: string): BlackBirdError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof BlackBirdError, `expected a BlackBirdError, got ${String(error)}`);
    assert.equal(error.code, code, `expected code ${code}, got ${error.code}: ${error.message}`);
    return error;
  }
  throw new assert.AssertionError({ message: `expected the call to fail with ${code}, but it returned` });
}
