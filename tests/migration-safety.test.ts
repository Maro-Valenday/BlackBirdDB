/**
 * TASK.md 18 - the eight named migration-safety tests, and nothing else.
 *
 * THE INVARIANT UNDER TEST (TASK.md 2/3/4/5)
 * ------------------------------------------
 *   NORMAL RUNTIME != MIGRATION MODE
 *   READ/WRITE DATA != WRITE SCHEMA
 *
 * Ordinary runtime may open a database, read it and write rows. It may not
 * CREATE / ALTER / DROP / migrate, and the only sanctioned place where schema
 * DDL may happen is the explicit command:
 *
 *   node scripts/migrate.ts --db <path> --backup <path>
 *
 * WHY EACH TEST IS SHAPED THE WAY IT IS
 * --------------------------------------
 *  - Every old-schema fixture is produced by the PRODUCT'S OWN migration bodies
 *    (`MIGRATIONS[i].up`), never by a hand-written fake DDL. A fixture that
 *    merely *looks* old would let these tests pass while the real v3->v4 path
 *    is broken, which is the whole failure this file exists to catch.
 *  - "No DDL" is asserted as an UNCHANGED `sqlite_master` INVENTORY (every
 *    table, index and trigger, with its SQL), not as an unchanged byte count.
 *    A byte count would be both too weak (a same-size schema change passes) and
 *    too strong (see the journal_mode note in test 1).
 *  - Every negative arm is paired with a non-vacuity control: a test that only
 *    ever sees a refusal proves nothing if refusal is unconditional. Where a
 *    refusal is the expected result, the same helper is also shown to ACCEPT
 *    the good case.
 *  - `data/blackbird.db` is never opened. Every path here lives under a fresh
 *    temp directory (TASK.md 11 / 26).
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { BlackBirdError, MIGRATIONS, SCHEMA_VERSION, migrate, openStore } from "../src/core/store.ts";
import { createServer } from "../src/mcp/server.ts";
import { PLUGIN_ERROR_PREFIX, SnapshotObserver } from "../src/plugin/index.ts";
import { resolveConfig } from "../src/plugin/config.ts";

import { freshDir } from "./support/portable.ts";

const CLI_PATH = fileURLToPath(new URL("../scripts/migrate.ts", import.meta.url));
const STORE_PATH = fileURLToPath(new URL("../src/core/store.ts", import.meta.url));
const SERVER_PATH = fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url));

// ---------------------------------------------------------------- fixtures

/** Windows will not delete a directory that still holds an open sqlite handle. */
function bestEffortRemove(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // A leftover temp directory is not a test failure; the assertions already ran.
  }
}

/**
 * The `schema_migrations` DDL, read back from a database the PRODUCT built.
 *
 * Deliberately not hand-written: if `migrate()` ever adds a column to this
 * table, a hand-written bootstrap would produce a fixture that differs from
 * every real database, and these tests would keep passing against a fiction.
 */
let cachedMigrationsDdl: string | undefined;
function schemaMigrationsDdl(): string {
  if (cachedMigrationsDdl !== undefined) return cachedMigrationsDdl;
  const db = new DatabaseSync(":memory:");
  try {
    migrate(db);
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get() as
      | { sql: string }
      | undefined;
    assert.ok(row !== undefined && typeof row.sql === "string", "migrate() must create schema_migrations with real DDL");
    cachedMigrationsDdl = row.sql;
  } finally {
    db.close();
  }
  return cachedMigrationsDdl;
}

/**
 * Build a genuine database at exactly `upTo`, by running this build's own
 * migration bodies and recording them the way `migrate()` records them.
 */
function buildAtVersion(path: string, upTo: number): void {
  const db = new DatabaseSync(path);
  try {
    db.exec(schemaMigrationsDdl());
    const record = db.prepare("INSERT OR REPLACE INTO schema_migrations (version, applied_at) VALUES (?, ?)");
    for (const migration of MIGRATIONS) {
      if (migration.version > upTo) break;
      migration.up(db);
      record.run(migration.version, new Date().toISOString());
    }
    const reached = (db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number | null }).v;
    assert.equal(reached, upTo, `fixture builder must stop at v${upTo}, not v${String(reached)}`);
  } finally {
    db.close();
  }
}

/** Recorded versions, or [] when there is no bookkeeping table at all. */
function readVersions(path: string): number[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const table = db
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
      .get();
    if (table === undefined) return [];
    return (db.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as { version: number }[]).map(
      (row) => row.version,
    );
  } finally {
    db.close();
  }
}

function versionsThrough(version: number): number[] {
  return Array.from({ length: version }, (_, index) => index + 1);
}

/**
 * Every schema object with its SQL. This is the instrument for "no DDL
 * happened": it changes if a table, index or trigger is created, altered or
 * dropped, and it does not care how many bytes the file happens to occupy.
 */
