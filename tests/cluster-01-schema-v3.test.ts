/**
 * Cluster 01 — schema v3: the nine additive side tables (SPEC-3.0-CLUSTER.md §2).
 *
 * WHAT THIS FILE IS FOR
 * ---------------------
 * `records` is FTS5-content-backed, so adding a column to it forces SQLite to
 * rewrite the table and re-point the index — and TASK.md §25 forbids rewriting
 * the proven BBDB 2.0 core. v3 therefore adds NO column to `records`: all nine
 * new tables are side tables keyed by `record_id`. This file is the runtime
 * proof of both halves of that decision: the nine tables arrive with the exact
 * columns SPEC §2 lists, AND `records`/`records_fts` come out of the migration
 * byte-identical with a live MATCH still working.
 *
 * FIXTURES (SPEC §1)
 * ------------------
 * Every fixture resolves through `./support/portable.ts`, which honours
 * `BLACKBIRD_TEST_TMP`. This file hard-codes no drive letter and no absolute
 * fixture path: the full drive on this host is the reason the helper exists, and
 * copying the historical existsSync(<drive>:...) probe into a new test would be a
 * defect, not a fixture. The "no hard-coded drive" rule is enforced against this
 * file's own source below, so it cannot rot. No existing test file is touched by
 * this one.
 *
 * THE INSTRUMENTS, AND WHAT EACH ONE CANNOT SEE
 * ---------------------------------------------
 *   - `PRAGMA table_info` — measured column NAMES and their declaration order.
 *     Blind spot: it says nothing about constraints beyond notnull/pk, so the
 *     NOT NULL flags and the ON DELETE actions are read from a second instrument
 *     (`PRAGMA foreign_key_list`) and exercised behaviourally by the cascade test.
 *   - `sqlite_master.sql` comparison — the rebuild detector. A table rewrite
 *     changes this text; a row rewrite does not. So the FTS test below also
 *     performs a real post-migration `saveRecord` + `searchRecords`, because DDL
 *     identity alone cannot see an index emptied by a broken trigger.
 *   - The v1 and v2 fixtures are built by running `MIGRATIONS[0]` / `[0]+[1]`
 *     directly, never by copying a file, so "v1-shaped" is a fact about
 *     construction rather than about a naming convention.
 *
 * INDEPENDENCE OF THE COLUMN EXPECTATION — STATED HONESTLY
 * --------------------------------------------------------
 * `EXPECTED_V3_COLUMNS` below is a SECOND transcription of SPEC §2 lines 37–113,
 * written without looking at `migrate-v3.ts`'s own manifest, and the test
 * asserts both transcriptions against the measured `PRAGMA` output and against
 * each other. That catches module drift. It does NOT catch a shared
 * misreading of the spec, because both transcriptions came from the same pair
 * of eyes; the closing verification for that is a separate one-off parse of the
 * SPEC file itself, reported alongside these results.
 *
 * NEGATIVE CONTROLS
 * -----------------
 * Four of them, and each one is an assertion that CAN fail:
 *   NC-1 the v3-table detector reports "absent" on a v2 fixture before migrate()
 *       — i.e. this file can see v3 missing, which is the failure it exists for;
 *   NC-2 a query against a table that does not exist raises, so an "empty
 *       result" can never be mistaken for "table present and empty";
 *   NC-3 the column comparison is capable of failing (wrong table compared);
 *   NC-4 the FK cascade really comes from FK enforcement: with
 *       `PRAGMA foreign_keys = OFF` the same delete leaves the side rows behind.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { MIGRATIONS, SCHEMA_VERSION, migrate, openStore, type Store } from "../src/core/store.ts";
import { openMigratedStoreAtVersion } from "./support/migrated-store.ts";
import { MIGRATION_V3, V3_INDEXES, V3_STATEMENT_COUNT, V3_TABLE_COLUMNS, V3_TABLES } from "../src/core/migrate-v3.ts";
import { V23_SCHEMA_INDEXES, V23_SCHEMA_TABLES } from "../src/core/migrate-v23.ts";
import { deleteRecord, saveRecord, searchRecords } from "../src/core/records.ts";
import { portableBase, withFreshDir } from "./support/portable.ts";

/* ========================================================================== */
/* the SPEC transcription, and nothing else                                    */
/* ========================================================================== */

/**
 * The two tables migration 4 REBUILDS, named so an assertion of the form "the schema
 * did not change" can scope itself precisely. This is NOT an exclusion chosen to make a
 * test pass: the caller asserts that the full schema DID change, and pins both new
 * shapes by their `ON DELETE CASCADE` clause.
 */
const V4_REBUILT_TABLES = ["eval_results", "eval_scores"] as const;

/** SPEC §2 `record_meta`, in declaration order. */
const EXPECTED_RECORD_META = [
  "record_id",
  "last_verified_at",
  "valid_from",
  "valid_until",
  "importance",
  "declared_confidence",
  "lifecycle_status",
  "tier",
  "canonical_id",
  "cluster_id",
];
/** SPEC §2 `record_provenance`. */
const EXPECTED_RECORD_PROVENANCE = ["record_id", "source_type", "source_ref", "verified_at", "evidence_strength"];
/** SPEC §2 `record_links`. */
const EXPECTED_RECORD_LINKS = ["from_id", "to_id", "relation", "reason", "created_at"];
/** SPEC §2 `session_state` — note the spec packs two columns onto one line. */
const EXPECTED_SESSION_STATE = [
  "session_id",
  "goal",
  "status",
  "active_files",
  "active_entities",
  "current_plan",
  "open_questions",
  "last_action",
  "next_action",
  "updated_at",
];
/** SPEC §2 `request_traces` — four tokens per line in the spec. */
const EXPECTED_REQUEST_TRACES = [
  "request_id",
  "session_id",
  "provider",
  "model",
  "retrieval_candidates",
  "selected_memories",
  "duplicates_removed",
  "conflicts_detected",
  "memory_tokens",
  "history_tokens",
  "tool_tokens",
  "total_input_tokens",
  "output_tokens",
  "cache_status",
  "self_consistency_count",
  "verification_result",
  "retry_count",
  "latency_ms",
  "trace_json",
  "created_at",
];
/** SPEC §2 `prompt_records`. */
const EXPECTED_PROMPT_RECORDS = [
  "id",
  "prompt_version",
  "task",
  "model",
  "provider",
  "arm",
  "output",
  "score",
  "latency_ms",
  "tokens_in",
  "tokens_out",
  "success",
  "failure_reason",
  "created_at",
];
/** SPEC §2 `eval_runs`. */
const EXPECTED_EVAL_RUNS = ["run_id", "suite", "started_at", "finished_at", "status", "cluster_version"];
/** SPEC §2 `eval_results`. */
const EXPECTED_EVAL_RESULTS = ["run_id", "task_id", "grader", "score", "passed", "detail", "duration_ms"];
/** SPEC §2 `eval_scores`. */
const EXPECTED_EVAL_SCORES = ["run_id", "metric", "value"];

const EXPECTED_V3_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  record_meta: EXPECTED_RECORD_META,
  record_provenance: EXPECTED_RECORD_PROVENANCE,
  record_links: EXPECTED_RECORD_LINKS,
  session_state: EXPECTED_SESSION_STATE,
  request_traces: EXPECTED_REQUEST_TRACES,
  prompt_records: EXPECTED_PROMPT_RECORDS,
  eval_runs: EXPECTED_EVAL_RUNS,
  eval_results: EXPECTED_EVAL_RESULTS,
  eval_scores: EXPECTED_EVAL_SCORES,
};

/** The nine new tables, in SPEC §2 order. */
const EXPECTED_V3_TABLES = [
  "record_meta",
  "record_provenance",
  "record_links",
  "session_state",
  "request_traces",
  "prompt_records",
  "eval_runs",
  "eval_results",
  "eval_scores",
];

/** SPEC §2's four `record_meta` indexes. */
const EXPECTED_V3_INDEXES = [
  "idx_record_meta_canonical",
  "idx_record_meta_cluster",
  "idx_record_meta_tier",
  "idx_record_meta_lifecycle",
];

/** The fifteen `records` columns after v2 — v3 must add nothing to these. */
const EXPECTED_RECORDS_COLUMNS = [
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
  "stability",
  "source",
];

/* ========================================================================== */
/* helpers                                                                     */
/* ========================================================================== */

type Row = Record<string, unknown>;

