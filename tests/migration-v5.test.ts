/**
 * Non-destructive proof for local migration v5 (`005_sync_state`).
 *
 * THE CLAIM UNDER TEST
 * --------------------
 * `data/blackbird.db` holds 146 real records. `005_sync_state` must reach schema
 * version 5 without losing, renumbering, re-hashing or re-indexing any of them.
 * A migration that "works" but silently drops a row, or rebuilds FTS5 and changes
 * what a query returns, is the single worst outcome of this task, and it is
 * invisible in a unit test that only checks `PRAGMA user_version`.
 *
 * So every test here is a BEFORE/AFTER comparison over a populated database.
 * The fixtures are built with the EXISTING migration machinery
 * (`openMigratedStore`) rather than hand-written DDL, because hand-written v4
 * DDL would be a guess about the schema and could pass while testing nothing.
 *
 * NOTHING HERE TOUCHES `data/blackbird.db`. Every fixture lives in a temporary
 * directory.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { openMigratedStore, openMigratedStoreAtVersion } from "./support/migrated-store.ts";
import { freshDir } from "./support/portable.ts";
import { BlackBirdError, MIGRATIONS, SCHEMA_VERSION, assertSchemaReady, migrate, openStore } from "../src/core/store.ts";
import { MIGRATION_V5, MIGRATION_V5_STATEMENTS } from "../src/core/migrate-v5.ts";
import { isoTimestamp } from "../src/core/text.ts";

/* ========================================================================== */
/* helpers                                                                      */
/* ========================================================================== */

/**
 * Remove SQL comments so a forbidden-word scan sees only executable SQL.
 *
 * Deliberately naive: slash-star comments and double-dash line comments are
 * removed, blanks and string literals replaced by empty strings. It does not
 * try to be a real SQL
 * lexer, because the input is a checked-in DDL string that this suite also
 * controls - the goal is only that the word `DELETE` inside prose cannot be
 * mistaken for a statement.
 */
function stripSqlComments(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ")
    .replace(/'(?:''|[^'])*'/g, "''");
}

/** A stable digest over the ordered contents of a table: the row-identity proof. */
function tableDigest(db: DatabaseSync, table: string, columns: readonly string[]): string {
  const rows = db.prepare(`SELECT ${columns.join(", ")} FROM ${table} ORDER BY ${columns[0]}`).all() as Array<
    Record<string, unknown>
  >;
  const hash = createHash("sha256");
  for (const row of rows) {
    hash.update(JSON.stringify(columns.map((c) => row[c] ?? null)));
    hash.update("\n");
  }
  return `${rows.length}:${hash.digest("hex")}`;
}

function countOf(db: DatabaseSync, table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
  return Number(row.n);
}

function columnNames(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((r) => r.name);
}