function readSchemaInventory(path: string): string[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db
      .prepare(
        "SELECT type, name, COALESCE(tbl_name, '') AS tbl, COALESCE(sql, '') AS sql FROM sqlite_master ORDER BY type, name",
      )
      .all() as { type: string; name: string; tbl: string; sql: string }[];
    return rows.map((row) => `${row.type} ${row.name} ON ${row.tbl} :: ${row.sql.replace(/\s+/g, " ").trim()}`);
  } finally {
    db.close();
  }
}

/**
 * The `applied_at` stamp of every recorded version, read-only.
 *
 * Used to prove an upgrade ADDS a version without rewriting the versions that
 * were already there - a migration that recreated its own bookkeeping table
 * would otherwise look identical to one that appended to it.
 */
function readAppliedAt(path: string): (string | null)[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const table = db
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
      .get();
    if (table === undefined) return [];
    return (db.prepare("SELECT applied_at FROM schema_migrations ORDER BY version").all() as { applied_at: string | null }[]).map(
      (row) => row.applied_at,
    );
  } finally {
    db.close();
  }
}

/** The real thing under test: open a store the way ordinary runtime does. */
function openLikeRuntime(path: string): ReturnType<typeof openStore> {
  return openStore({ path });
}

function refusalCode(error: unknown): string {
  assert.ok(error instanceof BlackBirdError, `expected a BlackBirdError, got ${String(error)}`);
  return error.code;
}

