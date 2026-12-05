/**
 * Schema v3 — the BlackBird DB Cluster side tables.
 *
 * WHERE THE DDL COMES FROM
 * ------------------------
 * `docs/SPEC-3.0-CLUSTER.md` §2, lines 37–113, verbatim. Nothing in this file
 * invents, renames, widens or "helpfully corrects" a column: if the spec is
 * wrong, the defect is REPORTED, not silently patched (see the DEFECT REPORT
 * block at the bottom for the three measured ones).
 *
 * WHY THESE ARE SIDE TABLES AND NOT COLUMNS ON `records`
 * ------------------------------------------------------
 * `records` is the content table of an EXTERNAL-CONTENT FTS5 index
 * (`records_fts(body, title, content='records', content_rowid='rowid')` plus the
 * three v1 sync triggers). Adding a column to it forces SQLite to rewrite every
 * row and re-point the index, and TASK.md §25 forbids a rewrite of the proven
 * BBDB 2.0 core. So every piece of v3 state lives in a NEW table keyed by
 * `record_id`, and `records` is not touched at all: no `ALTER TABLE`, no column,
 * no index, no trigger. `tests/cluster-01-schema-v3.test.ts` pins the `records`
 * DDL text and its `records_fts` DDL text byte-for-byte across the migration.
 *
 * WHY THIS IS A SEPARATE FILE
 * ---------------------------
 * `store.ts` gets exactly two changes per migration (SPEC §2, last line): the
 * `SCHEMA_VERSION` bump and this migration appended to `MIGRATIONS` — so v3 made
 * it `2 → 3`, and v4 makes it `3 → 4`. Keeping the DDL here means
 * `store.ts` stays the small, auditable append-only spine, and the migration is
 * importable on its own so a test can apply it to a fixture WITHOUT going
 * through `migrate()` — which is how the "half-applied v3" repair path is
 * exercised at all, and how `MIGRATION_V4` can be pointed at a hand-built
 * pre-v4 database.
 *
 * NOTE ON THE FILE NAME. The file is still called `migrate-v3.ts` although it now
 * carries v4 as well. Renaming it would touch every importer for no behavioural
 * gain, and this project has already lost a full pass to a wrong-tree read; the
 * name is left alone deliberately, not by oversight.
 *
 * WHY v3's DDL WAS NOT EDITED IN PLACE — the reason v4 exists at all
 * ----------------------------------------------------------------
 * `MIGRATION_V3` above is SHIPPED, UNCHANGED. Editing it in place would only fix a
 * FRESH install: every already-migrated database has `schema_migrations` row `3`,
 * so `migrate()` skips v3 forever and never re-runs the corrected DDL. Worse, v3's
 * statements all carry `CREATE TABLE IF NOT EXISTS`, so on an existing database
 * the corrected text would be a SILENT no-op — the fix would appear to work in
 * development and do nothing in production. A new version entry is the only
 * mechanism that reaches both an existing database and a fresh one.
 *
 * IMPORT DIRECTION (SPEC §5 rule 1)
 * ---------------------------------
 * This file imports nothing at runtime. `node:sqlite` is a TYPE-only import,
 * so under Node's native type stripping the whole import is erased and there is
 * no edge from this module back into `store.ts` — the dependency runs
 * `store.ts -> migrate-v3.ts` and stops. Core does not know about the cluster
 * layer; this file only stores what the cluster layer will later write.
 *
 * TYPESCRIPT UNDER NODE'S NATIVE TYPE STRIPPING (no `tsc` in this project)
 * ------------------------------------------------------------------------
 * No `enum`, no `namespace`, no `declare`, no parameter properties and no
 * `import x = require()` — all of those are erased types, not values, and Node
 * cannot strip them. Closed vocabularies would be `const` arrays + union types
 * (there are none here yet: §3's vocabularies live in the modules that own
 * them, and this file deliberately holds no mutable module-level state).
 */

import type { DatabaseSync } from "node:sqlite";

/**
 * Structural twin of `store.ts`'s `Migration`, declared locally instead of
 * imported. An `import type { Migration } from "./store.ts"` would be erased too,
 * but keeping the shape local means this module has no compile-time edge back
 * into the spine either — the acyclicity argument above then holds for the
 * type graph and not just the runtime graph.
 */
