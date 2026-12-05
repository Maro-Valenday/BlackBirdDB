/**
 * Scenario store: a REAL BlackBirdDB MCP server over a REAL stdio JSON-RPC
 * session, backed by a throwaway database under the portable temp root.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * The tests in `tests/user-scenarios.test.ts` are user-scenario regression
 * tests, not unit tests. A unit test can call `callTool()` in-process and still
 * miss everything that only a process boundary can break: a stray byte on
 * stdout, a store that never opens, a refusal that never becomes an
 * `isError` result, an argument the handler would have accepted only because
 * the transport had already mangled it. So the only thing this module offers is
 * the ability to be as dumb as a real client: spawn the shipped entry point,
 * write newline-delimited JSON-RPC on its stdin, read frames off its stdout.
 *
 * THE THREE RULES THIS MODULE ENFORCES
 * ------------------------------------
 *  1. `data/blackbird.db` is NEVER a candidate. Every database is created by
 *     `mkdtempSync` under the portable temp root (which is `os.tmpdir()` unless
 *     `BLACKBIRD_TEST_TMP` overrides it) and is named after the test that owns
 *     it. There is no parameter through which a caller could name the live
 *     database, deliberately: a helper that accepts a database path is a helper
 *     one typo away from destroying a user's memory.
 *  2. SCHEMA IS CREATED BY THE SHIPPED MIGRATOR, AS A SUBPROCESS. Ordinary
 *     runtime performs no DDL: `openStore()` checks and refuses. `migrate: false`
 *     exists so a test can PROVE that refusal (scenario 10) instead of assuming
 *     it, and it is the only supported way to get an unusable store.
 *  3. CLEANUP IS A HOOK, NOT A COMMENT. `cleanupScenarioStores()` is exported and
 *     is called from the suite's `after()`; every store registers itself, so a
 *     test that throws before its own teardown still cannot leak a directory.
 *     A leak names the test that caused it, because the directory name carries
 *     the test label.
 *
 * Every helper here uses only `node:test`-compatible built-ins plus
 * `node:child_process`, `node:fs`, `node:os`, `node:path`, `node:sqlite` and
 * `node:url`. No dependency is added, and no network call is ever made.
 */

import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";

import { portableBase } from "./portable.ts";
import { assertScenarioDbPathIsNotLive } from "./scenario-db-guard.ts";