/** Run the one sanctioned migration command. */
function runCli(args: readonly string[]): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: "utf8" });
  return { status: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/**
 * Extract a function body by brace counting, so a structural claim is about
 * CODE and not about prose.
 *
 * The body brace is searched for AFTER the parameter list closes: a signature
 * like `openStore(options: OpenStoreOptions = {})` contains a `{}` of its own,
 * and taking the first brace in the source would capture the signature and
 * silently pass every assertion made about a function body that was never read.
 */
function functionBody(source: string, header: string): string {
  const start = source.indexOf(header);
  assert.notEqual(start, -1, `could not find ${header} in the source under inspection`);
  const paramsEnd = source.indexOf(")", start + header.length - 1);
  assert.notEqual(paramsEnd, -1, `could not find the end of the parameter list after ${header}`);
  let depth = 0;
  for (let i = source.indexOf("{", paramsEnd); i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced braces after ${header}`);
}

// ==================================================================== 18.1

test("18.1 a normal runtime open refuses a v(N-1) database and performs no DDL", async () => {
  const dir = freshDir("ms-1");
  try {
    const path = join(dir, "blackbird.db");
    buildAtVersion(path, SCHEMA_VERSION - 1);

    const versionsBefore = readVersions(path);
    const inventoryBefore = readSchemaInventory(path);
    assert.deepEqual(versionsBefore, versionsThrough(SCHEMA_VERSION - 1), "fixture must genuinely be one version behind");

    // NON-VACUITY: the same helper ACCEPTS a current database. Without this
    // arm, "openStore always throws" would satisfy every assertion below.
    const currentPath = join(dir, "current.db");
    const current = openMigratedStoreForControl(currentPath);
    current.close();
    assert.deepEqual(readVersions(currentPath), versionsThrough(SCHEMA_VERSION), "a current database must open without complaint");

    let thrown: unknown = null;
    try {
      openLikeRuntime(path);
    } catch (error) {
      thrown = error;
    }
    assert.ok(thrown !== null, "an ordinary runtime open of an old file must not succeed silently");
    assert.equal(refusalCode(thrown), "SCHEMA_MIGRATION_REQUIRED");
    assert.match(
      (thrown as BlackBirdError).message,
      /scripts\/migrate\.ts/,
      "the refusal must name the command that would actually fix it",
    );

    // The load-bearing assertion: not one schema object moved.
    assert.deepEqual(readVersions(path), versionsBefore, "schema_migrations must be untouched");
    assert.deepEqual(readSchemaInventory(path), inventoryBefore, "no table, index or trigger may be created, altered or dropped");

    // Reported honestly rather than as a stronger claim: openStore DOES set
    // journal_mode=WAL, which rewrites two header bytes. That is a storage-mode
    // setting, not DDL, so it is excluded from the inventory instrument above
    // rather than quietly folded into "nothing changed".
    assert.ok(existsSync(path), "the refusal must leave the file in place, not delete it");
  } finally {
    bestEffortRemove(dir);
  }
});

test("18.1a migration dry-run does not change DELETE journal mode or create sidecars", () => {
  const dir = freshDir("ms-dryrun-journal");
  try {
    const path = join(dir, "blackbird.db");
    const backup = join(dir, "dryrun-backup.db");
    buildAtVersion(path, SCHEMA_VERSION - 1);
    const before = new DatabaseSync(path, { readOnly: true });
    let beforeMode: string;
    try {
      beforeMode = String((before.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toLowerCase();
    } finally {
      before.close();
    }
    assert.equal(beforeMode, "delete", "fixture must exercise the non-WAL journal path");
    assert.equal(existsSync(`${path}-wal`), false);
    assert.equal(existsSync(`${path}-shm`), false);

    const run = runCli(["--db", path, "--backup", backup, "--dry-run", "--json"]);
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    assert.equal(existsSync(backup), false, "dry-run must not create a backup");
    const after = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(String((after.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toLowerCase(), "delete");
    } finally {
      after.close();
    }
    assert.equal(existsSync(`${path}-wal`), false, "dry-run must not create a WAL sidecar");
    assert.equal(existsSync(`${path}-shm`), false, "dry-run must not create a SHM sidecar");
  } finally {
    bestEffortRemove(dir);
  }
});

test("18.1b failed backup observation does not change DELETE journal mode", () => {
  const dir = freshDir("ms-backup-journal");
  try {
    const path = join(dir, "blackbird.db");
    const occupied = join(dir, "occupied-backup.db");
    buildAtVersion(path, SCHEMA_VERSION - 1);
    writeFileSync(occupied, "occupied");
    const run = runCli(["--db", path, "--backup", occupied, "--json"]);
    assert.equal(run.status, 1, `${run.stdout}\n${run.stderr}`);
    const after = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(String((after.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toLowerCase(), "delete");
    } finally {
      after.close();
    }
    assert.equal(existsSync(`${path}-wal`), false, "failed backup must not create a WAL sidecar");
    assert.equal(existsSync(`${path}-shm`), false, "failed backup must not create a SHM sidecar");
  } finally {
    bestEffortRemove(dir);
  }
});

/** Build a current database through the sanctioned migration path, for non-vacuity arms only. */
function openMigratedStoreForControl(path: string): { close(): void } {
  const store = openStore({ path, schemaCheck: "skip" });
  try {
    migrate(store.db);
  } catch (error) {
    store.close();
    throw error;
  }
  return store;
}

// ==================================================================== 18.2

test("18.2 a normal MCP startup does not migrate: it refuses and reports that migration is required", async () => {
  const dir = freshDir("ms-2");
  const previousDb = process.env["BLACKBIRD_DB"];
  try {
    const path = join(dir, "blackbird.db");
    buildAtVersion(path, SCHEMA_VERSION - 1);
    const versionsBefore = readVersions(path);
    const inventoryBefore = readSchemaInventory(path);

    // No `openStore` is injected, so the server uses its REAL opener
    // (`src/mcp/server.ts`), which is the production path.
    process.env["BLACKBIRD_DB"] = path;
    const logLines: string[] = [];
    const server = createServer({ log: (line: string) => void logLines.push(line) });

    try {
      server.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
      const response =
        server.handleMessage({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "memory_search", arguments: { query: "anything" } },
        }) ?? "";

      assert.match(response, /STORE_UNAVAILABLE/, "the server must refuse rather than serve a file it cannot trust");
      assert.match(response, /migrat/i, "the refusal must tell the operator that a migration is required");
      assert.equal(server.isStoreOpen(), false, "no store may be left open after a refusal");
    } finally {
      server.close();
    }

    assert.deepEqual(readVersions(path), versionsBefore, "the MCP server must not have upgraded the file");
    assert.deepEqual(readSchemaInventory(path), inventoryBefore, "the MCP server must not have performed DDL");
  } finally {
    if (previousDb === undefined) delete process.env["BLACKBIRD_DB"];
    else process.env["BLACKBIRD_DB"] = previousDb;
    bestEffortRemove(dir);
  }
});

// ==================================================================== 18.3

test("18.3 a plugin startup does not migrate: it logs one prefixed refusal and changes nothing", async () => {
  const dir = freshDir("ms-3");
  try {
    const path = join(dir, "blackbird.db");
    buildAtVersion(path, 8);
    const versionsBefore = readVersions(path);
    const inventoryBefore = readSchemaInventory(path);

    // No `openStoreFn` is injected, so the observer uses its REAL default
    // opener, which is `openStore({ path, env, cwd })` - the production path.
    const logLines: string[] = [];
    // `compactionContext` and `project` are the two gates in front of the store
    // open (plugin/index.ts:519 and :523). Both are enabled explicitly so this
    // test measures the MIGRATION boundary rather than which features happen to
    // be switched on by default in this environment.
    const observer = new SnapshotObserver({
      config: { ...resolveConfig({}), compactionContext: true, project: "ms3" },
      resolveDbPath: () => path,
      log: (line: string) => void logLines.push(line),
      env: {},
    });
    assert.equal(observer.dbPath(), path, "the observer must be pointed at the old file");

    const attempt = observer.buildCompactionBlock({
      system: [{ text: "remember the deploy plan for the cluster migration" }],
    } as never);

    // Asserting the ATTEMPT REASON first makes the test self-diagnosing: a
    // failure here names the gate that blocked the store open, instead of
    // reporting an empty log and leaving the cause to be guessed.
    assert.equal(
      attempt.reason,
      "store-unavailable",
      `expected the plugin to reach the store open and be refused; got ${JSON.stringify(attempt)}. log:\n${logLines.join("\n")}`,
    );

    const refusal = logLines.filter((line) => line.includes(PLUGIN_ERROR_PREFIX)).join("\n");
    assert.notEqual(refusal, "", `the plugin must report the failure with ${PLUGIN_ERROR_PREFIX}; log was:\n${logLines.join("\n")}`);
    assert.match(refusal, /migrat/i, "the plugin must say a migration is required");

    assert.deepEqual(readVersions(path), versionsBefore, "the plugin must not have upgraded the file");
    assert.deepEqual(readSchemaInventory(path), inventoryBefore, "the plugin must not have performed DDL");
  } finally {
    bestEffortRemove(dir);
  }
});

// ==================================================================== 18.4

test("18.4 the explicit migration command DOES migrate a v(N-1) database, and preserves its data", async () => {
  const dir = freshDir("ms-4");
  try {
    const path = join(dir, "blackbird.db");
    const backup = join(dir, "backup.db");
    buildAtVersion(path, SCHEMA_VERSION - 1);

    // Rows that must survive the upgrade. These are the bookkeeping rows the
    // fixture builder itself wrote, so their survival is measured on data this
    // test did not have to invent column names for.
    const stampsBefore = readAppliedAt(path);
    assert.equal(stampsBefore.length, SCHEMA_VERSION - 1, `the fixture must carry one row for each previous migration, got ${stampsBefore.length}`);
    assert.ok(
      stampsBefore.every((stamp) => typeof stamp === "string" && stamp.length > 0),
      `every pre-existing version must carry a real timestamp, got ${JSON.stringify(stampsBefore)}`,
    );

    const run = runCli(["--db", path, "--backup", backup, "--json"]);
    assert.equal(run.status, 0, `the explicit migration must succeed. stdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
    const report = JSON.parse(run.stdout) as {
      ok: boolean;
      mode: string;
      schemaVersionBefore: number;
      schemaVersionAfter: number;
      applied: number[];
      alreadyApplied: number[];
      backup: { path: string; bytes: number; method: string };
      verification: { ok: boolean; checks: { ok: boolean; name: string }[] };
    };
    assert.equal(report.ok, true);
    assert.equal(report.mode, "apply");
    assert.equal(report.schemaVersionBefore, SCHEMA_VERSION - 1, "it must have started one version behind");
    assert.equal(report.schemaVersionAfter, SCHEMA_VERSION, "and it must have landed on this build's version");
    assert.deepEqual(report.applied, [SCHEMA_VERSION], "only the missing version may be applied");
    assert.deepEqual(report.alreadyApplied, versionsThrough(SCHEMA_VERSION - 1), "the versions already present must be reported, not re-applied");
    assert.ok(report.backup.method.length > 0, "the backup must name the method it used");
    assert.ok(report.verification.checks.length > 0, "the migration must verify its own backup");
    assert.ok(
      report.verification.checks.every((check) => check.ok),
      `every backup verification must pass: ${JSON.stringify(report.verification.checks)}`,
    );

    assert.ok(existsSync(backup), "the backup must exist on disk");
    assert.ok(statSync(backup).size > 0, "the backup must not be an empty file");
    assert.deepEqual(readVersions(path), versionsThrough(SCHEMA_VERSION), "the file must now record every version");
    assert.deepEqual(
      readAppliedAt(path).slice(0, stampsBefore.length),
      stampsBefore,
      "the pre-existing bookkeeping rows must survive byte-for-byte; an upgrade that rewrote history would be indistinguishable from a fresh install here",
    );

    // And the upgraded file is now serviceable by ordinary runtime, which is
    // what makes the refusal in 18.1 a real remediation rather than a dead end.
    const store = openLikeRuntime(path);
    store.close();
  } finally {
    bestEffortRemove(dir);
  }
});

