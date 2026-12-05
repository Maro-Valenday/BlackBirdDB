/**
 * The versioned migration TOOL (TASK.md §31): plan, backup, validate, apply,
 * report, plus the pure row-count maintenance that belongs with the
 * schema it maintains.
 *
 * Four rules this module is built around, each with the measurement that
 * established it (see the R2 probe scripts in the evidence directory):
 *
 *  1. A BACKUP IS `VACUUM INTO`, NEVER A FILE COPY OF THE `.db`.
 *     BlackBirdDB runs in WAL mode, so the live database is really THREE files
 *     (`blackbird.db`, `-wal`, `-shm`). Copying the main file alone copies a
 *     stale snapshot that is missing every write still sitting in the WAL. SQLite
 *     measured "cannot VACUUM from within a transaction", so the backup is
 *     issued on an idle connection, never inside `withTransaction` - and it also
 *     works on a read-only connection, which is what makes "look, then back up,
 *     then write" a real ordering rather than a slogan.
 *     `VACUUM INTO` refuses an existing target (measured: the target's bytes are
 *     left untouched), and this tool refuses one too, with a code and a message,
 *     rather than deleting a backup the caller may still need.
 *
 *  2. A FILE HASH OF A BACKUP AGAINST ITS OWN SOURCE IS VACUOUS.
 *     A copy has the same bytes as the file it was copied from, so hashing both
 *     proves only that `copy` works. `verifyBackup` is therefore a SEMANTIC
 *     proof: per-table COUNT(*) for every table on both sides, a row-for-row
 *     full-tuple identity check of `records`, a wide aggregate tuple, and
 *     `sqlite_master` equality. Those four disagree the moment a single row,
 *     byte, column or index differs - and the two negative controls in
 *     tests/migration-v2.test.ts (a backup missing a row, and a backup with one
 *     byte of one body changed at an UNCHANGED row count) exist to prove this
 *     verifier can fail at all.
 *
 *  3. NOTHING IS WRITTEN BEFORE THE BACKUP IS TAKEN AND VERIFIED.
 *     `applyMigration` opens the file without migrating, counts everything,
 *     backs up, verifies, and only then runs `migrate()`. If any phase fails,
 *     the target and backup remain untouched by recovery logic and the error
 *     names the stage for separate review.
 *
 *  4. RECOVERY IS EXPLICIT. A migration failure may leave a partial state if
 *     SQLite cannot roll back; replacing the target automatically could erase
 *     newer writes and conceal the original failure.
 *
 * `maintenanceMode` is deliberately NOT here: it is a runtime gate over the MCP
 * server's write paths, which is a different concern from the schema. What DOES
 * belong here is `trimTelemetry`, pure row-count maintenance over the table this
 * schema creates.
 *
 * Dependency direction: this module sits ABOVE store.ts and imports it; nothing in
 * store.ts imports this module, so the migration machinery cannot become a
 * dependency of the thing it migrates.
 */

