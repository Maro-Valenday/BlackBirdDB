/**
 * Storage foundation: SQLite schema, migrations, connection lifecycle, and the
 * shared error type used by every other core module.
 *
 * This module is the base of the import graph (text.ts is the only other
 * dependency-free module); it imports node builtins and nothing from the
 * project, which keeps it acyclic:
 *
 *   text.ts  <- evidence.ts
 *   store.ts <- records.ts <- snapshot.ts
 */

import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Runtime edge `store.ts -> migrate-v3.ts` only; migrate-v3.ts imports
// `node:sqlite` as a TYPE, which native type stripping erases, so there is no
// edge back and no import cycle. The DDL lives in its own file so that `this`
// array stays the small append-only spine and so a test can apply v3 without
// going through migrate() (SPEC-3.0-CLUSTER.md §2).
import { MIGRATION_V3, MIGRATION_V4 } from "./migrate-v3.ts";
import { MIGRATION_V5 } from "./migrate-v5.ts";
import { MIGRATION_V6 } from "./migrate-v6.ts";
import { MIGRATION_V7 } from "./migrate-v7.ts";
import { MIGRATION_V8 } from "./migrate-v8.ts";
import { MIGRATION_V9 } from "./migrate-v9.ts";
import { MIGRATION_V10 } from "./migrate-v10.ts";
import { MIGRATION_V11 } from "./migrate-v11.ts";
import { MIGRATION_V12 } from "./migrate-v12.ts";
import { MIGRATION_V13 } from "./migrate-v13.ts";
import { MIGRATION_V14 } from "./migrate-v14.ts";
import { MIGRATION_V15 } from "./migrate-v15.ts";
import { MIGRATION_V16 } from "./migrate-v16.ts";
import { MIGRATION_V17 } from "./migrate-v17.ts";
import { MIGRATION_V18 } from "./migrate-v18.ts";
import { MIGRATION_V19 } from "./migrate-v19.ts";
import { MIGRATION_V20 } from "./migrate-v20.ts";
import { MIGRATION_V21 } from "./migrate-v21.ts";
import { MIGRATION_V22, V22_SCHEMA_INDEXES, V22_SCHEMA_TABLES } from "./migrate-v22.ts";
import { MIGRATION_V23, V23_SCHEMA_INDEXES, V23_SCHEMA_TABLES } from "./migrate-v23.ts";
import { bindRuntimeProvenanceContext, type RuntimeProvenanceContext } from "./runtime-provenance.ts";
import { guardDiagnosticPath, setDiagnosticReadOnly } from "./diagnostic-isolation.ts";
import type { ObservabilityRuntime, SpanHandle } from "./observability-runtime.ts";

/** Env var carrying the DB file path (injectable so tests never touch process.env). */
export const DB_ENV_VAR = "BLACKBIRD_DB";

/** Default path used when the env var is absent or empty. */
export const DEFAULT_DB_PATH = "./data/blackbird.db";

/**
 * Explicit context carried by the isolated test harness. This is deliberately
 * separate from ordinary environment markers: a test writer must prove the
 * target is inside an allowed temporary root and differs from production.
 */
export interface TestHarnessContext extends RuntimeProvenanceContext {
  kind: "TEST_HARNESS";
  allowedRoots: string[];
  productionDatabasePath: string;
  productionCanonicalPath?: string | null;
}

const TEST_HARNESS_CONTEXT_ENV = "BBDB_TEST_HARNESS_CONTEXT";

/** True when the supplied environment belongs to a Node test worker. */
function isNodeTestWorker(env: Record<string, string | undefined>): boolean {
  return typeof env.NODE_TEST_CONTEXT === "string" && env.NODE_TEST_CONTEXT.startsWith("child-");
}

/**
 * Direct `node tests/foo.test.ts` execution does not set NODE_TEST_CONTEXT.
 * Treat a script launched from the repository's tests tree as test execution
 * so a bypass cannot silently open the checkout's primary database.
 */
function isDirectTestFileInvocation(argv: readonly string[] = process.argv): boolean {
  const entry = argv[1];
  if (typeof entry !== "string" || !/\.(?:[cm]?js|ts)$/iu.test(entry)) return false;
  return /(?:^|[\\/])tests(?:[\\/]|$)/iu.test(entry);
}

/**
 * Resolve a path without opening it. `realpathSync` is applied to the nearest
 * existing ancestor so symlinks and junctions are still compared correctly
 * when the database file itself has not been created yet.
 */
function canonicalPath(path: string): string {
  const absolute = resolve(path);
  let current = absolute;
  const suffix: string[] = [];

  while (true) {
    try {
      const existing = realpathSync.native(current);
      return resolve(existing, ...suffix.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      suffix.push(basename(current));
      current = parent;
    }
  }
}

function productionDatabasePath(): string {
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  return resolve(repositoryRoot, DEFAULT_DB_PATH);
}

function repositoryDataPath(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "data");
}

function pathInside(root: string, candidate: string): boolean {
  const normalizedRoot = root.replace(/[\\/]+$/u, "").toLowerCase();
  const normalizedCandidate = candidate.replace(/[\\/]+$/u, "").toLowerCase();
  return normalizedCandidate === normalizedRoot || normalizedCandidate.startsWith(`${normalizedRoot}\\`);
}

export function assertTestDatabasePathAllowed(
  path: string,
  env: Record<string, string | undefined> = process.env,
  context?: TestHarnessContext,
): void {
  const contextFromEnv = parseTestHarnessContext(env[TEST_HARNESS_CONTEXT_ENV]);
  const harness = context ?? contextFromEnv;
  if (harness !== undefined) assertTestHarnessDatabasePath(path, harness);
  const testMode = isNodeTestWorker(env) || isNodeTestWorker(process.env) || isDirectTestFileInvocation();
  if (!testMode) return;
  const candidate = canonicalPath(path);
  const knownProductionCandidates = [productionDatabasePath()];
  const explicitProduction = env.BBDB_PRODUCTION_DB_PATH;
  if (explicitProduction !== undefined && explicitProduction.trim() !== "") knownProductionCandidates.push(explicitProduction.trim());
  if (harness?.productionDatabasePath) knownProductionCandidates.push(harness.productionDatabasePath);
  if (knownProductionCandidates.some((item) => samePath(candidate, canonicalPath(item)))
    || pathInside(canonicalPath(repositoryDataPath()), candidate)) {
    fail(
      "TEST_DATABASE_PATH_FORBIDDEN",
      "Node test workers cannot open the production database; provide an isolated temporary BLACKBIRD_DB path.",
      { path: candidate },
    );
  }
}