// ==================================================================== 18.5

test("18.5 the explicit migration command refuses to run without a backup, and changes nothing", async () => {
  const dir = freshDir("ms-5");
  try {
    const path = join(dir, "blackbird.db");
    buildAtVersion(path, SCHEMA_VERSION - 1);
    const versionsBefore = readVersions(path);
    const inventoryBefore = readSchemaInventory(path);

    const run = runCli(["--db", path]);
    assert.equal(run.status, 2, "a missing --backup is a bad invocation, which the CLI reports as exit 2");
    assert.match(
      `${run.stdout}\n${run.stderr}`,
      /--backup <path> is required/,
      "the refusal must name the missing flag",
    );
    assert.deepEqual(readVersions(path), versionsBefore, "a refused invocation must not migrate");
    assert.deepEqual(readSchemaInventory(path), inventoryBefore, "a refused invocation must not perform DDL");

    // The same refusal in machine-readable form, so a script can rely on it.
    const jsonRun = runCli(["--db", path, "--json"]);
    assert.equal(jsonRun.status, 2);
    const parsed = JSON.parse(jsonRun.stdout) as { ok: boolean; error: { code: string; stage: string } };
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error.code, "USAGE");
    assert.equal(parsed.error.stage, "usage");

    // NON-VACUITY: exit 2 means "the invocation is wrong", not "the tool is
    // broken". With a backup the very same database migrates cleanly.
    const okRun = runCli(["--db", path, "--backup", join(dir, "ok.db"), "--json"]);
    assert.equal(okRun.status, 0, `with a backup it must succeed: ${okRun.stdout}${okRun.stderr}`);
    assert.deepEqual(readVersions(path), versionsThrough(SCHEMA_VERSION));
  } finally {
    bestEffortRemove(dir);
  }
});