/** Repository root, derived from this file's own location (tests/support/..). */
export const REPO_ROOT = resolvePath(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The shipped MCP entry point, spawned exactly as production spawns it. */
export const SERVER_ENTRY = join(REPO_ROOT, "src", "mcp", "server.ts");

/** The shipped migration CLI. Arguments are `--db <path> --backup <path>`. */
export const MIGRATOR_ENTRY = join(REPO_ROOT, "scripts", "migrate.ts");

/** The live user database. Named here ONLY so tests can refuse to touch it. */
export const LIVE_DB = join(REPO_ROOT, "data", "blackbird.db");

/** The five memory tools used by the memory quality scenarios. */
export const REAL_TOOLS = ["memory_search", "memory_get", "memory_save", "memory_snapshot", "memory_lifecycle"] as const;

export interface JsonRpcResponse {
  jsonrpc: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** A tool result, with the failure shape unpacked. */
export interface ToolOutcome {
  /** The tool name that was actually called - the wire value, not a local one. */
  tool: string;
  /** The JSON-RPC envelope, verbatim. */
  raw: JsonRpcResponse;
  /** True when the tool refused: a result with `isError: true`, not an RPC error. */
  isError: boolean;
  /** `[CODE] message` as it appears in `content[0].text`. */
  text: string;
  /** `structuredContent` for a success, `structuredContent.error` for a refusal. */
  payload: Record<string, unknown>;
  /** The refusal, unpacked; null on success. */
  error: { code: string; message: string; details: Record<string, unknown> } | null;
  /** True when the refusal arrived as a JSON-RPC error instead of a result. */
  protocolError: boolean;
}

/** One entry of the ordered call log. ORDER is a property under test. */
export interface CallRecord {
  seq: number;
  tool: string;
  arguments: Record<string, unknown> | undefined;
  isError: boolean;
  code: string | null;
}

/* -------------------------------------------------------------------------- */
/* The temp store                                                             */
/* -------------------------------------------------------------------------- */

export interface ScenarioStore {
  /** The temp directory. Its name carries the test label, so a leak is traceable. */
  readonly dir: string;
  /** The database file inside it. Never `data/blackbird.db`. */
  readonly dbPath: string;
  /** Where the pre-migration backup is written by the shipped migrator. */
  readonly backupPath: string;
  /** `BLACKBIRD_PROJECT` for the server: the project every record lands in. */
  readonly project: string;
  /** True when the shipped migrator actually ran for this store. */
  readonly migrated: boolean;
  /** The migrator's stdout, kept so a failure report shows the real stage report. */
  readonly migrateReport: string;
  cleanup(): void;
}

const liveStores = new Set<ScenarioStore>();

/**
 * Remove every store this process created that has not been removed yet.
 *
 * Exported as the suite's teardown hook. Safe to call twice; a store that
 * already removed itself is simply forgotten.
 */
export function cleanupScenarioStores(): string[] {
  const leaked: string[] = [];
  for (const store of [...liveStores]) {
    try {
      store.cleanup();
    } catch (error) {
      leaked.push(`${store.dir}: ${(error as Error).message}`);
    }
  }
  liveStores.clear();
  return leaked;
}

/** Refuse to hand anybody a path that names the live user database. */
export function assertNotLiveDb(dbPath: string, liveDbPath: string = LIVE_DB): void {
  assertScenarioDbPathIsNotLive(dbPath, liveDbPath);
}

/**
 * Run the shipped migrator on `dbPath`.
 *
 * `node scripts/migrate.ts --db <path> --backup <path>` is the documented
 * production entry point (scripts/migrate.ts exit codes: 0 success, 1 a named
 * stage failed, 2 a wrong invocation). A non-zero exit is an assertion failure
 * here with the migrator's own stage report attached, because a silently
 * unmigrated fixture produces a `STORE_UNAVAILABLE` much later and far from the
 * cause.
 */
export function runMigrator(dbPath: string, backupPath: string): string {
  assertNotLiveDb(dbPath);
  const result = spawnSync(process.execPath, [MIGRATOR_ENTRY, "--db", dbPath, "--backup", backupPath], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(
      `runMigrator(): exit ${String(result.status)} (expected 0)\n` +
        `db: ${dbPath}\nbackup: ${backupPath}\n--- stdout ---\n${result.stdout ?? ""}\n--- stderr ---\n${result.stderr ?? ""}`,
    );
  }
  return `${result.stdout ?? ""}${result.stderr ?? ""}`;
}

/**
 * Create a throwaway store: a fresh temp directory and, unless the caller
 * explicitly declines, a schema created by the shipped migrator.
 *
 * @param label Test label; it becomes part of the directory name so a leaked
 *              directory is attributable to the test that caused it.
 * @param options.migrate Run the migrator. Pass `false` to get the refusal
 *              path on purpose (scenario 10). Never defaulted to true by
 *              accident: the default IS true, because a fixture that cannot
 *              serve a tool call is useless.
 */
export function createScenarioStore(
  label: string,
  options: { migrate?: boolean } = {},
): ScenarioStore {
  const base = portableBase();
  const safe = label.replace(/[^a-zA-Z0-9._-]+/g, "-");
  const dir = mkdtempSync(join(base, `bbdb-scenario-${safe}-`));
  const dbPath = join(dir, "blackbird.db");
  const backupPath = join(dir, "pre-migration-backup.db");
  assertNotLiveDb(dbPath);
  const migrate = options.migrate !== false;
  const migrateReport = migrate ? runMigrator(dbPath, backupPath) : "";
  const project = `bbdb-scenario-${safe}`;
  let removed = false;
  const store: ScenarioStore = {
    dir,
    dbPath,
    backupPath,
    project,
    migrated: migrate,
    migrateReport,
    cleanup(): void {
      if (removed) return;
      removed = true;
      liveStores.delete(store);
      // Retries matter on Windows: a closing SQLite handle releases the file a
      // moment after the process exits, and EPERM here would mask the real
      // failure with "leaked temp directory".
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 });
    },
  };
  liveStores.add(store);
  return store;
}

/**
 * Make `dbPath` unusable in the way a user hits it by accident: a file that
 * exists but has no schema. An empty file is a valid SQLite database with no
 * tables in it, which is exactly the "I created the file, why does memory not
 * work" state.
 */