function parseTestHarnessContext(raw: string | undefined): TestHarnessContext | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<TestHarnessContext>;
    if (parsed.kind !== "TEST_HARNESS" || typeof parsed.run_id !== "string" || parsed.run_id.trim() === ""
      || !Array.isArray(parsed.allowedRoots) || parsed.allowedRoots.length === 0
      || !parsed.allowedRoots.every((root) => typeof root === "string" && root.trim() !== "")
      || typeof parsed.productionDatabasePath !== "string" || parsed.productionDatabasePath.trim() === ""
      || typeof parsed.database_identity !== "string" || parsed.database_identity.trim() === ""
      || typeof parsed.canonical_root !== "string" || parsed.canonical_root.trim() === ""
      || typeof parsed.database_role !== "string" || parsed.database_role.trim() === "") {
      fail("TEST_HARNESS_CONTEXT_INVALID", "isolated test harness context is malformed", { field: "context" });
    }
    return {
      kind: "TEST_HARNESS",
      run_id: parsed.run_id.trim(),
      origin_kind: parsed.origin_kind ?? "TEST_HARNESS",
      environment_class: parsed.environment_class ?? "TEST",
      attestation_level: parsed.attestation_level ?? "HARNESS_BOUND",
      attestation_method: parsed.attestation_method ?? "test-isolated-runner",
      attestation_reference: parsed.attestation_reference ?? parsed.run_id.trim(),
      database_identity: parsed.database_identity.trim(),
      canonical_root: parsed.canonical_root.trim(),
      database_role: parsed.database_role.trim(),
      allowedRoots: parsed.allowedRoots.map((root) => root.trim()),
      productionDatabasePath: parsed.productionDatabasePath.trim(),
      productionCanonicalPath: parsed.productionCanonicalPath ?? null,
    };
  } catch (error) {
    if (error instanceof BlackBirdError) throw error;
    fail("TEST_HARNESS_CONTEXT_INVALID", "isolated test harness context could not be parsed", { reason: String(error) });
  }
}

function samePath(left: string, right: string): boolean {
  return left.replace(/[\\/]+$/u, "").toLowerCase() === right.replace(/[\\/]+$/u, "").toLowerCase();
}

function existingFileIdentity(path: string): { dev: number; ino: number } | null {
  try {
    const stat = statSync(path);
    return { dev: Number(stat.dev), ino: Number(stat.ino) };
  } catch {
    return null;
  }
}

function assertTestHarnessDatabasePath(path: string, context: TestHarnessContext): void {
  if (!/^TEST_HARNESS$/u.test(context.kind) || context.run_id.trim() === "") {
    fail("TEST_HARNESS_CONTEXT_INVALID", "isolated test harness context is invalid", { runId: context.run_id });
  }
  // SQLite's in-memory target has no filesystem identity or production path.
  // Keep file-backed test databases subject to the full root and identity checks.
  if (path === ":memory:") return;
  const candidate = canonicalPath(path);
  const production = canonicalPath(context.productionDatabasePath);
  const declaredProduction = context.productionCanonicalPath ?? production;
  if (samePath(candidate, declaredProduction) || samePath(candidate, production)) {
    fail("TEST_DATABASE_PATH_FORBIDDEN", "test harness cannot open the production database", { path: candidate, runId: context.run_id });
  }
  const candidateIdentity = existingFileIdentity(path);
  const productionIdentity = existingFileIdentity(context.productionDatabasePath);
  if (candidateIdentity !== null && productionIdentity !== null
    && candidateIdentity.dev === productionIdentity.dev && candidateIdentity.ino === productionIdentity.ino) {
    fail("TEST_DATABASE_PATH_FORBIDDEN", "test harness database shares the production file identity", { path: candidate, runId: context.run_id });
  }
  const roots = context.allowedRoots.map((root) => canonicalPath(root));
  if (!roots.some((root) => samePath(candidate, root) || candidate.toLowerCase().startsWith(`${root.toLowerCase()}\\`))) {
    fail("TEST_DATABASE_PATH_UNVERIFIED", "test harness database is outside the allowed temporary roots", { path: candidate, roots, runId: context.run_id });
  }
  if (existsSync(path)) {
    try {
      if (!statSync(path).isFile()) fail("TEST_DATABASE_PATH_UNVERIFIED", "test harness target is not a regular file", { path: candidate, runId: context.run_id });
    } catch (error) {
      fail("TEST_DATABASE_PATH_UNVERIFIED", "test harness database identity could not be verified", { path: candidate, reason: String(error), runId: context.run_id });
    }
  }
}