// ==================================================================== 18.6

test("18.6 an unsupported or ambiguous schema fails closed, with a distinct code per condition", async () => {
  const dir = freshDir("ms-6");
  try {
    // Arm A: written by a build that knows a version this one does not.
    const tooNew = join(dir, "too-new.db");
    buildAtVersion(tooNew, SCHEMA_VERSION);
    const bump = new DatabaseSync(tooNew);
    try {
      bump.prepare("INSERT OR REPLACE INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(
        SCHEMA_VERSION + 1,
        new Date().toISOString(),
      );
    } finally {
      bump.close();
    }
    let errorA: unknown = null;
    try {
      openLikeRuntime(tooNew);
    } catch (error) {
      errorA = error;
    }
    assert.equal(refusalCode(errorA), "SCHEMA_VERSION_TOO_NEW", "a newer file must not be downgraded by an older build");
    assert.deepEqual(readVersions(tooNew), versionsThrough(SCHEMA_VERSION + 1), "the refusal must not have edited the bookkeeping");

    // Arm B: bookkeeping has a GAP. There is no safe automatic reading of this.
    const gap = join(dir, "gap.db");
    buildAtVersion(gap, SCHEMA_VERSION);
    const punch = new DatabaseSync(gap);
    try {
      punch.prepare("DELETE FROM schema_migrations WHERE version = ?").run(3);
    } finally {
      punch.close();
    }
    let errorB: unknown = null;
    try {
      openLikeRuntime(gap);
    } catch (error) {
      errorB = error;
    }
    assert.equal(refusalCode(errorB), "SCHEMA_INCOMPATIBLE");
    assert.deepEqual(
      (errorB as BlackBirdError).details["missing"],
      [3],
      "the refusal must name WHICH version is missing, not merely that something is",
    );

    // Arm C: the bookkeeping claims this build's version while a table that
    // version must have created is gone - a half-applied file.
    const half = join(dir, "half-applied.db");
    buildAtVersion(half, SCHEMA_VERSION);
    const drop = new DatabaseSync(half);
    try {
      drop.exec("DROP TABLE records_fts");
    } finally {
      drop.close();
    }
    let errorC: unknown = null;
    try {
      openLikeRuntime(half);
    } catch (error) {
      errorC = error;
    }
    assert.equal(refusalCode(errorC), "SCHEMA_INCOMPATIBLE");
    assert.deepEqual((errorC as BlackBirdError).details["missingTable"], "records_fts");

    // NON-VACUITY: none of these refusals is unconditional. The untouched
    // current database from the same builder opens cleanly.
    const fine = join(dir, "fine.db");
    buildAtVersion(fine, SCHEMA_VERSION);
    const store = openLikeRuntime(fine);
    store.close();
  } finally {
    bestEffortRemove(dir);
  }
});

test("18.6a the migration CLI rejects malformed history before creating a backup", () => {
  const dir = freshDir("ms-cli-history");
  try {
    const cases = [
      { name: "gap", mutate: (db: DatabaseSync) => db.prepare("DELETE FROM schema_migrations WHERE version = ?").run(3), originalCode: "SCHEMA_INCOMPATIBLE" },
      { name: "future", mutate: (db: DatabaseSync) => db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(SCHEMA_VERSION + 1, new Date().toISOString()), originalCode: "SCHEMA_VERSION_TOO_NEW" },
    ] as const;
    for (const item of cases) {
      const path = join(dir, `${item.name}.db`);
      const backup = join(dir, `${item.name}.backup.db`);
      buildAtVersion(path, SCHEMA_VERSION);
      const beforeVersions = readVersions(path);
      const db = new DatabaseSync(path);
      try { item.mutate(db); } finally { db.close(); }
      const malformedVersions = readVersions(path);
      const run = runCli(["--db", path, "--backup", backup, "--json"]);
      assert.equal(run.status, 1, `${item.name}: ${run.stdout}\n${run.stderr}`);
      const payload = JSON.parse(run.stdout) as { ok: boolean; error: { code: string; stage: string }; diagnosticPath: string | null };
      assert.equal(payload.ok, false);
      assert.equal(payload.error.code, "MIGRATION_FAILED_RECOVERY_REQUIRED");
      assert.equal(payload.error.stage, "plan");
      assert.equal(existsSync(backup), false, `${item.name}: no backup may be created before history validation`);
      assert.ok(payload.diagnosticPath !== null && existsSync(payload.diagnosticPath));
      const diagnostic = JSON.parse(readFileSync(payload.diagnosticPath, "utf8")) as { originalError: { code: string | null } };
      assert.equal(diagnostic.originalError.code, item.originalCode);
      assert.deepEqual(readVersions(path), malformedVersions, `${item.name}: target bookkeeping must remain unchanged`);
      assert.notDeepEqual(malformedVersions, beforeVersions, `${item.name}: fixture mutation must be real`);
    }
  } finally {
    bestEffortRemove(dir);
  }
});