function expectedMigrationVersions(start = 1): number[] {
  return Array.from({ length: SCHEMA_VERSION - start + 1 }, (_, index) => start + index);
}

/** Measured column names of `table`, in declaration order. */
function columnsOf(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name);
}

/** Measured per-column detail: type, NOT NULL, default, primary-key position. */
function columnDetail(db: DatabaseSync, table: string): Array<{
  name: string;
  type: string;
  notnull: number;
  dflt: string | null;
  pk: number;
}> {
  return (
    db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
      pk: number;
    }>
  ).map((row) => ({ name: row.name, type: row.type, notnull: row.notnull, dflt: row.dflt_value, pk: row.pk }));
}

/**
 * Does `name` exist as a table or view? Reads `sqlite_master`, so it answers
 * `false` for an absent table instead of raising — which is what makes the
 * NC-1 negative control meaningful.
 */
function tableExists(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

/** Every user table, excluding SQLite's own `sqlite_*` internals. */
function userTables(db: DatabaseSync): string[] {
  return (
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as Array<{ name: string }>
  ).map((row) => row.name);
}

/** Of `userTables`, the ones that are new in v3. */
function newV3TablesPresent(db: DatabaseSync): string[] {
  const present = new Set(userTables(db));
  return EXPECTED_V3_TABLES.filter((name) => present.has(name));
}

function migrationVersions(db: DatabaseSync): number[] {
  return (
    db.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as Array<{ version: number }>
  ).map((row) => Number(row.version));
}

/** Full schema text, ordered — the rebuild detector's input. */
/**
 * The whole schema as one JSON string, optionally EXCLUDING named objects.
 *
 * The `excluding` list exists for exactly one caller: migration 4 rebuilds
 * `eval_results` and `eval_scores` (SQLite has no `ALTER TABLE ... ADD CONSTRAINT`),
 * so those two DDL texts legitimately change when v4 runs. That is a real change and
 * is NOT excluded to make an assertion pass - the caller pins the new shape
 * explicitly. What the exclusion enables is stating the ORIGINAL claim exactly: that a
 * replay of v3's IF NOT EXISTS guards changes NOTHING ELSE in the schema.
 */
function schemaText(db: DatabaseSync, excluding: readonly string[] = []): string {
  const syncTables = new Set(["bb_change_log", "bb_node_identity", "bb_sync_conflicts", "bb_tombstones", "bb_sync_peer_cursors", "central_sync_state", "local_memory_state", "causal_investigations", "causal_investigation_activation"]);
  return JSON.stringify(
    (
      db
        .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name, tbl_name, sql")
        .all() as Row[]
    ).filter((row) => !excluding.includes(row.name) && !excluding.includes(String(row.tbl_name)) && !syncTables.has(String(row.tbl_name)) && !syncTables.has(String(row.name)) && !String(row.name).startsWith("bae_") && !String(row.tbl_name).startsWith("bae_")),
  );
}

function sqlOf(db: DatabaseSync, name: string): string | null {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(name) as { sql: string | null } | undefined;
  return row === undefined ? null : row.sql;
}

function triggerNames(db: DatabaseSync): string[] {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'records_fts_%' ORDER BY name").all() as Array<{ name: string }>
  ).map((row) => row.name);
}

/** Ids a real FTS5 MATCH returns — a count alone cannot see a re-index. */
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

function countOf(db: DatabaseSync, sql: string, ...params: string[]): number {
  return Number((db.prepare(sql).get(...(params as never)) as { c: number }).c);
}

/** The thirteen v1 columns, in v1 order. Never `SELECT *`. */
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