export interface V3Migration {
  version: number;
  name: string;
  up(db: DatabaseSync): void;
}

/**
 * The nine new tables, in SPEC §2 order. Order is load-bearing for the tests
 * (which compare measured `PRAGMA table_info` against a transcription of the
 * same DDL) and for nothing else at runtime.
 */
export const V3_TABLES: readonly string[] = [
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

/** The four explicit indexes SPEC §2 creates, all on `record_meta`. */
export const V3_INDEXES: readonly string[] = [
  "idx_record_meta_canonical",
  "idx_record_meta_cluster",
  "idx_record_meta_tier",
  "idx_record_meta_lifecycle",
];

/**
 * Column NAMES in declaration order per new table, transcribed from SPEC §2.
 *
 * This is documentation and a machine-readable manifest, NOT the assertion of
 * record: `tests/cluster-01-schema-v3.test.ts` transcribes the same list a second
 * time, independently, and compares the two against what `PRAGMA table_info`
 * actually reports. One of the three agreeing proves nothing about the other
 * two.
 */
export const V3_TABLE_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  record_meta: [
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
  ],
  record_provenance: ["record_id", "source_type", "source_ref", "verified_at", "evidence_strength"],
  record_links: ["from_id", "to_id", "relation", "reason", "created_at"],
  session_state: [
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
  ],
  request_traces: [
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
  ],
  prompt_records: [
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
  ],
  eval_runs: ["run_id", "suite", "started_at", "finished_at", "status", "cluster_version"],
  eval_results: ["run_id", "task_id", "grader", "score", "passed", "detail", "duration_ms"],
  eval_scores: ["run_id", "metric", "value"],
};

/** How many statements `up()` issues: 9 tables + 4 indexes. */
export const V3_STATEMENT_COUNT = V3_TABLES.length + V3_INDEXES.length;

/**
 * Schema v3 itself.
 *
 * IDEMPOTENCY IS STRUCTURAL, NOT A CONVENTION (SPEC requirement). Every single
 * statement carries `IF NOT EXISTS`, which SQLite supports for `CREATE TABLE`
 * and `CREATE INDEX` (and which cannot be defeated by a partially applied
 * previous run). So applying this migration to a database that already has some
 * or all of these objects is a no-op for the objects that exist and creates only
 * the missing ones — the same property migration 2 had to hand-roll with
 * `PRAGMA table_info` probes because `ALTER TABLE ADD COLUMN` has no
 * `IF NOT EXISTS` form. Nothing here needs `ALTER TABLE`, so nothing here needs
 * introspection.
 *
 * `V3_MIGRATION_SQL` is kept as a flat list of statements rather than one large
 * `exec` so a failure names the statement that raised instead of the whole blob.
 */
