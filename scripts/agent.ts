import { resolve } from "node:path";
import {
  getRun,
  listActivity,
  listEvents,
  listPrivateAgentRunIds,
  listProcesses,
  listRuns,
  type AgentRunEvent,
} from "../src/core/agent-runtime-registry.ts";
import { isAgentRuntimeTestHarness, reconcileDiscoveredAgentRuns } from "../src/core/agent-runtime-startup.ts";
import { dbPathFromEnv, openStore } from "../src/core/store.ts";

const STATUSES = ["STARTING", "RUNNING", "COMPLETED", "FAILED", "INTERRUPTED", "UNKNOWN", "ATTACHED", "STALE"] as const;
const PROCESS_STATUSES = ["RUNNING", "EXITED", "UNKNOWN", "STALE"] as const;

interface CliOptions {
  command: string;
  positionals: string[];
  dbPath?: string;
  json: boolean;
  limit: number;
  status?: string;
}

function usage(): string {
  return [
    "Usage: node scripts/agent.ts <runs|show|processes|events|activity|reconcile|status> [arguments] [options]",
    "",
    "Commands:",
    "  runs                         List registered runs",
    "  show <run_id>                Show a run and its linked processes",
    "  processes                    List registered process identities",
    "  events <run_id>              List lifecycle and activity events",
    "  activity <run_id>            List file, tool, command, and error events",
    "  reconcile                    Discover supported local runtimes and reconcile recorded identities",
    "  status                       Show run and process status counts",
    "",
    "Options:",
    "  --db <path>                  SQLite database (defaults to BLACKBIRD_DB)",
    "  --limit <1..500>             Maximum rows for list commands (default: 100)",
    "  --status <status>            Filter runs or processes by status",
    "  --json                       Emit JSON instead of a table",
    "  --help                       Show this help",
  ].join("\n");
}

function parseArgs(argv: readonly string[]): CliOptions | null {
  if (argv.includes("--help") || argv.length === 0) return null;
  const command = argv[0] ?? "";
  const positionals: string[] = [];
  let dbPath: string | undefined;
  let json = false;
  let limit = 100;
  let status: string | undefined;
  for (let index = 1; index < argv.length; index += 1) {
    const value = argv[index] ?? "";
    if (value === "--json") { json = true; continue; }
    if (value === "--db" || value === "--limit" || value === "--status") {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) throw new Error(`${value} requires a value`);
      index += 1;
      if (value === "--db") dbPath = next;
      else if (value === "--status") status = next;
      else {
        const parsed = Number(next);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 500) throw new Error("--limit must be an integer from 1 to 500");
        limit = parsed;
      }
      continue;
    }
    if (value.startsWith("--")) throw new Error(`unknown option: ${value}`);
    positionals.push(value);
  }
  if (!["runs", "show", "processes", "events", "activity", "reconcile", "status"].includes(command)) {
    throw new Error(`unknown command: ${command}`);
  }
  if ((command === "show" || command === "events" || command === "activity") && positionals.length !== 1) {
    throw new Error(`${command} requires exactly one run_id`);
  }
  if (!["show", "events", "activity"].includes(command) && positionals.length !== 0) {
    throw new Error(`${command} does not accept positional arguments`);
  }
  if (command === "runs" && status !== undefined && !(STATUSES as readonly string[]).includes(status)) throw new Error("--status is not a valid run status");
  if (command === "processes" && status !== undefined && !(PROCESS_STATUSES as readonly string[]).includes(status)) throw new Error("--status is not a valid process status");
  if (status !== undefined && command !== "runs" && command !== "processes") throw new Error("--status is supported only by runs and processes");
  return { command, positionals, ...(dbPath === undefined ? {} : { dbPath }), json, limit, ...(status === undefined ? {} : { status }) };
}