/**
 * Highest schema version this build knows how to produce.
 *
 * 1 = `records` + the external-content FTS5 index (SPEC.md §3).
 * 2 = `stability` / `source` on records, plus `knowledge_candidates` and
 *     `search_telemetry` (TASK.md §13, §17, §20). A v1 file opens and migrates
 *     with every row, hash, status and supersede link intact: see MIGRATIONS[1].
 * 3 = the nine Cluster side tables (`record_meta`, `record_provenance`,
 *     `record_links`, `session_state`, `request_traces`, `prompt_records`,
 *     `eval_runs`, `eval_results`, `eval_scores`; SPEC-3.0-CLUSTER.md §2). NO
 *     column is added to `records`: it is FTS5-content-backed, so an added
 *     column would force the table rebuild §25 forbids, and every v3 column
 *     lives in a side table keyed by `record_id` instead. DDL and the reason it
 *     is not inline here: MIGRATIONS[2] / migrate-v3.ts.
 * 4 = the eval child -> parent foreign keys: `eval_results.run_id` and
 *     `eval_scores.run_id` now `REFERENCES eval_runs(run_id) ON DELETE CASCADE`,
 *     so deleting a run can no longer orphan its results/scores and
 *     `PRAGMA foreign_key_check` can actually see a violation in those tables.
 *     Applied by SQLite's documented TABLE REBUILD (there is no `ALTER TABLE ...
 *     ADD CONSTRAINT`), guarded by `PRAGMA foreign_key_list` introspection.
 *     NO column, NO table and NO v1/v2/v3 DDL changed — v4 is additive and
 *     `MIGRATION_V3` is shipped untouched. DDL and the measured reasons
 *     (including why no `PRAGMA foreign_keys = OFF` is issued):
 *     MIGRATIONS[3] / migrate-v3.ts.
 * 12 = canonical Experience Brain policy, recommendation, outcome, and history
 *     tables in the primary database. Existing sidecar rows move only through
 *     the explicit backup-gated `brain transfer` maintenance operation.
 * 13 = additive Experience Brain V1.1 decision traces and attribution fields;
 *     V12 policy rows remain readable and are upgraded by the explicit migration.
 * 14 = recommendation traces retain the effective GLOBAL and PROJECT policy
 *     versions used to form each recommendation.
 * 15 = bounded collective-experience provenance and evidence projection.
 * 16 = bounded runtime component trace events in the primary database.
 * 17 = unified Experience, procedural skill, AI Panic, context and evidence
 *      schemas for the default Lite/MCP primary-store path.
 * 18 = bounded primary causal-investigation state and activation pointers.
 * 20 = local agent run, process identity, and activity registry.
 * 21 = persisted parent process creation identity for safe reconciliation.
 * 22 = durable Experience -> Memory Brain outbox and acquisition ledger.
 * 23 = revision dependency metadata and durable context delivery receipts.
 */
export const SCHEMA_VERSION = 23;

export interface ErrorDetails {
  [key: string]: unknown;
}

/**
 * Every rejection in the storage core is one of these. The MCP layer maps
 * `code` to a JSON-RPC error and must never invent a success around it
 * (SPEC 9 item 15: a memory failure must be visible as a memory failure, so
 * the agent must not believe an operation happened when it did not).
 */
export class BlackBirdError extends Error {
  readonly code: string;
  readonly details: ErrorDetails;

  constructor(code: string, message: string, details: ErrorDetails = {}) {
    super(message);
    this.name = "BlackBirdError";
    this.code = code;
    this.details = details;
  }
}

/** Throw a BlackBirdError. Typed `never` so callers can use it in expressions. */
export function fail(code: string, message: string, details: ErrorDetails = {}): never {
  throw new BlackBirdError(code, message, details);
}

/**
 * Resolve the DB path from an environment bag. A relative path is resolved
 * against `cwd`, so the default is `<cwd>/data/blackbird.db`.
 */
export function dbPathFromEnv(
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
): string {
  const configured = env[DB_ENV_VAR];
  const raw = configured !== undefined && configured.trim() !== "" ? configured.trim() : DEFAULT_DB_PATH;
  const path = isAbsolute(raw) ? raw : resolve(cwd, raw);
  // Diagnostic processes must never silently resolve an omitted BLACKBIRD_DB
  // to the checkout's production default. The guard is opt-in and therefore
  // leaves ordinary runtime resolution unchanged.
  guardDiagnosticPath({ env, path });
  return path;
}

export interface Migration {
  version: number;
  name: string;
  up: (db: DatabaseSync) => void;
}