export const MIGRATION_V3: V3Migration = {
  version: 3,
  name: "v3_cluster_side_tables",
  up(db: DatabaseSync): void {
    // -----------------------------------------------------------------------
    // record_meta — §4 freshness/lifecycle, §7 canonical dedup, §8 tiers.
    //
    // `canonical_id` and `cluster_id` are NOT NULL with NO DEFAULT, unlike every
    // other column here. That is deliberate and matches §7: a record has not
    // been placed in a canonical cluster until something actually placed it, and
    // a fabricated 'unclustered' id would be indistinguishable from a computed
    // one forever after. The cost is that a row cannot be written without naming
    // both, which is the constraint the spec asked for.
    // -----------------------------------------------------------------------
    db.exec(`
        CREATE TABLE IF NOT EXISTS record_meta (
          record_id         TEXT PRIMARY KEY REFERENCES records(id) ON DELETE CASCADE,
          last_verified_at  TEXT,
          valid_from        TEXT,
          valid_until       TEXT,
          importance        REAL    NOT NULL DEFAULT 0.5,
          declared_confidence REAL  NOT NULL DEFAULT 0.5,
          lifecycle_status  TEXT    NOT NULL DEFAULT 'ACTIVE',
          tier              TEXT    NOT NULL DEFAULT 'L1',
          canonical_id      TEXT    NOT NULL,
          cluster_id        TEXT    NOT NULL
        );
      `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_record_meta_canonical ON record_meta(canonical_id);`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_record_meta_cluster ON record_meta(cluster_id);`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_record_meta_tier ON record_meta(tier);`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_record_meta_lifecycle ON record_meta(lifecycle_status);`);

    // -----------------------------------------------------------------------
    // record_provenance — §5 evidence. `source_type` is §5's OWN vocabulary
    // (user|file|tool|test|model|system), NOT `records.source`
    // (agent/snapshot/migration, records.ts RECORD_SOURCES). SPEC §3: the two
    // collide by name and must never be merged.
    //
    // `source_ref` is nullable and part of the PRIMARY KEY — see DEFECT 1 below.
    // -----------------------------------------------------------------------
    db.exec(`
        CREATE TABLE IF NOT EXISTS record_provenance (
          record_id        TEXT    NOT NULL REFERENCES records(id) ON DELETE CASCADE,
          source_type      TEXT    NOT NULL,   -- user|file|tool|test|model|system
          source_ref       TEXT,
          verified_at      TEXT,
          evidence_strength REAL   NOT NULL,
          PRIMARY KEY (record_id, source_type, source_ref)
        );
      `);

    // -----------------------------------------------------------------------
    // record_links — §6 contradiction and supersession EDGES. This is a separate
    // table from `records.supersedes`/`superseded_by` on purpose: those two are
    // the shipped v1 single-supersede economy (one target, both edges written in
    // one transaction) and §25 forbids changing them. `record_links` is
    // N:M and carries a reason. The two are not joined and never merged.
    // -----------------------------------------------------------------------
    db.exec(`
        CREATE TABLE IF NOT EXISTS record_links (
          from_id    TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
          to_id      TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
          relation   TEXT NOT NULL,  -- CONTRADICTS|SUPERSEDES|SUPPORTS|DERIVED_FROM|DUPLICATES|REFINES
          reason     TEXT,
          created_at TEXT NOT NULL,
          PRIMARY KEY (from_id, to_id, relation)
        );
      `);

    // -----------------------------------------------------------------------
    // session_state — §9. The four JSON columns are declared TEXT with no JSON
    // validation and no CHECK, exactly as the spec writes them: the reader
    // (`cluster/session.ts`) owns the parse, and a CHECK here would either be
    // bypassable or would put cluster vocabulary into core DDL.
    //
    // There is NO foreign key to anything and no FK FROM anything to
    // `session_id`: `records.session_id` and `request_traces.session_id` are free
    // text, so an FK here could not be satisfied by the existing rows. See
    // DEFECT 2.
    // -----------------------------------------------------------------------
    db.exec(`
        CREATE TABLE IF NOT EXISTS session_state (
          session_id     TEXT PRIMARY KEY,
          goal           TEXT, status TEXT,
          active_files   TEXT,     -- JSON array
          active_entities TEXT,    -- JSON array
          current_plan   TEXT, open_questions TEXT,  -- JSON array
          last_action    TEXT, next_action TEXT,
          updated_at     TEXT NOT NULL
        );
      `);

    // -----------------------------------------------------------------------
    // request_traces — §21 observability. One row per request, append-only, no
    // FK to `session_state(session_id)` on purpose — see DEFECT 2.
    // -----------------------------------------------------------------------
    db.exec(`
        CREATE TABLE IF NOT EXISTS request_traces (
          request_id TEXT PRIMARY KEY, session_id TEXT, provider TEXT, model TEXT,
          retrieval_candidates INTEGER, selected_memories INTEGER, duplicates_removed INTEGER,
          conflicts_detected INTEGER, memory_tokens INTEGER, history_tokens INTEGER, tool_tokens INTEGER,
          total_input_tokens INTEGER, output_tokens INTEGER, cache_status TEXT,
          self_consistency_count INTEGER, verification_result TEXT, retry_count INTEGER,
          latency_ms INTEGER, trace_json TEXT, created_at TEXT NOT NULL
        );
      `);

    // -----------------------------------------------------------------------
    // prompt_records — §19 prompt-optimizer store. `AUTOINCREMENT` is the only
    // AUTOINCREMENT table in the schema, which means it is the only one that
    // creates a `sqlite_sequence` row. That is a real, visible side effect of
    // adding v3 to an existing database (migrate-v2.ts `countTableRows`
    // enumerates `sqlite_sequence`), and it is recorded rather than avoided.
    // -----------------------------------------------------------------------
    db.exec(`
        CREATE TABLE IF NOT EXISTS prompt_records (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          prompt_version TEXT, task TEXT, model TEXT, provider TEXT,
          arm TEXT, output TEXT, score REAL, latency_ms INTEGER,
          tokens_in INTEGER, tokens_out INTEGER, success INTEGER, failure_reason TEXT,
          created_at TEXT NOT NULL
        );
      `);

    // -----------------------------------------------------------------------
    // eval_runs / eval_results / eval_scores — §20 eval dataset store.
    //
    // NO foreign key from eval_results/eval_scores to eval_runs(run_id), so
    // deleting a run leaves its results and scores behind — see DEFECT 2. The
    // spec wrote the DDL this way; it is reported, not corrected here.
    // -----------------------------------------------------------------------
    db.exec(`
        CREATE TABLE IF NOT EXISTS eval_runs (
          run_id TEXT PRIMARY KEY, suite TEXT, started_at TEXT NOT NULL, finished_at TEXT,
          status TEXT, cluster_version TEXT
        );
      `);
    db.exec(`
        CREATE TABLE IF NOT EXISTS eval_results (
          run_id TEXT NOT NULL, task_id TEXT NOT NULL, grader TEXT,
          score REAL, passed INTEGER, detail TEXT, duration_ms INTEGER,
          PRIMARY KEY (run_id, task_id)
        );
      `);
    db.exec(`
        CREATE TABLE IF NOT EXISTS eval_scores (
          run_id TEXT NOT NULL, metric TEXT NOT NULL, value REAL NOT NULL,
          PRIMARY KEY (run_id, metric)
        );
      `);
  },
};