import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { closeSync, existsSync, mkdirSync, openSync, readSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { BlackBirdError, MIGRATIONS, SCHEMA_VERSION, assertSchemaReady, fail, migrate, openStore } from "./store.ts";
import type { MigrationResult } from "./store.ts";
import { sqlTextLiteral } from "./records.ts";
import { isoTimestamp } from "./text.ts";

/** The 16-byte header every SQLite database file starts with (measured). */
export const SQLITE_MAGIC = "SQLite format 3\u0000";

/** The telemetry table this schema creates; `trimTelemetry` refuses to invent one. */
export const TELEMETRY_TABLE = "search_telemetry";

/** Rows kept by default when no `keep` is given (TASK.md §20: telemetry is a sample). */
export const TELEMETRY_DEFAULT_KEEP = 500;

/**
 * Every stage `applyMigration` can stop in. The failing stage is part of the
 * error, never inferred by the reader.
 */
export type MigrationStage = "validate" | "open" | "plan" | "backup" | "verify-backup" | "lock" | "migrate" | "verify-after-migration" | "commit" | "report";

export interface MigrationErrorSummary {
  name: string;
  code: string | null;
  message: string;
}

export interface MigrationFailureDetails {
  status: "MIGRATION_FAILED_RECOVERY_REQUIRED" | "BLOCKED_SQLITE_WRITE_LOCK";
  attemptId: string;
  stage: MigrationStage;
  dbPath: string;
  backupPath: string;
  originalError: MigrationErrorSummary;
}

export class MigrationAttemptError extends BlackBirdError {
  readonly cause: unknown;
  readonly failure: MigrationFailureDetails;

  constructor(failure: MigrationFailureDetails, cause: unknown) {
    super(
      failure.status,
      `${failure.status}: attempt ${failure.attemptId} failed during ${failure.stage}; inspect the target and retain the backup before recovery. Original error: ${failure.originalError.message}`,
      failure,
    );
    this.name = "MigrationAttemptError";
    this.cause = cause;
    this.failure = failure;
  }
}

function errorSummary(error: unknown): MigrationErrorSummary {
  const candidate = error as { name?: unknown; code?: unknown; message?: unknown } | null;
  return {
    name: typeof candidate?.name === "string" ? candidate.name : "Error",
    code: typeof candidate?.code === "string" ? candidate.code : null,
    message: (error instanceof Error ? error.message : String(error)).replace(/[\u0000-\u001f\u007f]/gu, " ").slice(0, 800),
  };
}

function migrationAttemptError(error: unknown, attemptId: string, stage: MigrationStage, dbPath: string, backupPath: string): MigrationAttemptError {
  if (error instanceof MigrationAttemptError) return error;
  const status = error instanceof BlackBirdError && error.code === "BLOCKED_SQLITE_WRITE_LOCK"
    ? "BLOCKED_SQLITE_WRITE_LOCK"
    : "MIGRATION_FAILED_RECOVERY_REQUIRED";
  return new MigrationAttemptError({
    status,
    attemptId,
    stage,
    dbPath,
    backupPath,
    originalError: errorSummary(error),
  }, error);
}

/* -------------------------------------------------------------------------- */
/* small shared helpers                                                        */
/* -------------------------------------------------------------------------- */

/**
 * R3c-I2 (E3). This module used to carry its own private copy of the SQL string
 * literal escape - byte-identical to records.ts's, which is precisely why nobody
 * noticed it. It is now IMPORTED.
 *
 * The dependency direction this file's header promises ("sits ABOVE store.ts and
 * imports it; nothing in store.ts imports this module") still holds: records.ts
 * also sits above store.ts and imports it, store.ts imports nothing from src/ at
 * all, and no module in src/ imports migrate-v2.ts - only scripts/migrate.ts and
 * tests/migration-v2.test.ts do. So this edge adds no cycle.
 * tests/integration-2.test.ts asserts the one-definition property, and the
 * both-orders import probe in the evidence pack is what proves the absence of a
 * cycle rather than arguing it.
 */

/** An identifier this module is willing to interpolate (never caller data). */
function isPlainIdentifier(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

function resolvePath(path: string): string {
  return resolve(path);
}

function tableNames(db: DatabaseSync): string[] {
  return (
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as Array<{ name: string }>
  ).map((row) => String(row.name));
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return (
    db
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name) !== undefined
  );
}

/** `type:name` of every schema object, used to report what a migration created. */
function schemaObjectNames(db: DatabaseSync): string[] {
  return (
    db.prepare("SELECT type, name FROM sqlite_master ORDER BY type, name").all() as Array<{
      type: string;
      name: string;
    }>
  ).map((row) => `${String(row.type)}:${String(row.name)}`);
}

/* -------------------------------------------------------------------------- */
/* 1. is this even a database?                                                 */
/* -------------------------------------------------------------------------- */

/**
 * True when `path` is a file SQLite would accept.
 *
 * The magic bytes are checked by hand because `new DatabaseSync(path)` is LAZY on
 * this runtime: measured, it opens a text file that merely starts with the words
 * "SQLite format 3" WITHOUT THROWING, and the failure only surfaces on the first
 * real statement. A constructor that opens junk is not a validator.
 *
 * A zero-byte file counts as valid: SQLite itself treats it as an empty database,
 * which is what makes a fresh install work.
 */
export function isSqliteDatabaseFile(path: string): boolean {
  const target = resolvePath(path);
  if (!existsSync(target)) return false;
  let size: number;
  try {
    const stat = statSync(target);
    if (!stat.isFile()) return false;
    size = stat.size;
  } catch {
    return false;
  }
  if (size === 0) return true;
  if (size < SQLITE_MAGIC.length) return false;
  const buffer = Buffer.alloc(SQLITE_MAGIC.length);
  let fd: number | undefined;
  try {
    fd = openSync(target, "r");
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    return read === buffer.length && buffer.toString("latin1") === SQLITE_MAGIC;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Nothing useful to do: the verdict is already computed.
      }
    }
  }
}

/** Refuse a file that is not a database, with a code that says which problem it is. */
export function assertSqliteDatabaseFile(path: string, stage: MigrationStage = "validate"): void {
  const target = resolvePath(path);
  if (!existsSync(target)) {
    fail("DB_FILE_MISSING", `stage=${stage}: ${target} does not exist.`, { stage, path: target });
  }
  if (!isSqliteDatabaseFile(target)) {
    fail(
      "NOT_SQLITE",
      `stage=${stage}: ${target} is not a SQLite database (its first 16 bytes are not the SQLite header), so it was not opened and nothing was written.`,
      { stage, path: target },
    );
  }
}

/* -------------------------------------------------------------------------- */
/* 2. the plan                                                                 */
/* -------------------------------------------------------------------------- */

export interface MigrationPlanEntry {
  version: number;
  name: string;
  applied_at: string | null;
}

export interface MigrationPlan {
  /** Highest version recorded in schema_migrations, or 0 when nothing is recorded. */
  currentVersion: number;
  /** Highest version this build knows how to produce. */
  targetVersion: number;
  /** Migrations this build knows and this database has not recorded, in order. */
  pending: Array<{ version: number; name: string }>;
  /** Everything recorded in this database, in order, whether or not this build knows it. */
  applied: MigrationPlanEntry[];
  upToDate: boolean;
  /** False on a database that has no schema_migrations table at all (fresh install). */
  schemaMigrationsTablePresent: boolean;
}

/** The schema version recorded in `db`, or 0 when nothing is recorded. */
export function schemaVersionOf(db: DatabaseSync): number {
  if (!hasTable(db, "schema_migrations")) return 0;
  const row = db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: unknown } | undefined;
  if (row === undefined || row.v === null || row.v === undefined) return 0;
  return Number(row.v);
}

function nameOf(version: number): string {
  return MIGRATIONS.find((migration) => migration.version === version)?.name ?? "unknown_to_this_build";
}

/**
 * What is recorded, what is missing, and what this build would do about it.
 * Pure read: it opens nothing, writes nothing, and creates no table.
 */
export function planMigration(db: DatabaseSync): MigrationPlan {
  const present = hasTable(db, "schema_migrations");
  const applied: MigrationPlanEntry[] = present
    ? (
        db.prepare("SELECT version, applied_at FROM schema_migrations ORDER BY version").all() as Array<{
          version: number;
          applied_at: string | null;
        }>
      ).map((row) => ({
        version: Number(row.version),
        name: nameOf(Number(row.version)),
        applied_at: row.applied_at ?? null,
      }))
    : [];
  const done = new Set(applied.map((row) => row.version));
  const pending = MIGRATIONS.filter((migration) => !done.has(migration.version)).map((migration) => ({
    version: migration.version,
    name: migration.name,
  }));
  const currentVersion = applied.reduce((max, row) => (row.version > max ? row.version : max), 0);
  return {
    currentVersion,
    targetVersion: SCHEMA_VERSION,
    pending,
    applied,
    upToDate: pending.length === 0,
    schemaMigrationsTablePresent: present,
  };
}