test("18.6b runtime rejects incomplete V22 exchange tables and indexes", () => {
  const dir = freshDir("ms-v22-sentinels");
  try {
    const cases = [
      { name: "missing-outbox", sql: "DROP TABLE bae_memory_outbox", detail: "missingTable", value: "bae_memory_outbox" },
      { name: "missing-index", sql: "DROP INDEX memory_acquisition_ledger_status", detail: "missingIndex", value: "memory_acquisition_ledger_status" },
    ] as const;
    for (const item of cases) {
      const path = join(dir, `${item.name}.db`);
      buildAtVersion(path, SCHEMA_VERSION);
      const db = new DatabaseSync(path);
      try { db.exec(item.sql); } finally { db.close(); }
      let error: unknown = null;
      try { openLikeRuntime(path); } catch (caught) { error = caught; }
      assert.equal(refusalCode(error), "SCHEMA_INCOMPATIBLE", item.name);
      assert.equal((error as BlackBirdError).details[item.detail], item.value);
    }
  } finally {
    bestEffortRemove(dir);
  }
});

test("18.6e runtime rejects shallow V22 exchange tables with misleading index names", () => {
  const dir = freshDir("ms-v22-shallow-shape");
  try {
    const path = join(dir, "shallow-v22.db");
    buildAtVersion(path, SCHEMA_VERSION);
    const db = new DatabaseSync(path);
    try {
      db.exec(`
        DROP TABLE memory_acquisition_ledger;
        DROP TABLE bae_memory_outbox;
        CREATE TABLE memory_acquisition_ledger (event_id TEXT PRIMARY KEY, status TEXT NOT NULL);
        CREATE INDEX memory_acquisition_ledger_scope ON memory_acquisition_ledger(status);
        CREATE INDEX memory_acquisition_ledger_idempotency ON memory_acquisition_ledger(status);
        CREATE INDEX memory_acquisition_ledger_status ON memory_acquisition_ledger(event_id);
        CREATE TABLE bae_memory_outbox (event_id TEXT PRIMARY KEY, status TEXT NOT NULL);
        CREATE INDEX bae_memory_outbox_ready ON bae_memory_outbox(event_id);
      `);
    } finally {
      db.close();
    }

    let error: unknown = null;
    try { openLikeRuntime(path); } catch (caught) { error = caught; }
    assert.equal(refusalCode(error), "SCHEMA_INCOMPATIBLE");
    const details = (error as BlackBirdError).details as Record<string, unknown>;
    const missingColumns = Array.isArray(details["missingColumns"]) ? details["missingColumns"] : [];
    const wrongIndexes = Array.isArray(details["wrongIndexes"]) ? details["wrongIndexes"] : [];
    assert.ok(
      missingColumns.length > 0 || wrongIndexes.length > 0,
      `shape refusal must identify missing columns or wrong indexes: ${JSON.stringify(details)}`,
    );
  } finally {
    bestEffortRemove(dir);
  }
});