/**
 * Migrations are append-only and each one is applied inside a transaction that
 * also records the version, so a crash mid-migration can never leave a
 * half-applied schema marked as applied.
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "records_and_fts5",
    up(db: DatabaseSync) {
      db.exec(`
        CREATE TABLE records (
          id            TEXT PRIMARY KEY,
          kind          TEXT NOT NULL,
          project       TEXT NOT NULL,
          session_id    TEXT,
          title         TEXT NOT NULL,
          body          TEXT NOT NULL,
          meta          TEXT NOT NULL DEFAULT '{}',
          status        TEXT NOT NULL,
          supersedes    TEXT REFERENCES records(id),
          superseded_by TEXT REFERENCES records(id),
          content_hash  TEXT NOT NULL,
          created_at    TEXT NOT NULL,
          updated_at    TEXT NOT NULL
        );
      `);
      db.exec(`CREATE INDEX idx_records_project_status ON records(project, status);`);
      db.exec(`CREATE INDEX idx_records_supersedes ON records(supersedes);`);
      db.exec(`CREATE INDEX idx_records_updated_at ON records(updated_at);`);

      // SPEC.md §3 asks for "external-content FTS5 ... kept in sync by triggers
      // on insert/update/delete". External content (`content='records'`) is used
      // instead of the literal `content=''` of the schema sketch. Measured on this
      // host (node v24.20.0 / SQLite 3.53.4): a contentless FTS5 table accepts
      // INSERT and UPDATE when driven by a correctly-formed 'delete' trigger
      // command, and fails only on DELETE ("cannot DELETE from contentless fts5
      // table"). An earlier revision of this comment claimed a contentless table
      // "cannot be re-indexed on UPDATE at all and corrupts its own index"; that
      // was measured FALSE and is corrected here. External content is used
      // because it is the mode that also survives the DELETE leg.
      db.exec(`
        CREATE VIRTUAL TABLE records_fts USING fts5(
          body, title,
          content='records',
          content_rowid='rowid'
        );
      `);
      db.exec(`
        CREATE TRIGGER records_fts_ai AFTER INSERT ON records BEGIN
          INSERT INTO records_fts(rowid, body, title) VALUES (new.rowid, new.body, new.title);
        END;
      `);
      db.exec(`
        CREATE TRIGGER records_fts_au AFTER UPDATE ON records BEGIN
          INSERT INTO records_fts(records_fts, rowid, body, title) VALUES ('delete', old.rowid, old.body, old.title);
          INSERT INTO records_fts(rowid, body, title) VALUES (new.rowid, new.body, new.title);
        END;
      `);
      db.exec(`
        CREATE TRIGGER records_fts_ad AFTER DELETE ON records BEGIN
          INSERT INTO records_fts(records_fts, rowid, body, title) VALUES ('delete', old.rowid, old.body, old.title);
        END;
      `);
    },
  },
  {
    version: 2,
    name: "v2_stability_candidates_telemetry",
    up(db: DatabaseSync) {
      // -----------------------------------------------------------------------
      // WHY EVERY STATEMENT BELOW IS GUARDED, INSTEAD OF TRUSTING
      // `schema_migrations` ALONE
      // -----------------------------------------------------------------------
      // 1. `migrate()` runs one transaction PER MIGRATION and SQLite DDL is
      //    transactional, so THIS caller cannot half-apply v2 (measured: an
      //    `ALTER TABLE ... ADD COLUMN` inside BEGIN...ROLLBACK leaves no column
      //    behind). That is a property of the CALLER, not of the schema.
      // 2. `schema_migrations` holds one row per version, so it cannot represent
      //    a PARTIAL application - there is no "version 2, half done" state it
      //    is able to say. DDL applied outside this array (hand-run SQL, a
      //    restored backup, a future non-transactional caller) leaves the columns
      //    in place with no bookkeeping row, and `up()` then runs a second time
      //    over an already-altered table.
      // 3. `ALTER TABLE ... ADD COLUMN` has NO `IF NOT EXISTS` form in SQLite:
      //    replaying it raises `duplicate column name: stability` (measured on
      //    SQLite 3.53.4 / node 24.20.0). `PRAGMA table_info` is the only
      //    introspection that can settle the question.
      // 4. `PRAGMA user_version` cannot help either: a single integer cannot say
      //    "partly applied".
      //
      // So each statement asks `sqlite_master` / `PRAGMA table_info` first and is
      // a no-op when its object already exists. That is what makes this entry safe
      // under `migrate()`, under a retry after a crash, and when the migration
      // tool calls it to REPAIR a half-applied v2.
      //
      // The names handed to the two helpers are literals from this function's own
      // body, never caller data, because `PRAGMA table_info()` takes no bound
      // parameter and is therefore the one place in this file with interpolated
      // SQL. The `fail()` branch is the deliberate consequence: a database
      // without `records` is refused with a named code instead of producing
      // SQLite's bare "no such table: records".

      const hasTable = (name: string): boolean =>
        db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
      const columnsOf = (table: string): Set<string> =>
        new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name));
      const addColumnIfMissing = (table: string, column: string, definition: string): void => {
        if (columnsOf(table).has(column)) return;
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      };

      if (!hasTable("records")) {
        fail(
          "MIGRATION_FAILED",
          "migration 2 needs the v1 `records` table and this database has none, so the file is not a BlackBirdDB database or its schema was dropped by hand. Nothing was applied.",
          { version: 2, missing: "records" },
        );
      }

      // `stability` is NOT NULL DEFAULT 'normal' on purpose: a pre-2.0 row must
      // read back as a member of the closed set rather than NULL, and 'normal'
      // is the documented meaning of "unclassified" (freshness.ts
      // DEFAULT_STABILITY). It is NOT a claim that the record was measured and
      // found normal; records.ts says the same thing where it reads the value.
      addColumnIfMissing("records", "stability", "TEXT NOT NULL DEFAULT 'normal'");

      // `source` has NO default. NULL means "not recorded": for a pre-2.0 row
      // that is the truth, and DEFAULT 'agent' would assert a provenance nobody
      // stated about a row written before the column existed.
      addColumnIfMissing("records", "source", "TEXT");

      // -----------------------------------------------------------------------
      // WHAT IS DELIBERATELY ABSENT FROM THIS SCHEMA (do not "helpfully" add it)
      // -----------------------------------------------------------------------
      // NO `confidence` COLUMN. Confidence is DERIVED deterministically at
      // ranking time from status + evidence kind + freshness (ranking.ts /
      // policy.ts). A stored float that nothing sets is a second source of truth
      // for a number that is already a pure function of columns that ARE stored:
      // it would drift the moment a record is updated or superseded, and the
      // drift would be invisible, because nothing recomputes it on read.
      //
      // NO `scope` COLUMN. v1 already encodes scope as
      // `project === 'OpenCode-Global'` (GLOBAL_PROJECT in records.ts) and
      // SearchScope is resolved from `project` at query time. A second scope
      // column would be a second source of truth for PROJECT ISOLATION - the
      // property that a project search must never return another project's rows -
      // and two copies of an isolation flag that ever disagree fail in exactly
      // the direction that leaks rows.
      //
      // NO CHANGE TO `records_fts`. It is fts5(body, title, content='records',
      // content_rowid='rowid') with the three v1 sync triggers. ADD COLUMN
      // appends to the table without touching rowids, so the external-content
      // index keeps pointing at the same rows; pinned by a test that compares the
      // ids a real MATCH returns before and after this migration.

      db.exec(`CREATE INDEX IF NOT EXISTS idx_records_stability ON records(stability, updated_at);`);

      // `IF NOT EXISTS` on the CREATE TABLE / CREATE INDEX statements is the
      // same idempotency requirement as the column guards above: it changes no
      // column name, type or constraint, and it is what lets a half-applied v2
      // finish without a second failure.
      db.exec(`
        CREATE TABLE IF NOT EXISTS knowledge_candidates (
          id                 TEXT PRIMARY KEY,
          project            TEXT NOT NULL,
          claim              TEXT NOT NULL,
          reason             TEXT NOT NULL,
          source_snapshot    TEXT REFERENCES records(id),
          evidence_ref       TEXT,
          status             TEXT NOT NULL DEFAULT 'UNPROVEN',
          promoted_record_id TEXT REFERENCES records(id),
          created_at         TEXT NOT NULL,
          updated_at         TEXT NOT NULL
        );
      `);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_candidates_project ON knowledge_candidates(project, status);`);

      db.exec(`
        CREATE TABLE IF NOT EXISTS search_telemetry (
          id               INTEGER PRIMARY KEY AUTOINCREMENT,
          at               TEXT NOT NULL,
          project          TEXT,
          scope            TEXT NOT NULL,
          query_hash       TEXT NOT NULL,
          query_preview    TEXT NOT NULL,
          candidate_count  INTEGER NOT NULL,
          returned_count   INTEGER NOT NULL,
          pool_size        INTEGER NOT NULL,
          latency_ms       REAL NOT NULL,
          top_relevance    TEXT,
          no_hit_reason    TEXT,
          no_hit_code      TEXT
        );
      `);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_telemetry_at ON search_telemetry(at);`);
    },
  },
  MIGRATION_V3,
  MIGRATION_V4,
  MIGRATION_V5,
  MIGRATION_V6,
  MIGRATION_V7,
  MIGRATION_V8,
  MIGRATION_V9,
  MIGRATION_V10,
  MIGRATION_V11,
  MIGRATION_V12,
  MIGRATION_V13,
  MIGRATION_V14,
  MIGRATION_V15,
  MIGRATION_V16,
  MIGRATION_V17,
  MIGRATION_V18,
  MIGRATION_V19,
  MIGRATION_V20,
  MIGRATION_V21,
  MIGRATION_V22,
  MIGRATION_V23,
];

export interface MigrationResult {
  applied: number[];
  alreadyApplied: number[];
}

/**
 * Apply every migration this build knows and is not yet recorded in
 * `schema_migrations`. Running it twice is a no-op: the second run applies
 * nothing, records nothing, and does not touch existing rows.
 */