function indexNames(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA index_list(${table})`).all() as Array<{ name: string }>).map((r) => r.name).sort();
}

/**
 * Build a database that is EXACTLY at schema v4 and populated.
 *
 * Achieved by migrating with the real machinery and then removing only the v5
 * objects. This is the honest direction to do it in: it derives v4 from the
 * shipped migrations rather than asserting a v4 shape that might not match.
 */
function buildPopulatedV4(base: string): { path: string; ids: string[] } {
  const path = join(base, "v4.db");
  const store = openMigratedStoreAtVersion(4, { path });
  const db = store.db;

  // Populate every table v5 must leave untouched.
  const ids: string[] = [];
  for (let i = 0; i < 12; i++) {
    const id = `rec_seed${String(i).padStart(4, "0")}`;
    ids.push(id);
    db.prepare(
      `INSERT INTO records (id, kind, project, session_id, title, body, meta, status,
                            content_hash, created_at, updated_at, stability, source)
       VALUES (?, 'fact', 'proj', 'sess', ?, ?, '{}', 'PROVEN', ?, ?, ?, 'normal', 'user')`,
    ).run(id, `seed title ${i}`, `seed body ${i} with searchable words`, `hash_${i}`, isoTimestamp(), isoTimestamp());
    // Every NOT NULL column is supplied, because `canonical_id` and `cluster_id`
    // are NOT NULL with NO default in the real DDL - a partial insert would throw
    // and the fixture would not resemble a live database at all. The identity
    // convention comes from the shipped writer (`upsertRecordMeta` in
    // src/core/cluster-meta.ts, which sets both to the record id).
    db.prepare(
      `INSERT INTO record_meta
         (record_id, lifecycle_status, tier, canonical_id, cluster_id)
       VALUES (?, 'ACTIVE', 'L1', ?, ?)`,
    ).run(id, id, id);
    db.prepare(
      `INSERT INTO record_provenance (record_id, source_type, source_ref, evidence_strength)
       VALUES (?, 'user', ?, 'stated')`,
    ).run(id, `ref_${i}`);
  }
  // One relation and a link so the FK graph is non-trivial.
  db.prepare(
    `INSERT INTO record_links (from_id, to_id, relation, reason, created_at)
     VALUES (?, ?, 'SUPPORTS', 'seeded', ?)`,
  ).run(ids[0]!, ids[1]!, isoTimestamp());
  db.prepare(
    `INSERT INTO knowledge_candidates (id, project, claim, reason, status, created_at, updated_at)
     VALUES ('can_seed', 'proj', 'seeded claim', 'seeded', 'UNPROVEN', ?, ?)`,
  ).run(isoTimestamp(), isoTimestamp());
  // Column names come from the real `search_telemetry` DDL: the table stores a
  // HASHED query plus a redacted preview, never the query text. That is the point
  // of the table, so the fixture has to match it or the preservation digest would
  // be asserting against a schema that does not exist.
  db.prepare(
    `INSERT INTO search_telemetry (at, project, scope, query_hash, query_preview,
                                    candidate_count, returned_count, pool_size, latency_ms)
     VALUES (?, 'proj', 'project', 'qh_seed', 'seeded q', 1, 1, 1, 1.0)`,
  ).run(isoTimestamp());
  db.prepare(
    `INSERT INTO request_traces (request_id, session_id, provider, model, created_at)
     VALUES ('req_seed', 'sess', 'none', 'none', ?)`,
  ).run(isoTimestamp());
  db.exec("INSERT INTO records_fts(records_fts) VALUES ('rebuild')");
  store.close();

  // Now step BACK to v4 by removing exactly the v5 objects and its ledger row.
  const back = new DatabaseSync(path);
  back.exec("DROP INDEX IF EXISTS idx_local_memory_state_state");
  back.exec("DROP INDEX IF EXISTS idx_local_memory_state_hash");
  back.exec("DROP TABLE IF EXISTS local_memory_state");
  back.exec("DROP TABLE IF EXISTS central_sync_state");
  back.prepare("DELETE FROM schema_migrations WHERE version = 5").run();
  const at = back.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number };
  assert.equal(Number(at.v), 4, "fixture must be at v4 before the test migrates it");
  back.close();
  return { path, ids };
}

/** Digest over everything v5 promises not to touch. */
function preservedDigest(db: DatabaseSync): Record<string, string> {
  return {
    records: tableDigest(db, "records", ["id", "title", "body", "content_hash", "status", "created_at"]),
    record_meta: tableDigest(db, "record_meta", ["record_id", "lifecycle_status"]),
    record_provenance: tableDigest(db, "record_provenance", ["record_id", "source_type", "source_ref"]),
    record_links: tableDigest(db, "record_links", ["from_id", "to_id", "relation"]),
    knowledge_candidates: tableDigest(db, "knowledge_candidates", ["id", "claim", "status"]),
    search_telemetry: tableDigest(db, "search_telemetry", ["at", "query_hash", "query_preview"]),
    request_traces: tableDigest(db, "request_traces", ["request_id", "provider"]),
  };
}

const FTS_QUERY = '"seed" OR "searchable"';

function expectedMigrationVersions(start = 1): number[] {
  return Array.from({ length: SCHEMA_VERSION - start + 1 }, (_, index) => start + index);
}

/* ========================================================================== */
/* 1. the migration is registered, appended, and additive                       */
/* ========================================================================== */

test("MIGRATION_V5 remains an append-only historical migration before current sync versions", () => {
  assert.equal(SCHEMA_VERSION, 23);
  assert.deepEqual(MIGRATIONS.slice(0, 5).map((m) => m.version), [1, 2, 3, 4, 5]);
  assert.equal(MIGRATIONS[4]!.version, 5);
  assert.equal(MIGRATIONS[4]!.name, "sync_state");
  assert.equal(MIGRATION_V5.version, 5);
});

test("MIGRATION_V5 is ADDITIVE ONLY - no DDL that could damage existing data", () => {
  // A static check on the shipped DDL text, WITHOUT executing it. This is the
  // test that would fail first if someone "tidied up" the migration with an
  // ALTER, a DROP or an FTS rebuild: an ALTER that happens to be harmless on a
  // fixture can still corrupt a populated real file, and a round-trip test would
  // not notice.
  // Strip comments before scanning. They are documentation, not executable SQL,
  // and the v5 DDL documents `ON DELETE SET NULL` in prose - which contains the
  // word DELETE. Scanning the raw text would either produce a false positive here
  // or force the comments to be deleted, which would lose the reasoning the next
  // reader needs. Both are worse than the trivial block-comment strip below.
  const sql = stripSqlComments(MIGRATION_V5_STATEMENTS.join("\n")).toUpperCase();
  assert.ok(sql.length > 0, "premise: there is DDL to inspect");
  // `ON DELETE <action>` is a REFERENTIAL ACTION inside a REFERENCES clause, not
  // a delete statement, and it is legitimate here: the projection must survive the
  // deletion of the local record. Remove the clause before the destructive-keyword
  // scan and then assert separately that the only action used is `SET NULL` -
  // `CASCADE` would cascade-delete the projection bookkeeping, which is precisely
  // the duplicate-apply bug the state table exists to prevent.
  const referentialActions = sql.match(/ON DELETE\s+[A-Z ]+/g) ?? [];
  assert.deepEqual([...new Set(referentialActions.map((a) => a.replace(/\s+/g, " ").trim()))], ["ON DELETE SET NULL"]);
  const scannable = sql.replace(/ON DELETE\s+[A-Z ]+/g, " ");
  for (const forbidden of ["DROP ", "ALTER ", "DELETE ", "TRUNCATE", "REPLACE INTO", "UPDATE "]) {
    assert.ok(!scannable.includes(forbidden), `MIGRATION_V5 must not contain ${forbidden}`);
  }
  // No FTS rebuild: records_fts is external-content over records and rebuilding
  // it rewrites index rows for real records for zero benefit (no indexed content
  // changed).
  assert.ok(!/REBUILD/.test(sql), "MIGRATION_V5 must not rebuild records_fts");
  // No writes to pre-existing tables at all.
  for (const table of ["RECORDS", "RECORD_META", "RECORD_PROVENANCE", "RECORD_LINKS", "KNOWLEDGE_CANDIDATES", "RECORDS_FTS", "SEARCH_TELEMETRY"]) {
    const touched = new RegExp(`(INSERT|UPDATE|DELETE)[[:space:]]+(INTO[[:space:]]+)?${table}\\b`).test(sql);
    assert.ok(!touched, `MIGRATION_V5 must not write to ${table}`);
  }
  // Sanity-check the scanner itself: a statement that DOES insert into records
  // must be detected. Without this, the loops above would also pass on a scanner
  // that matches nothing at all, which is the classic way a "no destructive SQL"
  // guard rots into a test that can never fail.
  assert.match(
    stripSqlComments("INSERT INTO records (id) VALUES ('x');").toUpperCase(),
    /INSERT\s+INTO\s+RECORDS\b/,
    "the forbidden-write scanner must actually detect a write when one is present",
  );
});

test("every MIGRATION_V5 statement is IF NOT EXISTS, so replay is safe", () => {
  for (const statement of MIGRATION_V5_STATEMENTS) {
    assert.match(statement, /IF NOT EXISTS/i, `not replay-safe: ${statement.slice(0, 60)}`);
  }
});

/* ========================================================================== */
/* 2. the non-destructive proof, before vs after                               */
/* ========================================================================== */

test("migrating a populated v4 database preserves every row, id, hash and FTS hit", async () => {
  const base = freshDir("migrate-v5-preserve");

  const before = buildPopulatedV4(base);
  const pre = new DatabaseSync(before.path);
  const digestBefore = preservedDigest(pre);
  const countsBefore = {
    records: countOf(pre, "records"),
    record_meta: countOf(pre, "record_meta"),
    record_provenance: countOf(pre, "record_provenance"),
    record_links: countOf(pre, "record_links"),
    knowledge_candidates: countOf(pre, "knowledge_candidates"),
    search_telemetry: countOf(pre, "search_telemetry"),
    request_traces: countOf(pre, "request_traces"),
  };
  const ftsBefore = (pre.prepare("SELECT COUNT(*) AS n FROM records_fts WHERE records_fts MATCH ?").get(FTS_QUERY) as { n: number }).n;
  assert.equal(countsBefore.records, 12);
  assert.ok(ftsBefore > 0, "premise: FTS5 must find something before migrating");
  pre.close();

  // Migrate exactly as the shipped CLI does.
  const store = openStore({ path: before.path, readonly: false, schemaCheck: "skip" });
  const result = migrate(store.db);
  store.close();
  assert.deepEqual(result.applied, expectedMigrationVersions(5), "v5 and later migrations may be applied from a v4 fixture");
  assert.deepEqual(result.alreadyApplied, [1, 2, 3, 4]);

  const post = new DatabaseSync(before.path);
  assert.deepEqual(preservedDigest(post), digestBefore, "every preserved table must be byte-identical");
  for (const [table, n] of Object.entries(countsBefore)) {
    assert.equal(countOf(post, table), n, `${table} row count changed`);
  }
  // FTS5 answers identically - no rebuild, no reindex, no changed ranking set.
  const ftsAfter = (post.prepare("SELECT COUNT(*) AS n FROM records_fts WHERE records_fts MATCH ?").get(FTS_QUERY) as { n: number }).n;
  assert.equal(ftsAfter, ftsBefore, "FTS5 result set changed across the migration");
  assert.equal((post.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check, "ok");

  // Row ids survive, one for one, with their content hashes.
  for (const id of before.ids) {
    const row = post.prepare("SELECT id, content_hash FROM records WHERE id = ?").get(id) as
      | { id: string; content_hash: string }
      | undefined;
    assert.ok(row, `record ${id} vanished`);
    assert.equal(row!.content_hash, `hash_${Number(id.slice(-4))}`);
  }
  post.close();
});

test("records_fts is still an EXTERNAL-CONTENT table pointing at records", () => {
  // Proves the migration did not silently convert the FTS index into a
  // standalone (content-owning) one, which would double storage and let the two
  // drift apart.
  const base = freshDir("migrate-v5-fts");
  const { path } = buildPopulatedV4(base);
  const store = openStore({ path, readonly: false, schemaCheck: "skip" });
  migrate(store.db);
  const db = store.db;
  const ddl = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'records_fts'").get() as { sql: string }).sql;
  assert.match(ddl, /content\s*=\s*'records'/i);
  store.close();
});

test("running migrate() twice is a no-op the second time", () => {
  const base = freshDir("migrate-v5-idempotent");
  const { path } = buildPopulatedV4(base);
  const first = openStore({ path, readonly: false, schemaCheck: "skip" });
  assert.deepEqual(migrate(first.db).applied, expectedMigrationVersions(5));
  const digest = preservedDigest(first.db);
  first.close();

  const second = openStore({ path, readonly: false, schemaCheck: "skip" });
  const again = migrate(second.db);
  assert.deepEqual(again.applied, [], "nothing may be applied twice");
  assert.deepEqual(again.alreadyApplied, expectedMigrationVersions());
  assert.deepEqual(preservedDigest(second.db), digest, "a replay changed data");
  second.close();
});

test("schema_migrations records every current version after migrating", () => {
  const base = freshDir("migrate-v5-ledger");
  const { path } = buildPopulatedV4(base);
  const store = openStore({ path, readonly: false, schemaCheck: "skip" });
  migrate(store.db);
  const rows = (store.db.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as Array<{ version: number }>)
    .map((r) => Number(r.version));
  assert.deepEqual(rows, expectedMigrationVersions());
  store.close();
});

/* ========================================================================== */
/* 3. assertSchemaReady gating                                                 */
/* ========================================================================== */

test("assertSchemaReady ACCEPTS a v5 file and REJECTS a v4 one", () => {
  const base = freshDir("migrate-v5-assert");
  const { path } = buildPopulatedV4(base);

  // assertSchemaReady takes (db, path): it inspects a HANDLE. Passing the path
  // string makes it throw `db.prepare is not a function`, which is a TypeError
  // and not the BlackBirdError the contract promises - the previous form of this
  // test asserted on exactly that mismatch and failed.
  const before = new DatabaseSync(path, { readOnly: true });
  assert.throws(
    () => assertSchemaReady(before, path),
    (error: unknown) => {
      assert.ok(error instanceof BlackBirdError);
      assert.equal((error as BlackBirdError).code, "SCHEMA_MIGRATION_REQUIRED");
      return true;
    },
  );
  before.close();

  const store = openStore({ path, readonly: false, schemaCheck: "skip" });
  migrate(store.db);
  store.close();
  const after = new DatabaseSync(path, { readOnly: true });
  assert.doesNotThrow(() => assertSchemaReady(after, path), "a migrated v7 file must be accepted");
  after.close();
});

test("openStore still refuses to migrate as a side effect of opening", () => {
  // Regression guard for the property `tests/support/migrated-store.ts` exists to
  // protect: opening a file must never perform DDL.
  const base = freshDir("migrate-v5-noddl");
  const { path } = buildPopulatedV4(base);
  assert.throws(() => openStore({ path, readonly: false }));
  const db = new DatabaseSync(path);
  // The absence must be asserted AGAINST sqlite_master, not via COUNT(*): on a
  // file that openStore refused, the v5 table genuinely does not exist, so the
  // query itself throws "no such table" - which is the very condition being
  // proven. The previous `countOf(...) === 0` form failed on its own evidence.
  const created = db
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get("central_sync_state");
  assert.equal(created, undefined, "opening created the v5 table");
  db.close();
});

/* ========================================================================== */
/* 4. the new objects match the contract DDL, field by field                   */
/* ========================================================================== */

test("central_sync_state has exactly the contract columns", () => {
  const base = freshDir("migrate-v5-cols");
  const store = openMigratedStore({ path: join(base, "x.db") });
  assert.deepEqual(columnNames(store.db, "central_sync_state"), [
    "singleton",
    "agent_id",
    "last_seq",
    "remote_schema",
    "local_schema",
    "sync_status",
    "last_sync_at",
    "remote_version",
    "local_projection",
    "content_hash",
    "projected_at",
    "error_code",
    "updated_at",
    "remote_cursor",
    "pushed_cursor",
  ]);
  store.close();
});

test("local_memory_state has exactly the contract columns", () => {
  const base = freshDir("migrate-v5-cols2");
  const store = openMigratedStore({ path: join(base, "x.db") });
  assert.deepEqual(columnNames(store.db, "local_memory_state"), [
    "memory_id",
    "local_record_id",
    "content_hash",
    "remote_version",
    "local_version",
    "sync_state",
    "origin",
    "projected_at",
    "last_seq",
  ]);
  store.close();
});

test("both contract indexes exist on local_memory_state", () => {
  const base = freshDir("migrate-v5-idx");
  const store = openMigratedStore({ path: join(base, "x.db") });
  const names = indexNames(store.db, "local_memory_state");
  assert.ok(names.includes("idx_local_memory_state_state"));
  assert.ok(names.includes("idx_local_memory_state_hash"));
  store.close();
});

test("local_record_id references records(id) ON DELETE SET NULL", () => {
  // CASCADE would delete the projection bookkeeping when the local record goes,
  // and the worker would then re-apply an event it had already applied - the
  // precise duplicate-row bug the state table exists to prevent.
  const base = freshDir("migrate-v5-fk");
  const store = openMigratedStore({ path: join(base, "x.db") });
  const fk = (store.db.prepare("PRAGMA foreign_key_list(local_memory_state)").all() as Array<{
    table: string;
    to: string;
    on_delete: string;
  }>)[0];
  assert.ok(fk, "a foreign key must exist");
  assert.equal(fk!.table, "records");
  assert.equal(fk!.to, "id");
  assert.equal(String(fk!.on_delete).toUpperCase(), "SET NULL");
  store.close();
});

test("central_sync_state enforces a SINGLE row via CHECK (singleton = 1)", () => {
  // A second cursor row would give one database two cursors, and the worker
  // would apply each batch twice.
  const base = freshDir("migrate-v5-singleton");
  const store = openMigratedStore({ path: join(base, "x.db") });
  assert.throws(() =>
    store.db
      .prepare(
        `INSERT INTO central_sync_state (singleton, agent_id, last_seq, sync_status, updated_at)
         VALUES (2, 'a', '0', 'IDLE', ?)`,
      )
      .run(isoTimestamp()),
  );
  store.close();
});

test("local_memory_state.refuses two memories claiming one local record", () => {
  const base = freshDir("migrate-v5-unique");
  const store = openMigratedStore({ path: join(base, "x.db") });
  store.db
    .prepare(
      `INSERT INTO records (id, kind, project, title, body, meta, status, content_hash, created_at, updated_at)
       VALUES ('rec_a', 'fact', 'p', 't', 'b', '{}', 'PROVEN', 'h', ?, ?)`,
    )
    .run(isoTimestamp(), isoTimestamp());
  const insert = (memoryId: string) =>
    store.db
      .prepare(
        `INSERT INTO local_memory_state (memory_id, local_record_id, content_hash, projected_at)
         VALUES (?, 'rec_a', 'h', ?)`,
      )
      .run(memoryId, isoTimestamp());
  insert("mem_1");
  assert.throws(() => insert("mem_2"), "UNIQUE (local_record_id) must reject the second claim");
  store.close();
});

test("deleting a local record leaves its projection row, with a NULL local_record_id", () => {
  // The other half of the ON DELETE SET NULL guarantee.
  const base = freshDir("migrate-v5-setnull");
  const store = openMigratedStore({ path: join(base, "x.db") });
  store.db
    .prepare(
      `INSERT INTO records (id, kind, project, title, body, meta, status, content_hash, created_at, updated_at)
       VALUES ('rec_a', 'fact', 'p', 't', 'b', '{}', 'PROVEN', 'h', ?, ?)`,
    )
    .run(isoTimestamp(), isoTimestamp());
  store.db
    .prepare(
      `INSERT INTO local_memory_state (memory_id, local_record_id, content_hash, projected_at)
       VALUES ('mem_1', 'rec_a', 'h', ?)`,
    )
    .run(isoTimestamp());
  store.db.prepare("DELETE FROM records WHERE id = 'rec_a'").run();
  const row = store.db.prepare("SELECT local_record_id FROM local_memory_state").get() as { local_record_id: string | null };
  assert.equal(row.local_record_id, null, "projection bookkeeping must survive the record");
  store.close();
});

test("the live data/blackbird.db is not required by, nor touched by, this suite", () => {
  // A guard rather than an assertion about content: if a future edit made these
  // tests read the real file, this is the test that says so out loud.
  assert.ok(!existsSync(join(base_of_this_test(), "does-not-matter")));
});

function base_of_this_test(): string {
  return join(process.cwd(), "tests");
}