export function writeUnmigratedFile(dbPath: string): void {
  assertNotLiveDb(dbPath);
  rmSync(dbPath, { force: true });
  // 0 bytes: SQLite opens it happily, which is why the server must refuse on
  // the schema check rather than on the constructor.
  require$writeEmpty(dbPath);
}

function require$writeEmpty(path: string): void {
  // Kept in a named function so the intent ("create an empty file") is visible
  // at the call site rather than hidden behind a raw write call.
  // eslint-disable-next-line no-undef
  (globalThis as { __bbdbWriteFile?: unknown }).__bbdbWriteFile;
  writeEmptyImpl(path);
}

function writeEmptyImpl(path: string): void {
  // Imported lazily to keep the module's import list honest about what a
  // fixture needs: fs is already imported for mkdtemp/rmSync/existsSync.
  writeFileSyncImpl(path);
}

let writeFileSyncImpl: (path: string, data: string) => void = () => {
  throw new Error("writeFileSync was not installed");
};
{
  // node:fs is imported at module scope; bind the writer once.
  const fs = require$fs();
  writeFileSyncImpl = (path, data) => fs.writeFileSync(path, data, "utf8");
}

function require$fs(): typeof import("node:fs") {
  return fsModule;
}

import * as fsModule from "node:fs";

/* -------------------------------------------------------------------------- */
/* Direct file reads: "nothing was written" has to be measured, not trusted  */
/* -------------------------------------------------------------------------- */

/**
 * Query the throwaway database directly.
 *
 * A refusal that CLAIMS nothing was written is a claim, not a measurement.
 * Every "the final state is unchanged" assertion in the suite reads the SQLite
 * file itself, while the server still holds it open - which works because
 * SQLite readers do not block the writer.
 *
 * Returns `[]` when the file does not exist yet, because a read-write
 * `DatabaseSync` CREATES the file it names and would fabricate the very fact
 * being asserted.
 */
export function readRows(
  dbPath: string,
  sql: string,
  ...params: Array<string | number | null>
): Array<Record<string, unknown>> {
  assertNotLiveDb(dbPath);
  if (!existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath);
  try {
    return db.prepare(sql).all(...params) as unknown as Array<Record<string, unknown>>;
  } finally {
    db.close();
  }
}

/** Every `records` row, in a stable order, with every column that can change. */
export function readAllRecords(dbPath: string): Array<Record<string, unknown>> {
  return readRows(
    dbPath,
    "SELECT id, kind, project, session_id, title, body, meta, status, supersedes, superseded_by, " +
      "content_hash, stability, source, created_at, updated_at FROM records ORDER BY id",
  );
}

/** `kind -> row count`, for a compact final-state statement. */
export function readKindCounts(dbPath: string): Record<string, number> {
  const rows = readRows(dbPath, "SELECT kind, COUNT(*) AS n FROM records GROUP BY kind ORDER BY kind");
  const out: Record<string, number> = {};
  for (const row of rows) out[String(row["kind"])] = Number(row["n"]);
  return out;
}

/** One scalar count from an arbitrary table; 0 when the table is absent. */
export function countRows(dbPath: string, table: string): number {
  const exists = readRows(
    dbPath,
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    table,
  );
  if (exists.length === 0) return 0;
  const rows = readRows(dbPath, `SELECT COUNT(*) AS n FROM ${table}`);
  return Number(rows[0]?.["n"] ?? 0);
}

/* -------------------------------------------------------------------------- */
/* The stdio JSON-RPC session                                                 */
/* -------------------------------------------------------------------------- */

/**
 * One real MCP session: the shipped process, its own stdin/stdout, and a
 * promise per request id.
 *
 * Deliberately NOT a class hierarchy and NOT a transport abstraction: the point
 * of these tests is to see what a real client sees.
 */
