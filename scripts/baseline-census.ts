/**
 * Baseline safety gate for distributed persistence work (TASK PHASE 17 / 18).
 *
 * Produces, from a LIVE database, using the safe snapshot mechanism already
 * implemented in src/core/migrate-v2.ts (VACUUM INTO -- never a file copy of a
 * WAL-backed .db):
 *
 *   1. PRAGMA integrity_check on the live database
 *   2. a self-contained snapshot backup
 *   3. verifyBackup() comparing live vs backup table row counts
 *   4. a content-hash census (count + aggregate sha256 over sorted hashes)
 *
 * It is read-only against the live database. It never mutates, never drops,
 * never migrates.
 *
 *   node scripts/baseline-census.ts [dbPath] [reportDir]
 */
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { backupDatabase, verifyBackup } from "../src/core/migrate-v2.ts";
import { openStore } from "../src/core/store.ts";

const dbPath = resolve(process.argv[2] ?? "./data/blackbird.db");
const reportDir = resolve(process.argv[3] ?? "./data/backups");
mkdirSync(reportDir, { recursive: true });

const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "").replace("T", "-");

const store = openStore({ path: dbPath });
const db: DatabaseSync = store.db;

const integrity = db.prepare("PRAGMA integrity_check").all() as Array<{ integrity_check: string }>;
const integrityOk = integrity.length === 1 && integrity[0]!.integrity_check === "ok";
if (!integrityOk) {
  console.error("INTEGRITY_CHECK_FAILED", JSON.stringify(integrity));
  process.exit(2);
}

const backupPath = resolve(reportDir, `baseline-${stamp}.db`);
const backup = backupDatabase(db, backupPath);

const backupDb = new DatabaseSync(backupPath, { readOnly: true });
const verification = verifyBackup(db, backupDb);
backupDb.close();

interface Census {
  table: string;
  rows: number;
  hashCensus: string | null;
}
function census(): Census[] {
  const tables = (
    db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%' ORDER BY name")
      .all() as Array<{ name: string }>
  ).map((r) => r.name);

  const out: Census[] = [];
  for (const table of tables) {
    const rows = (db.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get() as { c: number }).c;
    let hashCensus: string | null = null;
    if (table === "records") {
      const hashes = (
        db.prepare("SELECT content_hash FROM records ORDER BY content_hash, id").all() as Array<{ content_hash: string }>
      ).map((r) => r.content_hash);
      hashCensus = createHash("sha256").update(hashes.join("\n"), "utf8").digest("hex");
    }
    out.push({ table, rows, hashCensus });
  }
  return out;
}

const before = census();
const report = {
  generatedAt: new Date().toISOString(),
  dbPath,
  backup,
  verification: {
    ok: verification.ok,
    mismatches: verification.mismatches,
  },
  census: before,
  recordsHashCensus: before.find((c) => c.table === "records")?.hashCensus ?? null,
};

const reportPath = resolve(reportDir, `baseline-${stamp}.json`);
writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");

console.log(JSON.stringify({ integrityOk, backup: backup.path, backupOk: verification.ok, reportPath, recordsHashCensus: report.recordsHashCensus, totalRows: before.reduce((a, c) => a + c.rows, 0) }, null, 2));
store.close();