function clip(value: unknown, max = 56): string {
  if (value === null || value === undefined || value === "") return "UNKNOWN";
  const text = String(value).replace(/[\u0000-\u001f\u007f]/gu, " ").trim();
  return text.length <= max ? text : `${text.slice(0, max - 3)}...`;
}

function table(headers: readonly string[], rows: readonly (readonly unknown[])[]): string {
  const values = rows.map((row) => row.map((value) => clip(value)));
  const widths = headers.map((header, column) => Math.min(56, Math.max(header.length, ...values.map((row) => (row[column] ?? "").length))));
  const line = (row: readonly string[]): string => row.map((value, index) => value.padEnd(widths[index] ?? value.length)).join("  ").trimEnd();
  return [line(headers), line(widths.map((width) => "-".repeat(width))), ...values.map(line)].join("\n");
}

function output(value: unknown, json: boolean): void {
  if (json) process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  else if (typeof value === "string") process.stdout.write(`${value}\n`);
  else process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function runRows(db: Parameters<typeof listRuns>[0], options: CliOptions): void {
  const candidates = listRuns(db, { limit: options.limit, ...(options.status === undefined ? {} : { status: options.status as typeof STATUSES[number] }) });
  const privateRuns = listPrivateAgentRunIds(db, candidates.map((run) => run.run_id));
  const runs = candidates.filter((run) => !privateRuns.has(run.run_id));
  if (options.json) return output({ source: "primary.sqlite.agent_runs", runs }, true);
  output(table(["Run", "Runtime", "PID", "Project", "Started", "Status", "Source confidence"], runs.map((run) => [
    run.run_id.slice(0, 12), run.runtime, run.pid, run.project_root ?? run.working_directory,
    run.started_at, run.status, `${run.source} / ${run.source_confidence.toFixed(2)}`,
  ])), false);
}

function processRows(db: Parameters<typeof listProcesses>[0], options: CliOptions): void {
  const candidates = listProcesses(db, { limit: options.limit, ...(options.status === undefined ? {} : { status: options.status as typeof PROCESS_STATUSES[number] }) });
  const privateRuns = listPrivateAgentRunIds(db, candidates.map((item) => item.run_id));
  const processes = candidates.filter((item) => !privateRuns.has(item.run_id));
  if (options.json) return output({ source: "primary.sqlite.agent_processes", processes }, true);
  output(table(["Run", "Role", "PID", "PPID", "Created", "Executable", "Status", "Source confidence"], processes.map((item) => [
    item.run_id.slice(0, 12), item.process_role, item.pid, item.ppid, item.process_created_at,
    item.executable_path, item.status, `${item.source} / ${item.confidence.toFixed(2)}`,
  ])), false);
}

function eventRows(events: AgentRunEvent[], json: boolean, source: string): void {
  if (json) return output({ source, events }, true);
  output(table(["Time", "Event", "Tool", "File", "Operation", "Exit", "Source confidence"], events.map((event) => [
    event.timestamp, event.event_type, event.tool_name, event.file_path, event.operation,
    event.exit_code, `${event.source} / ${event.confidence.toFixed(2)}`,
  ])), false);
}

async function reconcile(db: Parameters<typeof listRuns>[0], options: CliOptions): Promise<void> {
  if (isAgentRuntimeTestHarness()) throw new Error("RECONCILE_DISABLED_IN_TEST_HARNESS");
  if (process.platform !== "win32") throw new Error("PROCESS_DISCOVERY_UNAVAILABLE_ON_THIS_PLATFORM");
  const result = await reconcileDiscoveredAgentRuns(db, { platform: process.platform, limit: options.limit });
  if (result.status === "SKIPPED") throw new Error(result.reason === "TEST_HARNESS"
    ? "RECONCILE_DISABLED_IN_TEST_HARNESS" : "PROCESS_DISCOVERY_UNAVAILABLE_ON_THIS_PLATFORM");
  output({ source: "local.process-discovery+primary.sqlite.agent_runs", ...result }, options.json);
}

function visibleStatusCounts(rows: Array<{ status: string }>): Array<{ status: string; count: number }> {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.status, (counts.get(row.status) ?? 0) + 1);
  return [...counts].sort(([left], [right]) => left.localeCompare(right)).map(([status, count]) => ({ status, count }));
}