export interface MigrateOptions {
  /**
   * The sanctioned migration runner can reserve the SQLite writer lock before
   * it starts the migration so that post-DDL verification happens before the
   * final commit. In that mode the caller owns the outer transaction and must
   * commit or roll it back.
   */
  lockAlreadyHeld?: boolean | undefined;
}

export function migrate(db: DatabaseSync, options: MigrateOptions = {}): MigrationResult {
  const transactionOwnedByCaller = options.lockAlreadyHeld === true;
  // SPEC.md §3: exactly (version INTEGER PRIMARY KEY, applied_at TEXT).
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  const done = new Set(
    db.prepare("SELECT version FROM schema_migrations").all().map((row) => Number((row as { version: number }).version)),
  );

  const result: MigrationResult = { applied: [], alreadyApplied: [] };
  for (const migration of MIGRATIONS) {
    if (done.has(migration.version)) {
      result.alreadyApplied.push(migration.version);
      continue;
    }
    // One transaction per migration, with the bookkeeping row inside it. The
    // explicit migration runner may already hold an outer BEGIN IMMEDIATE so
    // it can verify the final schema before committing; SQLite does not allow a
    // nested BEGIN, so that caller-owned transaction is reused here.
    if (!transactionOwnedByCaller) db.exec("BEGIN IMMEDIATE");
    try {
      // `done` is only a fast path. Another migrator may have committed this
      // version while this handle was waiting for the write lock, so the
      // decision to run DDL must be made from the lock-protected snapshot.
      const recorded = db
        .prepare("SELECT 1 AS present FROM schema_migrations WHERE version = ?")
        .get(migration.version);
      if (recorded !== undefined) {
        if (!transactionOwnedByCaller) db.exec("COMMIT");
        result.alreadyApplied.push(migration.version);
        done.add(migration.version);
        continue;
      }
      migration.up(db);
      db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(
        migration.version,
        new Date().toISOString(),
      );
      if (!transactionOwnedByCaller) db.exec("COMMIT");
    } catch (error) {
      if (!transactionOwnedByCaller) {
        try {
          db.exec("ROLLBACK");
        } catch (rollbackError) {
          const originalMessage = error instanceof Error ? error.message : String(error);
          const rollbackMessage = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
          const failure = new BlackBirdError(
            "MIGRATION_ROLLBACK_FAILED",
            `migration ${migration.version} (${migration.name}) failed and SQLite rollback also failed; recovery is required. Original migration error: ${originalMessage}; rollback error: ${rollbackMessage}`,
            { version: migration.version, originalError: originalMessage, rollbackError: rollbackMessage },
          ) as BlackBirdError & { cause: unknown };
          failure.cause = error;
          throw failure;
        }
      }
      if (error instanceof BlackBirdError) throw error;
      fail("MIGRATION_FAILED", `migration ${migration.version} (${migration.name}) failed: ${String(error)}`, {
        version: migration.version,
      });
    }
    result.applied.push(migration.version);
  }
  return result;
}

export interface OpenStoreOptions {
  /** Explicit path; wins over the environment. Tests inject a temp path here. */
  path?: string | undefined;
  /** Environment bag to read BLACKBIRD_DB from. Defaults to process.env. */
  env?: Record<string, string | undefined> | undefined;
  /** Base directory for a relative path. Defaults to process.cwd(). */
  cwd?: string | undefined;
  /** Open read-only (used to verify rows by reading the file itself). */
  readonly?: boolean | undefined;
  /** Skip connection setup that changes the file journal mode (migration pre-backup). */
  configureJournal?: boolean | undefined;
  /** Connection-local SQLite lock wait; kept bounded for request-path reads. */
  busyTimeoutMs?: number | undefined;
  /**
   * Whether to verify the schema is CURRENT before serving. `"enforce"` (the
   * default) refuses a file that is missing, behind, ahead of, or inconsistent
   * with this build. `"skip"` disables THAT CHECK AND NOTHING ELSE.
   *
   * There is deliberately no option that re-enables migration here. This
   * function used to carry one: `migrate?: boolean`, defaulting to TRUE, which
   * meant every ordinary runtime that opened a database - the MCP server and
   * the plugin included - silently executed DDL. That is what a running process
   * on this host actually did (TASK.md 5).
   *
   * The asymmetry is the point. `"skip"` can make this function FAIL TO NOTICE a
   * bad schema; it can never make it CHANGE one, because `openStore`'s body
   * contains no `migrate()` call and no DDL statement. A capability that can
   * only disable a check is safe to expose; a boolean that performs DDL is not.
   * `tests/migration-safety.test.ts` asserts both halves of that.
   *
   * `"skip"` exists for the two callers that legitimately must look at a
   * not-yet-current file: the explicit migration tool
   * (`migrate-v2.ts`, which opens the target before backing it up) and the
   * test helper that builds a current schema on purpose.
   */
  schemaCheck?: "enforce" | "skip" | undefined;
  /** Explicit isolation context required by the test harness. */
  testHarnessContext?: TestHarnessContext | undefined;
  /** Optional in-process observability; telemetry is always fail-open. */
  observability?: ObservabilityRuntime | undefined;
}