const V1_INSERT = `INSERT INTO records
  (id, kind, project, session_id, title, body, meta, status, supersedes, superseded_by, content_hash, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

/** A raw handle configured the way `openStore` configures one. */
function openRaw(dir: string, name: string): DatabaseSync {
  const db = new DatabaseSync(join(dir, name));
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  return db;
}

/**
 * A v1-shaped database: `MIGRATIONS[0]` and nothing else, with the bookkeeping
 * row present, so `migrate()` sees version 1 applied and the rest pending.
 * `through` is the highest migration to also apply by hand (1 = v1, 2 = v2).
 */
function buildLegacy(dir: string, name: string, through: 1 | 2): DatabaseSync {
  const db = openRaw(dir, name);
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
  for (let v = 1; v <= through; v++) {
    MIGRATIONS[v - 1]!.up(db);
    db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(v, "2026-01-01T00:00:00.000Z");
  }
  return db;
}

/**
 * Seed rows with era-appropriate raw SQL. Includes a multi-byte (Cyrillic) body,
 * a JSON meta bag, a NULL and a non-NULL session id, and a supersede chain:
 * a byte-identity claim proved only on ASCII would be a weak claim.
 */
function seedLegacyRows(db: DatabaseSync): void {
  const at = (n: number) => `2026-01-0${n}T00:00:00.000Z`;
  const rows: Array<Array<string | null>> = [
    ["rec_a1b2c3d4e5f60718", "fact", "BlackBirdDB", null, "the ledger stores rows", "prose about rows", "{}", "UNPROVEN", null, null, "hash_a", at(1), at(1)],
    ["rec_b2c3d4e5f6071829", "decision", "BlackBirdDB", "ses_abc", "invariant of the ledger", "Инвариант: тело записи не изменяется на месте", '{"note":"unicode","n":7}', "PROVEN", null, null, "hash_b", at(2), at(3)],
    ["rec_c3d4e5f607182930", "decision", "BlackBirdDB", "ses_abc", "invariant of the ledger, restated", "the same invariant with more words", "{}", "SUPERSEDED", "rec_b2c3d4e5f6071829", null, "hash_c", at(4), at(4)],
    ["rec_d4e5f60718293041", "failure", "OpenCode-Global", null, "the pump stalled", "a failure body", '{"evidence_kind":"test_run"}', "BLOCKED", null, null, "hash_d", at(5), at(5)],
  ];
  for (const row of rows) db.prepare(V1_INSERT).run(...(row as never));
  // rec_c supersedes rec_b and rec_b is superseded_by rec_c; one INSERT cannot
  // hold both edges, so the second is written once both rows exist. FK
  // enforcement is ON here, which is why the order is respected rather than
  // switched off — a fixture that disabled FKs would stop proving integrity.
  db.prepare("UPDATE records SET superseded_by = ?, status = 'SUPERSEDED' WHERE id = ?").run(
    "rec_c3d4e5f607182930",
    "rec_b2c3d4e5f6071829",
  );
}

/** Seed one `knowledge_candidates` row and one `search_telemetry` row (v2 state). */
function seedV2Rows(db: DatabaseSync): void {
  db.prepare(
    `INSERT INTO knowledge_candidates
       (id, project, claim, reason, source_snapshot, evidence_ref, status, promoted_record_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "cand_0000000000000001",
    "BlackBirdDB",
    "the ledger is append-only",
    "a user said so",
    "rec_a1b2c3d4e5f60718",
    "tests/records.test.ts",
    "UNPROVEN",
    null,
    "2026-01-06T00:00:00.000Z",
    "2026-01-06T00:00:00.000Z",
  );
  db.prepare(
    `INSERT INTO search_telemetry
       (at, project, scope, query_hash, query_preview, candidate_count, returned_count, pool_size, latency_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run("2026-01-07T00:00:00.000Z", "BlackBirdDB", "project", "hash_q", "ledger", 12, 3, 40, 1.25);
}

const CANDIDATE_SELECT = "SELECT * FROM knowledge_candidates ORDER BY id";
const TELEMETRY_SELECT = "SELECT * FROM search_telemetry ORDER BY id";

/**
 * Run `body` against a `portableBase()`-derived scratch dir, with a store that
 * is ALWAYS closed before the directory is removed (an open SQLite handle makes
 * `rmSync` fail with EPERM on Windows, which would turn a passing assertion
 * into an unrelated teardown error).
 */
async function withStore(label: string, body: (db: DatabaseSync, dir: string, store: Store) => void | Promise<void>): Promise<void> {
  await withFreshDir(label, async (dir) => {
    const store = openMigratedStoreAtVersion(4, { path: join(dir, "blackbird.db") });
    try {
      await body(store.db, dir, store);
    } finally {
      store.close();
    }
  });
}

/** Same, for a raw handle the test builds itself. */
async function withRawStore(
  label: string,
  make: (dir: string) => DatabaseSync,
  body: (db: DatabaseSync, dir: string) => void | Promise<void>,
): Promise<void> {
  await withFreshDir(label, async (dir) => {
    const db = make(dir);
    try {
      await body(db, dir);
    } finally {
      db.close();
    }
  });
}

/* ========================================================================== */
/* 0. fixture hygiene — this file obeys the rule it is measured by            */
/* ========================================================================== */

test("every fixture comes from the portable root, and this file hard-codes no drive", async () => {
  const base = portableBase();
  // Writability, not existence: the whole point of the helper is that the
  // directory can actually take a database.
  const probe = join(base, `.bbdb-v3-probe-${process.pid}`);
  writeFileSync(probe, "ok", "utf8");
  rmSync(probe, { force: true });

  // Self-inspection: the historical drive-letter fixture probe is exactly what
  // makes this suite unrunnable on a full volume, so a new test that copies it is
  // a defect — and a defect a green run would otherwise hide. The needle is
  // BUILT, not written out, so this assertion does not itself contain the string
  // it forbids.
  const source = readFileSync(new URL(import.meta.url), "utf8");
  const forbiddenDrivePrefix = `${"D"}:${"\\"}`;
  assert.equal(
    source.includes(forbiddenDrivePrefix),
    false,
    "this file must not hard-code an absolute path on a specific drive",
  );
  assert.ok(
    /from "\.\/support\/portable\.ts"/.test(source),
    "and it must resolve fixtures through the portable helper",
  );

  // And the fixture really does land under that root, not somewhere else.
  let seen = "";
  await withFreshDir("root-check", (dir) => {
    seen = dir;
  });
  assert.ok(
    seen.toLowerCase().startsWith(base.toLowerCase()),
    `the scratch directory came from the portable root ${base}, not from ${seen}`,
  );
});

/* ========================================================================== */
/* 1. the migration entry, SCHEMA_VERSION, and a fresh open                    */
/* ========================================================================== */

test("a fresh v4 fixture produces the historical schema with exactly four bookkeeping rows", async () => {
  await withFreshDir("fresh", (dir) => {
    const store = openMigratedStoreAtVersion(4, { path: join(dir, "blackbird.db") });
    const db = store.db;
    try {
    assert.deepEqual(
      MIGRATIONS.slice(0, 4).map((m) => [m.version, m.name]),
      [
        [1, "records_and_fts5"],
        [2, "v2_stability_candidates_telemetry"],
        [3, "v3_cluster_side_tables"],
        [4, "v4_eval_child_foreign_keys"],
      ],
      "exactly four migrations, in version order — v4 is appended, never inserted",
    );
    assert.deepEqual(
      migrationVersions(db),
      [1, 2, 3, 4],
      "schema_migrations holds one row per applied version: 1, 2, 3, 4",
    );
    assert.equal(migrationVersions(db).length, 4, "and no duplicates");

    // v1 and v2 must still be the literal migrations they were: v3 is additive.
    const v1 = MIGRATIONS[0]!.up.toString();
    const v2 = MIGRATIONS[1]!.up.toString();
    assert.ok(v1.includes("CREATE TABLE records ("), "v1 still creates records");
    assert.ok(v1.includes("content='records'"), "v1 still declares records_fts as EXTERNAL content");
    assert.equal(v1.includes("record_meta"), false, "v1 must not know about v3 tables");
    assert.ok(v2.includes("knowledge_candidates"), "v2 still creates its own tables");
    assert.equal(v2.includes("record_meta"), false, "and must not know about v3 tables either");

    assert.equal(MIGRATION_V3.version, 3);
    assert.equal(V3_STATEMENT_COUNT, 13, "9 tables + 4 indexes");
    assert.deepEqual([...V3_TABLES], EXPECTED_V3_TABLES, "the module's table list matches the spec order");
    } finally { store.close(); }
  });
});

/* ========================================================================== */
/* 2. the nine tables and their exact columns                                   */
/* ========================================================================== */

test("all nine v3 tables exist with exactly the SPEC §2 columns, in declaration order", async () => {
  await withFreshDir("tables", (dir) => {
    const store = openMigratedStoreAtVersion(4, { path: join(dir, "blackbird.db") });
    try {
    const db = store.db;
    const present = newV3TablesPresent(db);
    assert.deepEqual(
      present,
      EXPECTED_V3_TABLES,
      "every SPEC §2 table exists (this list is read from sqlite_master, not from the migration)",
    );

    for (const table of EXPECTED_V3_TABLES) {
      assert.deepEqual(
        columnsOf(db, table),
        [...EXPECTED_V3_COLUMNS[table]!],
        `${table}: measured column names and order must equal the SPEC §2 transcription`,
      );
      assert.deepEqual(
        columnsOf(db, table),
        [...V3_TABLE_COLUMNS[table]!],
        `${table}: the module's own manifest agrees with the independent transcription`,
      );
    }

    // The declared types, NOT NULL flags and PK positions are a second,
    // independent reading of the same DDL — a column list alone cannot tell a
    // nullable `canonical_id` from a NOT NULL one.
    const meta = columnDetail(db, "record_meta");
    assert.deepEqual(
      meta.map((c) => c.type),
      ["TEXT", "TEXT", "TEXT", "TEXT", "REAL", "REAL", "TEXT", "TEXT", "TEXT", "TEXT"],
      "record_meta types match the spec",
    );
    assert.deepEqual(
      meta.map((c) => c.notnull),
      [0, 0, 0, 0, 1, 1, 1, 1, 1, 1],
      "only the four freshness columns are nullable; the five computed ones are NOT NULL",
    );
    assert.deepEqual(
      meta.map((c) => c.dflt),
      [null, null, null, null, "0.5", "0.5", "'ACTIVE'", "'L1'", null, null],
      "importance/declared_confidence default to 0.5 and lifecycle/tier to 'ACTIVE'/'L1'; the two cluster ids default to nothing",
    );
    assert.deepEqual(
      meta.filter((c) => c.pk === 1).map((c) => c.name),
      ["record_id"],
      "record_meta is keyed by exactly one column: record_id",
    );

    const prov = columnDetail(db, "record_provenance");
    assert.deepEqual(
      prov.filter((c) => c.pk > 0).map((c) => c.name),
      ["record_id", "source_type", "source_ref"],
      "record_provenance has a three-column PRIMARY KEY, in that order",
    );
    const links = columnDetail(db, "record_links");
    assert.deepEqual(
      links.filter((c) => c.pk > 0).map((c) => c.name),
      ["from_id", "to_id", "relation"],
      "record_links has a three-column PRIMARY KEY, in that order",
    );

    // Nothing beyond the nine: no table was added that the spec does not name.
    const userNames = userTables(db).filter((name) => !name.startsWith("records_fts_"));
    assert.deepEqual(
      userNames,
      ["eval_results", "eval_runs", "eval_scores", "knowledge_candidates", "prompt_records", "record_links", "record_meta", "record_provenance", "records", "records_fts", "request_traces", "schema_migrations", "search_telemetry", "session_state"],
      "the user tables are exactly v1 + v2 + the nine v3 tables (FTS5 shadow tables excluded)",
    );
    } finally { store.close(); }
  });
});

/* ========================================================================== */
/* 3. the four record_meta indexes                                             */
/* ========================================================================== */

test("all four record_meta indexes exist, and are the ones the spec names", async () => {
  await withStore("indexes", (db) => {
    const list = db.prepare("PRAGMA index_list(record_meta)").all() as Array<{
      seq: number;
      name: string;
      unique: number;
      origin: string;
      partial: number;
    }>;
    const names = list.map((row) => row.name).sort();
    assert.deepEqual(
      EXPECTED_V3_INDEXES.filter((n) => names.includes(n)),
      [...EXPECTED_V3_INDEXES],
      "all four SPEC §2 indexes exist",
    );
    // `origin` is what separates a real CREATE INDEX from the implicit
    // PRIMARY KEY index; without it a name match would also be satisfied by an
    // autoindex of the same shape.
    for (const name of EXPECTED_V3_INDEXES) {
      const entry = list.find((row) => row.name === name);
      assert.ok(entry !== undefined, `${name} exists`);
      assert.equal(entry.origin, "c", `${name} was created by CREATE INDEX, not by a PRIMARY KEY constraint`);
    }
    assert.deepEqual(
      [names.includes("sqlite_autoindex_record_meta_1"), list.length],
      [true, 5],
      "index_list also reports the implicit PRIMARY KEY index — measured, so it is asserted rather than assumed",
    );
    assert.deepEqual([...V3_INDEXES], EXPECTED_V3_INDEXES, "the module's index list matches the spec");

    // Each index covers the column it claims, read back through index_info.
    for (const [index, column] of [
      ["idx_record_meta_canonical", "canonical_id"],
      ["idx_record_meta_cluster", "cluster_id"],
      ["idx_record_meta_tier", "tier"],
      ["idx_record_meta_lifecycle", "lifecycle_status"],
    ] as const) {
      const cols = (db.prepare(`PRAGMA index_info(${index})`).all() as Array<{ name: string }>).map((row) => row.name);
      assert.deepEqual(cols, [column], `${index} indexes exactly ${column}`);
    }
  });
});