function statusCounts(db: Parameters<typeof listRuns>[0]): { runCounts: Array<{ status: string; count: number }>; processCounts: Array<{ status: string; count: number }> } {
  const privateRuns = listPrivateAgentRunIds(db);
  const runs = db.prepare("SELECT run_id,status FROM agent_runs ORDER BY status,run_id").all() as Array<{ run_id: string; status: string }>;
  const runCounts = visibleStatusCounts(runs.filter((run) => !privateRuns.has(run.run_id)));
  const processes = db.prepare("SELECT process_key,status FROM agent_processes ORDER BY status,process_key").all() as Array<{ process_key: string; status: string }>;
  const links = db.prepare("SELECT process_key,run_id FROM agent_run_processes ORDER BY process_key,run_id").all() as Array<{ process_key: string; run_id: string }>;
  const runIdsByProcess = new Map<string, string[]>();
  for (const link of links) {
    const runIds = runIdsByProcess.get(link.process_key) ?? [];
    runIds.push(link.run_id);
    runIdsByProcess.set(link.process_key, runIds);
  }
  const visibleProcesses = processes.filter((process) => {
    const runIds = runIdsByProcess.get(process.process_key) ?? [];
    return runIds.length === 0 || runIds.some((runId) => !privateRuns.has(runId));
  });
  return { runCounts, processCounts: visibleStatusCounts(visibleProcesses) };
}

async function main(): Promise<void> {
  let options: CliOptions | null;
  try { options = parseArgs(process.argv.slice(2)); }
  catch (error) { throw new Error(`${error instanceof Error ? error.message : "invalid arguments"}\n\n${usage()}`); }
  if (options === null) { process.stdout.write(`${usage()}\n`); return; }
  const path = options.dbPath === undefined ? dbPathFromEnv() : resolve(options.dbPath);
  const writable = options.command === "reconcile";
  const store = openStore({ path, readonly: !writable, schemaCheck: "enforce", busyTimeoutMs: 1_500 });
  try {
    const db = store.db;
    if (options.command === "runs") return runRows(db, options);
    if (options.command === "processes") return processRows(db, options);
    if (options.command === "show") {
      const runId = options.positionals[0] ?? "";
      const run = getRun(db, runId);
      if (run === null || listPrivateAgentRunIds(db, [runId]).has(runId)) throw new Error("AGENT_RUN_NOT_FOUND");
      output({ source: "primary.sqlite.agent_runs", run }, options.json);
      return;
    }
    if (options.command === "events") {
      const runId = options.positionals[0] ?? "";
      const hidden = listPrivateAgentRunIds(db, [runId]).has(runId);
      eventRows(hidden ? [] : listEvents(db, runId, options.limit), options.json, "primary.sqlite.agent_run_events");
      return;
    }
    if (options.command === "activity") {
      const runId = options.positionals[0] ?? "";
      const hidden = listPrivateAgentRunIds(db, [runId]).has(runId);
      eventRows(hidden ? [] : listActivity(db, runId, options.limit), options.json, "primary.sqlite.agent_run_events.activity");
      return;
    }
    if (options.command === "reconcile") return await reconcile(db, options);
    const { runCounts, processCounts } = statusCounts(db);
    const result = { source: "primary.sqlite", run_counts: runCounts, process_counts: processCounts };
    output(options.json ? result : ["Agent Runs", `Database: ${store.path}`, `Runs: ${JSON.stringify(runCounts)}`, `Processes: ${JSON.stringify(processCounts)}`].join("\n"), options.json);
  } finally {
    store.close();
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`agent: ${error instanceof Error ? error.message : "command failed"}\n`);
  process.exitCode = 1;
});