export interface Store {
  db: DatabaseSync;
  path: string;
  readonly: boolean;
  close(): void;
  isOpen(): boolean;
}

// A weak association keeps the existing `withTransaction(db, fn)` call sites
// observable when their handle was opened with an optional runtime observer,
// without changing the transaction API or retaining closed database handles.
const STORE_OBSERVABILITY = new WeakMap<DatabaseSync, ObservabilityRuntime>();

/**
 * The two objects v1 creates that every later version depends on. Their
 * absence while `schema_migrations` claims v4 is a half-applied file, and
 * `migrate()` is the wrong tool to "repair" it from a normal runtime (TASK.md
 * 13) - which is why this check refuses instead.
 *
 * This validates the current exchange contract's required columns and index
 * definitions, while deliberately allowing additive columns from a newer
 * compatible build. `migrate-v2.ts` still performs the exhaustive backup
 * comparison; this check is the runtime fail-closed boundary.
 */
const SCHEMA_SENTINEL_TABLES: readonly string[] = [
  "records",
  "records_fts",
  "agent_runs",
  "agent_processes",
  "agent_run_processes",
  "agent_run_events",
  "memory_acquisition_ledger",
  "bae_memory_outbox",
  ...Object.keys(V23_SCHEMA_TABLES),
];
const SCHEMA_REQUIRED_COLUMNS: readonly { table: string; columns: readonly string[] }[] = [
  { table: "agent_processes", columns: ["parent_process_created_at"] },
  ...Object.entries(V22_SCHEMA_TABLES).map(([table, columns]) => ({ table, columns })),
  ...Object.entries(V23_SCHEMA_TABLES).map(([table, columns]) => ({ table, columns })),
];

/**
 * Refuse to serve a database this build cannot safely use, instead of silently
 * changing it.
 *
 * THREE distinct codes, raised at seven sites, because "the schema is wrong"
 * is not one condition (TASK.md 13 asks for exactly this distinction):
 *
 *   SCHEMA_MIGRATION_REQUIRED - no `schema_migrations` table at all (a fresh
 *     file, or something that is not a BlackBirdDB database), or the recorded
 *     version is behind this build. Remediation: run the migration command.
 *   SCHEMA_VERSION_TOO_NEW   - the file was written by a build that knows a
 *     version this one does not. Remediation: upgrade the build. Migrating
 *     here would be a downgrade wearing a migration's clothes.
 *   SCHEMA_INCOMPATIBLE      - the bookkeeping itself is malformed (a
 *     non-integer version, an empty `applied_at`, missing columns), has a GAP
 *     (version 4 recorded, 3 not), or claims the current version while a
 *     sentinel table is missing. Remediation: a human. There is no safe
 *     automatic reading of any of these.
 *
 * READ-ONLY BY CONSTRUCTION: `sqlite_master` and `schema_migrations` are only
 * SELECTed. No statement here creates, alters or drops anything.
 */