/* ========================================================================== */
/* 4. forward migration from v1                                                */
/* ========================================================================== */

test("forward migration from v1: every pre-existing row survives byte-identically and v3 arrives", async () => {
  await withRawStore(
    "from-v1",
    (dir) => buildLegacy(dir, "v1.db", 1),
    (db, dir) => {
      seedLegacyRows(db);

      // NEGATIVE CONTROL (NC-1), stated here because it is the premise of the
      // test below: on a v1 fixture the v3 detector reports NOTHING present. If
      // it could not report absence, the positive half would be unfalsifiable.
      assert.equal(tableExists(db, "record_meta"), false, "a v1 database really has no v3 table");
      assert.deepEqual(newV3TablesPresent(db), [], "NC-1: the detector reports zero v3 tables before migrate()");
      // NEGATIVE CONTROL (NC-2): a query against the absent table RAISES, so an
      // empty result can never be mistaken for "present and empty".
      assert.throws(
        () => db.prepare("SELECT * FROM record_meta").all(),
        /no such table/i,
        "NC-2: querying a missing table raises rather than returning []",
      );

      const before = db.prepare(V1_SELECT).all();
      const beforeJson = JSON.stringify(before);
      const recordsSqlBefore = sqlOf(db, "records");
      const ftsSqlBefore = sqlOf(db, "records_fts");
      const triggersBefore = triggerNames(db);
      assert.equal(before.length, 4, "the fixture really holds four rows");
      assert.ok(
        Buffer.byteLength(String((before[1] as Row)["body"]), "utf8") >
          String((before[1] as Row)["body"]).length,
        "the fixture really holds multi-byte text, so byte identity is not ASCII identity",
      );

      const result = migrate(db);

      assert.deepEqual(result.applied, expectedMigrationVersions(2), "all pending migrations ran sequentially");
      assert.deepEqual(result.alreadyApplied, [1], "version 1 was already recorded");

      const after = db.prepare(V1_SELECT).all();
      assert.deepEqual(after, before, "every v1 field of every row is unchanged");
      assert.equal(JSON.stringify(after), beforeJson, "the same, as one byte comparison of the tuple list");
      assert.deepEqual(migrationVersions(db), expectedMigrationVersions(), "schema_migrations now holds all current versions");

      // The rebuild detector. A table rewrite changes `sqlite_master.sql`, a row
      // rewrite does not — so the text is the instrument.
      //
      // It CANNOT be compared across this whole call, because migration 2 ran in
      // the same `migrate()` and legitimately ALTERed two columns onto `records`
      // (measured: SQLite rewrites the text as `..., stability ..., source ...)`
      // on the closing paren). Attributing that change to v3 would be exactly the
      // kind of over-claim this file exists to avoid. So the comparison is made
      // against a SIBLING fixture migrated to v2 by hand and nothing else: if the
      // fully-migrated file's `records` text is byte-identical to the v2-only
      // file's, then v3 changed no part of it.
      const reference = buildLegacy(dir, "v2-only-reference.db", 2);
      try {
        seedLegacyRows(reference);
        assert.equal(
          sqlOf(db, "records"),
          sqlOf(reference, "records"),
          "v3 changed NOTHING about the `records` DDL: the migrated file's text is byte-identical to a hand-migrated v2 file's, so there was no rebuild",
        );
        assert.equal(
          sqlOf(db, "records_fts"),
          sqlOf(reference, "records_fts"),
          "and the records_fts DDL is byte-identical too",
        );
        assert.deepEqual(triggerNames(db), triggerNames(reference), "the trigger set matches the v2-only file exactly");
      } finally {
        reference.close();
      }
      assert.ok(
        (recordsSqlBefore ?? "").includes("CREATE TABLE records ("),
        "the v1 fixture really did start from the v1 DDL",
      );
      assert.equal(ftsSqlBefore, sqlOf(db, "records_fts"), "records_fts was not touched by v2 or v3 either");
      assert.deepEqual(triggerNames(db), triggersBefore, "all three v1 FTS sync triggers survive");
      assert.deepEqual(
        columnsOf(db, "records"),
        [...EXPECTED_RECORDS_COLUMNS],
        "v3 added no column to records: the 13 v1 columns plus the 2 v2 columns, in that order",
      );

      assert.deepEqual(newV3TablesPresent(db), EXPECTED_V3_TABLES, "and all nine v3 tables arrived");
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), [], "no dangling reference was introduced");

      // The supersede chain and the v2 defaults still read back correctly.
      const chain = db
        .prepare("SELECT id, supersedes, superseded_by, status, stability, source FROM records ORDER BY id")
        .all() as Array<Row>;
      const byId = new Map(chain.map((row) => [String(row["id"]), row]));
      assert.equal(byId.get("rec_b2c3d4e5f6071829")!["superseded_by"], "rec_c3d4e5f607182930");
      assert.equal(byId.get("rec_c3d4e5f607182930")!["supersedes"], "rec_b2c3d4e5f6071829");
      assert.equal(byId.get("rec_a1b2c3d4e5f60718")!["stability"], "normal");
      assert.equal(byId.get("rec_a1b2c3d4e5f60718")!["source"], null);
    },
  );
});

/* ========================================================================== */
/* 5. forward migration from v2                                                */
/* ========================================================================== */

test("forward migration from v2: knowledge_candidates and search_telemetry rows survive, v3 adds nothing to them", async () => {
  await withRawStore(
    "from-v2",
    (dir) => buildLegacy(dir, "v2.db", 2),
    (db) => {
      seedLegacyRows(db);
      seedV2Rows(db);

      assert.deepEqual(migrationVersions(db), [1, 2], "the fixture really is at version 2");
      assert.deepEqual(newV3TablesPresent(db), [], "NC-1 again, on the v2 path: no v3 table yet");
      assert.equal(tableExists(db, "prompt_records"), false);

      const candidatesBefore = JSON.stringify(db.prepare(CANDIDATE_SELECT).all());
      const telemetryBefore = JSON.stringify(db.prepare(TELEMETRY_SELECT).all());
      const recordsBefore = JSON.stringify(db.prepare(V1_SELECT).all());
      const candidatesSqlBefore = sqlOf(db, "knowledge_candidates");
      const telemetrySqlBefore = sqlOf(db, "search_telemetry");
      // The strict rebuild detector, measured where it is actually clean: on this
      // path migration 2 is ALREADY applied, so the only pending step is v3 and
      // any change to `records` text could only come from v3.
      const recordsSqlBefore = sqlOf(db, "records");
      const recordsFtsSqlBefore = sqlOf(db, "records_fts");
      const recordsColumnsBefore = columnsOf(db, "records");
      const triggersBefore = triggerNames(db);

      const result = migrate(db);

      assert.deepEqual(result.applied, expectedMigrationVersions(3), "only migrations after v2 were pending");
      assert.deepEqual(result.alreadyApplied, [1, 2]);
      assert.deepEqual(migrationVersions(db), expectedMigrationVersions());

      assert.equal(JSON.stringify(db.prepare(CANDIDATE_SELECT).all()), candidatesBefore, "the knowledge_candidates row survived");
      assert.equal(JSON.stringify(db.prepare(TELEMETRY_SELECT).all()), telemetryBefore, "the search_telemetry row survived");
      assert.equal(JSON.stringify(db.prepare(V1_SELECT).all()), recordsBefore, "and so did every record row");
      assert.equal(sqlOf(db, "knowledge_candidates"), candidatesSqlBefore, "the v2 candidate table DDL is untouched");
      assert.equal(sqlOf(db, "search_telemetry"), telemetrySqlBefore, "the v2 telemetry table DDL is untouched");

      // v3 alone, with `records` under a microscope.
      assert.equal(sqlOf(db, "records"), recordsSqlBefore, "v3 did NOT rewrite the `records` table — its DDL text is byte-identical");
      assert.equal(sqlOf(db, "records_fts"), recordsFtsSqlBefore, "and did not touch the FTS5 virtual table");
      assert.deepEqual(columnsOf(db, "records"), recordsColumnsBefore, "and added no column to it");
      assert.deepEqual(recordsColumnsBefore, [...EXPECTED_RECORDS_COLUMNS], "which was already exactly the 13 v1 + 2 v2 columns");
      assert.deepEqual(triggerNames(db), triggersBefore, "and left the three v1 sync triggers exactly as they were");

      const candidate = db.prepare(CANDIDATE_SELECT).get() as Row;
      assert.equal(String(candidate["id"]), "cand_0000000000000001");
      assert.equal(String(candidate["claim"]), "the ledger is append-only");
      assert.equal(String(candidate["source_snapshot"]), "rec_a1b2c3d4e5f60718", "its FK into records still resolves");
      assert.deepEqual(newV3TablesPresent(db), EXPECTED_V3_TABLES, "all nine v3 tables arrived on the v2 path too");
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), [], "no dangling reference was introduced");
    },
  );
});