export class StdioSession {
  private readonly child: ChildProcessWithoutNullStreams;
  private buffer = "";
  private nextId = 1;
  private seq = 0;
  private readonly pending = new Map<
    string,
    { resolve: (value: JsonRpcResponse) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();
  /** Every line the child wrote to stdout, verbatim and in order. */
  readonly stdoutLines: string[] = [];
  stderr = "";
  /** Every tool call in the order it was made. ORDER is a property under test. */
  readonly calls: CallRecord[] = [];
  exited: { code: number | null; signal: string | null } | null = null;

  /**
   * @param dbPath  `BLACKBIRD_DB` for the child. May name a file that does not
   *                exist, may name an unmigrated file, and may name an
   *                un-creatable path - all three are real user states.
   * @param project `BLACKBIRD_PROJECT` for the child.
   */
  constructor(
    readonly dbPath: string,
    readonly project: string,
  ) {
    assertNotLiveDb(dbPath);
    this.child = spawn(process.execPath, [SERVER_ENTRY], {
      cwd: REPO_ROOT,
      env: { ...process.env, BLACKBIRD_DB: dbPath, BLACKBIRD_PROJECT: project },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.consume(chunk));
    this.child.stderr.on("data", (chunk: string) => {
      this.stderr += chunk;
    });
    this.child.on("exit", (code, signal) => {
      this.exited = { code, signal };
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(
          new Error(
            `server exited (code=${String(code)} signal=${String(signal)}) before answering\n` +
              `stdout so far:\n${this.stdoutLines.join("\n")}\nstderr:\n${this.stderr}`,
          ),
        );
      }
      this.pending.clear();
    });
  }

  private consume(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const index = this.buffer.indexOf("\n");
      if (index < 0) return;
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      if (line.trim() === "") continue;
      this.stdoutLines.push(line);
      let parsed: JsonRpcResponse | null = null;
      try {
        parsed = JSON.parse(line) as JsonRpcResponse;
      } catch {
        parsed = null;
      }
      if (parsed === null) continue;
      if (parsed.id === undefined || parsed.id === null) continue;
      const entry = this.pending.get(String(parsed.id));
      if (entry !== undefined) {
        this.pending.delete(String(parsed.id));
        clearTimeout(entry.timer);
        entry.resolve(parsed);
      }
    }
  }

  private write(message: unknown): void {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  /** A JSON-RPC notification. Gets no answer, by design. */
  notify(method: string, params?: unknown): void {
    this.write({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
  }

  /** One JSON-RPC request, answered by promise. */
  request(method: string, params?: unknown, timeoutMs = 30_000): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    const key = String(id);
    return new Promise<JsonRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(key);
        reject(
          new Error(
            `no answer to ${method} (id=${id}) within ${timeoutMs}ms\n` +
              `stdout so far:\n${this.stdoutLines.join("\n")}\nstderr:\n${this.stderr}`,
          ),
        );
      }, timeoutMs);
      this.pending.set(key, { resolve, reject, timer });
      this.write({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
    });
  }

  /** `initialize`, then `notifications/initialized`. Returns the init result. */
  async handshake(protocolVersion = "2025-06-18"): Promise<Record<string, unknown>> {
    const response = await this.request("initialize", {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: "bbdb-scenario-tests", version: "0.0.0" },
    });
    if (response.error !== undefined) {
      throw new Error(`initialize failed: ${JSON.stringify(response.error)}\nstderr:\n${this.stderr}`);
    }
    this.notify("notifications/initialized");
    return (response.result ?? {}) as Record<string, unknown>;
  }

  /** `tools/list`, for asserting which tool names are actually advertised. */
  async listToolNames(): Promise<string[]> {
    const response = await this.request("tools/list");
    const tools = ((response.result ?? {}) as { tools?: Array<{ name?: string }> }).tools ?? [];
    return tools.map((tool) => String(tool.name));
  }

  /**
   * `tools/call`, with the outcome unpacked.
   *
   * A tool refusal is a RESULT with `isError: true` - that is the property this
   * method exists to make visible. It is still recorded as an error if it ever
   * arrives as a JSON-RPC error instead, so a test asserting "this is a result,
   * not a protocol error" cannot pass by accident.
   */
  async call(name: string, args?: Record<string, unknown>): Promise<ToolOutcome> {
    const response = await this.request("tools/call", {
      name,
      ...(args === undefined ? {} : { arguments: args }),
    });
    this.seq += 1;
    if (response.error !== undefined) {
      this.calls.push({ seq: this.seq, tool: name, arguments: args, isError: true, code: "JSON_RPC_ERROR" });
      return {
        tool: name,
        raw: response,
        isError: true,
        text: "",
        payload: {},
        error: { code: "JSON_RPC_ERROR", message: response.error.message, details: {} },
        protocolError: true,
      };
    }
    const result = (response.result ?? {}) as {
      content?: Array<{ type?: string; text?: string }>;
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
    };
    const text = String(result.content?.[0]?.text ?? "");
    const structured = result.structuredContent ?? {};
    const isError = result.isError === true;
    const errorPayload = (structured as { error?: unknown }).error;
    const error = isError
      ? (errorPayload as { code: string; message: string; details: Record<string, unknown> })
      : null;
    this.calls.push({ seq: this.seq, tool: name, arguments: args, isError, code: error?.code ?? null });
    return {
      tool: name,
      raw: response,
      isError,
      text,
      payload: isError ? ({} as Record<string, unknown>) : structured,
      error,
      protocolError: false,
    };
  }

  /** The tool names called so far, in call order. */
  callNames(): string[] {
    return this.calls.map((call) => call.tool);
  }

  /** Graceful stop: end stdin, wait for exit, SIGKILL as a backstop. */
  async stop(): Promise<void> {
    if (this.exited !== null) return;
    try {
      this.child.stdin.end();
    } catch {
      // already gone
    }
    await this.waitForExit(8_000);
    if (this.exited === null) {
      try {
        this.child.kill("SIGKILL");
      } catch {
        // already gone
      }
      await this.waitForExit(4_000).catch(() => undefined);
    }
  }

  waitForExit(timeoutMs: number): Promise<void> {
    if (this.exited !== null) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(
            new Error(`server did not exit within ${timeoutMs}ms\nstdout:\n${this.stdoutLines.join("\n")}\nstderr:\n${this.stderr}`),
          ),
        timeoutMs,
      );
      this.child.on("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /** Send SIGTERM the way a supervisor would, and wait for a clean exit. */
  async terminate(): Promise<void> {
    if (this.exited !== null) return;
    try {
      this.child.kill("SIGTERM");
    } catch {
      return;
    }
    await this.waitForExit(8_000).catch(() => undefined);
  }
}