test("18.6c migration CLI rejects an already-recorded but incomplete V22 schema without restoring the target", () => {
  const dir = freshDir("ms-cli-v22-shape");
  try {
    const path = join(dir, "incomplete-v22.db");
    const backup = join(dir, "pre-migration.db");
    buildAtVersion(path, SCHEMA_VERSION);
    const malformed = new DatabaseSync(path);
    try {
      malformed.exec("DROP TABLE bae_memory_outbox");
    } finally {
      malformed.close();
    }
    const versionsBefore = readVersions(path);
    const inventoryBefore = readSchemaInventory(path);

    const run = runCli(["--db", path, "--backup", backup, "--json"]);
    assert.equal(run.status, 1, `${run.stdout}\n${run.stderr}`);
    const payload = JSON.parse(run.stdout) as {
      ok: boolean;
      error: { code: string; stage: string };
      diagnosticPath: string | null;
    };
    assert.equal(payload.ok, false, "an incomplete V22 schema must not produce a successful report");
    assert.equal(payload.error.code, "MIGRATION_FAILED_RECOVERY_REQUIRED");
    assert.equal(payload.error.stage, "plan", "the current CLI validates V22 shape before backup and DDL");
    assert.ok(payload.diagnosticPath !== null && existsSync(payload.diagnosticPath));
    if (payload.error.stage === "plan") {
      assert.equal(existsSync(backup), false, "plan-stage refusal must not create a backup");
    } else {
      assert.ok(existsSync(backup), "a post-backup refusal must retain the verified backup");
    }
    assert.deepEqual(readVersions(path), versionsBefore, "failed shape verification must not alter migration bookkeeping");
    assert.deepEqual(readSchemaInventory(path), inventoryBefore, "failed shape verification must not replace the target automatically");
    const target = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(target.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='bae_memory_outbox'").get(), undefined);
    } finally {
      target.close();
    }
  } finally {
    bestEffortRemove(dir);
  }
});

test("18.6d migration CLI rejects an arbitrary SQLite file without schema_migrations", () => {
  const dir = freshDir("ms-cli-arbitrary-sqlite");
  try {
    const path = join(dir, "foreign.db");
    const backup = join(dir, "pre-migration.db");
    const db = new DatabaseSync(path);
    try {
      db.exec("CREATE TABLE foreign_payload(id INTEGER PRIMARY KEY, value TEXT NOT NULL)");
      db.prepare("INSERT INTO foreign_payload(id, value) VALUES (?, ?)").run(1, "keep");
    } finally {
      db.close();
    }
    const inventoryBefore = readSchemaInventory(path);

    const run = runCli(["--db", path, "--backup", backup, "--json"]);
    assert.equal(run.status, 1, `${run.stdout}\n${run.stderr}`);
    const payload = JSON.parse(run.stdout) as {
      ok: boolean;
      error: { code: string; stage: string };
      diagnosticPath: string | null;
    };
    assert.equal(payload.ok, false);
    assert.equal(payload.error.code, "MIGRATION_FAILED_RECOVERY_REQUIRED");
    assert.equal(payload.error.stage, "plan");
    assert.ok(payload.diagnosticPath !== null && existsSync(payload.diagnosticPath));
    const diagnostic = JSON.parse(readFileSync(payload.diagnosticPath, "utf8")) as { originalError: { code: string | null } };
    assert.equal(diagnostic.originalError.code, "SCHEMA_INCOMPATIBLE");
    assert.equal(existsSync(backup), false, "arbitrary SQLite files must be rejected before backup");
    assert.deepEqual(readSchemaInventory(path), inventoryBefore, "rejection must preserve sqlite_master");
  } finally {
    bestEffortRemove(dir);
  }
});

// ==================================================================== 18.7

test("18.7 concurrent normal runtimes all fail closed and none of them starts a migration", async () => {
  const dir = freshDir("ms-7");
  try {
    const path = join(dir, "blackbird.db");
    buildAtVersion(path, SCHEMA_VERSION - 1);
    const versionsBefore = readVersions(path);
    const inventoryBefore = readSchemaInventory(path);

    const attempts = await Promise.all(
      Array.from({ length: 8 }, async () => {
        try {
          openLikeRuntime(path);
          return { code: "OPENED" };
        } catch (error) {
          return { code: refusalCode(error) };
        }
      }),
    );

    assert.equal(attempts.length, 8);
    assert.deepEqual(
      [...new Set(attempts.map((attempt) => attempt.code))],
      ["SCHEMA_MIGRATION_REQUIRED"],
      "every concurrent runtime must refuse, and no runtime may succeed by migrating behind the others",
    );

    assert.deepEqual(readVersions(path), versionsBefore, "no runtime may have upgraded the file");
    assert.deepEqual(readSchemaInventory(path), inventoryBefore, "no runtime may have performed DDL");
    assert.equal(
      (readVersions(path) ?? []).includes(SCHEMA_VERSION),
      false,
      "specifically: the current version must NOT have been recorded by a runtime",
    );
  } finally {
    bestEffortRemove(dir);
  }
});

// ==================================================================== 18.8

