/**
 * Explicit maintenance command for the optional autonomous-runtime tables.
 *
 * Normal hosts intentionally run with autoCreateSchema=false. This command is
 * the only supported path for provisioning the existing acquisition ledger and
 * Experience -> Memory outbox. It never changes schema_migrations.
 *
 *   node scripts/runtime-schema.ts --db <path> --backup <path> [--dry-run] [--json]
 */
import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";
import { SCHEMA_VERSION } from "../src/core/store.ts";
import { backupDatabase, verifyBackup } from "../src/core/migrate-v2.ts";
import { baeMemoryOutboxSchemaReady } from "../src/core/bae-memory-outbox.ts";
import { memoryAcquisitionSchemaReady } from "../src/memory-brain/acquisition-event.ts";

const REQUIRED_TABLES = ["records", "schema_migrations"] as const;
const USAGE = "Usage: node scripts/runtime-schema.ts --db <path> --backup <path> [--dry-run] [--json]";

interface Options { db: string | null; backup: string | null; dryRun: boolean; json: boolean; help: boolean; unknown: string[] }

function parseArgs(argv: readonly string[]): Options {
  const result: Options = { db: null, backup: null, dryRun: false, json: false, help: false, unknown: [] };
  const takesValue = new Set(["--db", "--backup"]);
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]!;
    const eq = raw.indexOf("=");
    const flag = raw.startsWith("--") && eq >= 0 ? raw.slice(0, eq) : raw;
    const inline = raw.startsWith("--") && eq >= 0 ? raw.slice(eq + 1) : undefined;
    if (flag === "--help" || flag === "-h") { result.help = true; continue; }
    if (flag === "--dry-run") { result.dryRun = true; continue; }
    if (flag === "--json") { result.json = true; continue; }
    if (!takesValue.has(flag)) { result.unknown.push(raw); continue; }
    const value = inline ?? argv[++i];
    if (value === undefined || value.startsWith("--")) result.unknown.push(`${flag} (missing value)`);
    else if (flag === "--db") result.db = value;
    else result.backup = value;
  }
  return result;
}

function fail(options: Options, code: string, message: string, exitCode = 2): never {
  const payload = { ok: false, error: { code, message } };
  process.stdout.write(options.json ? `${JSON.stringify(payload)}\n` : `error=${code}: ${message}\n${USAGE}\n`);
  process.exit(exitCode);
}

function sqliteHeader(path: string): void {
  const header = readFileSync(path).subarray(0, 16).toString("ascii");
  if (header !== "SQLite format 3\0") throw new Error("NOT_SQLITE");
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;
}

function validateBaseSchema(db: DatabaseSync): { appliedVersions: number[]; before: { ledger: boolean; outbox: boolean } } {
  for (const table of REQUIRED_TABLES) if (!tableExists(db, table)) throw new Error(`BASE_SCHEMA_MISSING:${table}`);
  const versions = (db.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as Array<{ version: unknown }>).map((row) => Number(row.version));
  const expected = Array.from({ length: SCHEMA_VERSION }, (_, index) => index + 1);
  if (versions.length !== expected.length || versions.some((version, index) => version !== expected[index])) {
    throw new Error(`BASE_SCHEMA_VERSION_UNSUPPORTED:${versions.join(",")}`);
  }
  const ledgerExists = tableExists(db, "memory_acquisition_ledger");
  const outboxExists = tableExists(db, "bae_memory_outbox");
  const ledgerReady = memoryAcquisitionSchemaReady(db);
  const outboxReady = baeMemoryOutboxSchemaReady(db);
  if (ledgerExists && !ledgerReady) throw new Error("AUXILIARY_SCHEMA_INCOMPLETE:memory_acquisition_ledger");
  if (outboxExists && !outboxReady) throw new Error("AUXILIARY_SCHEMA_INCOMPLETE:bae_memory_outbox");
  return { appliedVersions: versions, before: { ledger: ledgerReady, outbox: outboxReady } };
}