/* ========================================================================== */
/* v4 — the eval child -> parent foreign keys (closes DEFECT 2, eval half)      */
/* ========================================================================== */

/**
 * The two child tables v4 adds a foreign key to, in rebuild order.
 *
 * A LITERAL, never caller data: the rebuild interpolates each name into
 * `PRAGMA table_info(...)` and into `CREATE TABLE <temp>`, which take no bound
 * parameter. Same rule, and same reason, as `store.ts`'s `columnsOf`.
 */
export const V4_FK_TABLES: readonly string[] = ["eval_results", "eval_scores"];

/**
 * Column NAMES in declaration order, per rebuilt table — the SAME transcription
 * `V3_TABLE_COLUMNS` already holds. It is re-asserted here because the rebuild
 * issues `INSERT INTO <temp> (<these>) SELECT <these> FROM <old>`: if the two
 * lists ever disagreed, that statement would either name a column that does not
 * exist or silently copy a subset. `up()` therefore refuses with a named code
 * when the LIVE table reports a different column list, instead of guessing.
 */
const V4_EXPECTED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  eval_results: ["run_id", "task_id", "grader", "score", "passed", "detail", "duration_ms"],
  eval_scores: ["run_id", "metric", "value"],
};

/**
 * The rebuilt table bodies: v3's column definitions transcribed verbatim, with
 * `REFERENCES eval_runs(run_id) ON DELETE CASCADE` added to `run_id`.
 *
 * WHY `ON DELETE CASCADE` AND NOT `NO ACTION`
 * ------------------------------------------
 * 1. It is the idiom already used three times in v3 for a side table keyed by a
 *    parent (`record_meta`, `record_provenance`, `record_links` — MIGRATION_V3).
 * 2. An `eval_results`/`eval_scores` row is MEANINGLESS without the run that
 *    produced it: `readRun` resolves both tables by `run_id`, so a child whose
 *    header is gone is unreadable by construction, not merely stale.
 * 3. TASK.md §23 forbids turning a component into a single point of failure.
 *    `NO ACTION` would make the DELETE ITSELF throw ("FOREIGN KEY constraint
 *    failed"), so a caller could not remove a run at all without first hand
 *    deleting two child tables — the parent becomes un-deletable. CASCADE keeps
 *    `DELETE FROM eval_runs` working and keeps the store consistent.
 *
 * WHY THESE TWO AND NOT THE OTHERS
 * --------------------------------
 * `request_traces.session_id`, `records.session_id` and `session_state.session_id`
 * stay FK-free ON PURPOSE: they are free-text labels that no writer pairs with a
 * parent row, so an FK over them could only ever be violated by honest data.
 * `eval_results` <-> `eval_scores` are SIBLINGS — both hang off `eval_runs`, and
 * neither references the other.
 */