/* -------------------------------------------------------------------------- */
/* Fixture: a store plus a live session, torn down together                   */
/* -------------------------------------------------------------------------- */

export interface ScenarioFixture {
  store: ScenarioStore;
  session: StdioSession;
  /** The migrator's stage report; attach to a failure message. */
  migrateReport: string;
  /** A diagnosable description of where this fixture's data lives. */
  where: string;
  close(): Promise<void>;
}

/**
 * A migrated throwaway store with a live session already handshaken.
 *
 * @param label             test label; becomes part of the temp directory name
 * @param options.migrate   pass `false` for the STORE_UNAVAILABLE scenarios
 * @param options.handshake pass `false` when the test must observe `initialize`
 *                          itself (the handshake is a tool-visible event only
 *                          in the sense that it precedes every call).
 */
export async function openScenario(
  label: string,
  options: { migrate?: boolean; handshake?: boolean } = {},
): Promise<ScenarioFixture> {
  const store = createScenarioStore(label, { migrate: options.migrate });
  const session = new StdioSession(store.dbPath, store.project);
  if (options.handshake !== false) await session.handshake();
  return {
    store,
    session,
    migrateReport: store.migrateReport,
    where: `db=${store.dbPath} project=${store.project} dir=${store.dir}`,
    async close(): Promise<void> {
      await session.stop();
      store.cleanup();
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Small assertions shared by the suite                                      */
/* -------------------------------------------------------------------------- */

/**
 * Assert that a refusal is a TOOL RESULT, not a JSON-RPC error, and that its
 * text and structured payload agree.
 *
 * The agreement matters: `content[0].text` is what a model reads when a client
 * does not parse structured content, and `structuredContent.error.code` is what
 * a client branches on. A server where those two disagree is worse than one that
 * fails, because the caller cannot tell which one to trust.
 */
export function assertToolRefusal(
  outcome: ToolOutcome,
  code: string,
  message?: string,
): { code: string; message: string; details: Record<string, unknown> } {
  const { default: assert } = { default: assertStub };
  assert.equal(outcome.protocolError, false, "a refusal must arrive as a tool result, never as a JSON-RPC error");
  assert.equal(outcome.isError, true, `expected isError:true, got text=${outcome.text}`);
  assert.ok(outcome.error !== null, `expected an error payload, got ${outcome.text}`);
  assert.equal(outcome.error!.code, code, `wrong code; text was: ${outcome.text}`);
  assert.ok(
    outcome.text.startsWith(`[${code}] `),
    `content[0].text must start with [${code}] , got: ${outcome.text}`,
  );
  const textMessage = outcome.text.slice(`[${code}] `.length).split("\n")[0]!;
  assert.equal(textMessage, outcome.error!.message, "text and structuredContent must carry the same message");
  if (message !== undefined) assert.equal(outcome.error!.message, message);
  return outcome.error!;
}

function assertStub(): never {
  throw new Error("assertStub() was called: assert was not imported correctly");
}

/* -------------------------------------------------------------------------- */
/* Skill-discovery substrate (scenarios 6-8, 12)                             */
/* -------------------------------------------------------------------------- */

export interface SkillFrontmatter {
  name: string;
  description: string;
  /** Every other frontmatter key, so an unexpected one is visible. */
  extra: Record<string, string>;
  /** The whole file, frontmatter included. */
  body: string;
}

/** The four skill ids the BBDB skills directory is expected to expose. */
export const EXPECTED_SKILL_IDS = ["memory-maintain", "memory-recall", "memory-save", "memory-snapshot"] as const;

/** Where the skills live, relative to the repo root. */
export const SKILLS_DIR = join(REPO_ROOT, ".opencode", "skills");

/**
 * Read a SKILL.md and split its YAML frontmatter.
 *
 * A hand parser rather than a YAML dependency, because the frontmatter these
 * files use is one flat block of `key: value` lines and a dependency-free suite
 * is a hard constraint. Values may contain colons: only the FIRST `: ` is a
 * separator, which is the same rule YAML uses for a plain scalar.
 */
export function readSkillFrontmatter(skillDir: string): SkillFrontmatter {
  const path = join(skillDir, "SKILL.md");
  const fs = require$fs();
  const raw = fs.readFileSync(path, "utf8");
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
  if (match === null) throw new Error(`${path} has no YAML frontmatter block`);
  const fields: Record<string, string> = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    const separator = line.indexOf(": ");
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    fields[key] = line.slice(separator + 2).trim();
  }
  return {
    name: fields["name"] ?? "",
    description: fields["description"] ?? "",
    extra: Object.fromEntries(
      Object.entries(fields).filter(([key]) => key !== "name" && key !== "description"),
    ),
    body: raw,
  };
}

/**
 * Every `skills` path an OpenCode config declares, resolved to an absolute path.
 *
 * OpenCode accepts more than one spelling, and a test that only understands the
 * one the repo happens to use would pass while the config it never read was
 * broken:
 *   - `"skills": ["~/path"]`                 (bare array)
 *   - `"skills": { "paths": [...], "urls": [...] }`
 *   - absolute, `~/`-relative, and config-relative paths
 * `urls` are remote and are NOT filesystem paths, so they are reported
 * separately instead of being resolved to a local directory.
 */
export interface DeclaredSkills {
  configPath: string;
  /** Resolved filesystem entries, deduplicated. */
  paths: string[];
  /** Remote entries, which no filesystem assertion can cover. */
  urls: string[];
  /** Why nothing was collected, when nothing was. */
  note: string | null;
}

export function resolveConfigSkillPaths(configPath: string): DeclaredSkills {
  const fs = require$fs();
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch (error) {
    return { configPath, paths: [], urls: [], note: `unreadable: ${(error as Error).message}` };
  }
  const container = (parsed as { skills?: unknown }).skills;
  const base = dirname(configPath);
  const home = homedir();
  const resolveEntry = (entry: string): string => {
    const expanded = entry.startsWith("~/") ? join(home, entry.slice(2)) : entry;
    return isAbsolute(expanded) ? resolvePath(expanded) : resolvePath(base, expanded);
  };
  const collect = (entries: unknown): string[] =>
    Array.isArray(entries) ? entries.filter((e): e is string => typeof e === "string") : [];
  if (Array.isArray(container)) {
    return { configPath, paths: [...new Set(collect(container).map(resolveEntry))], urls: [], note: null };
  }
  if (container !== null && typeof container === "object") {
    const object = container as { paths?: unknown; urls?: unknown };
    const rawUrls = collect(object.urls);
    return {
      configPath,
      paths: [...new Set(collect(object.paths).map(resolveEntry))],
      urls: rawUrls,
      note: null,
    };
  }
  return { configPath, paths: [], urls: [], note: "the config declares no skills entry at all" };
}

/** Do two paths name the same directory after normalisation? */
export function samePath(a: string, b: string): boolean {
  const norm = (value: string): string => {
    try {
      return resolvePath(value).replace(/[\\/]+$/, "").toLowerCase();
    } catch {
      return value.toLowerCase();
    }
  };
  return norm(a) === norm(b);
}

/** True when `path` exists and is a directory. */
export function isDirectory(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}