test("18.8 only the explicit migration entry point can execute migrations: the openers contain no DDL", () => {
  // The runtime half: an ordinary open of a path that does not exist creates
  // the FILE (that is what SQLite does) and still creates no schema.
  const dir = freshDir("ms-8");
  try {
    const path = join(dir, "never-existed.db");
    assert.equal(existsSync(path), false);
    let thrown: unknown = null;
    try {
      openLikeRuntime(path);
    } catch (error) {
      thrown = error;
    }
    assert.equal(refusalCode(thrown), "SCHEMA_MIGRATION_REQUIRED");
    assert.deepEqual(readVersions(path), [], "an ordinary open must not have created a bookkeeping table");
    assert.deepEqual(
      readSchemaInventory(path),
      [],
      "an ordinary open must leave the file with no schema objects at all",
    );
  } finally {
    bestEffortRemove(dir);
  }

  // The structural half, because one grep is not a call graph (TASK.md 12/23).
  // These are claims about CODE, extracted by brace counting, not about prose.
  const storeSource = readFileSync(STORE_PATH, "utf8");
  const openStoreBody = functionBody(storeSource, "export function openStore(");

  assert.equal(/\bmigrate\s*\(/.test(openStoreBody), false, "openStore must not call migrate() anywhere in its body");
  for (const ddl of ["CREATE TABLE", "ALTER TABLE", "DROP TABLE", "CREATE INDEX", "CREATE TRIGGER", "CREATE VIEW"]) {
    assert.equal(openStoreBody.includes(ddl), false, `openStore must not contain ${ddl}`);
  }
  // The only statements openStore runs are pragmas, and none of them is DDL.
  const execCalls = [...openStoreBody.matchAll(/db\.exec\(\s*[`"']([^`"']*)/g)].map((match) => match[1]!.trim().toUpperCase());
  assert.ok(execCalls.length > 0, "openStore should still be setting pragmas - if this is 0 the body changed shape");
  for (const statement of execCalls) {
    assert.match(statement, /^(PRAGMA|BEGIN IMMEDIATE|COMMIT|ROLLBACK)/, `unexpected non-pragma statement in openStore: ${statement}`);
  }

  // The MCP server and the plugin reach storage only through openStore, and
  // neither passes anything that could re-enable migration.
  const serverSource = readFileSync(SERVER_PATH, "utf8");
  const serverOpeners = [...serverSource.matchAll(/openStore\s*\(([^)]*)\)/g)].map((match) => match[1]!.trim());
  assert.ok(serverOpeners.length > 0, "the MCP server should call openStore somewhere");
  for (const args of serverOpeners) {
    assert.equal(/schemaCheck\s*:/.test(args), false, `the MCP opener must not pass schemaCheck: ${args}`);
    assert.equal(/migrate\s*:/.test(args), false, `the MCP opener must not pass migrate: ${args}`);
  }
});

test("18.9 a migration failure keeps target and backup intact and writes a recovery diagnostic", (t) => {
  const dir = freshDir("ms-9");
  try {
    const path = join(dir, "target.db");
    const backup = join(dir, "pre-migration.db");
    buildAtVersion(path, SCHEMA_VERSION - 1);

    // Force V23's index DDL to fail after the migration transaction has begun.
    const conflicting = new DatabaseSync(path);
    try {
      conflicting.exec("CREATE TABLE bb_context_mutation_dependency_event (event_id TEXT PRIMARY KEY)");
    } finally {
      conflicting.close();
    }
    const versionsBefore = readVersions(path);
    const inventoryBefore = readSchemaInventory(path);

    const run = runCli(["--db", path, "--backup", backup, "--json"]);
    assert.equal(run.status, 1, `${run.stdout}${run.stderr}`);
    const payload = JSON.parse(run.stdout) as {
      ok: boolean;
      error: { code: string; stage: string };
      diagnosticPath: string | null;
    };
    assert.equal(payload.ok, false);
    assert.equal(payload.error.code, "MIGRATION_FAILED_RECOVERY_REQUIRED");
    assert.equal(payload.error.stage, "migrate");
    assert.ok(payload.diagnosticPath !== null);
    assert.ok(existsSync(payload.diagnosticPath));
    const diagnostic = JSON.parse(readFileSync(payload.diagnosticPath, "utf8")) as {
      status: string;
      stage: string;
      attemptId: string;
      dbPath: string;
      backupPath: string;
    };
    assert.equal(diagnostic.status, "MIGRATION_FAILED_RECOVERY_REQUIRED");
    assert.equal(diagnostic.stage, "migrate");
    assert.ok(diagnostic.attemptId.length > 0);
    assert.equal(diagnostic.dbPath, path);
    assert.equal(diagnostic.backupPath, backup);

    assert.deepEqual(readVersions(path), versionsBefore, "failed migration left schema bookkeeping unchanged");
    assert.deepEqual(readSchemaInventory(path), inventoryBefore, "transaction rollback left DDL unchanged");
    const target = new DatabaseSync(path, { readOnly: true });
    try {
      const columns = (target.prepare("PRAGMA table_info(bb_context_mutation_dependency_event)").all() as { name: string }[]).map((row) => row.name);
      assert.deepEqual(columns, ["event_id"], "failure did not replace target from the earlier backup");
    } finally {
      target.close();
    }
    assert.ok(existsSync(backup), "pre-migration backup remains available");
    const backupDb = new DatabaseSync(backup, { readOnly: true });
    try {
      assert.deepEqual(readVersions(backup), versionsBefore);
    } finally {
      backupDb.close();
    }
  } finally {
    bestEffortRemove(dir);
  }
});