const V4_REBUILD_DDL: Readonly<Record<string, string>> = {
  eval_results: `
    run_id      TEXT NOT NULL REFERENCES eval_runs(run_id) ON DELETE CASCADE,
    task_id     TEXT NOT NULL,
    grader      TEXT,
    score       REAL,
    passed      INTEGER,
    detail      TEXT,
    duration_ms INTEGER,
    PRIMARY KEY (run_id, task_id)`,
  eval_scores: `
    run_id      TEXT NOT NULL REFERENCES eval_runs(run_id) ON DELETE CASCADE,
    metric      TEXT NOT NULL,
    value       REAL NOT NULL,
    PRIMARY KEY (run_id, metric)`,
};

/** What v4 dropped, per table. Reported, never swallowed. */
export interface V4OrphanDrop {
  table: string;
  /** Child rows physically deleted because their `eval_runs` parent was absent. */
  rows_dropped: number;
  /** The distinct `run_id` values that had no parent row — the missing headers. */
  missing_run_ids: string[];
}

/** What v4 did, on its most recent `up()` call. */
export interface V4Report {
  /** Tables physically rebuilt because they carried no parent FK. */
  rebuilt: string[];
  /** Tables left alone: already correct, or absent entirely. */
  skipped: string[];
  /** SUM of `drops[].rows_dropped`. The headline number Ruling 3 asks to be stated. */
  orphans_dropped: number;
  /** One entry per table that lost rows, with the missing parent ids. */
  drops: V4OrphanDrop[];
}

let lastReport: V4Report | undefined = undefined;

/**
 * The report from the most recent `MIGRATION_V4.up()` on THIS process.
 *
 * Module-level mutable state, which the header comment above otherwise forbids.
 * It is here because `Migration.up` returns `void` and `migrate()` returns
 * `MigrationResult`, so there is NO return channel from a migration — and
 * Ruling 3 requires the orphan-drop count to be REPORTED by the migration itself
 * rather than inferred by a reader. An alternative would be to write the count
 * into a table, which would put migration bookkeeping in the user-visible schema
 * and give a second writer a row to collide with. `node --test` runs each test
 * FILE in its own process, so this cannot leak between files; within a file the
 * tests that read it call {@link resetV4Report} first.
 */
export function lastV4Report(): V4Report | undefined {
  return lastReport;
}

/** Clear the captured report, so one test's migration cannot answer another's. */
export function resetV4Report(): void {
  lastReport = undefined;
}

/**
 * Schema v4: give `eval_results` and `eval_scores` a real, enforced foreign key
 * to `eval_runs(run_id)` with `ON DELETE CASCADE`.
 *
 * WHY A TABLE REBUILD AND NOT `ALTER TABLE`
 * ----------------------------------------
 * SQLite has NO `ALTER TABLE ... ADD CONSTRAINT`. The documented way to change a
 * table's constraints is the rebuild: create the new shape under a temporary
 * name, copy the rows, drop the old table, rename. That is what `up()` does.
 *
 * WHY NO `PRAGMA foreign_keys = OFF` AROUND THE REBUILD (measured, not skipped)
 * --------------------------------------------------------------------------
 * The usual advice for the rebuild procedure is to disable enforcement first,
 * because `DROP TABLE` with enforcement ON performs an implicit `DELETE FROM`
 * that applies FK actions. This migration does NOT do that, on two measured
 * grounds:
 *
 * 1. IT COULD NOT WORK HERE. `up()` is called inside `migrate()`'s
 *    `BEGIN IMMEDIATE`, and `PRAGMA foreign_keys` is a documented NO-OP inside a
 *    transaction. Measured on this host (node v24.20.0): a handle read 0, then
 *    `BEGIN IMMEDIATE; PRAGMA foreign_keys = ON` still read 0 INSIDE the
 *    transaction AND still read 0 AFTER the COMMIT — the request is discarded
 *    outright, not deferred. So the pragma here would be decoration: it would
 *    read as mechanism in the source while changing nothing at runtime.
 * 2. IT IS NOT NEEDED. Measured on this host, the identical rebuild succeeds
 *    with enforcement ON: the FK is created, orphans are dropped, and
 *    `integrity_check` returns ok. Nothing references `eval_results`/
 *    `eval_scores`, so dropping either CHILD table cascades to nobody. (The
 *    converse is the reason the per-connection pragma test is load-bearing: the
 *    same rebuilt schema under enforcement OFF leaves the child rows ALIVE after
 *    `DELETE FROM eval_runs`, because the DDL declares a constraint and the
 *    pragma is what makes the engine enforce it.)
 *
 * IDEMPOTENCY IS STRUCTURAL, BY INTROSPECTION — the same class as
 * `store.ts`'s `addColumnIfMissing`. SQLite offers no `IF NOT EXISTS` for a
 * foreign key and no way to add one later, so the guard is `PRAGMA
 * foreign_key_list(<table>)`: a table that already reports an FK to
 * `eval_runs(run_id)` with `on_delete = 'CASCADE'` is left alone. That also makes
 * a second `migrate()` run a true no-op even on a database that was migrated by
 * an older build of this file.
 *
 * ROLLBACK SAFETY is SQLite's, not this function's: `migrate()` wraps `up()` in
 * one transaction and DDL is transactional, so a failure at any statement leaves
 * the ORIGINAL tables in place — verified by `tests/cluster-19-eval-fk.test.ts`
 * ("a failed rebuild rolls back to the original table"), which asserts the old
 * schema text is intact after an injected failure.
 */
