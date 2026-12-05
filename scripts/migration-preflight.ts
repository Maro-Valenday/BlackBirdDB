import { formatMigrationPreflightJson, runMigrationPreflight, type MigrationPreflightOptions } from "../src/core/migration-preflight.ts";
import { inspectSqliteFileOwners } from "../src/core/sqlite-file-ownership.ts";
import { resolve } from "node:path";

function usage(): never {
  throw new Error("usage: node scripts/migration-preflight.ts --scope <disposable|production> --db <db> --backup <future-backup-path> [--expected-version 21|22] [--json]");
}

function parseArgs(argv: readonly string[]): { options: MigrationPreflightOptions; json: boolean } {
  let db = "";
  let backup = "";
  let scope: "disposable" | "production" | undefined;
  let expected: 21 | 22 | undefined;
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--json") { json = true; continue; }
    if (flag === "--dry-run" || flag === "--allow-non-disposable") usage();
    const value = argv[++index];
    if (!value) usage();
    if (flag === "--scope") {
      if (value !== "disposable" && value !== "production") usage();
      scope = value;
    }
    else if (flag === "--db") db = value;
    else if (flag === "--backup") backup = value;
    else if (flag === "--expected-version") {
      if (value !== "21" && value !== "22") usage();
      expected = Number(value) as 21 | 22;
    } else usage();
  }
  if (!db || !backup || !scope) usage();
  return { options: { dbPath: db, backupPath: backup, scope, expectedSourceVersion: expected }, json };
}

const { options, json } = parseArgs(process.argv.slice(2));
const targetPath = resolve(options.dbPath);
const ownerInventory = inspectSqliteFileOwners([targetPath, `${targetPath}-wal`, `${targetPath}-shm`, `${targetPath}-journal`]);
const report = runMigrationPreflight(options, {
  ownerInventory,
  activeWriters: "NOT_MEASURED",
  workerState: "NOT_MEASURED",
  leaseState: "NOT_MEASURED",
});
process.stdout.write(json ? `${formatMigrationPreflightJson(report)}\n` : `migration preflight: ${report.status}\n${report.reasons.length === 0 ? "all checks passed" : report.reasons.join("\n")}\n`);
if (report.status !== "PASS") process.exitCode = 2;