/**
 * Validate migration bookkeeping before the CLI takes a backup or applies DDL.
 * A missing row in an otherwise newer history is not a pending migration: it is
 * an ambiguous file that needs human recovery.
 */
function validateMigrationHistory(db: DatabaseSync): void {
  if (!hasTable(db, "schema_migrations")) {
    const objects = db.prepare(
      "SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
    ).all() as Array<{ type: string; name: string }>;
    if (objects.length > 0) {
      fail(
        "SCHEMA_INCOMPATIBLE",
        "the existing SQLite file has user-defined schema objects but no schema_migrations table; it is not a fresh BlackBirdDB database and migration was refused before backup",
        { reason: "schema_migrations missing on non-empty SQLite", objects },
      );
    }
    return;
  }
  let rows: Array<{ version: unknown; applied_at: unknown }>;
  try {
    rows = db.prepare("SELECT version, applied_at FROM schema_migrations ORDER BY version").all() as Array<{
      version: unknown;
      applied_at: unknown;
    }>;
  } catch (error) {
    fail("SCHEMA_INCOMPATIBLE", `schema_migrations could not be read: ${String(error)}`, {
      reason: "schema_migrations unreadable",
    });
  }
  const versions: number[] = [];
  for (const row of rows) {
    if (!Number.isInteger(row.version) || Number(row.version) < 1
      || typeof row.applied_at !== "string" || row.applied_at.trim() === "") {
      fail("SCHEMA_INCOMPATIBLE", "schema_migrations contains malformed bookkeeping; migration was refused before backup", {
        reason: "malformed schema_migrations row",
      });
    }
    const version = Number(row.version);
    if (versions.includes(version)) {
      fail("SCHEMA_INCOMPATIBLE", `schema_migrations contains duplicate version ${version}; migration was refused before backup`, {
        reason: "duplicate migration version", version,
      });
    }
    versions.push(version);
  }
  if (versions.length === 0) return;
  const highest = Math.max(...versions);
  if (highest > SCHEMA_VERSION) {
    fail("SCHEMA_VERSION_TOO_NEW", `database records schema version ${highest}, but this build knows only up to ${SCHEMA_VERSION}`, {
      recorded: highest, required: SCHEMA_VERSION,
    });
  }
  const known = new Set(MIGRATIONS.map((migration) => migration.version));
  const unknown = versions.filter((version) => !known.has(version));
  if (unknown.length > 0) {
    fail("SCHEMA_INCOMPATIBLE", `schema_migrations contains unknown version(s): ${unknown.join(", ")}`, {
      reason: "unknown migration version", unknown,
    });
  }
  const present = new Set(versions);
  const missing: number[] = [];
  for (let version = 1; version <= highest; version += 1) {
    if (!present.has(version)) missing.push(version);
  }
  if (missing.length > 0) {
    fail("SCHEMA_INCOMPATIBLE", `schema_migrations has gaps before version ${highest}: ${missing.join(", ")}`, {
      reason: "migration history gap", missing, recorded: highest,
    });
  }
}

function freshMigrationPlan(): MigrationPlan {
  return {
    currentVersion: 0,
    targetVersion: SCHEMA_VERSION,
    pending: MIGRATIONS.map((migration) => ({ version: migration.version, name: migration.name })),
    applied: [],
    upToDate: false,
    schemaMigrationsTablePresent: false,
  };
}

/* -------------------------------------------------------------------------- */
/* 3. counting rows (semantic, never a file hash)                              */
/* -------------------------------------------------------------------------- */

/**
 * `COUNT(*)` for one table, or null when the object cannot be counted.
 *
 * null rather than a throw on purpose: `sqlite_master` lists objects SQLite will
 * not accept a `COUNT(*)` against, and one uncountable object must not take a
 * whole report down. Returning null keeps "I cannot count this" distinguishable
 * from "this is empty".
 */
