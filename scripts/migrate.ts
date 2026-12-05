/**
 * Runnable CLI for the BlackBirdDB migration tool (TASK.md §31).
 *
 *   node scripts/migrate.ts --db <path> --backup <path> [--dry-run] [--json]
 *
 * Exit codes, chosen so a script can tell the three outcomes apart:
 *   0  success
 *   1  a STAGE failed (the failing stage is named in the output, always)
 *   2  the invocation itself is wrong (missing/unknown flag)
 *
 * Design commitments this file keeps:
 *  - the BACKUP STEP IS NEVER SKIPPED. `--backup` is required for apply and for
 *    dry-run; `--dry-run` reports which backup it WOULD write and writes nothing
 *    at all, rather than leaving a database snapshot nobody asked for;
 *  - a non-SQLite file is refused BEFORE it is opened, by its header bytes. The
 *    node:sqlite constructor opens such a file without complaining on this
 *    runtime, so "it opened" is not a validation;
 *  - `--json` prints exactly one JSON object on stdout, so the tool can be driven
 *    by a machine; the human report goes to stdout too, but never mixed into a
 *    JSON run.
 */

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { BlackBirdError } from "../src/core/store.ts";
import {
  applyMigration,
  formatCountTable,
  MigrationAttemptError,
} from "../src/core/migrate-v2.ts";
import type { ApplyMigrationReport } from "../src/core/migrate-v2.ts";

const USAGE = [
  "BlackBirdDB migration tool",
  "",
  "Usage:",
  "  node scripts/migrate.ts --db <path> --backup <path> [--dry-run] [--json]",
  "",
  "  --db <path>            the database file to migrate (created if absent)",
  "  --backup <path>        where the pre-migration backup is written (required;",
  "                         target must not already exist)",
  "  --dry-run              report the plan and write nothing at all",
  "  --json                 print one machine-readable JSON object instead of the",
  "                         human report",
  "",
  "Exit codes: 0 success, 1 a named stage failed, 2 the invocation is wrong.",
].join("\n");

interface Options {
  db: string | null;
  backup: string | null;
  dryRun: boolean;
  json: boolean;
  help: boolean;
  unknown: string[];
}

function parseArgs(argv: readonly string[]): Options {
  const options: Options = {
    db: null,
    backup: null,
    dryRun: false,
    json: false,
    help: false,
    unknown: [],
  };
  const takesValue = new Set(["--db", "--backup"]);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    let flag = arg;
    let inlineValue: string | null = null;
    const eq = arg.indexOf("=");
    if (arg.startsWith("--") && eq !== -1) {
      flag = arg.slice(0, eq);
      inlineValue = arg.slice(eq + 1);
    }
    if (flag === "--help" || flag === "-h") {
      options.help = true;
      continue;
    }
    if (!takesValue.has(flag)) {
      if (flag === "--dry-run") options.dryRun = true;
      else if (flag === "--json") options.json = true;
      else options.unknown.push(arg);
      continue;
    }
    const value = inlineValue ?? argv[i + 1];
    if (inlineValue === null) i++;
    if (value === undefined || value.startsWith("--")) {
      options.unknown.push(`${flag} (missing value)`);
      continue;
    }
    if (flag === "--db") options.db = value;
    else if (flag === "--backup") options.backup = value;
  }
  return options;
}

