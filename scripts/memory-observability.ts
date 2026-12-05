#!/usr/bin/env node

import {
  buildObservabilityReport,
  clearObservability,
  formatObservabilityReport,
  observabilityPath,
  readObservabilityRows,
} from "../src/core/observability.ts";
import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { guardDiagnosticPath, diagnosticModeEnabled } from "../src/core/diagnostic-isolation.ts";

interface Options {
  path?: string;
  tool?: string;
  since?: string;
  until?: string;
  json: boolean;
  clear: boolean;
  confirm: boolean;
  disposable: boolean;
  help: boolean;
}

function usage(): string {
  return [
    "BBDB Observability V1",
    "",
    "  node scripts/memory-observability.ts [options]",
    "",
    "  --path PATH       observability SQLite path (or BBDB_OBSERVABILITY_PATH)",
    "  --tool NAME       restrict the report to one MCP tool",
    "  --since ISO       include events at or after this ISO timestamp",
    "  --until ISO       include events at or before this ISO timestamp",
    "  --json            print the structured report as JSON",
    "  --clear           delete all events from the selected local store",
    "  --confirm         acknowledge destructive deletion",
    "  --disposable      attest that --path is an isolated temporary store",
    "  --help            show this help",
    "",
    "The event store is separate from data/blackbird.db and is written only when",
    "BBDB_OBSERVABILITY_ENABLED=true is set for the MCP process.",
  ].join("\n");
}

function parseArgs(argv: readonly string[]): Options {
  const options: Options = { json: false, clear: false, confirm: false, disposable: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    if (arg === "--json") {
      options.json = true;
      continue;
    }
    if (arg === "--clear") {
      options.clear = true;
      continue;
    }
    if (arg === "--confirm") { options.confirm = true; continue; }
    if (arg === "--disposable") { options.disposable = true; continue; }
    const next = argv[i + 1];
    if (next === undefined) throw new Error(`${arg} requires a value`);
    if (arg === "--path") options.path = next;
    else if (arg === "--tool") options.tool = next;
    else if (arg === "--since") options.since = next;
    else if (arg === "--until") options.until = next;
    else throw new Error(`unknown option ${arg}`);
    i += 1;
  }
  return options;
}

function canonicalPath(path: string): string {
  let current = resolve(path);
  const suffix: string[] = [];
  while (true) {
    try { return resolve(realpathSync.native(current), ...suffix.reverse()); }
    catch {
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      suffix.push(current.slice(parent.length + 1));
      current = parent;
    }
  }
}

function identity(path: string): string | null {
  try {
    const value = statSync(path);
    const dev = Number(value.dev), ino = Number(value.ino);
    return Number.isFinite(dev) && Number.isFinite(ino) && (dev !== 0 || ino !== 0) ? `${dev}:${ino}` : null;
  } catch { return null; }
}

function assertClearSafety(path: string, options: Options): void {
  if (!options.confirm) throw new Error("observability clear is destructive; pass --confirm after reviewing --path");
  const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const productionPath = resolve(repositoryRoot, "data", "blackbird-observability.db");
  const target = canonicalPath(path).toLowerCase();
  const production = canonicalPath(productionPath).toLowerCase();
  const productionDir = canonicalPath(resolve(repositoryRoot, "data")).toLowerCase().replace(/[\\/]+$/u, "");
  if (target === production || target.startsWith(`${productionDir}\\`) || target.startsWith(`${productionDir}/`)
    || (identity(path) !== null && identity(path) === identity(productionPath))) {
    throw new Error("refusing to clear the repository production observability store; pass an isolated disposable --path");
  }
  const diagnostic = diagnosticModeEnabled() ? guardDiagnosticPath({ path }) : null;
  if (diagnostic !== null) return;
  if (!options.disposable) throw new Error("observability clear requires --disposable or a diagnostic attestation");
  const roots = [tmpdir(), resolve(repositoryRoot, ".tmp"), process.env.BBDB_WORKSPACE_TMP_ROOT?.trim() || tmpdir()]
    .map((root) => canonicalPath(root).toLowerCase().replace(/[\\/]+$/u, ""));
  if (!roots.some((root) => target === root || target.startsWith(`${root}\\`) || target.startsWith(`${root}/`))) {
    throw new Error("observability clear requires --path inside an isolated temporary root");
  }
}

function validateTimestamp(value: string | undefined, name: string): void {
  if (value === undefined) return;
  if (!Number.isFinite(Date.parse(value))) throw new Error(`${name} must be an ISO-8601 timestamp`);
}

function main(argv: readonly string[]): number {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  validateTimestamp(options.since, "--since");
  validateTimestamp(options.until, "--until");
  const path = options.path ?? observabilityPath();
  if (options.clear) {
    assertClearSafety(path, options);
    const removed = clearObservability(path);
    process.stdout.write(`cleared_events: ${removed}\n`);
    return 0;
  }
  const rows = readObservabilityRows(path, { tool: options.tool, since: options.since, until: options.until });
  const report = buildObservabilityReport(rows);
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ ...report, storage: "separate_sqlite", filtered: { tool: options.tool ?? null, since: options.since ?? null, until: options.until ?? null } }, null, 2)}\n`);
  } else {
    process.stdout.write(formatObservabilityReport(report));
  }
  return 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}