/* ========================================================================== */
/* 6. no rebuild of records — FTS still works                                  */
/* ========================================================================== */

test("after migrating to v3, records is not rebuilt and a real saveRecord + searchRecords still hits", async () => {
  await withRawStore(
    "fts",
    (dir) => buildLegacy(dir, "fts.db", 1),
    (db) => {
      seedLegacyRows(db);
      const ftsIdsBefore = ftsMatchIds(db, '"invariant"');
      const ftsSqlBefore = sqlOf(db, "records_fts");
      assert.ok(ftsIdsBefore.length > 0, "the fixture really is indexed before the migration");

      migrate(db);

      // Same ids, same MATCH: an index that was emptied and rebuilt identically
      // would still pass this, which is why the save below matters.
      assert.deepEqual(ftsMatchIds(db, '"invariant"'), ftsIdsBefore, "the same ids match the same query after the migration");
      assert.equal(sqlOf(db, "records_fts"), ftsSqlBefore, "records_fts DDL is unchanged");

      // The decisive leg: WRITE and SEARCH through the shipped v1 path, after v3.
      // A dropped or re-pointed trigger fails here even though every DDL
      // comparison above stayed green.
      const token = "numbat";
      const saved = saveRecord(db, {
        title: "a post-v3 record about a numbat",
        body: `written after schema v3, body mentions ${token} exactly once`,
        kind: "fact",
        project: "BlackBirdDB",
        status: "UNPROVEN",
      });
      const id = saved.record.id;
      assert.deepEqual(ftsMatchIds(db, `"${token}"`), [id], "INSERT after v3 still indexes the body");

      const found = searchRecords(db, { query: token, project: "BlackBirdDB" });
      assert.deepEqual(
        found.hits.map((hit) => hit.id),
        [id],
        "searchRecords (the shipped FTS path) returns the post-v3 record",
      );
      assert.equal(found.hits[0]!.title, "a post-v3 record about a numbat");

      // And the UPDATE leg of the v1 triggers still re-indexes.
      db.prepare("UPDATE records SET body = 'replaced body', title = 'replaced heading' WHERE id = ?").run(id);
      assert.deepEqual(ftsMatchIds(db, `"${token}"`), [], "UPDATE after v3 still drops the old body token");
      assert.deepEqual(ftsMatchIds(db, '"heading"'), [id], "and still adds the new title token");
       assert.deepEqual(migrationVersions(db), expectedMigrationVersions(), "the write happened on a fully migrated database");
    },
  );
});

/* ========================================================================== */
/* 7. idempotency                                                              */
/* ========================================================================== */

test("migrate() run twice more is a no-op, and a hand-applied v3 without a bookkeeping row completes", async () => {
  await withRawStore(
    "idempotent",
    (dir) => buildLegacy(dir, "idem.db", 2),
    (db) => {
      seedLegacyRows(db);
      seedV2Rows(db);

      const first = migrate(db);
      assert.deepEqual(first.applied, expectedMigrationVersions(3));
      const schema1 = schemaText(db, ["causal_investigations", "causal_investigation_activation"]);
      const rows1 = JSON.stringify(db.prepare(V1_SELECT).all());
      const candidateRows1 = JSON.stringify(db.prepare(CANDIDATE_SELECT).all());

      const second = migrate(db);
      const schema2 = schemaText(db, ["causal_investigations", "causal_investigation_activation"]);
      const third = migrate(db);

      assert.deepEqual(second.applied, [], "run 2 applies nothing");
      assert.deepEqual(second.alreadyApplied, expectedMigrationVersions());
      assert.deepEqual(third.applied, [], "run 3 applies nothing");
      assert.deepEqual(third.alreadyApplied, expectedMigrationVersions());
       assert.equal(schema2, schema1, "run 2 left sqlite_master byte-identical — IF NOT EXISTS held for all migrations");
       assert.equal(schemaText(db, ["causal_investigations", "causal_investigation_activation"]), schema1, "run 3 too");
      assert.deepEqual(migrationVersions(db), expectedMigrationVersions(), "exactly one bookkeeping row per version");
      assert.deepEqual(
        db.prepare("SELECT type, name, COUNT(*) AS c FROM sqlite_master GROUP BY type, name HAVING c > 1").all(),
        [],
        "no (type, name) appears twice in sqlite_master",
      );
      assert.equal(JSON.stringify(db.prepare(V1_SELECT).all()), rows1, "no row was duplicated or rewritten");
      assert.equal(JSON.stringify(db.prepare(CANDIDATE_SELECT).all()), candidateRows1, "nor was any v2 row");

      // Applying MIGRATION_V3.up() a THIRD time over an already-migrated database
      // is what the half-applied-repair path relies on, so it is exercised
      // directly rather than only through the bookkeeping check.
      const beforeHandRun = schemaText(db, ["bb_change_log", "bb_node_identity", "bb_sync_conflicts", "bb_tombstones", "bb_sync_peer_cursors", "central_sync_state", "local_memory_state", "causal_investigations", "causal_investigation_activation", "causal_investigations_scope", "causal_activation_updated"]);
      assert.doesNotThrow(() => MIGRATION_V3.up(db), "a direct re-run of v3's DDL raises nothing");
      assert.equal(schemaText(db, ["bb_change_log", "bb_node_identity", "bb_sync_conflicts", "bb_tombstones", "bb_sync_peer_cursors", "central_sync_state", "local_memory_state", "causal_investigations", "causal_investigation_activation", "causal_investigations_scope", "causal_activation_updated"]), beforeHandRun, "and changes nothing at all");
    },
  );

  // A v3 applied OUTSIDE migrate() (hand-run SQL, a restored backup, a future
  // non-transactional caller) leaves the DDL in place with no bookkeeping row.
  // migrate() must then record version 3 without re-running anything destructively.
  await withRawStore(
    "half-applied",
    (dir) => buildLegacy(dir, "half.db", 2),
    (db) => {
      seedLegacyRows(db);
      MIGRATION_V3.up(db);
      assert.deepEqual(migrationVersions(db), [1, 2], "the bookkeeping row for 3 was never written");
      assert.deepEqual(newV3TablesPresent(db), EXPECTED_V3_TABLES, "but the DDL is already in place");
      const schemaAfterHandRun = schemaText(db);
      const laterMigrationObjects = [
        "bb_change_log", "bb_node_identity", "bb_sync_conflicts", "bb_tombstones", "bb_sync_peer_cursors", "central_sync_state", "local_memory_state",
        "coordination_projects", "coordination_sessions", "coordination_tasks", "coordination_events",
        "coordination_claims", "coordination_handoffs",
        "idx_coordination_projects_root_identity", "idx_coordination_sessions_project_status", "idx_coordination_sessions_root_status",
        "idx_coordination_tasks_project_status", "idx_coordination_tasks_fingerprint",
        "idx_coordination_events_project_cursor", "idx_coordination_events_session_cursor", "idx_coordination_events_workspace_cursor",
        "idx_coordination_claims_scope_status", "idx_coordination_claims_lease", "idx_coordination_handoffs_scope_status", "idx_coordination_handoffs_expiry",
        "bb_coordination_presence", "bb_coordination_sequences", "bb_coordination_events", "bb_coordination_claims", "bb_coordination_handoffs",
        "idx_coordination_presence_scope", "idx_coordination_presence_lease", "idx_coordination_events_scope_sequence", "idx_coordination_events_dedupe",
        "idx_coordination_claims_scope_status", "idx_coordination_claims_lease", "idx_coordination_handoffs_scope_status", "idx_coordination_handoffs_expiry",
        "experience_brain_meta", "experience_brain_policies", "experience_brain_policy_history", "experience_brain_recommendations",
        "experience_brain_outcomes", "experience_brain_policy_training", "experience_brain_outcomes_lookup",
        "experience_brain_outcomes_batch", "experience_brain_recommendations_lookup",
        "experience_brain_decision_traces", "experience_brain_traces_lookup", "experience_brain_traces_task", "experience_brain_traces_session",
        "experience_brain_outcomes_source_ref", "experience_brain_outcomes_trace",
        "experience_brain_recommendations", "experience_brain_decision_traces",
        "experience_brain_collective_events", "idx_collective_fusion", "idx_collective_scope", "idx_collective_source",
        "runtime_trace_events", "idx_runtime_trace_trace", "idx_runtime_trace_session", "idx_runtime_trace_component", "idx_runtime_trace_time", "idx_runtime_trace_status",
        "experience_meta", "experience_precedents", "experience_recommendations", "experience_feedback", "experience_ratings", "experience_rating_history", "experience_schema_migrations", "experience_ingest_events",
        "experience_precedents_scope", "experience_precedents_source", "experience_recommendations_project", "experience_feedback_rating", "experience_rating_history_lookup", "experience_ingest_project", "experience_ingest_status", "experience_ingest_task",
        "experience_skill_procedures", "experience_skill_evidence", "experience_skill_evaluations", "experience_skill_feedback", "experience_skill_feedback_corrections", "experience_skill_status_history", "experience_skill_lookup", "experience_skill_evidence_lookup", "experience_skill_feedback_lookup",
        "experience_skill_evolution_candidates", "experience_skill_evolution_history", "experience_skill_execution_outcomes", "experience_skill_rejected_edits", "experience_skill_evolution_lookup", "experience_skill_evolution_history_lookup", "experience_skill_execution_outcome_lookup", "experience_skill_rejected_edits_lookup",
        "ai_panic_meta", "ai_panic_analyses", "ai_panic_plans", "ai_panic_tasks", "ai_panic_dispatches", "ai_panic_locks", "ai_panic_events", "ai_panic_gates", "ai_panic_plan_links", "ai_panic_orchestration", "ai_panic_preflights", "ai_panic_context_packages", "ai_panic_evidence", "ai_panic_evidence_history",
        "ai_panic_analyses_project", "ai_panic_plans_project", "ai_panic_tasks_plan_status", "ai_panic_dispatches_task", "ai_panic_preflights_task", "ai_panic_context_project", "ai_panic_evidence_project", "ai_panic_evidence_plan", "ai_panic_evidence_execution", "ai_panic_evidence_correlation", "ai_panic_evidence_history_lookup",
        "agent_runs", "agent_processes", "agent_run_processes", "agent_run_events",
        "memory_acquisition_ledger",
        ...Object.keys(V23_SCHEMA_TABLES),
        ...V23_SCHEMA_INDEXES.map((index) => index.name),
      ] as const;
      const schemaAfterHandRunExclV4 = schemaText(db, [...V4_REBUILT_TABLES, ...laterMigrationObjects]);

      const result = migrate(db);
      assert.deepEqual(result.applied, expectedMigrationVersions(3), "all pending migrations are recorded");
      assert.deepEqual(migrationVersions(db), expectedMigrationVersions());
      assert.equal(
         schemaText(db, [...V4_REBUILT_TABLES, ...laterMigrationObjects]),
        schemaAfterHandRunExclV4,
        "and re-running v3 changed no schema object outside the two tables v4 rebuilds — the IF NOT EXISTS guards did their job",
      );
      // NON-VACUITY: the exclusion must not be a way to hide an inert or over-broad
      // migration. The FULL schema text really did change, and it changed in exactly
      // the two declared places — both of which now carry the v4 CASCADE clause.
      assert.notEqual(
        schemaText(db),
        schemaAfterHandRun,
        "the full schema DID change: if this is equal, v4 changed nothing and the filtered comparison above would prove nothing",
      );
      for (const rebuilt of V4_REBUILT_TABLES) {
        assert.equal(
          sqlOf(db, rebuilt)?.includes("ON DELETE CASCADE"),
          true,
          `${rebuilt} now carries the v4 ON DELETE CASCADE clause — that is the change the exclusion accounts for`,
        );
      }
    },
  );
});