function failUsage(problem: string, options: Options): never {
  const stream = options.json ? process.stdout : process.stderr;
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: { code: "USAGE", stage: "usage", message: problem } }, null, 2)}\n`);
  } else {
    stream.write(`stage=usage: ${problem}\n\n${USAGE}\n`);
  }
  process.exit(2);
}

function humanReport(report: ApplyMigrationReport): string {
  const lines: string[] = [];
  lines.push(`BlackBirdDB migration: ${report.mode}`);
  lines.push(`  attempt: ${report.attemptId}`);
  lines.push(`  db: ${report.dbPath}`);
  lines.push(`  schema version: ${report.schemaVersionBefore} -> ${report.schemaVersionAfter}`);
  lines.push("");
  lines.push(`stage: plan`);
  if (report.pending.length === 0) {
    lines.push(`  nothing pending: this database already has every migration this build knows`);
  } else {
    lines.push(`  pending:`);
    for (const entry of report.pending) lines.push(`    ${entry.version}  ${entry.name}`);
  }
  lines.push("");
  if (report.mode === "dry-run") {
    lines.push("stage: backup");
    lines.push("  SKIPPED: --dry-run writes nothing, not even the backup file");
    lines.push("");
    lines.push("stage: migrate");
    lines.push("  SKIPPED: --dry-run applies nothing");
    lines.push("");
    lines.push(`dry run: nothing was written to ${report.dbPath}`);
    return lines.join("\n");
  }
  lines.push("stage: backup");
  lines.push(`  ${report.backup!.method} -> ${report.backup!.path} (${report.backup!.bytes} bytes)`);
  lines.push("");
  lines.push("stage: verify-backup");
  for (const check of report.verification!.checks) {
    lines.push(`  [${check.ok ? "ok" : "FAIL"}] ${check.name}: ${check.detail}`);
  }
  lines.push("");
  lines.push("stage: migrate");
  lines.push(`  lock: ${report.lockMode ?? "not acquired"}${report.lockWaitMs === null ? "" : ` (${report.lockWaitMs} ms)`}`);
  lines.push(`  applied: [${report.migrations!.applied.join(", ")}]`);
  lines.push(`  already applied: [${report.migrations!.alreadyApplied.join(", ")}]`);
  lines.push("");
  lines.push("stage: report");
  lines.push(formatCountTable(report.counts));
  if (report.createdObjects.length > 0) {
    lines.push("");
    lines.push("  created by this migration:");
    for (const name of report.createdObjects) lines.push(`    ${name}`);
  }
  return lines.join("\n");
}

function jsonReport(report: ApplyMigrationReport): string {
  return JSON.stringify(
    {
      ok: true,
      attemptId: report.attemptId,
      mode: report.mode,
      db: report.dbPath,
      schemaVersionBefore: report.schemaVersionBefore,
      schemaVersionAfter: report.schemaVersionAfter,
      lockMode: report.lockMode,
      lockWaitMs: report.lockWaitMs,
      pending: report.pending,
      applied: report.migrations?.applied ?? [],
      alreadyApplied: report.migrations?.alreadyApplied ?? [],
      backup: report.backup,
      verification: report.verification,
      counts: report.counts,
      createdObjects: report.createdObjects,
    },
    null,
    2,
  );
}

function main(argv: readonly string[]): number {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (options.unknown.length > 0) {
    failUsage(`unrecognised argument(s): ${options.unknown.join(", ")}`, options);
  }
  if (options.db === null) failUsage("--db <path> is required", options);
  if (options.backup === null) {
    failUsage("--backup <path> is required (the backup step is never skipped)", options);
  }

  const dbPath = resolve(options.db);

  try {
    const report = applyMigration(dbPath, {
      backupPath: options.backup,
      dryRun: options.dryRun,
    });
    process.stdout.write(`${options.json ? jsonReport(report) : humanReport(report)}\n`);
    return 0;
  } catch (error) {
    let diagnosticPath: string | null = null;
    if (!options.dryRun && error instanceof MigrationAttemptError) {
      diagnosticPath = `${dbPath}.migration-attempt-${error.failure.attemptId}.json`;
      try {
        writeFileSync(diagnosticPath, `${JSON.stringify(error.failure, null, 2)}\n`, { flag: "wx", mode: 0o600 });
      } catch (diagnosticError) {
        diagnosticPath = null;
        process.stderr.write(`diagnostic artifact could not be written: ${diagnosticError instanceof Error ? diagnosticError.message : String(diagnosticError)}\n`);
      }
    }
    const stage = typeof (error as { details?: { stage?: unknown } })?.details?.stage === "string"
      ? String((error as { details: { stage: string } }).details.stage)
      : "unknown";
    const code = error instanceof MigrationAttemptError ? error.failure.status : error instanceof BlackBirdError ? error.code : "UNEXPECTED_ERROR";
    const message = error instanceof Error ? error.message : String(error);
    if (options.json) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: { code, stage, message }, diagnosticPath }, null, 2)}\n`);
    } else {
      process.stderr.write(`FAILED at stage=${stage} code=${code}${diagnosticPath === null ? "" : ` diagnostic=${diagnosticPath}`}\n${message}\n`);
    }
    return 1;
  }
}

process.exit(main(process.argv.slice(2)));
