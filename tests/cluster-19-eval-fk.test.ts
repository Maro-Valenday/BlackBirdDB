/**
 * P1-3 — the `eval_results` / `eval_scores` -> `eval_runs` foreign keys, and
 * migration 4 that introduces them.
 *
 * WHAT THIS FILE IS, AND WHY IT IS A SEPARATE SUITE
 * -------------------------------------------------
 * `tests/cluster-01-schema-v3.test.ts` and `tests/cluster-13-eval-trace.test.ts`
 * each carried a test that DOCUMENTED the missing FK as a defect (DEFECT 2 and
 * DEFECT-B respectively). Those two tests have been INVERTED in place — same
 * measurements, opposite polarity, verbatim originals kept as history — so they
 * are now the tripwire that fires if the FK is ever removed again. This file is
 * NOT a replacement for them and does not re-assert their inverted claims. It
 * owns the things the inversion cannot:
 *
 *   - the positive direction (valid insert accepted, missing parent REFUSED,
 *     parent DELETE cascades, counts go to 0);
 *   - idempotency and ROLLBACK safety of the migration;
 *   - the orphan-drop REPORTING channel, including the zero case;
 *   - the `PRAGMA foreign_keys` VALUE on every connection path — the pragma, not
 *     the schema text, is what makes a declared constraint enforced;
 *   - `integrity_check` and `foreign_key_check` as TWO DIFFERENT INSTRUMENTS.
 *
 * WHY FIXING THE DEFECT WAS NOT ENOUGH ON ITS OWN
 * -------------------------------------------------
 * A declared foreign key is a CLAIM; enforcement is a RUNTIME property of the
 * connection that touches the database. Measured on this host (node v24.20.0 /
 * SQLite 3.53.4), and reproduced as a live pair inside this file ("the identical
 * schema under a different pragma value" below):
 *
 *   foreign_keys = ON   -> after `DELETE FROM eval_runs`, child rows = 0
 *   foreign_keys = OFF  -> after `DELETE FROM eval_runs`, child rows = 1
 *
 * Same DDL, opposite outcome. A suite that only grepped the schema text would
 * have passed with the second case in production, so the pragma is asserted as a
 * VALUE per connection path here.
 *
 * TWO INSTRUMENTS, REPORTED SEPARATELY, EACH LABELLED
 * ---------------------------------------------------
 * `PRAGMA integrity_check` and `PRAGMA foreign_key_check` are not two views of one
 * fact and neither substitutes for the other:
 *   - `integrity_check` validates the BYTES: page structure, b-tree ordering,
 *     index consistency, and that the schema parses. It knows nothing about
 *     referential intent, so it reports "ok" on a database full of orphans.
 *   - `foreign_key_check` validates REFERENTIAL INTEGRITY only. It is completely
 *     blind to page corruption and to index inconsistency.
 * Before this fix, `foreign_key_check` on `eval_results` reported CLEAN while the
 * table held real orphans — not because the instrument was wrong, but because
 * there was no constraint for it to check. That is the failure this file exists
 * to make impossible to mistake for health again.
 *
 * CLEAN-BY-EMPTINESS
 * ------------------
 * Every reading below is labelled with the POPULATION it examined. A clean result
 * over an empty table is a different claim from a clean result over a populated
 * one: it proves the instrument ran, not that it could have failed. Rows labelled
 * `CLEAN-BY-EMPTINESS` are therefore paired with a NON-VACUITY arm that plants a
 * real violation and shows the instrument reporting it — otherwise a suite that
 * silently stopped looking would keep passing.
 *
 * FIXTURES
 * --------
 * Every database is a real file inside `withFreshDir` from
 * `tests/support/portable.ts`. No drive letter is hard-coded anywhere in this
 * file, and no network, socket or subprocess is used. The LIVE
 * `data/blackbird.db` is never opened, not even read-only: it is byte-copied
 * outside the suite before any measurement, because even a read-only open of a
 * WAL database can checkpoint it.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { MIGRATIONS, SCHEMA_VERSION, migrate, openStore } from "../src/core/store.ts";
import { openMigratedStore, openMigratedStoreAtVersion } from "./support/migrated-store.ts";
import { MIGRATION_V3, lastV4Report, resetV4Report, V4_FK_TABLES } from "../src/core/migrate-v3.ts";
import { withFreshDir } from "./support/portable.ts";

/* ========================================================================== */
/* helpers                                                                     */
/* ========================================================================== */

function countOf(db: DatabaseSync, sql: string, ...params: Array<string | number>): number {
  const row = db.prepare(sql).get(...params) as { c: number } | undefined;
  if (row === undefined) throw new Error(`countOf: ${sql} returned no row`);
  return Number(row.c);
}

function fkListOf(db: DatabaseSync, table: string): Array<{ id: number; table: string; from: string; to: string; on_delete: string; on_update: string }> {
  return db.prepare(`PRAGMA foreign_key_list(${table})`).all() as Array<{
    id: number;
    table: string;
    from: string;
    to: string;
    on_delete: string;
    on_update: string;
  }>;
}