export function assertSchemaReady(db: DatabaseSync, path: string): void {
  const remedy = `run: node scripts/migrate.ts --db ${path} --backup <path>`;
  const hasTable = (name: string): boolean =>
    db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

  if (!hasTable("schema_migrations")) {
    fail(
      "SCHEMA_MIGRATION_REQUIRED",
      `this database has no \`schema_migrations\` table, so it is not a BlackBirdDB database this build can use. ` +
        `It was opened WITHOUT being changed: ordinary runtime never performs DDL. To create or upgrade it, ${remedy}`,
      { path, required: SCHEMA_VERSION, recorded: null },
    );
  }

  let raw: Array<{ version: unknown; applied_at: unknown }>;
  try {
    raw = db.prepare("SELECT version, applied_at FROM schema_migrations").all() as Array<{
      version: unknown;
      applied_at: unknown;
    }>;
  } catch (error) {
    fail(
      "SCHEMA_INCOMPATIBLE",
      `\`schema_migrations\` exists but cannot be read (${String(error)}), so its bookkeeping is malformed. ` +
        `Nothing was changed. This needs a human to look at the file; ${remedy} is NOT a safe automatic repair.`,
      { path, required: SCHEMA_VERSION, reason: "schema_migrations unreadable" },
    );
  }

  for (const row of raw) {
    if (!Number.isInteger(row.version) || typeof row.applied_at !== "string" || row.applied_at === "") {
      fail(
        "SCHEMA_INCOMPATIBLE",
        `\`schema_migrations\` holds a malformed row (version=${String(row.version)}, applied_at=${String(row.applied_at)}), ` +
          `so the recorded history cannot be trusted. Nothing was changed and no best-effort repair was attempted.`,
        { path, required: SCHEMA_VERSION, reason: "malformed schema_migrations row" },
      );
    }
  }

  const recorded = (raw.map((row) => row.version as number) as number[]).sort((a, b) => a - b);
  const highest = recorded.length === 0 ? 0 : (recorded[recorded.length - 1] as number);

  if (highest > SCHEMA_VERSION) {
    fail(
      "SCHEMA_VERSION_TOO_NEW",
      `this database is at schema version ${highest} but this build only knows up to ${SCHEMA_VERSION}. ` +
        `An older build must not write to a newer file. Nothing was changed; upgrade BlackBirdDB instead of migrating down.`,
      { path, required: SCHEMA_VERSION, recorded: highest },
    );
  }

  if (highest < SCHEMA_VERSION) {
    fail(
      "SCHEMA_MIGRATION_REQUIRED",
      `this database is at schema version ${highest} and this build needs ${SCHEMA_VERSION}. ` +
        `It was opened WITHOUT being migrated: ordinary runtime never performs DDL, so that a running process ` +
        `cannot change a schema nobody reviewed. To upgrade it, ${remedy}`,
      { path, required: SCHEMA_VERSION, recorded: highest },
    );
  }

  // A GAP means a version's bookkeeping row is missing while a later one is
  // present. `migrate()` would treat the missing version as pending and re-run
  // its DDL, which is exactly the best-effort repair this function refuses.
  const missing = [];
  for (let version = 1; version <= SCHEMA_VERSION; version += 1) {
    if (!recorded.includes(version)) missing.push(version);
  }
  if (missing.length > 0) {
    fail(
      "SCHEMA_INCOMPATIBLE",
      `\`schema_migrations\` records version ${SCHEMA_VERSION} but not ${missing.join(", ")}, so the database is ` +
        `partially migrated. Nothing was changed and no version was re-applied. Restore from a backup, or ${remedy} ` +
        `after a human has decided which is right.`,
      { path, required: SCHEMA_VERSION, recorded: highest, missing },
    );
  }

  for (const table of SCHEMA_SENTINEL_TABLES) {
    if (!hasTable(table)) {
      fail(
        "SCHEMA_INCOMPATIBLE",
        `\`schema_migrations\` claims version ${SCHEMA_VERSION} but the table \`${table}\` is missing, so the schema is ` +
          `half-applied. Nothing was changed and no repair was attempted; \`migrate()\` must not be run to "fix" this ` +
          `from ordinary runtime.`,
        { path, required: SCHEMA_VERSION, recorded: highest, missingTable: table },
      );
    }
  }

  for (const required of SCHEMA_REQUIRED_COLUMNS) {
    const columns = new Set((db.prepare(`PRAGMA table_info(${required.table})`).all() as Array<{ name: string }>).map((column) => column.name));
    const missingColumns = required.columns.filter((column) => !columns.has(column));
    if (missingColumns.length > 0) {
      fail(
        "SCHEMA_INCOMPATIBLE",
        `\`schema_migrations\` claims version ${SCHEMA_VERSION} but required column(s) ` +
          `${missingColumns.map((column) => `\`${required.table}.${column}\``).join(", ")} are missing, so the schema is ` +
          `half-applied. Nothing was changed and no repair was attempted; \`migrate()\` must not be run to "fix" this ` +
          `from ordinary runtime.`,
        {
          path,
          required: SCHEMA_VERSION,
          recorded: highest,
          missingColumns,
          ...(missingColumns.length === 1 ? { missingColumn: `${required.table}.${missingColumns[0]}` } : {}),
        },
      );
    }
  }

  for (const index of V22_SCHEMA_INDEXES) {
    const row = db.prepare("SELECT tbl_name FROM sqlite_master WHERE type = 'index' AND name = ?").get(index.name) as { tbl_name?: unknown } | undefined;
    const actualColumns = row === undefined
      ? []
      : (db.prepare(`PRAGMA index_info(${index.name})`).all() as Array<{ seq: number; name: string }>)
        .sort((a, b) => a.seq - b.seq)
        .map((column) => column.name);
    if (row === undefined || row.tbl_name !== index.table || JSON.stringify(actualColumns) !== JSON.stringify(index.columns)) {
      fail(
        "SCHEMA_INCOMPATIBLE",
        `\`schema_migrations\` claims version ${SCHEMA_VERSION} but index \`${index.name}\` is missing or has the wrong definition, so the schema is half-applied. ` +
          "Nothing was changed and no repair was attempted.",
        { path, required: SCHEMA_VERSION, recorded: highest, missingIndex: index.name, expectedIndexColumns: index.columns, actualIndexColumns: actualColumns },
      );
    }
  }

  for (const index of V23_SCHEMA_INDEXES) {
    const row = db.prepare("SELECT tbl_name FROM sqlite_master WHERE type = 'index' AND name = ?").get(index.name) as { tbl_name?: unknown } | undefined;
    const actualColumns = row === undefined
      ? []
      : (db.prepare(`PRAGMA index_info(${index.name})`).all() as Array<{ seq: number; name: string }>)
        .sort((a, b) => a.seq - b.seq)
        .map((column) => column.name);
    if (row === undefined || row.tbl_name !== index.table || JSON.stringify(actualColumns) !== JSON.stringify(index.columns)) {
      fail(
        "SCHEMA_INCOMPATIBLE",
        `\`schema_migrations\` claims version ${SCHEMA_VERSION} but index \`${index.name}\` is missing or has the wrong definition, so the schema is half-applied. ` +
          "Nothing was changed and no repair was attempted.",
        { path, required: SCHEMA_VERSION, recorded: highest, missingIndex: index.name, expectedIndexColumns: index.columns, actualIndexColumns: actualColumns },
      );
    }
  }
}

/**
 * Open the BlackBirdDB file and return the handle. Nothing here ever throws for
 * a missing directory: the directory is created, so a fresh checkout works
 * without a manual `mkdir`.
 *
 * WHAT THIS FUNCTION DOES NOT DO: it does not migrate. It never has, since the
 * automatic path was removed - it used to `migrate(db)` unless the caller
 * passed `migrate: false`, which meant the MCP server and the plugin migrated
 * whatever file they were pointed at just by starting up. A schema is changed
 * only by `node scripts/migrate.ts`, which backs up and verifies first.
 *
 * A file whose schema is missing, behind, ahead of, or inconsistent is refused
 * by `assertSchemaReady` with a named code and an actionable message. That is
 * the whole contract: ordinary runtime reads and writes APPLICATION DATA, and
 * it does not WRITE SCHEMA.
 */