function provision(db: DatabaseSync): string[] {
  const created: string[] = [];
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!memoryAcquisitionSchemaReady(db)) {
      db.exec(`CREATE TABLE memory_acquisition_ledger (
        event_id TEXT PRIMARY KEY, idempotency_key TEXT NOT NULL, api_version TEXT NOT NULL,
        event_type TEXT NOT NULL, source TEXT NOT NULL, source_version TEXT NOT NULL,
        project TEXT NOT NULL, root TEXT NOT NULL, session TEXT NOT NULL, timestamp TEXT NOT NULL,
        payload_type TEXT NOT NULL, payload_json TEXT NOT NULL, evidence_json TEXT,
        correlation_id TEXT NOT NULL, causation_id TEXT, origin_brain TEXT NOT NULL,
        consumer TEXT NOT NULL, payload_hash TEXT NOT NULL, status TEXT NOT NULL, reason TEXT NOT NULL,
        candidate_id TEXT, memory_id TEXT, attempts INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE INDEX memory_acquisition_ledger_scope ON memory_acquisition_ledger(project, root, session, created_at);
      CREATE INDEX memory_acquisition_ledger_idempotency ON memory_acquisition_ledger(idempotency_key, project, root, session);
      CREATE INDEX memory_acquisition_ledger_status ON memory_acquisition_ledger(status, updated_at);`);
      created.push("memory_acquisition_ledger");
    }
    if (!baeMemoryOutboxSchemaReady(db)) {
      db.exec(`CREATE TABLE bae_memory_outbox (
        event_id TEXT PRIMARY KEY, project TEXT NOT NULL, root TEXT NOT NULL, session TEXT NOT NULL,
        event_type TEXT NOT NULL, text TEXT NOT NULL, outcome TEXT NOT NULL, source_ref TEXT NOT NULL,
        correlation_id TEXT NOT NULL, causation_id TEXT, idempotency_key TEXT NOT NULL UNIQUE,
        evidence_refs_json TEXT NOT NULL, origin_brain TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'PENDING',
        attempts INTEGER NOT NULL DEFAULT 0, available_at TEXT NOT NULL, lease_until TEXT,
        last_error TEXT, payload_hash TEXT NOT NULL DEFAULT '', source_version TEXT NOT NULL DEFAULT 'bae.v1'
      );
      CREATE INDEX bae_memory_outbox_ready ON bae_memory_outbox(status, available_at);`);
      created.push("bae_memory_outbox");
    }
    db.exec("COMMIT");
    return created;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* preserve original failure */ }
    throw error;
  }
}

function main(argv: readonly string[]): number {
  const options = parseArgs(argv);
  if (options.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  if (options.unknown.length > 0) fail(options, "USAGE", `unrecognised argument(s): ${options.unknown.join(", ")}`);
  if (options.db === null) fail(options, "USAGE", "--db <path> is required");
  if (options.backup === null) fail(options, "USAGE", "--backup <path> is required; this command is backup-gated");
  const dbPath = resolve(options.db), backupPath = resolve(options.backup);
  if (!existsSync(dbPath)) fail(options, "DB_MISSING", dbPath, 1);
  if (!options.dryRun && existsSync(backupPath)) fail(options, "BACKUP_TARGET_EXISTS", backupPath, 1);
  try {
    sqliteHeader(dbPath);
    const db = new DatabaseSync(dbPath);
    try {
      const validation = validateBaseSchema(db);
      const plan = { db: dbPath, backup: backupPath, schemaVersion: SCHEMA_VERSION, before: validation.before, wouldCreate: ["memory_acquisition_ledger", "bae_memory_outbox"].filter((name) => name === "memory_acquisition_ledger" ? !validation.before.ledger : !validation.before.outbox) };
      if (options.dryRun) {
        process.stdout.write(options.json ? `${JSON.stringify({ ok: true, mode: "dry-run", ...plan })}\n` : `${JSON.stringify({ ok: true, mode: "dry-run", ...plan }, null, 2)}\n`);
        return 0;
      }
      // VACUUM INTO is required here: a raw file copy can omit pages that are
      // still resident in a WAL. Verify the semantic snapshot before changing
      // the live schema so a failed backup cannot be followed by DDL.
      const backup = backupDatabase(db, backupPath);
      const backupDb = new DatabaseSync(backup.path, { readOnly: true });
      let verification;
      try { verification = verifyBackup(db, backupDb); } finally { backupDb.close(); }
      if (!verification.ok) throw new Error(`BACKUP_VERIFY_FAILED:${verification.mismatches.join("; ")}`);
      const created = provision(db);
      const after = { ledger: memoryAcquisitionSchemaReady(db), outbox: baeMemoryOutboxSchemaReady(db) };
      const report = { ok: true, mode: "apply", ...plan, created, after, backup, verification };
      process.stdout.write(`${JSON.stringify(report, null, options.json ? 2 : 2)}\n`);
      return 0;
    } finally { db.close(); }
  } catch (error) {
    fail(options, "RUNTIME_SCHEMA_APPLY_FAILED", error instanceof Error ? error.message : String(error), 1);
  }
}

process.exitCode = main(process.argv.slice(2));