/** How many `PRAGMA foreign_keys` reports on THIS handle. The value, not the schema. */
function pragmaForeignKeys(db: DatabaseSync): number {
  return Number((db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys);
}

const INSERT_RUN = "INSERT INTO eval_runs (run_id, suite, started_at) VALUES (?, ?, ?)";
const INSERT_RESULT = "INSERT INTO eval_results (run_id, task_id, grader, score, passed, duration_ms) VALUES (?, ?, ?, ?, ?, ?)";
const INSERT_SCORE = "INSERT INTO eval_scores (run_id, metric, value) VALUES (?, ?, ?)";

/**
 * A database migrated through v3 ONLY, with the bookkeeping rows v3 expects —
 * i.e. exactly what a database that shipped before this fix looks like. This is
 * the real pre-v4 state, not a hand-drawn approximation of one.
 */
function buildPreV4(dir: string, name = "pre-v4.db"): DatabaseSync {
  const db = new DatabaseSync(join(dir, name));
  db.exec("PRAGMA journal_mode = WAL");
  for (let v = 1; v <= 3; v++) {
    MIGRATIONS[v - 1]!.up(db);
  }
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
  for (let v = 1; v <= 3; v++) {
    db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(v, "2026-01-01T00:00:00.000Z");
  }
  return db;
}

/** A valid parent + child triple, so a "clean" reading is not clean-by-emptiness. */
function seedValidRun(db: DatabaseSync, runId = "run_ok"): void {
  db.prepare(INSERT_RUN).run(runId, "suite-a", "2026-10-05T00:00:00.000Z");
  db.prepare(INSERT_RESULT).run(runId, "task_1", "exact_match", 1, 1, 12);
  db.prepare(INSERT_SCORE).run(runId, "recall", 0.5);
}

/* ---- the labelled two-instrument reading ---------------------------------- */

type Verdict = "CLEAN-WITH-POPULATION" | "CLEAN-BY-EMPTINESS";

interface Reading {
  instrument: string;
  scope: string;
  rows_in_scope: number;
  violations: number;
  verdict: Verdict;
}

const CENSUS: Reading[] = [];

/**
 * Run ONE instrument over ONE scope and record the reading with its population.
 *
 * `integrity_check` always reports on the whole file, so `scope` is the FILE and
 * the population is the row count of the table that gives the reading meaning.
 * `foreign_key_check` is likewise whole-file, but its meaningful population is the
 * number of CHILD rows the declared constraints actually cover — so it is counted
 * from the tables, not from what the pragma returned.
 */
function readIntegrity(db: DatabaseSync, scope: string, rowsInScope: number): string[] {
  const rows = (db.prepare("PRAGMA integrity_check").all() as Array<{ integrity_check: string }>).map((r) => r.integrity_check);
  const violations = rows.filter((v) => v !== "ok").length;
  CENSUS.push({
    instrument: "PRAGMA integrity_check",
    scope,
    rows_in_scope: rowsInScope,
    violations,
    verdict: rowsInScope > 0 ? "CLEAN-WITH-POPULATION" : "CLEAN-BY-EMPTINESS",
  });
  return rows;
}

function readForeignKeys(db: DatabaseSync, scope: string, childRowsInScope: number): unknown[] {
  const rows = db.prepare("PRAGMA foreign_key_check").all();
  CENSUS.push({
    instrument: "PRAGMA foreign_key_check",
    scope,
    rows_in_scope: childRowsInScope,
    violations: rows.length,
    verdict: childRowsInScope > 0 && rows.length === 0 ? "CLEAN-WITH-POPULATION" : "CLEAN-BY-EMPTINESS",
  });
  return rows;
}

function evalRowsTotal(db: DatabaseSync): number {
  return countOf(db, "SELECT COUNT(*) AS c FROM eval_results") + countOf(db, "SELECT COUNT(*) AS c FROM eval_scores");
}

function dumpCensus(): void {
  const width = { instrument: 26, scope: 40 };
  process.stdout.write(
    `\n  instrument                  scope                                 rows  viol  verdict\n` +
      `  ${"-".repeat(26)}  ${"-".repeat(40)}  ${"-".repeat(4)}  ${"-".repeat(4)}  ${"-".repeat(20)}\n`,
  );
  for (const r of CENSUS) {
    process.stdout.write(
      `  ${r.instrument.padEnd(width.instrument)}  ${r.scope.padEnd(width.scope)}  ${String(r.rows_in_scope).padStart(4)}  ${String(r.violations).padStart(4)}  ${r.verdict}\n`,
    );
  }
  const vacuous = CENSUS.filter((r) => r.verdict === "CLEAN-BY-EMPTINESS");
  process.stdout.write(
    `  -> ${CENSUS.length} readings, ${CENSUS.length - vacuous.length} CLEAN-WITH-POPULATION, ${vacuous.length} CLEAN-BY-EMPTINESS\n\n`,
  );
}

/* ========================================================================== */
/* 1. the migration entry and the declared constraints                          */
/* ========================================================================== */

test("P1-3: historical v4 migration remains declared and both eval child tables use CASCADE", async () => {
  assert.equal(SCHEMA_VERSION, 23, "the current build includes the V23 migration");
  assert.deepEqual(
    MIGRATIONS.slice(0, 4).map((m) => [m.version, m.name]),
    [
      [1, "records_and_fts5"],
      [2, "v2_stability_candidates_telemetry"],
      [3, "v3_cluster_side_tables"],
      [4, "v4_eval_child_foreign_keys"],
    ],
    "exactly four migrations, in version order — v4 is APPENDED, never inserted",
  );

  await withFreshDir("declared-fk", (dir) => {
    const store = openMigratedStoreAtVersion(4, { path: join(dir, "declared.db") });
    try {
      for (const table of V4_FK_TABLES) {
        const fks = fkListOf(store.db, table);
        assert.equal(
          fks.length,
          1,
          `REGRESSION — ${table} must declare exactly ONE foreign key, the run_id parent. Found ${JSON.stringify(fks)}`,
        );
        const fk = fks[0]!;
        assert.equal(fk.table, "eval_runs", `${table}.run_id must reference eval_runs`);
        assert.equal(fk.from, "run_id", "the FK must be declared on the run_id column");
        assert.equal(fk.to, "run_id", "…and point at eval_runs.run_id, not at an arbitrary parent column");
        // Ruling 2 — ON DELETE CASCADE, not NO ACTION.
        assert.equal(
          fk.on_delete,
          "CASCADE",
          `Ruling 2: ${table} must cascade on parent DELETE, not NO ACTION (NO ACTION would make the DELETE itself throw). Measured: ${fk.on_delete}`,
        );
      }

      // The rebuild must not have disturbed the columns it was supposed to preserve.
      for (const table of V4_FK_TABLES) {
        const cols = (store.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((r) => r.name);
        assert.deepEqual(
          cols,
          table === "eval_results" ? ["run_id", "task_id", "grader", "score", "passed", "detail", "duration_ms"] : ["run_id", "metric", "value"],
          `${table} kept exactly its v3 columns, in v3 order — the rebuild added a CONSTRAINT, not a column`,
        );
      }
    } finally {
      store.close();
    }
  });
});

/* ========================================================================== */
/* 2. enforcement: valid insert, refused insert, cascade                       */
/* ========================================================================== */

test("P1-3: a valid parent/child insert succeeds, a missing parent is REFUSED, and parent DELETE cascades to 0", async () => {
  await withFreshDir("enforcement", (dir) => {
    const store = openMigratedStoreAtVersion(4, { path: join(dir, "enforced.db") });
    const db = store.db;
    try {
      // --- non-vacuity of the INSERT path: a valid pair really is accepted ----
      seedValidRun(db, "run_ok");
      assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM eval_results"), 1, "the valid child row was stored");
      assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM eval_scores"), 1, "and so was the valid score row");

      // --- the missing parent is refused, in BOTH child tables ---------------
      for (const table of V4_FK_TABLES) {
        const sql =
          table === "eval_results"
            ? "INSERT INTO eval_results (run_id, task_id, score, passed) VALUES (?, ?, ?, ?)"
            : "INSERT INTO eval_scores (run_id, metric, value) VALUES (?, ?, ?)";
        assert.throws(
          () => (table === "eval_results" ? db.prepare(sql).run("no_such_run", "t_x", 0, 0) : db.prepare(sql).run("no_such_run", "acc_x", 0.5)),
          (error: Error) => /FOREIGN KEY constraint failed/i.test(error.message),
          `${table} must REFUSE a child row whose eval_runs parent does not exist. If this throws nothing, the FK is declared but not enforced.`,
        );
      }
      assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM eval_results WHERE run_id = 'no_such_run'"), 0, "the refused row was not stored");
      assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM eval_scores WHERE run_id = 'no_such_run'"), 0, "…in either table");

      // --- the parent DELETE cascades, counts go to 0 -------------------------
      db.prepare("DELETE FROM eval_runs WHERE run_id = ?").run("run_ok");
      assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM eval_runs WHERE run_id = 'run_ok'"), 0, "the parent is gone");
      assert.equal(
        countOf(db, "SELECT COUNT(*) AS c FROM eval_results WHERE run_id = 'run_ok'"),
        0,
        "CASCADE: the result row went to 0 with its parent. If it is 1, the FK is absent or unenforced.",
      );
      assert.equal(
        countOf(db, "SELECT COUNT(*) AS c FROM eval_scores WHERE run_id = 'run_ok'"),
        0,
        "CASCADE: the score row went to 0 with its parent",
      );
      assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM eval_results"), 0, "…and the whole table is empty, not just this run");
      assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM eval_scores"), 0, "…in eval_scores too");

      // --- no orphan can survive, from any angle -------------------------------
      assert.equal(
        countOf(db, "SELECT COUNT(*) AS c FROM eval_results AS c WHERE NOT EXISTS (SELECT 1 FROM eval_runs AS p WHERE p.run_id = c.run_id)"),
        0,
        "no orphaned result row exists",
      );
      assert.equal(
        countOf(db, "SELECT COUNT(*) AS c FROM eval_scores AS c WHERE NOT EXISTS (SELECT 1 FROM eval_runs AS p WHERE p.run_id = c.run_id)"),
        0,
        "no orphaned score row exists",
      );

      readIntegrity(db, "enforced.db after cascade", evalRowsTotal(db));
      readForeignKeys(db, "enforced.db after cascade", evalRowsTotal(db));
    } finally {
      store.close();
    }
  });
});

test("P1-3 NON-VACUITY: the identical schema under a different pragma value does NOT cascade — so the pragma is load-bearing, not decorative", async () => {
  // This is the measurement that stops the whole file from being satisfied by a
  // grep of the schema text. Same DDL, same statements, ONE variable changed.
  await withFreshDir("pragma-contrast", (dir) => {
    const db = openMigratedStoreAtVersion(4, { path: join(dir, "contrast.db") }).db;
    try {
      assert.equal(pragmaForeignKeys(db), 1, "openStore's handle enforces (measured, not grepped)");

      // Simulate a connection that does not: the pragma is PER-CONNECTION.
      db.exec("PRAGMA foreign_keys = OFF");
      assert.equal(pragmaForeignKeys(db), 0, "…and the SAME handle can be turned off, which is what makes the contrast below meaningful");

      db.prepare(INSERT_RUN).run("run_off", "suite-a", "2026-10-05T00:00:00.000Z");
      db.prepare(INSERT_RESULT).run("run_off", "t1", "exact_match", 1, 1, 5);
      // Under enforcement OFF the orphan INSERT IS accepted — the FK is declared
      // and the database still says yes. That is the hole this suite exists for.
      db.exec("PRAGMA foreign_keys = OFF");
      db.prepare(INSERT_RESULT).run("run_never_existed", "t2", "exact_match", 0, 0, 5);
      assert.equal(
        countOf(db, "SELECT COUNT(*) AS c FROM eval_results WHERE run_id = 'run_never_existed'"),
        1,
        "NON-VACUITY: with enforcement OFF, the very INSERT that was refused above is accepted. The DDL alone proves nothing.",
      );
      db.prepare("DELETE FROM eval_runs WHERE run_id = ?").run("run_off");
      assert.equal(
        countOf(db, "SELECT COUNT(*) AS c FROM eval_results WHERE run_id = 'run_off'"),
        1,
        "NON-VACUITY: with enforcement OFF the child SURVIVED its parent DELETE. The cascade is enforced by the pragma, not by the DDL text.",
      );
      // And now the OTHER instrument sees what it could not see before. TWO
      // violations are expected, not one, and both were produced above:
      //   1. `run_never_existed` — planted by an INSERT that enforcement OFF
      //      allowed and enforcement ON refused;
      //   2. `run_off` — the row that SURVIVED the parent DELETE, which is the
      //      whole point: under the pragma this suite pins, that row would have
      //      been cascaded away and never become a violation at all.
      const violations = readForeignKeys(db, "contrast.db, enforcement OFF, orphans planted", evalRowsTotal(db));
      assert.equal(
        violations.length,
        2,
        `NON-VACUITY: foreign_key_check DOES report the planted orphans — so its earlier clean reading was a property of the schema, not a broken instrument. Got ${JSON.stringify(violations)}`,
      );
      const reportedTables = (violations as Array<{ table: string }>).map((v) => v.table).sort();
      assert.deepEqual(
        reportedTables,
        ["eval_results", "eval_results"],
        "…naming eval_results twice, i.e. one violation per surviving orphan row",
      );
    } finally {
      db.close();
    }
  });
});

/* ========================================================================== */
/* 3. idempotency and rollback safety                                          */
/* ========================================================================== */

test("P1-3: migration 4 is idempotent — twice is the same result, and the FK survives untouched", async () => {
  await withFreshDir("idempotent", (dir) => {
    const store = openMigratedStore({ path: join(dir, "idem.db") });
    const db = store.db;
    try {
      seedValidRun(db, "run_keep");

      resetV4Report();
      const first = migrate(db);
      assert.deepEqual(first.applied, [], "nothing was pending after a fresh openStore");
      assert.deepEqual(first.alreadyApplied, Array.from({ length: SCHEMA_VERSION }, (_, index) => index + 1), "all current versions are recorded");
      assert.equal(lastV4Report(), undefined, "up() did not run, so it captured no report — absence is correct here, not silence");

      const fkBefore = JSON.stringify(fkListOf(db, "eval_results"));
      const schemaBefore = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'eval_results'").get() as { sql: string }).sql;

      // Force up() to run AGAIN over an already-correct schema: delete only the
      // bookkeeping row, leaving the tables in place. This is the state a crashed
      // or hand-edited database can be in, and it is what the introspection guard
      // has to survive.
      db.prepare("DELETE FROM schema_migrations WHERE version = 4").run();
      resetV4Report();
      const replay = migrate(db);
       assert.deepEqual(replay.applied, [4], "only v4 re-ran, because only v4 bookkeeping was removed");
      const report = lastV4Report();
      assert.ok(report !== undefined, "the replay produced a report");
      assert.deepEqual(report!.rebuilt, [], "NOTHING was rebuilt: the guard recognised the FK was already declared");
      assert.deepEqual(report!.skipped, ["eval_results", "eval_scores"], "both tables were skipped as already correct");
      assert.equal(report!.orphans_dropped, 0, "a replay over a clean database drops nothing — reported as a measured 0, not as silence");

      assert.equal(JSON.stringify(fkListOf(db, "eval_results")), fkBefore, "the FK is byte-identical after the replay");
      assert.equal(
        (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'eval_results'").get() as { sql: string }).sql,
        schemaBefore,
        "and the table DDL text is unchanged: a replay is a true no-op, not a rebuild that happens to match",
      );
      assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM eval_results"), 1, "the valid row survived the replay");
      assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM schema_migrations WHERE version = 4"), 1, "and v4 is recorded exactly once");
    } finally {
      store.close();
    }
  });
});

test("P1-3: a FAILED rebuild rolls back completely — no partial migration, no debris", async () => {
  await withFreshDir("rollback", (dir) => {
    const db = buildPreV4(dir, "rollback.db");
    try {
      seedValidRun(db, "run_pre");
      assert.deepEqual(fkListOf(db, "eval_results"), [], "PRE: the pre-v4 database really has no FK");

      // Inject a failure into the SECOND table, after the FIRST has already been
      // rebuilt. `eval_results` is processed first, so at the moment of the throw
      // the transaction contains a completed rebuild — which is exactly the state
      // a non-transactional implementation would leave behind.
      db.exec("ALTER TABLE eval_scores RENAME COLUMN value TO value_renamed");
      const schemaBeforeResults = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'eval_results'").get() as { sql: string }).sql;

      assert.throws(
        () => migrate(db),
        (error: Error) => /migration 4 \(v4_eval_child_foreign_keys\) failed/.test(error.message),
        "a v4 whose column list does not match must fail loudly rather than guess which of the two lists is right",
      );

      // The rebuild of eval_results happened FIRST and must have been undone.
      assert.deepEqual(
        fkListOf(db, "eval_results"),
        [],
        "ROLLBACK: the completed rebuild of eval_results was undone. If a FK is present here, the migration is not transactional.",
      );
      assert.equal(
        (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'eval_results'").get() as { sql: string }).sql,
        schemaBeforeResults,
        "ROLLBACK: eval_results is back to its exact pre-v4 DDL text",
      );
      assert.equal(
        countOf(db, "SELECT COUNT(*) AS c FROM sqlite_master WHERE name = 'eval_results__v4'"),
        0,
        "ROLLBACK: the temporary rebuild table left NO debris",
      );
      assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM schema_migrations WHERE version = 4"), 0, "and v4 was NOT recorded as applied");
      assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM eval_results"), 1, "the pre-existing valid row is still there — nothing was lost");
    } finally {
      db.close();
    }
  });
});

/* ========================================================================== */
/* 4. orphans: dropped AND reported                                             */
/* ========================================================================== */

test("P1-3: a pre-existing orphan is DROPPED and REPORTED with its missing parent ids", async () => {
  await withFreshDir("orphan-drop", (dir) => {
    const db = buildPreV4(dir, "orphans.db");
    try {
      // One valid run, and two orphans whose parent header does not exist.
      seedValidRun(db, "run_keep");
      db.prepare(INSERT_RESULT).run("ghost_a", "t1", "exact_match", 0, 0, 1);
      db.prepare(INSERT_SCORE).run("ghost_a", "recall", 0.0);
      db.prepare(INSERT_RESULT).run("ghost_b", "t1", "exact_match", 0, 0, 1);

      assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM eval_results"), 3, "PRE: two orphans are present");
      assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM eval_scores"), 2, "PRE: one orphan score row");
      assert.deepEqual(fkListOf(db, "eval_results"), [], "PRE: and there is no constraint to violate yet");

      // BEFORE the fix, this is exactly the state the old tests called a defect:
      // real orphans, and an instrument that reports them as clean.
      assert.deepEqual(
        db.prepare("PRAGMA foreign_key_check").all(),
        [],
        "PRE: foreign_key_check reports CLEAN while three orphan rows exist — this is the defect, captured before the fix",
      );

      resetV4Report();
      const result = migrate(db);
      assert.deepEqual(result.applied, Array.from({ length: SCHEMA_VERSION - 3 }, (_, index) => index + 4), "v4 and later migrations were pending");

      // ---- the drop is real -------------------------------------------------
      assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM eval_results"), 1, "only the VALID result row survived; both orphans were dropped");
      assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM eval_scores"), 1, "only the VALID score row survived");
      assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM eval_results WHERE run_id = 'run_keep'"), 1, "the valid row is the one that was kept");
      assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM eval_runs"), 1, "the parent run row was NOT touched — only children were dropped");

      // ---- the drop is REPORTED, not swallowed -------------------------------
      const report = lastV4Report();
      assert.ok(report !== undefined, "the migration produced a report — Ruling 3 requires the count to come from the migration itself");
      assert.equal(report!.orphans_dropped, 3, "REPORTED: three orphan rows were dropped, and the count is in the migration's own report");
      assert.deepEqual(
        report!.drops.map((d) => d.table).sort(),
        ["eval_results", "eval_scores"],
        "both tables that lost rows are named",
      );
      const resultsDrop = report!.drops.find((d) => d.table === "eval_results")!;
      const scoresDrop = report!.drops.find((d) => d.table === "eval_scores")!;
      assert.equal(resultsDrop.rows_dropped, 2, "eval_results lost exactly its two orphan rows");
      assert.equal(scoresDrop.rows_dropped, 1, "eval_scores lost exactly its one orphan row");
      assert.deepEqual(
        resultsDrop.missing_run_ids.sort(),
        ["ghost_a", "ghost_b"],
        "the missing PARENT ids are named — a count alone says how much, not which run headers never existed",
      );
      assert.deepEqual(scoresDrop.missing_run_ids, ["ghost_a"], "…per table, so the two tables cannot be conflated");

      // ---- and nothing was FABRICATED to keep them --------------------------
      assert.equal(
        countOf(db, "SELECT COUNT(*) AS c FROM eval_runs"),
        1,
        "ANTI-FABRICATION: no parent row was synthesized for the orphans. P1-4 forbids inventing eval history, and the fix honours that.",
      );

      // ---- the instrument now has something to check, and agrees -------------
      assert.deepEqual(readForeignKeys(db, "orphans.db after v4, 2 rows in scope", evalRowsTotal(db)), [], "foreign_key_check is clean WITH a populated scope");
      assert.deepEqual(readIntegrity(db, "orphans.db after v4, 2 rows in scope", evalRowsTotal(db)), ["ok"], "integrity_check is ok WITH a populated scope");
    } finally {
      db.close();
    }
  });
});

test("P1-3: the orphan-drop count reaches stderr as a diagnostic, and zero is reported too", async () => {
  // Ruling 3: the count must be STATED, not merely available on a return value.
  // A count that only a test can read is a count nobody operating the database
  // ever sees, so the migration also writes it to stderr.
  const original = process.stderr.write.bind(process.stderr);
  const chunks: string[] = [];
  (process.stderr as { write: unknown }).write = (chunk: string): boolean => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    await withFreshDir("stderr-report", (dir) => {
      const db = buildPreV4(dir, "report.db");
      try {
        seedValidRun(db, "run_keep");
        db.prepare(INSERT_RESULT).run("ghost_x", "t1", "exact_match", 0, 0, 1);
        resetV4Report();
        migrate(db);
      } finally {
        db.close();
      }
    });
    // And the zero case, so "nothing was dropped" is a measured reading too.
    await withFreshDir("stderr-zero", (dir) => {
      const db = buildPreV4(dir, "zero.db");
      try {
        resetV4Report();
        migrate(db);
      } finally {
        db.close();
      }
    });
  } finally {
    (process.stderr as { write: unknown }).write = original;
  }

  const all = chunks.join("");
  assert.match(all, /\[blackbird migrate v4\]/, "the migration announces itself on stderr");
  assert.match(
    all,
    /DROPPED 1 orphan row\(s\) from eval_results \(missing eval_runs parent\(s\): "ghost_x"\)/,
    "the dropped rows AND the missing parent id are named on stderr, in words a human reads without running a query",
  );
  assert.match(all, /orphans_dropped=1\b/, "the headline count appears in the diagnostic line");
  assert.match(
    all,
    /orphans_dropped=0\b/,
    "the ZERO case is announced too, so 'no orphans were dropped' is a measurement rather than an absence of output",
  );
});

/* ========================================================================== */
/* 5. the pragma VALUE on every connection path                                 */
/* ========================================================================== */

test("P1-3: foreign_keys is ON on every connection path — the VALUE, read from each handle", async () => {
  await withFreshDir("pragma-paths", async (dir) => {
    /* -- path 1: openStore, writable (the product's own path) --------------- */
    const writable = openMigratedStoreAtVersion(4, { path: join(dir, "writable.db") });
    assert.equal(
      pragmaForeignKeys(writable.db),
      1,
      "PATH openStore(writable): enforcement must be ON. store.ts:382 states it explicitly as defence in depth.",
    );
    writable.close();

    /* -- path 2: openStore, read-only --------------------------------------- */
    // This fixture is intentionally V4: bypass only the schema readiness guard
    // so this connection path can measure its PRAGMA value without migrating.
    const readonly = openStore({ path: join(dir, "writable.db"), readonly: true, schemaCheck: "skip" });
    assert.equal(
      pragmaForeignKeys(readonly.db),
      1,
      "PATH openStore(readonly): store.ts SKIPS the pragma on this path entirely, so this value comes from the node:sqlite default. It must still be 1.",
    );
    readonly.close();

    /* -- path 3: a bare handle, exactly as the tests that own them do -------- */
    const bare = new DatabaseSync(join(dir, "bare.db"));
    assert.equal(
      pragmaForeignKeys(bare),
      1,
      "PATH bare `new DatabaseSync(...)` (the shape used by cluster-13:766, cluster-13:1461 and cluster-11:135): measured, not assumed",
    );
    bare.close();

    /* -- path 4: the read-only verification handle in migrate-v2.ts ---------- */
    // migrate-v2.ts's `verify-backup` stage opens its own handle with
    // `{ readOnly: true }` and never sets the pragma, so the value there comes
    // from the default. It is reproduced here with the SAME constructor options,
    // and the source line is pinned below so this path cannot silently change
    // into an enforcing one (or be deleted) while the measurement still passes.
    const backupPath = join(dir, "writable.db");
    const verifyHandle = new DatabaseSync(backupPath, { readOnly: true });
    assert.equal(
      pragmaForeignKeys(verifyHandle),
      1,
      "PATH migrate-v2.ts verify-backup (readOnly handle): enforcement must be ON by default, since that code sets no pragma.",
    );
    verifyHandle.close();

    const source = readFileSync(new URL("../src/core/migrate-v2.ts", import.meta.url), "utf8");
    assert.ok(
      /new DatabaseSync\(backup\.path, \{ readOnly: true \}\)/.test(source),
      "ANCHOR: the read-only handle this row describes still exists in migrate-v2.ts with exactly these options. A measurement of a path that has been edited away proves nothing.",
    );

    /* -- path 5: openStore, schemaCheck:"skip" (inspection without migrating) - */
    const unmigrated = openStore({ path: join(dir, "unmigrated.db"), schemaCheck: "skip" });
    assert.equal(pragmaForeignKeys(unmigrated.db), 1, "PATH openStore({ schemaCheck: \"skip\" }): still 1");
    unmigrated.close();
  });
});

test("P1-3: the migration refuses a database with no eval_runs rather than inventing the parent", async () => {
  await withFreshDir("no-parent", (dir) => {
    const db = new DatabaseSync(join(dir, "orphan-schema.db"));
    try {
      db.exec("PRAGMA journal_mode = WAL");
      // A database with the CHILD tables but no parent at all: the state a hand
      // surgery or a partial restore leaves behind.
      db.exec(`CREATE TABLE eval_results (run_id TEXT NOT NULL, task_id TEXT NOT NULL, grader TEXT, score REAL, passed INTEGER, detail TEXT, duration_ms INTEGER, PRIMARY KEY (run_id, task_id))`);
      db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
      for (let v = 1; v <= 3; v++) {
        db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(v, "2026-01-01T00:00:00.000Z");
      }
      const before = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'eval_results'").get() as { sql: string }).sql;
      resetV4Report();
      assert.throws(
        () => migrate(db),
        (error: Error) => /needs the v3 `eval_runs` table/.test(error.message),
        "a v4 with nothing to point at must refuse with a NAMED reason, not create an empty parent table",
      );
      assert.deepEqual(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'eval_runs'").get(),
        undefined,
        "NO FABRICATION: no empty eval_runs table was created to satisfy the constraint",
      );
      assert.equal(
        (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'eval_results'").get() as { sql: string }).sql,
        before,
        "and the existing child table is untouched",
      );
    } finally {
      db.close();
    }
  });
});

/* ========================================================================== */
/* 6. the two instruments, as separate readings                                */
/* ========================================================================== */

test("P1-3: integrity_check and foreign_key_check are reported as TWO instruments, each labelled", async () => {
  CENSUS.length = 0;

  // (a) FRESH schema, nothing seeded: both clean, both CLEAN-BY-EMPTINESS.
  await withFreshDir("census-empty", (dir) => {
    const store = openMigratedStoreAtVersion(4, { path: join(dir, "empty.db") });
    try {
      const rows = evalRowsTotal(store.db);
      assert.deepEqual(readIntegrity(store.db, "fresh v4 schema, 0 eval rows", rows), ["ok"], "integrity_check: ok");
      assert.deepEqual(readForeignKeys(store.db, "fresh v4 schema, 0 eval rows", rows), [], "foreign_key_check: no violations");
    } finally {
      store.close();
    }
  });

  // (b) POPULATED, still clean: now a real claim, because there is data to lose.
  await withFreshDir("census-populated", (dir) => {
    const store = openMigratedStoreAtVersion(4, { path: join(dir, "populated.db") });
    try {
      seedValidRun(store.db, "run_a");
      seedValidRun(store.db, "run_b");
      const rows = evalRowsTotal(store.db);
      assert.equal(rows, 4, "four child rows are in scope, so a clean reading is not vacuous");
      assert.deepEqual(readIntegrity(store.db, "populated, 2 child rows", rows), ["ok"], "integrity_check: ok over a populated database");
      assert.deepEqual(readForeignKeys(store.db, "populated, 2 child rows", rows), [], "foreign_key_check: no violations over a populated database");
    } finally {
      store.close();
    }
  });

  // (c) AFTER A CASCADE: the children are gone, so this scope is empty AGAIN.
  //     Recorded as CLEAN-BY-EMPTINESS for exactly that reason — the cascade
  //     emptied the table, and a clean check over an empty table is weak.
  await withFreshDir("census-after-cascade", (dir) => {
    const store = openMigratedStoreAtVersion(4, { path: join(dir, "cascaded.db") });
    try {
      seedValidRun(store.db, "run_c");
      store.db.prepare("DELETE FROM eval_runs WHERE run_id = ?").run("run_c");
      const rows = evalRowsTotal(store.db);
      assert.equal(rows, 0, "the cascade emptied both child tables");
      readIntegrity(store.db, "after cascade, 0 child rows", rows);
      readForeignKeys(store.db, "after cascade, 0 child rows", rows);
    } finally {
      store.close();
    }
  });

  dumpCensus();

  const rows = CENSUS;
  assert.equal(rows.length, 6, "six readings were taken: 3 scopes x 2 instruments");
  assert.equal(
    rows.filter((r) => r.instrument === "PRAGMA integrity_check").length,
    3,
    "integrity_check was run on all three scopes — it is a separate instrument, not a restatement of foreign_key_check",
  );
  assert.equal(
    rows.filter((r) => r.instrument === "PRAGMA foreign_key_check").length,
    3,
    "foreign_key_check was run on all three scopes too",
  );
  assert.ok(
    rows.some((r) => r.verdict === "CLEAN-WITH-POPULATION"),
    "at least one reading had a non-empty scope, so the suite is not satisfied entirely by emptiness",
  );
  assert.ok(
    rows.some((r) => r.verdict === "CLEAN-BY-EMPTINESS"),
    "…and the empty-scope readings are LABELLED rather than presented as health. Suppressing them would overstate the evidence.",
  );
  for (const row of rows) {
    assert.equal(
      row.violations,
      0,
      `${row.instrument} over ${row.scope} reported ${row.violations} violation(s); this suite requires a clean reading`,
    );
  }
});

/** Seed a second valid run, so the populated scope has more than one row. */

/* ========================================================================== */
/* 7. the deliberate non-FKs stay deliberate                                   */
/* ========================================================================== */

test("P1-3: the DELIBERATE non-FKs were not swept in by the fix", async () => {
  // Ruling: the session_id labels and the eval_results <-> eval_scores sibling
  // relation stay FK-free. A fix that "helpfully" added those would invent a
  // constraint honest data cannot satisfy, so their ABSENCE is now pinned too.
  await withFreshDir("non-fks", (dir) => {
    const store = openMigratedStoreAtVersion(4, { path: join(dir, "non-fks.db") });
    try {
      for (const table of ["session_state", "request_traces"]) {
        const cols = (store.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((r) => r.name);
        assert.ok(cols.includes("session_id"), `${table} still has its session_id column`);
      }
      assert.deepEqual(
        fkListOf(store.db, "session_state"),
        [],
        "session_state keeps its free-text session_id with no FK: no writer pairs it with a parent, so an FK could only ever be violated",
      );
      assert.deepEqual(
        fkListOf(store.db, "request_traces"),
        [],
        "request_traces keeps its free-text session_id with no FK, for the same reason",
      );
      assert.deepEqual(
        fkListOf(store.db, "eval_results").filter((fk) => fk.table === "eval_scores"),
        [],
        "eval_results does NOT reference eval_scores: they are SIBLINGS under eval_runs, neither referencing the other",
      );
      assert.equal(
        fkListOf(store.db, "eval_results").length,
        1,
        "eval_results still has exactly ONE foreign key — the v4 one, and only the v4 one",
      );
    } finally {
      store.close();
    }
  });
});

test("P1-3 CENSUS: every reading this file took, with its population", () => {
  // A machine-readable tail so the evidence file can quote counts rather than a
  // narrative. Fails loudly if the census was never populated, which would mean a
  // test above was skipped or renamed.
  assert.ok(CENSUS.length >= 6, `expected at least 6 labelled readings, found ${CENSUS.length}`);
  const nonVacuous = CENSUS.filter((r) => r.verdict === "CLEAN-WITH-POPULATION").length;
  process.stdout.write(
    `  P1-3 census total: ${CENSUS.length} readings, ${nonVacuous} with a non-empty scope, ${CENSUS.length - nonVacuous} clean-by-emptiness\n`,
  );
});