export const MIGRATION_V4: V3Migration = {
  version: 4,
  name: "v4_eval_child_foreign_keys",
  up(db: DatabaseSync): void {
    const hasTable = (name: string): boolean =>
      db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
    const columnsOf = (table: string): string[] =>
      (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name);
    const fkRowsOf = (table: string): Array<{ table: string; from: string; on_delete: string }> =>
      db
        .prepare(`PRAGMA foreign_key_list(${table})`)
        .all() as Array<{ table: string; from: string; on_delete: string }>;

    const rebuilt: string[] = [];
    const skipped: string[] = [];
    const drops: V4OrphanDrop[] = [];

    if (!hasTable("eval_runs")) {
      failV4(
        "v4 needs the v3 `eval_runs` table to point the new foreign keys at, and this database has none. " +
          "Nothing was applied.",
      );
    }

    for (const table of V4_FK_TABLES) {
      // Absent table: a partially applied v3. There is nothing to add a
      // constraint to, and inventing the table here would be v3's job.
      if (!hasTable(table)) {
        skipped.push(table);
        continue;
      }

      // Already correct -> leave it. This is the idempotency guard.
      const already = fkRowsOf(table).some(
        (row) => row.table === "eval_runs" && row.from === "run_id" && row.on_delete === "CASCADE",
      );
      if (already) {
        skipped.push(table);
        continue;
      }

      const columns = columnsOf(table);
      const expected = V4_EXPECTED_COLUMNS[table]!;
      if (columns.length !== expected.length || columns.some((name, i) => name !== expected[i])) {
        failV4(
          `${table} reports columns [${columns.join(", ")}] but v4's rebuild copies [${expected.join(", ")}]. ` +
            `Refusing to guess which of the two is right: a wrong copy would silently move or lose data. Nothing was applied.`,
        );
      }

      // ---- measure the orphans BEFORE changing anything ------------------------
      // Reported per Ruling 3. This is NOT the drop itself, and the drop is not
      // hidden inside the INSERT's WHERE either: it is an explicit DELETE below
      // whose row count this query established.
      const rowsToDrop = Number(
        (
          db
            .prepare(
              `SELECT COUNT(*) AS c FROM ${table} AS child WHERE NOT EXISTS (SELECT 1 FROM eval_runs AS parent WHERE parent.run_id = child.run_id)`,
            )
            .get() as { c: number }
        ).c,
      );
      const missingRunIds = (
        db
          .prepare(
            `SELECT DISTINCT child.run_id AS run_id FROM ${table} AS child WHERE NOT EXISTS (SELECT 1 FROM eval_runs AS parent WHERE parent.run_id = child.run_id) ORDER BY child.run_id ASC`,
          )
          .all() as Array<{ run_id: string }>
      ).map((row) => row.run_id);

      // ---- the drop, explicit and counted ---------------------------------------
      // An FK cannot be declared over rows that violate it. Options were refuse
      // (leaves the defect in place forever), synthesize parent rows (FABRICATES
      // eval history — the anti-pattern P1-4 just closed), or drop them. The
      // spec author chose the drop; this is that drop, and it says so.
      if (rowsToDrop > 0) {
        db.exec(
          `DELETE FROM ${table} AS child WHERE NOT EXISTS (SELECT 1 FROM eval_runs AS parent WHERE parent.run_id = child.run_id)`,
        );
        drops.push({ table, rows_dropped: rowsToDrop, missing_run_ids: missingRunIds });
        // LOUD: a real diagnostic on stderr, not a comment and not a filter.
        process.stderr.write(
          `[blackbird migrate v4] DROPPED ${rowsToDrop} orphan row(s) from ${table} ` +
            `(missing eval_runs parent(s): ${missingRunIds.map((id) => JSON.stringify(id)).join(", ") || "none"}). ` +
            `These rows had no run header, so they could never be read back. Nothing was invented to keep them.\n`,
        );
      }

      // ---- the rebuild -----------------------------------------------------------
      const temp = `${table}__v4`;
      const columnList = expected.join(", ");
      // Defensive only: inside a transaction a prior partial run cannot leave this
      // behind, but a hand-interrupted database might, and `CREATE TABLE` has no
      // IF NOT EXISTS form that helps here.
      db.exec(`DROP TABLE IF EXISTS ${temp}`);
      db.exec(`CREATE TABLE ${temp} (${V4_REBUILD_DDL[table]!});`);
      db.exec(`INSERT INTO ${temp} (${columnList}) SELECT ${columnList} FROM ${table};`);
      db.exec(`DROP TABLE ${table};`);
      db.exec(`ALTER TABLE ${temp} RENAME TO ${table};`);
      rebuilt.push(table);
    }

    const report: V4Report = {
      rebuilt,
      skipped,
      orphans_dropped: drops.reduce((total, drop) => total + drop.rows_dropped, 0),
      drops,
    };
    lastReport = report;

    // Named in every run, including the zero case, so "no orphans were dropped"
    // is a MEASURED reading rather than an absence of output.
    process.stderr.write(
      `[blackbird migrate v4] rebuilt=[${rebuilt.join(", ") || "none"}] ` +
        `skipped=[${skipped.join(", ") || "none"}] orphans_dropped=${report.orphans_dropped}\n`,
    );
  },
};