export function openStore(options: OpenStoreOptions = {}): Store {
  const path = options.path !== undefined && options.path !== "" ? options.path : dbPathFromEnv(options.env, options.cwd);
  const environment = options.env ?? process.env;
  const contextFromEnv = parseTestHarnessContext(environment[TEST_HARNESS_CONTEXT_ENV]);
  const harnessContext = options.testHarnessContext ?? contextFromEnv;
  assertTestDatabasePathAllowed(path, environment, harnessContext);
  guardDiagnosticPath({ env: environment, path, readonly: options.readonly === true });
  const readonly = options.readonly === true;
  const busyTimeoutMs =
    typeof options.busyTimeoutMs === "number" && Number.isFinite(options.busyTimeoutMs)
      ? Math.max(0, Math.min(5_000, Math.trunc(options.busyTimeoutMs)))
      : 5_000;

  if (!readonly) {
    mkdirSync(dirname(path), { recursive: true });
  }

  const db = new DatabaseSync(path, { readOnly: readonly });
  if (options.observability !== undefined) STORE_OBSERVABILITY.set(db, options.observability);

  if (harnessContext !== undefined) {
    bindRuntimeProvenanceContext(db, {
      ...harnessContext,
      database_identity: canonicalPath(path),
    });
  }

  if (!readonly) {
    // Set the connection-local wait before changing the journal mode. Several
    // independent hook processes may open the same primary file concurrently;
    // WAL setup should wait for the current writer instead of failing with a
    // transient SQLITE_BUSY.
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    if (options.configureJournal !== false) db.exec("PRAGMA journal_mode = WAL");
    // DEFENCE IN DEPTH, and MEASURED as redundant on this host — do not read this
    // line as the thing that makes foreign keys work.
    //
    // Measured on node v24.20.0 / SQLite 3.53.4: `node:sqlite` opens every handle
    // with `PRAGMA foreign_keys` ALREADY 1, and a bare `new DatabaseSync(path)`
    // refuses an orphan INSERT with "FOREIGN KEY constraint failed" without this
    // line ever being executed. So the pragma is kept as an explicit, host-
    // independent statement of intent rather than as a functional dependency.
    //
    // It is NOT the mechanism: `PRAGMA foreign_keys` is per-CONNECTION, and this
    // function is not the only way a handle reaches this database. `migrate-v2.ts`
    // opens its own read-only verification handle, and several tests open bare
    // `new DatabaseSync(...)` handles. A constraint declared in the schema and not
    // enforced on some other connection is still not enforced there, so the
    // per-connection pragma value is asserted directly by
    // `tests/cluster-19-eval-fk.test.ts` ("foreign_keys is ON on every connection
    // path") rather than inferred from a grep of this file.
    db.exec("PRAGMA foreign_keys = ON");
  }
  db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
  setDiagnosticReadOnly(db, readonly);

  // Read-only handles must fail closed on an old or malformed schema too.
  // `schemaCheck: "skip"` remains an explicit escape hatch for the sanctioned
  // migration tool and test fixture provisioning; it never performs DDL here.
  if (options.schemaCheck !== "skip") {
    try {
      assertSchemaReady(db, path);
    } catch (error) {
      // Closing here is not tidiness - it is correctness, and it was MEASURED.
      //
      // This function owns `db`, and a refusal is now the EXPECTED outcome for
      // any file this build cannot serve: a fresh path, a database behind
      // SCHEMA_VERSION, or malformed bookkeeping. Without this close, every such
      // attempt abandoned a mapped DatabaseSync together with its -wal and -shm
      // sidecars. The test suite surfaced it as 85 EPERM failures, because a
      // leaked handle keeps its fixture directory undeletable on Windows; but
      // the damage is not confined to tests. A long-running runtime that retries
      // against an old database would accumulate one leaked handle per attempt
      // until it ran out.
      //
      // The close belongs HERE rather than inside assertSchemaReady, because that
      // function is exported and also accepts a caller-owned handle - closing a
      // handle this function did not open would be a second bug.
      try {
        db.close();
      } catch {
        // The refusal is the information worth surfacing. A close that throws
        // on an already-closed handle must not replace it.
      }
      throw error;
    }
  }

  let open = true;
  return {
    db,
    path,
    readonly,
    isOpen: () => open,
    close(): void {
      if (!open) return;
      open = false;
      db.close();
      STORE_OBSERVABILITY.delete(db);
    },
  };
}

/**
 * Run `fn` inside one immediate transaction. Not reentrant: a nested call would
 * fail on `BEGIN IMMEDIATE`. Every multi-row write in this package goes through
 * it, which is what makes "supersedes on the new row AND superseded_by on the
 * old row, or neither" hold.
 */
export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  const observability = STORE_OBSERVABILITY.get(db);
  let span: SpanHandle | undefined;
  try {
    span = observability?.startSpan("sqlite.transaction", { attributes: { component: "core.sqlite", operation: "transaction" } });
  } catch { span = undefined; }
  const started = process.hrtime.bigint();
  let outcome: "ok" | "error" = "ok";
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      outcome = "error";
      try {
        db.exec("ROLLBACK");
      } catch {
        // The transaction was already gone; the original error is the useful one.
      }
      throw error;
    }
  } catch (error) {
    outcome = "error";
    throw error;
  } finally {
    try {
      const duration = Number(process.hrtime.bigint() - started) / 1_000_000;
      span?.setAttributes({ outcome, duration_ms: duration });
      span?.end(outcome === "ok" ? "OK" : "ERROR");
      observability?.recordMetric("bbdb.sqlite.transaction.duration_ms", duration, "histogram", { outcome });
      if (outcome === "error") {
        observability?.recordMetric("bbdb.sqlite.transaction.errors", 1, "counter", { outcome });
      }
    } catch {
      // Telemetry must never affect transaction result or error identity.
    }
  }
}
