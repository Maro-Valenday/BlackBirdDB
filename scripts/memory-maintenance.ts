import { mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import {
  auditDatabase,
  formatMaintenanceMarkdown,
  formatMaintenanceReport,
  maintenanceRecommendations,
} from "../src/core/maintenance.ts";
import { BlackBirdError } from "../src/core/store.ts";
import { memoryMaintenanceCommandUsage, runMemoryMaintenanceCommand } from "../src/core/memory-maintenance-commands.ts";

interface Options {
  db: string | null;
  json: boolean;
  includeExcerpts: boolean;
  now: string | undefined;
  jsonOut: string | null;
  markdownOut: string | null;
  recommendationsOut: string | null;
  help: boolean;
}

function usage(): string {
  return [
    "Usage: node scripts/memory-maintenance.ts --db PATH [options]",
    "",
    "Required:",
    "  --db PATH                  explicit SQLite database path; no fallback exists",
    "",
    "Output:",
    "  --json                     print the structured report as JSON",
    "  --json-out PATH            save the structured report as JSON",
    "  --markdown-out PATH        save a Markdown report",
    "  --recommendations-out PATH save machine-readable recommendations",
    "  --include-excerpts         include bounded sensitive local excerpts",
    "  --now ISO                  inject the audit time for deterministic expiry checks",
    "  --help                     show this help",
    "",
    "Additional read-only and reversible commands are listed below.",
    "",
    "The audit opens the database read-only, never migrates it, and never applies recommendations.",
  ].join("\n");
}

if (["archive", "semantic", "task", "investigation", "skill", "brain", "coordination", "agents"].includes(process.argv[2] ?? "")) {
  process.exit(runMemoryMaintenanceCommand(process.argv.slice(2)));
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    db: null,
    json: false,
    includeExcerpts: false,
    now: undefined,
    jsonOut: null,
    markdownOut: null,
    recommendationsOut: null,
    help: false,
  };
  const take = (index: number, name: string): string => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${name} requires a value`);
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--db") options.db = take(index++, arg);
    else if (arg === "--json") options.json = true;
    else if (arg === "--include-excerpts") options.includeExcerpts = true;
    else if (arg === "--now") options.now = take(index++, arg);
    else if (arg === "--json-out") options.jsonOut = take(index++, arg);
    else if (arg === "--markdown-out") options.markdownOut = take(index++, arg);
    else if (arg === "--recommendations-out") options.recommendationsOut = take(index++, arg);
    else throw new Error(`unknown argument ${arg}`);
  }
  return options;
}

function canonicalNearestExisting(path: string): string {
  let current = resolve(path);
  const suffix: string[] = [];
  while (true) {
    try {
      return resolve(realpathSync.native(current), ...suffix.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      suffix.push(current.slice(parent.length + 1));
      current = parent;
    }
  }
}

function fileIdentity(path: string): string | null {
  try {
    const stat = statSync(path);
    const dev = Number(stat.dev), ino = Number(stat.ino);
    return Number.isFinite(dev) && Number.isFinite(ino) && (dev !== 0 || ino !== 0) ? `${dev}:${ino}` : null;
  } catch { return null; }
}

function ensureOutputDoesNotReplaceDb(db: string, output: string | null): void {
  if (output === null) return;
  const databasePath = resolve(db);
  const protectedPaths = [databasePath, `${databasePath}-wal`, `${databasePath}-shm`, `${databasePath}-journal`];
  const outputCanonical = canonicalNearestExisting(output).toLowerCase();
  const protectedCanonical = protectedPaths.map((path) => canonicalNearestExisting(path).toLowerCase());
  const outputIdentity = fileIdentity(output);
  const protectedIdentities = protectedPaths.map(fileIdentity).filter((value): value is string => value !== null);
  if (protectedCanonical.includes(outputCanonical) || (outputIdentity !== null && protectedIdentities.includes(outputIdentity))) {
    throw new Error(`output path must not replace the audited database or its SQLite sidecars: ${output}`);
  }
}

function writeOutput(path: string, content: string): void {
  const absolute = resolve(path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content, "utf8");
}

let options: Options;
try {
  options = parseArgs(process.argv.slice(2));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[MAINTENANCE_ARGUMENTS] ${message}\n${usage()}\n`);
  process.exit(2);
}
if (options.help) {
  process.stdout.write(`${usage()}\n\n${memoryMaintenanceCommandUsage()}\n`);
  process.exit(0);
}

if (options.db === null) {
  process.stderr.write(`${usage()}\n`);
  process.exit(2);
}

try {
  ensureOutputDoesNotReplaceDb(options.db, options.jsonOut);
  ensureOutputDoesNotReplaceDb(options.db, options.markdownOut);
  ensureOutputDoesNotReplaceDb(options.db, options.recommendationsOut);
  const report = auditDatabase(options.db, { includeExcerpts: options.includeExcerpts, now: options.now });
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (options.jsonOut !== null) writeOutput(options.jsonOut, json);
  if (options.markdownOut !== null) writeOutput(options.markdownOut, formatMaintenanceMarkdown(report));
  if (options.recommendationsOut !== null) writeOutput(options.recommendationsOut, `${JSON.stringify(maintenanceRecommendations(report), null, 2)}\n`);
  process.stdout.write(options.json ? json : formatMaintenanceReport(report));
  process.exit(report.status === "PASS" ? 0 : 1);
} catch (error) {
  const code = error instanceof BlackBirdError ? error.code : "MAINTENANCE_FAILED";
  const message = error instanceof Error ? error.message : String(error);
  if (options.json) process.stdout.write(`${JSON.stringify({ status: "INCONCLUSIVE", error: { code, message } }, null, 2)}\n`);
  else process.stderr.write(`[${code}] ${message}\n`);
  process.exit(1);
}