export function countRowsOf(db: DatabaseSync, table: string): number | null {
  if (!isPlainIdentifier(table)) return null;
  try {
    const row = db.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get() as { c: unknown } | undefined;
    if (row === undefined) return null;
    const value = Number(row.c);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Per-table row counts for every table `db` lists.
 *
 * FTS5's shadow tables (`records_fts_data`, `records_fts_idx`, `records_fts_docsize`,
 * `records_fts_config`) are included on purpose: they are real tables holding real
 * rows, and a before/after table that quietly omitted them would hide exactly the
 * kind of re-indexing a migration must be checked for.
 */
export function countTableRows(db: DatabaseSync): Array<{ table: string; count: number | null }> {
  return tableNames(db).map((table) => ({ table, count: countRowsOf(db, table) }));
}

export interface TableCountDelta {
  table: string;
  before: number | null;
  after: number | null;
}

/** Two snapshots of the same database, merged into one before/after report. */
export function diffTableCounts(
  before: ReadonlyArray<{ table: string; count: number | null }>,
  after: ReadonlyArray<{ table: string; count: number | null }>,
): TableCountDelta[] {
  const map = new Map<string, { before: number | null; after: number | null }>();
  for (const row of before) map.set(row.table, { before: row.count, after: null });
  for (const row of after) {
    const existing = map.get(row.table);
    if (existing === undefined) map.set(row.table, { before: null, after: row.count });
    else existing.after = row.count;
  }
  return [...map.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([table, value]) => ({ table, before: value.before ?? 0, after: value.after ?? 0 }));
}

/**
 * Render the before/after table. Exactly three columns, because that is the shape
 * the migration report is specified to have; the last cell is never padded, so a
 * row can be compared line by line.
 */
export function formatCountTable(counts: ReadonlyArray<TableCountDelta>): string {
  const cell = (value: number | null): string => (value === null || value === undefined ? "-" : String(value));
  const rows = counts.map((row) => [row.table, cell(row.before), cell(row.after)]);
  const width = rows.reduce((max, row) => (row[0]!.length > max ? row[0]!.length : max), "TABLE".length);
  const line = (cells: string[]): string => `${cells[0]!.padEnd(width)}  ${cells[1]!.padStart(9)}  ${cells[2]}`;
  return [line(["TABLE", "BEFORE", "AFTER"]), ...rows.map(line)].join("\n");
}

/* -------------------------------------------------------------------------- */
/* 4. the backup                                                               */
/* -------------------------------------------------------------------------- */

export interface BackupInfo {
  path: string;
  /** Size of the backup file in bytes, read back from disk after it was written. */
  bytes: number;
  createdAt: string;
  /** How it was made. There is no other way in this module. */
  method: "VACUUM INTO";
}

/**
 * Snapshot `db` into `backupPath` with `VACUUM INTO`, and report its size.
 *
 * The target must not exist. SQLite refuses to overwrite one (measured), and this
 * function refuses before even asking, so the refusal arrives as
 * BACKUP_TARGET_EXISTS naming the path instead of as SQLite's "file is not a
 * database" - which is what SQLite actually says when the target exists but is not
 * itself a database. An existing backup is never deleted on the caller's behalf.
 */
export function backupDatabase(db: DatabaseSync, backupPath: string): BackupInfo {
  const target = resolvePath(backupPath);
  if (existsSync(target)) {
    fail(
      "BACKUP_TARGET_EXISTS",
      `stage=backup: ${target} already exists, so it was NOT overwritten. Move it aside or choose another path; this tool does not delete a backup you may still need. Nothing was written.`,
      { stage: "backup", path: target },
    );
  }
  mkdirSync(dirname(target), { recursive: true });
  try {
    db.exec(`VACUUM INTO ${sqlTextLiteral(target)}`);
  } catch (error) {
    fail("BACKUP_FAILED", `stage=backup: VACUUM INTO ${target} failed: ${String(error)}`, {
      stage: "backup",
      path: target,
      cause: String(error),
    });
  }
  if (!existsSync(target)) {
    fail("BACKUP_MISSING", `stage=backup: VACUUM INTO reported success but ${target} does not exist.`, {
      stage: "backup",
      path: target,
    });
  }
  return { path: target, bytes: statSync(target).size, createdAt: isoTimestamp(), method: "VACUUM INTO" };
}

/* -------------------------------------------------------------------------- */
/* 5. verifying the backup, semantically                                       */
/* -------------------------------------------------------------------------- */

export interface VerificationCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface TableCountComparison {
  table: string;
  live: number | null;
  backup: number | null;
  equal: boolean;
}

export interface BackupVerification {
  ok: boolean;
  checks: VerificationCheck[];
  tableCounts: TableCountComparison[];
  recordsIdentity: { rows: number; ok: boolean; firstDifference: string | null };
  // `null` on either side means "this database has no `records` table" - the state
  // of a fresh install. Both sides null verifies equal; one side null is a
  // mismatch. `aggregate.ok` is the single authority on that verdict.
  aggregate: { live: string | null; backup: string | null; ok: boolean };
  schemaMaster: { live: number; backup: number; ok: boolean; firstDifference: string | null };
  mismatches: string[];
}

/** The v1 columns, compared one by one. Deliberately not `SELECT *`. */
const RECORDS_COLUMNS = [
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

/**
 * Wide aggregate over `records`: one tuple that has to agree for the copy to be
 * faithful. Cheap, and it fails on things a per-table count cannot see (a changed
 * body, a rewritten timestamp, a different set of projects).
 *
 * RETURNS `null` WHEN THERE IS NO `records` TABLE, rather than throwing, and that
 * distinction is load-bearing (see `aggregateEqual`). `SELECT ... FROM records`
 * on a database that has never been migrated is not a failed verification - it is
 * the state of a fresh install, which `applyMigration` explicitly supports. A
 * throw here would escape `verifyBackup`, whose whole contract is to RETURN a
 * report and never raise: `applyMigration` has no way to turn a raw
 * `ERR_SQLITE_ERROR` into the `BACKUP_VERIFY_FAILED` error, the failing stage
 * name would be lost and the migration diagnostic would be incomplete.
 *
 * This function was measured doing exactly that (tests/migration-v2.test.ts,
 * "applyMigration on a brand new path creates the database and reports the same
 * schema"), so the guard is not defensive decoration.
 */
function recordsAggregate(db: DatabaseSync): string | null {
  if (!hasTable(db, "records")) return null;
  const row = db
    .prepare(
      `SELECT COUNT(*) AS rows,
              SUM(LENGTH(body)) AS body_chars,
              SUM(LENGTH(title)) AS title_chars,
              SUM(LENGTH(content_hash)) AS hash_chars,
              MIN(created_at) AS first_created,
              MAX(created_at) AS last_created,
              MAX(updated_at) AS last_updated,
              COUNT(DISTINCT project) AS projects,
              COUNT(DISTINCT kind) AS kinds,
              COUNT(DISTINCT status) AS statuses
       FROM records`,
    )
    .get() as Record<string, unknown>;
  return JSON.stringify(Object.keys(row).sort().map((key) => row[key]));
}

/**
 * Compare two aggregate tuples, INCLUDING the `null` case.
 *
 * The rule that is easy to get wrong: `null` on one side only is a MISMATCH. A
 * backup that has no `records` table for a live database that has one is exactly
 * the kind of silent, incomplete copy this function exists to reject, and a plain
 * `liveAggregate === backupAggregate` would accept it whenever both happened to
 * be null - which is the case a fresh install produces.
 */
function aggregateEqual(live: string | null, backup: string | null): boolean {
  if (live === null && backup === null) return true;
  if (live === null || backup === null) return false;
  return live === backup;
}

/** The whole `records` table as ordered JSON, one line per row. */
function recordsLines(db: DatabaseSync): string[] | null {
  // `null` means "this database has no `records` table" - the state of a fresh
  // install, which `applyMigration` documents as supported. Returning `null` is
  // what lets check 2 of `verifyBackup` tell "no table" apart from "the rows
  // differ". Measured doing the wrong thing: the SELECT threw, the catch turned
  // the throw into a MISMATCH, and a fresh install failed its own backup
  // verification with BACKUP_VERIFY_FAILED / "no such table: records" - the tool
  // refusing to migrate a database for the crime of having nothing in it yet.
  if (!hasTable(db, "records")) return null;
  const columns = RECORDS_COLUMNS.join(", ");
  return (db.prepare(`SELECT ${columns} FROM records ORDER BY id`).all() as Array<Record<string, unknown>>).map(
    (row) => JSON.stringify(RECORDS_COLUMNS.map((column) => row[column])),
  );
}

function masterLines(db: DatabaseSync): string[] {
  return (
    db
      .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name, tbl_name, sql")
      .all() as Array<Record<string, unknown>>
  ).map((row) => `${String(row["type"])}|${String(row["name"])}|${String(row["tbl_name"])}|${String(row["sql"])}`);
}

function firstDifference(left: readonly string[], right: readonly string[]): string | null {
  const shared = Math.min(left.length, right.length);
  for (let i = 0; i < shared; i++) {
    if (left[i] !== right[i]) return `line ${i + 1}: live=${left[i]} backup=${right[i]}`;
  }
  if (left.length !== right.length) return `line count live=${left.length} backup=${right.length}`;
  return null;
}

/**
 * Prove that `backupDb` really is a faithful copy of `liveDb`.
 *
 * FOUR independent checks, because each covers a failure the others cannot:
 *   1. per-table COUNT(*) over the union of both schemas - catches a missing or
 *      extra TABLE, and a row that was never written;
 *   2. row-for-row full-tuple identity of `records`, every v1 column, ordered by
 *      id - catches an edited body at an unchanged row count, which check 1
 *      cannot see;
 *   3. a wide aggregate tuple - a cheap second opinion on totals and spreads;
 *   4. `sqlite_master` equality - catches an index, trigger or column that exists
 *      on one side only.
 *
 * Deliberately NOT a file hash: see the module header. A hash would also stop
 * being meaningful the moment the two files are legitimately different - a backup
 * taken before a migration verifies against a database that has since been
 * migrated by correctly reporting a difference, which is the point.
 *
 * Read-only on both handles: it never writes to the backup it is judging.
 */
export function verifyBackup(liveDb: DatabaseSync, backupDb: DatabaseSync): BackupVerification {
  const mismatches: string[] = [];
  const checks: VerificationCheck[] = [];

  // --- 1. per-table counts over the union of both schemas --------------------
  const allTables = [...new Set([...tableNames(liveDb), ...tableNames(backupDb)])].sort();
  const tableCounts: TableCountComparison[] = allTables.map((table) => {
    const live = countRowsOf(liveDb, table);
    const backup = countRowsOf(backupDb, table);
    return { table, live, backup, equal: live === backup };
  });
  const countProblems = tableCounts.filter((row) => !row.equal);
  for (const row of countProblems) {
    mismatches.push(`table ${row.table}: live has ${String(row.live)} rows, backup has ${String(row.backup)}`);
  }
  checks.push({
    name: "per-table-counts",
    ok: countProblems.length === 0,
    detail: `${tableCounts.length} tables compared, ${countProblems.length} differ`,
  });

  // --- 2. row-for-row identity of records ------------------------------------
  // --- 2. row-for-row identity of records ------------------------------------
  // The `null` case is decided by `linesEqual`, which treats "no `records` table on
  // BOTH sides" as EQUAL (a fresh install) and "no table on ONE side" as a
  // mismatch (a half-copy, which is the failure this whole function exists to
  // catch). A plain `liveLines.length === backupLines.length` would accept a
  // backup that lost every row.
  let recordsIdentity: BackupVerification["recordsIdentity"] = {
    rows: 0,
    ok: false,
    firstDifference: "not compared",
  };
  try {
    const liveLines = recordsLines(liveDb);
    const backupLines = recordsLines(backupDb);
    const difference =
      liveLines === null || backupLines === null
        ? firstDifference(liveLines ?? [], backupLines ?? []) === null
          ? null
          : `live has ${liveLines === null ? "no records table" : `${liveLines.length} rows`}, backup has ${backupLines === null ? "no records table" : `${backupLines.length} rows`}`
        : firstDifference(liveLines, backupLines);
    recordsIdentity = { rows: liveLines?.length ?? 0, ok: difference === null, firstDifference: difference };
    if (difference !== null) mismatches.push(`records rows differ: ${difference}`);
    checks.push({
      name: "records-row-identity",
      ok: difference === null,
      detail: `${liveLines?.length ?? 0} rows compared on all ${RECORDS_COLUMNS.length} v1 columns`,
    });
  } catch (error) {
    recordsIdentity = { rows: 0, ok: false, firstDifference: String(error) };
    mismatches.push(`records could not be compared row by row: ${String(error)}`);
    checks.push({ name: "records-row-identity", ok: false, detail: String(error) });
  }

  // --- 3. wide aggregate -----------------------------------------------------
  // Guarded for the same reason as check 2, and "the table is absent" is NOT the
  // same thing as "the check failed": a fresh install has no `records` table on
  // EITHER side, and that verifies EQUAL. `aggregateEqual` is what decides which
  // of the three states this is - both absent, both present and equal, or a
  // mismatch - so this block REPORTS instead of throwing, and it cannot pass a
  // half-copy: a backup with no `records` table for a live database that has one
  // is a mismatch, not a `null === null`.
  let liveAggregate: string | null = null;
  let backupAggregate: string | null = null;
  let aggregateOk = false;
  try {
    liveAggregate = recordsAggregate(liveDb);
    backupAggregate = recordsAggregate(backupDb);
    aggregateOk = aggregateEqual(liveAggregate, backupAggregate);
    if (!aggregateOk) {
      mismatches.push(
        `records aggregate differs: live=${liveAggregate ?? "(no records table)"} backup=${backupAggregate ?? "(no records table)"}`,
      );
    }
    checks.push({
      name: "records-aggregate",
      ok: aggregateOk,
      detail: aggregateOk
        ? "aggregate tuples agree"
        : `live=${liveAggregate ?? "(no records table)"} backup=${backupAggregate ?? "(no records table)"}`,
    });
  } catch (error) {
    mismatches.push(`records aggregate could not be computed: ${String(error)}`);
    checks.push({ name: "records-aggregate", ok: false, detail: String(error) });
  }

  // --- 4. sqlite_master ------------------------------------------------------
  const liveMaster = masterLines(liveDb);
  const backupMaster = masterLines(backupDb);
  const masterDifference = firstDifference(liveMaster, backupMaster);
  if (masterDifference !== null) mismatches.push(`sqlite_master differs: ${masterDifference}`);
  checks.push({
    name: "sqlite-master",
    ok: masterDifference === null,
    detail: `${liveMaster.length} live objects vs ${backupMaster.length} backup objects`,
  });

  return {
    ok: mismatches.length === 0,
    checks,
    tableCounts,
    recordsIdentity,
    aggregate: { live: liveAggregate, backup: backupAggregate, ok: aggregateOk },
    schemaMaster: {
      live: liveMaster.length,
      backup: backupMaster.length,
      ok: masterDifference === null,
      firstDifference: masterDifference,
    },
    mismatches,
  };
}

/* -------------------------------------------------------------------------- */
/* 6. apply                                                                    */
/* -------------------------------------------------------------------------- */

export interface ApplyMigrationOptions {
  /** Where the backup must be written. Required: the backup step is never skipped. */
  backupPath: string;
  /**
   * Report what WOULD happen and write nothing at all - not even the backup.
   * (A dry run that still writes a backup file is not a dry run; the file it
   * leaves behind is a database snapshot nobody asked for.)
   */
  dryRun?: boolean;
}

export interface ApplyMigrationReport {
  ok: boolean;
  attemptId: string;
  dbPath: string;
  mode: "apply" | "dry-run";
  plan: MigrationPlan;
  /** Convenience copy of plan.pending, for a caller that only wants the list. */
  pending: Array<{ version: number; name: string }>;
  backup: BackupInfo | null;
  verification: BackupVerification | null;
  migrations: MigrationResult | null;
  counts: TableCountDelta[];
  /** Schema objects that exist now and did not exist before (e.g. knowledge_candidates). */
  createdObjects: string[];
  schemaVersionBefore: number;
  schemaVersionAfter: number;
  lockMode: "BEGIN IMMEDIATE" | null;
  lockWaitMs: number | null;
}

export const MIGRATION_LOCK_TIMEOUT_MS = 30_000;

function isSqliteLockError(error: unknown): boolean {
  const candidate = error as { code?: unknown } | null;
  const code = typeof candidate?.code === "string" ? candidate.code.toUpperCase() : "";
  const message = error instanceof Error ? error.message : String(error);
  return code.includes("BUSY") || code.includes("LOCKED") || /database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/iu.test(message);
}

/** Reserve SQLite's writer slot without touching schema or application rows. */
export function acquireMigrationWriteLock(db: DatabaseSync, timeoutMs = MIGRATION_LOCK_TIMEOUT_MS): number {
  const bounded = Number.isFinite(timeoutMs) ? Math.max(0, Math.min(MIGRATION_LOCK_TIMEOUT_MS, Math.trunc(timeoutMs))) : MIGRATION_LOCK_TIMEOUT_MS;
  const startedAt = Date.now();
  try {
    db.exec(`PRAGMA busy_timeout = ${bounded}`);
    db.exec("BEGIN IMMEDIATE");
    return Date.now() - startedAt;
  } catch (error) {
    if (isSqliteLockError(error)) {
      fail("BLOCKED_SQLITE_WRITE_LOCK", `stage=lock: SQLite did not grant BEGIN IMMEDIATE within ${bounded}ms; no migration DDL was attempted.`, {
        stage: "lock",
        timeoutMs: bounded,
        cause: error instanceof Error ? error.message : String(error),
      });
    }
    throw error;
  }
}

/** Test-only pause used by disposable child-process interruption coverage. */
function pauseAfterLockForDisposableTest(): void {
  if (process.env.NODE_ENV !== "test") return;
  const marker = process.env.BLACKBIRD_MIGRATION_TEST_PAUSE_AFTER_LOCK?.trim();
  if (!marker) return;
  const pauseMsRaw = Number(process.env.BLACKBIRD_MIGRATION_TEST_PAUSE_MS ?? "60000");
  const pauseMs = Number.isFinite(pauseMsRaw) ? Math.max(1, Math.min(120_000, Math.trunc(pauseMsRaw))) : 60_000;
  writeFileSync(marker, `${JSON.stringify({ pid: process.pid, observedAt: new Date().toISOString() })}\n`, { flag: "wx", mode: 0o600 });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pauseMs);
}

/** Test-only failure injected before commit, never enabled in production. */
function failFinalVerificationForDisposableTest(): void {
  if (process.env.NODE_ENV === "test" && process.env.BLACKBIRD_MIGRATION_TEST_FAIL_FINAL_VERIFY === "1") {
    fail("TEST_FINAL_VERIFICATION_FAILURE", "stage=verify-after-migration: injected disposable final verification failure");
  }
}

/**
 * backup -> verify backup -> migrate -> verify -> report, without automatic recovery.
 *
 * The ordering, and why it is this ordering:
 *  - `openStore(..., schemaCheck: "skip")` opens the file WITHOUT migrating and
 *    WITHOUT the readiness refusal, so this is the one caller allowed to look at
 *    a file that is not yet current. `schemaCheck` only disables a CHECK - it can
 *    never change a schema - so even a mistaken use here cannot perform DDL.
 *    Opening it read-write is what creates the directory and sets WAL on a fresh
 *    install, but no schema is touched, so the state that gets backed up is the
 *    state that was on disk;
 *  - counts are taken here, on the un-migrated database, so BEFORE means before;
 *  - the backup is taken and verified BEFORE `migrate()` is called, so there is
 *    always a verified copy of the pre-migration state;
 *  - if any phase throws, the connection is closed best-effort and a
 *    `MIGRATION_FAILED_RECOVERY_REQUIRED` error records the attempt and stage.
 *    The target and backup are never replaced or deleted by the failure path;
 *    recovery is a separate, explicitly confirmed operation.
 *
 * Safe on a path that does not exist: that is a fresh install, both migrations
 * apply, and the same four stages still run - including the backup, because a tool
 * whose backup step can be skipped is not a tool that backs up.
 */
export function applyMigration(dbPath: string, options: ApplyMigrationOptions): ApplyMigrationReport {
  if (typeof options !== "object" || options === null) {
    fail("APPLY_OPTIONS_INVALID", "stage=plan: applyMigration requires an options object with backupPath");
  }
  const target = resolvePath(dbPath);
  const backupPath = resolvePath(options.backupPath);
  const dryRun = options.dryRun === true;
  const targetExists = existsSync(target);


  const attemptId = randomUUID();
  let stage: MigrationStage = "validate";
  let store: ReturnType<typeof openStore> | null = null;
  let lockWaitMs: number | null = null;
  const close = (): void => {
    if (store === null) return;
    const current = store;
    store = null;
    try {
      current.close();
    } catch {
      // Closing is best-effort; preserve the original migration error.
    }
  };

  try {
    if (targetExists) assertSqliteDatabaseFile(target, stage);
    if (!targetExists && dryRun) {
      const plan = freshMigrationPlan();
      return {
        ok: true,
        attemptId,
        dbPath: target,
        mode: "dry-run",
        plan,
        pending: plan.pending,
        backup: null,
        verification: null,
        migrations: { applied: [], alreadyApplied: [] },
        counts: [],
        createdObjects: [],
        schemaVersionBefore: 0,
        schemaVersionAfter: SCHEMA_VERSION,
        lockMode: null,
        lockWaitMs: null,
      };
    }
    stage = "open";
    // Existing targets are observed through a read-only handle until the
    // backup has been created and semantically verified. A fresh apply may
    // create its empty target before the first backup, because there is no
    // pre-existing file to open read-only.
    store = openStore({
      path: target,
      schemaCheck: "skip",
      readonly: targetExists,
      configureJournal: !targetExists,
    });
    stage = "plan";
    // ---- stage: plan --------------------------------------------------------
    validateMigrationHistory(store.db);
    const plan = planMigration(store.db);
    // A current bookkeeping row is not sufficient proof that the schema is
    // usable: a hand-edited or interrupted file may have lost a V22 exchange
    // table or index. Refuse such a no-op migration before taking another
    // backup, using the same read-only sentinels as ordinary runtime startup.
    if (plan.currentVersion === SCHEMA_VERSION) assertSchemaReady(store.db, target);
    const before = countTableRows(store.db);
    const objectsBefore = schemaObjectNames(store.db);

    if (dryRun) {
      close();
      return {
        ok: true,
        attemptId,
        dbPath: target,
        mode: "dry-run",
        plan,
        pending: plan.pending,
        backup: null,
        verification: null,
        migrations: { applied: [], alreadyApplied: plan.applied.map((row) => row.version) },
        counts: diffTableCounts(before, before),
        createdObjects: [],
        schemaVersionBefore: plan.currentVersion,
        // R2 DEFECT FIX D3. This used to be `plan.currentVersion` too, so a dry
        // run printed "schema version: 1 -> 1" on the SAME screen as
        // "pending: 2 v2_stability_candidates_telemetry". A dry run whose one job
        // is to say where a migration would leave the database must answer the
        // question it raises, and a self-contradicting report is worse than no
        // report: a reader who trusts the headline reads "no change" and skips
        // the pending list underneath it.
        //
        // The target is the LAST pending version, not `SCHEMA_VERSION`: a database
        // that is already current must report `n -> n`, and asserting the build's
        // version here would claim a migration is pending when none is.
        schemaVersionAfter: plan.pending.length > 0 ? plan.pending[plan.pending.length - 1]!.version : plan.currentVersion,
        lockMode: null,
        lockWaitMs: null,
      };
    }

    // VACUUM INTO needs a writable source handle on this SQLite build. Reopen
    // the existing target read-write only after the read-only plan has passed;
    // journal setup remains disabled until the pre-migration backup is safe.
    if (targetExists) {
      close();
      store = openStore({ path: target, schemaCheck: "skip", configureJournal: false });
    }

    // ---- stage: backup ------------------------------------------------------
    stage = "backup";
    const backup = backupDatabase(store.db, backupPath);

    // ---- stage: verify-backup ----------------------------------------------
    stage = "verify-backup";
    let verification: BackupVerification;
    const backupDb = new DatabaseSync(backup.path, { readOnly: true });
    try {
      verification = verifyBackup(store.db, backupDb);
    } finally {
      backupDb.close();
    }
    if (!verification.ok) {
      close();
      fail(
        "BACKUP_VERIFY_FAILED",
        `stage=verify-backup: the backup at ${backup.path} is NOT a faithful copy of ${target}, so nothing was migrated. Differences: ${verification.mismatches.join("; ")}`,
        { stage: "verify-backup", path: backup.path, mismatches: verification.mismatches },
      );
    }

    // ---- stage: lock --------------------------------------------------------
    close();
    store = openStore({ path: target, schemaCheck: "skip", configureJournal: false });
    stage = "lock";
    lockWaitMs = acquireMigrationWriteLock(store.db);
    pauseAfterLockForDisposableTest();

    // ---- stage: migrate -----------------------------------------------------
    stage = "migrate";
    const migrations = migrate(store.db, { lockAlreadyHeld: true });

    // ---- stage: report ------------------------------------------------------
    stage = "verify-after-migration";
    assertSchemaReady(store.db, target);
    const actualVersion = schemaVersionOf(store.db);
    if (actualVersion !== SCHEMA_VERSION) {
      fail("MIGRATION_VERSION_MISMATCH", `expected schema ${SCHEMA_VERSION}, found ${actualVersion}`, { stage });
    }
    const integrity = store.db.prepare("PRAGMA integrity_check").all() as Array<{ integrity_check: string }>;
    if (integrity.length !== 1 || integrity[0]!.integrity_check !== "ok") {
      fail("MIGRATION_INTEGRITY_FAILED", "post-migration integrity_check did not return ok", { stage });
    }
    const foreignKeys = store.db.prepare("PRAGMA foreign_key_check").all();
    if (foreignKeys.length !== 0) {
      fail("MIGRATION_FOREIGN_KEY_FAILED", `post-migration foreign_key_check found ${foreignKeys.length} violation(s)`, { stage, count: foreignKeys.length });
    }
    if (!store.db.isTransaction) {
      fail("MIGRATION_TRANSACTION_LOST", "the migration write transaction was not held through final verification", { stage });
    }
    failFinalVerificationForDisposableTest();

    stage = "commit";
    store.db.exec("COMMIT");

    stage = "report";
    const after = countTableRows(store.db);
    const objectsAfter = schemaObjectNames(store.db);
    const committedVersion = schemaVersionOf(store.db);
    if (committedVersion !== SCHEMA_VERSION) {
      fail("MIGRATION_VERSION_MISMATCH", `committed schema ${SCHEMA_VERSION} was not observed; found ${committedVersion}`, { stage });
    }
    const committedIntegrity = store.db.prepare("PRAGMA integrity_check").all() as Array<{ integrity_check: string }>;
    if (committedIntegrity.length !== 1 || committedIntegrity[0]!.integrity_check !== "ok") {
      fail("MIGRATION_INTEGRITY_FAILED", "post-commit integrity_check did not return ok", { stage });
    }
    const committedForeignKeys = store.db.prepare("PRAGMA foreign_key_check").all();
    if (committedForeignKeys.length !== 0) {
      fail("MIGRATION_FOREIGN_KEY_FAILED", `post-commit foreign_key_check found ${committedForeignKeys.length} violation(s)`, { stage, count: committedForeignKeys.length });
    }
    const report: ApplyMigrationReport = {
      ok: true,
      attemptId,
      dbPath: target,
      mode: "apply",
      plan,
      pending: plan.pending,
      backup,
      verification,
      migrations,
      counts: diffTableCounts(before, after),
      createdObjects: objectsAfter.filter((name) => !objectsBefore.includes(name)),
      schemaVersionBefore: plan.currentVersion,
      schemaVersionAfter: committedVersion,
      lockMode: "BEGIN IMMEDIATE",
      lockWaitMs,
    };
    close();
    return report;
  } catch (error) {
    if (store !== null && store.db.isTransaction) {
      try {
        store.db.exec("ROLLBACK");
      } catch {
        // Preserve the original failure; the diagnostic will require review.
      }
    }
    close();
    throw migrationAttemptError(error, attemptId, stage, target, backupPath);
  }
}

/* -------------------------------------------------------------------------- */
/* 8. row-count maintenance                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Keep only the `keep` newest rows of `search_telemetry`; return how many were
 * deleted.
 *
 * "Newest" is by `id`, which is INTEGER PRIMARY KEY AUTOINCREMENT and therefore
 * monotonic, so this needs no timestamp comparison and cannot be fooled by a clock
 * that jumped. A negative or fractional `keep` is clamped to a whole number of
 * rows rather than being handed to `LIMIT` as something SQL would read differently
 * than the caller meant.
 *
 * It lives here, not in telemetry.ts, because it is maintenance OF THE SCHEMA's
 * table and needs nothing from the telemetry write path; telemetry.ts (R3) owns
 * writing rows and may re-export this.
 */
export function trimTelemetry(db: DatabaseSync, keep: number = TELEMETRY_DEFAULT_KEEP): number {
  if (!hasTable(db, TELEMETRY_TABLE)) {
    fail(
      "TELEMETRY_TABLE_MISSING",
      `stage=maintenance: this database has no ${TELEMETRY_TABLE} table, so there is nothing to trim. It has not been migrated to schema version ${SCHEMA_VERSION} or later.`,
      { stage: "maintenance", table: TELEMETRY_TABLE },
    );
  }
  const wanted =
    typeof keep === "number" && Number.isFinite(keep) ? Math.max(0, Math.trunc(keep)) : TELEMETRY_DEFAULT_KEEP;
  const result = db
    .prepare(
      `DELETE FROM ${TELEMETRY_TABLE} WHERE id NOT IN (SELECT id FROM ${TELEMETRY_TABLE} ORDER BY id DESC LIMIT ?)`,
    )
    .run(wanted);
  return Number(result.changes);
}