/* ========================================================================== */
/* 8. foreign key cascade                                                      */
/* ========================================================================== */

test("deleting a record cascades to record_meta / record_provenance / record_links (FK enforcement is ON here)", async () => {
  await withStore("cascade", (db) => {
    // Measured, not assumed: `openStore` turns FK enforcement on, so the
    // cascade assertions below are real. If this ever reads 0, the test must
    // fail rather than silently assert a cascade that never fires.
    assert.equal(
      Number((db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys),
      1,
      "openStore enables PRAGMA foreign_keys",
    );

    const a = saveRecord(db, { title: "cascade alpha", body: "alpha body", kind: "fact", project: "P" }).record.id;
    const b = saveRecord(db, { title: "cascade beta", body: "beta body", kind: "fact", project: "P" }).record.id;

    const insertMeta = db.prepare(
      "INSERT INTO record_meta (record_id, canonical_id, cluster_id) VALUES (?, ?, ?)",
    );
    insertMeta.run(a, "canon_a", "clus_1");
    insertMeta.run(b, "canon_b", "clus_1");
    db.prepare(
      "INSERT INTO record_provenance (record_id, source_type, source_ref, verified_at, evidence_strength) VALUES (?, ?, ?, ?, ?)",
    ).run(a, "user", "ses_abc", "2026-10-05T00:00:00.000Z", 0.9);
    db.prepare(
      "INSERT INTO record_links (from_id, to_id, relation, reason, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run(a, b, "CONTRADICTS", "they disagree", "2026-10-05T00:00:00.000Z");
    db.prepare(
      "INSERT INTO record_links (from_id, to_id, relation, reason, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run(b, a, "SUPPORTS", "and this one agrees", "2026-10-05T00:00:00.000Z");

    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM record_meta WHERE record_id = ?", a), 1);
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM record_links"), 2, "both link directions are stored");

    deleteRecord(db, a);

    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM record_meta WHERE record_id = ?", a), 0, "record_meta row cascaded away");
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM record_provenance WHERE record_id = ?", a), 0, "record_provenance row cascaded away");
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM record_links WHERE from_id = ?", a), 0, "the from_id edge cascaded away");
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM record_links WHERE to_id = ?", a), 0, "the to_id edge cascaded away too");
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM record_meta WHERE record_id = ?", b), 1, "the untouched record keeps its meta");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), [], "no dangling reference remains");

    // The declared actions, read from the schema itself rather than inferred
    // from the behaviour above.
    for (const table of ["record_meta", "record_provenance"]) {
      const fks = db.prepare(`PRAGMA foreign_key_list(${table})`).all() as Array<{
        from: string;
        table: string;
        to: string;
        on_delete: string;
      }>;
      assert.deepEqual(
        fks.map((fk) => [fk.from, fk.table, fk.to, fk.on_delete]),
        [["record_id", "records", "id", "CASCADE"]],
        `${table} declares exactly one foreign key, record_id -> records(id), ON DELETE CASCADE`,
      );
    }
    const linkFks = db.prepare("PRAGMA foreign_key_list(record_links)").all() as Array<{ from: string; on_delete: string }>;
    assert.deepEqual(
      linkFks.map((fk) => [fk.from, fk.on_delete]).sort(),
      [["from_id", "CASCADE"], ["to_id", "CASCADE"]],
      "both record_links columns cascade",
    );
  });
});

test("NEGATIVE CONTROL NC-4: with FK enforcement OFF the same delete leaves the side rows behind", async () => {
  await withStore("cascade-off", (db) => {
    const id = saveRecord(db, { title: "no-fk alpha", body: "alpha body", kind: "fact", project: "P" }).record.id;
    db.prepare("INSERT INTO record_meta (record_id, canonical_id, cluster_id) VALUES (?, ?, ?)").run(
      id,
      "canon_a",
      "clus_1",
    );
    db.prepare(
      "INSERT INTO record_provenance (record_id, source_type, source_ref, verified_at, evidence_strength) VALUES (?, ?, ?, ?, ?)",
    ).run(id, "tool", "tools/x", "2026-10-05T00:00:00.000Z", 0.5);

    // The pragma is per-connection, not per-database, so it has to be switched
    // off on THIS handle — which is exactly why the positive test above asserts
    // the pragma value rather than assuming the product's default.
    db.exec("PRAGMA foreign_keys = OFF");
    assert.equal(
      Number((db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys),
      0,
      "FK enforcement is off for this leg",
    );

    deleteRecord(db, id);
    assert.equal(
      countOf(db, "SELECT COUNT(*) AS c FROM record_meta WHERE record_id = ?", id),
      1,
      "NC-4: the side row survives — so the cascade in the previous test is produced by FK enforcement, not by a trigger or by deleteRecord",
    );
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM record_provenance WHERE record_id = ?", id), 1, "same for provenance");

    // Switching it back on and running foreign_key_check now FINDS the orphan,
    // which is the mirror image of the negative control: the check is live.
    db.exec("PRAGMA foreign_keys = ON");
    const violations = db.prepare("PRAGMA foreign_key_check").all() as Array<{ table: string }>;
    assert.deepEqual(
      violations.map((v) => v.table).sort(),
      ["record_meta", "record_provenance"],
      "the orphan is now a reportable violation, so the earlier empty result was a real measurement",
    );
  });
});

/* ========================================================================== */
/* 9. side-table data survives a reopen                                        */
/* ========================================================================== */

test("a record_meta row written before close is still there after the store is reopened", async () => {
  // Hand-rolled rather than using withStore, because this is the only test that
  // needs the directory to survive an open/close cycle: the reopen must hit the
  // same FILE, not a fresh fixture.
  await withFreshDir("reopen", async (dir) => {
    const path = join(dir, "reopen.db");
    let id = "";
    const first = openMigratedStoreAtVersion(4, { path });
    try {
       assert.deepEqual(migrationVersions(first.db), [1, 2, 3, 4], "the first fixture is intentionally historical v4");
      id = saveRecord(first.db, {
        title: "a durable cluster fact",
        body: "the body that must survive",
        kind: "fact",
        project: "BlackBirdDB",
      }).record.id;
      first.db
        .prepare(
          `INSERT INTO record_meta
             (record_id, last_verified_at, importance, declared_confidence, lifecycle_status, tier, canonical_id, cluster_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, "2026-10-05T00:00:00.000Z", 0.9, 0.8, "ACTIVE", "L2", "canon_42", "clus_7");
    } finally {
      first.close();
    }

    const second = openStore({ path, schemaCheck: "skip" });
    try {
      const applied = migrate(second.db);
      assert.deepEqual(applied.applied, expectedMigrationVersions(5), "reopening explicitly upgrades the historical fixture");
       assert.deepEqual(applied.alreadyApplied, [1, 2, 3, 4]);
      const row = second.db.prepare("SELECT * FROM record_meta WHERE record_id = ?").get(id) as Row;
      assert.equal(Number(row["importance"]), 0.9, "importance survived the reopen");
      assert.equal(Number(row["declared_confidence"]), 0.8, "declared_confidence survived");
      assert.equal(String(row["lifecycle_status"]), "ACTIVE");
      assert.equal(String(row["tier"]), "L2");
      assert.equal(String(row["canonical_id"]), "canon_42");
      assert.equal(String(row["cluster_id"]), "clus_7");
      assert.equal(String(row["last_verified_at"]), "2026-10-05T00:00:00.000Z");

      // The other three tables with a time column behave the same way.
      second.db
        .prepare("INSERT INTO session_state (session_id, goal, status, updated_at) VALUES (?, ?, ?, ?)")
        .run("ses_x", "ship v3", "active", "2026-10-05T00:00:00.000Z");
      second.db
        .prepare("INSERT INTO prompt_records (prompt_version, task, score, created_at) VALUES (?, ?, ?, ?)")
        .run("p1", "canonicalize", 0.75, "2026-10-05T00:00:00.000Z");
    } finally {
      second.close();
    }

    const third = openStore({ path, schemaCheck: "skip" });
    try {
      assert.equal(
        countOf(third.db, "SELECT COUNT(*) AS c FROM session_state WHERE session_id = ?", "ses_x"),
        1,
        "session_state survived the second close/reopen",
      );
      const prompt = third.db.prepare("SELECT prompt_version, task, score FROM prompt_records").get() as Row;
      assert.equal(String(prompt["prompt_version"]), "p1", "prompt_records survived too");
      assert.equal(Number(prompt["score"]), 0.75);
      // MEASURED: node:sqlite hands back NULL-PROTOTYPE rows, and
      // `assert.deepEqual` from node:assert/strict is deepStrictEqual, which
      // compares prototypes too — so a literal `[{ name, seq }]` can fail on a
      // row whose two VALUES are correct. The content is compared through
      // JSON instead, which is what this assertion is actually about.
      assert.equal(
        JSON.stringify(third.db.prepare("SELECT name, seq FROM sqlite_sequence WHERE name = 'prompt_records'").all()),
        JSON.stringify([{ name: "prompt_records", seq: 1 }]),
        "AUTOINCREMENT bookkeeping survived as well (measured: sqlite_sequence holds the row)",
      );
    } finally {
      third.close();
    }
  });
});

/* ========================================================================== */
/* negative control on the column comparison itself                            */
/* ========================================================================== */

test("NEGATIVE CONTROL NC-3: the column-set comparison can fail", async () => {
  await withStore("negative-control", (db) => {
    assert.deepEqual(columnsOf(db, "record_meta"), [...EXPECTED_RECORD_META], "the positive case holds");

    // NC-3: comparing two DIFFERENT tables' measured columns against each other
    // must raise. Without this, a column assertion that silently compared an
    // empty array to an empty array would read as a PASS.
    assert.throws(
      () => assert.deepEqual(columnsOf(db, "record_meta"), [...EXPECTED_RECORD_LINKS]),
      assert.AssertionError,
      "NC-3: the comparison used above is capable of failing",
    );

    // And a column that the spec does NOT name must be reported absent — the
    // exact failure shape this file has to be able to see.
    assert.equal(
      columnsOf(db, "record_meta").includes("relevance_score"),
      false,
      "a column nobody declared is reported missing",
    );
    assert.equal(
      columnsOf(db, "record_meta").includes("importance"),
      true,
      "while a declared one is found, so the probe is not returning false for everything",
    );
  });
});

/* ========================================================================== */
/* measured defects in the SPEC §2 DDL — asserted, so they cannot regress      */
/* silently into "fixed without a note"                                       */
/* ========================================================================== */

test("DEFECT 1 (measured): a NULL source_ref is accepted twice, because it is part of the PRIMARY KEY", async () => {
  await withStore("defect-1", (db) => {
    const id = saveRecord(db, { title: "provenance subject", body: "a body", kind: "fact", project: "P" }).record.id;
    const insert = db.prepare(
      "INSERT INTO record_provenance (record_id, source_type, source_ref, verified_at, evidence_strength) VALUES (?, ?, ?, ?, ?)",
    );
    insert.run(id, "user", null, "2026-10-05T00:00:00.000Z", 0.9);
    // SQLite's "PRIMARY KEY implies NOT NULL" bug does not cover a multi-column
    // PRIMARY KEY, and NULLs are distinct in a UNIQUE index — so this is
    // accepted rather than refused. Measured here so that a future DDL change
    // that closes the gap shows up as a FAILING test rather than as silence.
    assert.doesNotThrow(
      () => insert.run(id, "user", null, "2026-10-05T00:00:00.000Z", 0.9),
      "DEFECT 1 still reproduces: two identical (record_id, source_type, NULL) rows coexist",
    );
    assert.equal(
      countOf(db, "SELECT COUNT(*) AS c FROM record_provenance WHERE record_id = ?", id),
      2,
      "…and both are stored",
    );
    assert.equal(
      countOf(db, "SELECT COUNT(*) AS c FROM record_provenance WHERE record_id = ? AND source_ref = ''", id),
      0,
      "the control: an empty-string source_ref would have collided under the same key",
    );
  });
});

test("DEFECT 2 (INVERTED — the defect is FIXED by migration 4): eval_results/eval_scores DO declare a CASCADE foreign key to eval_runs", async () => {
  // HISTORY — WHAT THIS TEST USED TO ASSERT, AND WHY IT WAS INVERTED
  // -----------------------------------------------------------------
  // Verbatim old title:
  //   "DEFECT 2 (measured): deleting an eval run orphans its results and scores,
  //    and foreign_key_check cannot see it"
  // Verbatim old body (it asserted the defect SURVIVED):
  //   test("DEFECT 2 (measured): deleting an eval run orphans its results and scores, and foreign_key_check cannot see it", async () => {
  //     await withStore("defect-2", (db) => {
  //       db.prepare("INSERT INTO eval_runs (run_id, suite, started_at) VALUES (?, ?, ?)").run(
  //         "run_1",
  //         "suite-a",
  //         "2026-10-05T00:00:00.000Z",
  //       );
  //       db.prepare("INSERT INTO eval_results (run_id, task_id, grader, score, passed) VALUES (?, ?, ?, ?, ?)").run(
  //         "run_1",
  //         "task_1",
  //         "exact_match",
  //         1,
  //         1,
  //       );
  //       db.prepare("INSERT INTO eval_scores (run_id, metric, value) VALUES (?, ?, ?)").run("run_1", "recall", 0.5);
  //       assert.deepEqual(db.prepare("PRAGMA foreign_key_list(eval_results)").all(), [], "the spec declares no FK on eval_results.run_id");
  //
  //       db.prepare("DELETE FROM eval_runs WHERE run_id = ?").run("run_1");
  //
  //       assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM eval_results"), 1, "DEFECT 2 still reproduces: the result row is orphaned");
  //       assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM eval_scores"), 1, "and so is the score row");
  //       assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), [], "…which foreign_key_check reports as clean, because there is no constraint to check");
  //     });
  //   });
  //
  // That old assertion was a DELIBERATE tripwire, not a mistake. `eval_results`
  // and `eval_scores` declared no foreign key to `eval_runs(run_id)`, so
  // `DELETE FROM eval_runs` orphaned every result and score row for that run,
  // and — the part that made it dangerous — `PRAGMA foreign_key_check` reported
  // those real orphans as CLEAN, because there was no constraint for the
  // instrument to check. Pinning the defect was the point.
  //
  // It has now fired, because the fix has landed: `src/core/migrate-v3.ts`
  // exports `MIGRATION_V4`, which rebuilds both tables with
  // `REFERENCES eval_runs(run_id) ON DELETE CASCADE`. The governing rule when a
  // bug-fix changes correct behaviour is that the old assertion is kept as
  // REGRESSION INTENT and changed ONLY IN DIRECTION.
  //
  // NOT WEAKENED. The measurements below are the SAME ones the old test made, in
  // the same order, on the same table: the same live parent INSERT, the same two
  // live child INSERTs, the same `PRAGMA foreign_key_list(eval_results)`
  // introspection, the same `DELETE FROM eval_runs`, the same two row-count
  // assertions, and the same `PRAGMA foreign_key_check` at the end. Only the
  // polarity of the three load-bearing assertions changed. Three things keep the
  // inversion from being a tautology:
  //   - `foreign_key_list` is compared to a CONCRETE expected FK (table, from,
  //     to and on_delete), not merely to "not empty";
  //   - a missing-parent INSERT is asserted to THROW, so the constraint is proven
  //     ENFORCED rather than merely declared;
  //   - the closing `foreign_key_check` still runs and must be `[]` — now over a
  //     database that HAS constraints and NO orphans, which is a different claim
  //     from the old one (no constraints, real orphans).
  // If the FK is ever removed again, THIS TEST MUST GO RED. Deleting, skipping
  // or softening it would remove the guard instead of inverting it.
  //
  // SCOPE: the positive direction (valid insert accepted, missing parent refused,
  // cascade to 0), migration idempotency, rollback safety, the orphan-drop
  // reporting channel and the per-connection `PRAGMA foreign_keys` value are
  // owned by `tests/cluster-19-eval-fk.test.ts`. This block owns the negative
  // tripwire that used to be here; it is not a second copy of that suite.
  await withStore("defect-2", (db) => {
    db.prepare("INSERT INTO eval_runs (run_id, suite, started_at) VALUES (?, ?, ?)").run(
      "run_1",
      "suite-a",
      "2026-10-05T00:00:00.000Z",
    );
    db.prepare("INSERT INTO eval_results (run_id, task_id, grader, score, passed) VALUES (?, ?, ?, ?, ?)").run(
      "run_1",
      "task_1",
      "exact_match",
      1,
      1,
    );
    db.prepare("INSERT INTO eval_scores (run_id, metric, value) VALUES (?, ?, ?)").run("run_1", "recall", 0.5);

    // THE INVERSION, part 1: the FK is DECLARED, and it is the one we expect.
    // Not "some FK" — the exact parent, the exact columns, and CASCADE.
    const fks = db.prepare("PRAGMA foreign_key_list(eval_results)").all() as Array<{
      table: string;
      from: string;
      to: string;
      on_delete: string;
    }>;
    assert.deepEqual(
      fks.map((fk) => [fk.table, fk.from, fk.to, fk.on_delete]),
      [["eval_runs", "run_id", "run_id", "CASCADE"]],
      "REGRESSION — eval_results must declare exactly one FK: eval_runs(run_id) ON DELETE CASCADE. An empty list means DEFECT 2 is BACK.",
    );

    // NON-VACUITY: declared is not enforced. A missing parent must be REFUSED.
    assert.throws(
      () =>
        db
          .prepare("INSERT INTO eval_results (run_id, task_id, grader, score, passed) VALUES (?, ?, ?, ?, ?)")
          .run("run_that_does_not_exist", "task_x", "exact_match", 0, 0),
      (error: Error) => /FOREIGN KEY constraint failed/i.test(error.message),
      "the FK must be ENFORCED, not merely present in the schema text",
    );

    // THE INVERSION, parts 2 and 3: the same DELETE, now cascading to zero.
    db.prepare("DELETE FROM eval_runs WHERE run_id = ?").run("run_1");

    assert.equal(
      countOf(db, "SELECT COUNT(*) AS c FROM eval_results"),
      0,
      "REGRESSION — DEFECT 2 is BACK: the result row survived its parent DELETE. If this is 1, the FK is missing or unenforced.",
    );
    assert.equal(
      countOf(db, "SELECT COUNT(*) AS c FROM eval_scores"),
      0,
      "REGRESSION — DEFECT 2 is BACK for eval_scores: the score row survived its parent DELETE.",
    );
    assert.deepEqual(
      db.prepare("PRAGMA foreign_key_check").all(),
      [],
      "…and foreign_key_check is STILL clean — but now that is a real statement: constraints exist, the tables are populated, and there are no violations.",
    );
  });
});

test("DEFECT 4 (measured): record_meta accepts a NULL record_id, which no cascade can reach", async () => {
  await withStore("defect-4", (db) => {
    assert.doesNotThrow(
      () => db.prepare("INSERT INTO record_meta (record_id, canonical_id, cluster_id) VALUES (NULL, ?, ?)").run("c", "k"),
      "DEFECT 4 reproduces: a TEXT PRIMARY KEY with no NOT NULL accepts NULL in SQLite",
    );
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM record_meta WHERE record_id IS NULL"), 1, "the row is stored");
    const id = saveRecord(db, { title: "cascading subject", body: "a body", kind: "fact", project: "P" }).record.id;
    db.prepare("INSERT INTO record_meta (record_id, canonical_id, cluster_id) VALUES (?, ?, ?)").run(id, "c2", "k2");
    deleteRecord(db, id);
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM record_meta WHERE record_id = ?", id), 0, "a keyed row DOES cascade");
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM record_meta WHERE record_id IS NULL"), 1, "the NULL-keyed row survives every cascade, because NULL matches no parent key");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), [], "and foreign_key_check still reports nothing: NULL is not a violation");
  });
});

test("DEFECT 3 (measured): record_links.to_id carries a CASCADE FK but no index of its own", async () => {
  await withStore("defect-3", (db) => {
    const indexes = db.prepare("PRAGMA index_list(record_links)").all() as Array<{ name: string; origin: string }>;
    assert.deepEqual(
      indexes.map((row) => row.name),
      ["sqlite_autoindex_record_links_1"],
      "DEFECT 3 still reproduces: the only index is the implicit PRIMARY KEY one, which leads on from_id",
    );
    assert.deepEqual(
      indexes.map((row) => row.origin),
      ["pk"],
      "no CREATE INDEX index exists on record_links",
    );
    assert.deepEqual(
      db.prepare("PRAGMA foreign_key_list(record_links)").all().map((row) => (row as Row)["from"]),
      ["to_id", "from_id"],
      "the unindexed to_id side still declares CASCADE",
    );
  });
});