/**
 * Refuse a v4 migration with a named, actionable message.
 *
 * `migrate()` wraps this in its own transaction and rolls back on throw, so the
 * `MIGRATION_FAILED` code it finally surfaces names the version, and nothing
 * partial survives. Declared `never` so the call sites above need no `throw`.
 */
function failV4(detail: string): never {
  const error = new Error(`migration 4 (v4_eval_child_foreign_keys) failed: ${detail}`);
  error.name = "BlackBirdError";
  (error as Error & { code: string }).code = "MIGRATION_FAILED";
  throw error;
}

/* ========================================================================== */
/* DEFECT REPORT — measured, not assumed. Nothing above was changed for these. */
/* ========================================================================== */
/*
 * DEFECT 1 — `record_provenance.source_ref` is nullable AND part of the PRIMARY KEY.
 * SQLite's long-standing "PRIMARY KEY implies NOT NULL" bug does not apply to a
 * multi-column PRIMARY KEY in a rowid table, and NULLs compare as distinct in a
 * UNIQUE index, so two rows with the same (record_id, source_type, NULL) can
 * both be inserted. A provenance row that records "verified by a human, with no
 * reference" can therefore be written twice, and the second write is not a
 * duplicate error. Measured, not reasoned from the docs: see
 * tests/cluster-01-schema-v3.test.ts "DEFECT 1 (measured)".
 * A `source_ref TEXT NOT NULL DEFAULT ''` would close it, but that changes the
 * spec's DDL and the empty string would then be indistinguishable from a real
 * reference, so the decision belongs to the spec author.
 *
 * DEFECT 2 — SPLIT BY OUTCOME. The original text of this entry is preserved
 * verbatim in `HISTORY-DEFECT-2` at the bottom of the file; this paragraph states
 * which half is fixed and which half is a DECISION.
 *
 *   FIXED by migration 4 (`MIGRATION_V4`, above). `eval_results.run_id` and
 *   `eval_scores.run_id` now reference `eval_runs(run_id) ON DELETE CASCADE`, so
 *   `DELETE FROM eval_runs` no longer orphans them and `PRAGMA
 *   foreign_key_check` can finally see a violation in these tables. The spec
 *   author ruled that the omission was an oversight rather than intent, chose
 *   CASCADE over NO ACTION, and ruled that pre-existing orphans are DROPPED (see
 *   `MIGRATION_V4`'s own doc comment for the rejected alternatives).
 *
 *   DELIBERATE, NOT FIXED. `request_traces.session_id`, `records.session_id` and
 *   `session_state.session_id` carry NO foreign key to each other, and
 *   `eval_results` does not reference `eval_scores`. This is now a decision, not
 *   an oversight: those three are free-text labels that no writer pairs with a
 *   parent row, so an FK over them could only ever be violated by honest data;
 *   and `eval_results`/`eval_scores` are SIBLINGS under `eval_runs`, neither
 *   referencing the other. Adding a constraint that honest data cannot satisfy
 *   would trade a harmless missing check for a hard write failure.
 *
 * DEFECT 3 — `record_links.to_id` is a foreign key but is NOT the leading
 * column of the PRIMARY KEY and carries no index of its own. Deleting a record
 * therefore makes SQLite scan `record_links` to evaluate the `to_id` cascade.
 * Correct, and linear; just not indexed. `record_meta`/`record_provenance` are
 * fine because `record_id` leads their PKs.
 *
 * A NON-DEFECT worth stating, because it looks like one: v3, unlike migration
 * 2, has no "is `records` there?" guard and no `fail()` call. It does not need
 * one — `migrate()` applies v1 first, so a database reaching v3 always has
 * `records`, and a database without it is already refused by migration 2.
 *
 * DEFECT 4 (measured) - the four TEXT PRIMARY KEYs accept NULL: SQLite's legacy
 * behaviour does not imply NOT NULL for a non-INTEGER key in a rowid table, so
 * `record_meta` takes a row no lookup finds and no ON DELETE CASCADE can remove.
 */

/* ========================================================================== */
/* HISTORY-DEFECT-2 — the verbatim original, kept because the defect is CLOSED */
/* ========================================================================== */
/*
 * The text below is the ORIGINAL DEFECT 2 entry, quoted verbatim and unchanged,
 * and it is HISTORY, NOT CURRENT BEHAVIOUR. The eval half of it was a real defect
 * and migration 4 has now closed it:
 *
 *   - `eval_results.run_id` / `eval_scores.run_id` DID carry no foreign key, so
 *     `DELETE FROM eval_runs` orphaned every result and score row for that run and
 *     `PRAGMA foreign_key_check` reported those orphans as CLEAN, because there was
 *     no constraint to check. That was reproduced through the product's own writer
 *     (`runSuite` -> `persistRun`), not by hand-written INSERTs.
 *   - It no longer reproduces. Both tables now declare
 *     `REFERENCES eval_runs(run_id) ON DELETE CASCADE`, and
 *     `tests/cluster-19-eval-fk.test.ts` plus the two INVERTED tests in
 *     `tests/cluster-01-schema-v3.test.ts` and `tests/cluster-13-eval-trace.test.ts`
 *     are now the standing tripwires in the opposite direction: re-introducing the
 *     missing FK MUST turn those tests red.
 *
 * The `request_traces.session_id` half of the original text is NOT a defect and
 * not fixed — see DEFECT 2 above for why it is a deliberate decision.
 *
 *   >>> VERBATIM ORIGINAL DEFECT 2 ENTRY, UNCHANGED:
 *
 * DEFECT 2 — four tables reference records by id with ON DELETE CASCADE, but
 * `request_traces.session_id`, `eval_results.run_id` and `eval_scores.run_id`
 * carry NO foreign key to `session_state`/`eval_runs`. So `DELETE FROM
 * eval_runs` orphans every result and score row for that run, and nothing can
 * ever `PRAGMA foreign_key_check` them. Whether that is intended (a run's results
 * outliving the run header) or an oversight cannot be decided from the spec.
 */