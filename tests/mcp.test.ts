/**
 * MCP protocol layer tests (SPEC.md §6, §7, §9).
 *
 * Two kinds of proof live here and they are deliberately not interchangeable:
 *
 *  - **In-process tests** drive `createServer(...).handleLine(...)`, i.e. the
 *    real framing and the real tool handlers over a real SQLite file. They are
 *    where exact shapes are asserted (tool list, schema contents, refusal text).
 *  - **Live-child tests** spawn `src/mcp/server.ts` as a child process and speak
 *    real MCP to it over pipes. They are the only proof that the transport,
 *    start-up and shutdown actually work; a unit test of the handler cannot see
 *    a stray byte on stdout or a handle that was never closed.
 *
 * Row-count claims (dedup, "nothing was written") are always read from the
 * SQLite file itself, never from a return value that merely claims success.
 */

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";

import { type Store } from "../src/core/store.ts";
import { portableBase } from "./support/portable.ts";
import { openExperienceStore, type ExperienceStore } from "../src/core/experience.ts";
import { openCoordinationStore } from "../src/core/coordination-store.ts";
import {
  claimTask,
  getAgentProfile,
  openAiPanicStore,
  submitResult,
  type AgentDispatchAdapter,
  type AiPanicStore,
} from "../src/core/ai-panic.ts";
import { recordExperienceBrainObservation, recommendExperienceStrategy } from "../src/core/experience-brain.ts";
import { openMigratedStore } from "./support/migrated-store.ts";
import { ALLOWED_EVIDENCE_KINDS } from "../src/core/evidence.ts";
import { GLOBAL_PROJECT, SEARCH_SCOPES } from "../src/core/records.ts";
import { REQUIRED_SNAPSHOT_FIELDS } from "../src/core/snapshot.ts";
import { EXCERPT_MAX_CHARS, SEARCH_LIMIT_DEFAULT, SEARCH_LIMIT_MAX, TOOL_DESCRIPTIONS } from "../src/core/text.ts";
import {
  DEFAULT_PROTOCOL_VERSION,
  RPC_INVALID_PARAMS,
  RPC_METHOD_NOT_FOUND,
  RPC_PARSE_ERROR,
  SESSION_ID_META_KEY,
  SUPPORTED_PROTOCOL_VERSIONS,
  createServer,
  createShutdown,
  guardStdout,
  installSignalHandlers,
  negotiateProtocolVersion,
  sessionIdFromMeta,
  type Server,
} from "../src/mcp/server.ts";
import {
  SERVER_DERIVED_FIELD_NAMES,
  SERVER_DERIVED_SNAPSHOT_FIELDS,
  SNAPSHOT_CALLER_FIELDS,
  TOOL_NAMES,
  acceptedProperties,
  callTool,
  deriveProject,
  listTools,
  type ToolContext,
  type ToolResult,
} from "../src/mcp/tools.ts";

const REPO_ROOT = resolvePath(fileURLToPath(import.meta.url), "..", "..");
const SERVER_ENTRY = join(REPO_ROOT, "src", "mcp", "server.ts");

const PUBLIC_TOOLS = ["memory_search", "memory_get", "memory_save", "memory_snapshot", "memory_lifecycle", "codebase_map", "error_memory", "engineering_invariants", "codebase_experience", "ai_panic", "coordination"];
const SESSION_ID = "ses_test_blackbirddb_0001";
const PROJECT = "blackbirddb-mcp-tests";

/** Temp roots come from tests/support/portable.ts and are isolated per test. */
function tempDir(label: string): string {
  return mkdtempSync(join(portableBase(), `bbdb-mcp-${label}-`));
}

function listDirFiles(dir: string): string[] {
  return readdirSync(dir).sort();
}

interface JsonRpcResponse {
  jsonrpc: string;
  id: unknown;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}

/* -------------------------------------------------------------------------- */
/* In-process harness: the real protocol layer over a real database file      */
/* -------------------------------------------------------------------------- */

interface Harness {
  dir: string;
  dbPath: string;
  server: Server;
  logs: string[];
  /** One JSON-RPC round trip through the real line framing. */
  request(method: string, params?: unknown): JsonRpcResponse;
  /** A notification must produce no response at all. */
  notify(method: string, params?: unknown): void;
  /** `tools/call`, asserting that it did NOT come back as a JSON-RPC error. */
  call(name: string, args?: unknown, meta?: unknown): ToolResult;
  /** A raw `tools/call` envelope, for protocol-level assertions. */
  callRaw(name: unknown, args?: unknown, meta?: unknown): JsonRpcResponse;
  /** Read the SQLite file directly, while the server still holds it open. */
  readRows(sql: string, ...params: Array<string | number>): Array<Record<string, unknown>>;
  countRows(where?: string): number;
  cleanup(): void;
}

function harness(t: TestContext, label: string, options: { project?: string } = {}): Harness {
  const dir = tempDir(label);
  const dbPath = join(dir, "blackbird.db");
  const logs: string[] = [];
  // Opened lazily by the server, exactly like the real one, so a protocol-only
  // test never touches the disk and cleanup has something real to release.
  let opened: Store | null = null;
  let experienceOpened: ExperienceStore | null = null;

  const server = createServer({
    openStore: () => {
      opened = openMigratedStore({ path: dbPath });
      return opened;
    },
    defaultProject: options.project ?? PROJECT,
    log: (line) => logs.push(line),
    openExperienceStore: () => {
      if (experienceOpened === null) experienceOpened = openExperienceStore({ path: join(dir, "experience.sqlite") });
      return experienceOpened;
    },
    openCoordinationStore: () => openCoordinationStore({ env: { BLACKBIRD_DB: dbPath, BLACKBIRD_COORDINATION_DB: join(dir, "ignored-coordination.db") } }),
  });

  const line = (message: unknown): string => {
    const response = server.handleLine(JSON.stringify(message));
    return response ?? "";
  };

  const api: Harness = {
    dir,
    dbPath,
    server,
    logs,
    request(method, params) {
      const response = line({ jsonrpc: "2.0", id: 1, method, ...(params === undefined ? {} : { params }) });
      assert.notEqual(response, "", `${method} produced no response frame`);
      return JSON.parse(response) as JsonRpcResponse;
    },
    notify(method, params) {
      const response = server.handleLine(
        JSON.stringify({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) }),
      );
      assert.equal(response, null, `notification ${method} must not be answered`);
    },
    callRaw(name, args, meta) {
      return api.request("tools/call", {
        name,
        ...(args === undefined ? {} : { arguments: args }),
        ...(meta === undefined ? {} : { _meta: meta }),
      });
    },
    call(name, args, meta) {
      const response = api.callRaw(name, args, meta);
      assert.equal(response.error, undefined, `tools/call ${String(name)} returned a protocol error: ${JSON.stringify(response.error)}`);
      assert.ok(response.result !== undefined, `tools/call ${String(name)} returned no result`);
      return response.result as unknown as ToolResult;
    },
    payload(result) {
      return payloadOf(result);
    },
    readRows(sql, ...params) {
      // A read-write DatabaseSync CREATES the file it names, so a read before the
      // store was ever opened would fabricate the very fact being asserted.
      if (!existsSync(dbPath)) return [];
      // Read-write, not readOnly: this read happens while the server holds the
      // same WAL database open, and a read-only connection cannot be relied on
      // to attach to it. The read-only form is exercised after shutdown instead.
      const reader = new DatabaseSync(dbPath);
      try {
        return reader.prepare(sql).all(...params) as Array<Record<string, unknown>>;
      } finally {
        reader.close();
      }
    },
    countRows(where) {
      const sql = where === undefined ? "SELECT COUNT(*) AS n FROM records" : `SELECT COUNT(*) AS n FROM records WHERE ${where}`;
      // A database file that does not exist holds zero rows. Returning 0 here is
      // the truth, not a fabrication; readRows returns [] for the same reason.
      const rows = api.readRows(sql);
      if (rows.length === 0) return 0;
      return Number(rows[0]?.["n"] ?? -1);
    },
    cleanup() {
      server.close();
      // Idempotent, and the only thing that releases the handle when the test
      // never made a tool call, so the server never opened it itself.
      opened?.close();
      experienceOpened?.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };

  t.after(() => api.cleanup());
  return api;
}

/** A complete, valid §4 snapshot payload for the nine caller-supplied fields. */
function snapshotArgs(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    objective: "Ship the MCP protocol layer",
    current_state: "server and tools are written; the suite is being run",
    completed: ["read SPEC.md", "write src/mcp/tools.ts", "write src/mcp/server.ts"],
    in_progress: ["tests/mcp.test.ts"],
    blocked: [] as string[],
    decisions: ["zero dependencies", "lazy store open"],
    important_files: ["src/mcp/server.ts", "src/mcp/tools.ts"],
    next_action: "run node --test and read the summary line",
    evidence: [
      {
        claim: "node runs .ts directly",
        status: "UNPROVEN",
        evidence: "not yet observed on this host",
        at: "2026-10-02T12:00:00.000Z",
      },
    ],
    ...overrides,
  };
}

/* -------------------------------------------------------------------------- */
/* Live child process: real MCP over real pipes                               */
/* -------------------------------------------------------------------------- */

class StdioClient {
  readonly child: ChildProcessWithoutNullStreams;
  /** Every non-empty line the child wrote to stdout, verbatim and in order. */
  readonly stdoutLines: string[] = [];
  stderr = "";
  exit: { code: number | null; signal: string | null } | null = null;

  private buffer = "";
  private nextId = 1;
  private readonly pending = new Map<
    string,
    { resolve: (value: JsonRpcResponse) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();

  constructor(dbPath: string, project?: string, cwd: string = REPO_ROOT) {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      BLACKBIRD_DB: dbPath,
      BLACKBIRD_AI_PANIC_DB: join(dirname(dbPath), "ai-panic.sqlite"),
      BBDB_EXPERIENCE_DB: join(dirname(dbPath), "experience.sqlite"),
    };
    if (project === undefined) delete env["BLACKBIRD_PROJECT"];
    else env["BLACKBIRD_PROJECT"] = project;
    this.child = spawn(process.execPath, [SERVER_ENTRY], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.consume(chunk));
    this.child.stderr.on("data", (chunk: string) => {
      this.stderr += chunk;
    });
    this.child.on("exit", (code, signal) => {
      this.exit = { code, signal };
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`server exited (code=${code} signal=${signal}) before answering\nstderr:\n${this.stderr}`));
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
      if (parsed !== null && parsed.id !== undefined && parsed.id !== null) {
        const entry = this.pending.get(String(parsed.id));
        if (entry !== undefined) {
          this.pending.delete(String(parsed.id));
          clearTimeout(entry.timer);
          entry.resolve(parsed);
        }
      }
    }
  }

  private write(message: unknown): void {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  notify(method: string, params?: unknown): void {
    this.write({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
  }

  request(method: string, params?: unknown, timeoutMs = 20_000): Promise<JsonRpcResponse> {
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

  /** `tools/call` with `_meta`, i.e. the shape OpenCode actually sends. */
  async call(name: string, args?: unknown, meta?: unknown): Promise<ToolResult> {
    const response = await this.request("tools/call", {
      name,
      ...(args === undefined ? {} : { arguments: args }),
      ...(meta === undefined ? {} : { _meta: meta }),
    });
    assert.equal(
      response.error,
      undefined,
      `tools/call ${name} came back as a protocol error: ${JSON.stringify(response.error)}\nstderr:\n${this.stderr}`,
    );
    assert.ok(response.result !== undefined, `tools/call ${name} returned no result`);
    return response.result as unknown as ToolResult;
  }

  /** Full MCP handshake: initialize + notifications/initialized. */
  async handshake(protocolVersion: string = DEFAULT_PROTOCOL_VERSION): Promise<JsonRpcResponse> {
    const response = await this.request("initialize", {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: "blackbirddb-tests", version: "0.0.0" },
    });
    this.notify("notifications/initialized");
    return response;
  }

  waitForExit(timeoutMs = 8_000): Promise<{ code: number | null; signal: string | null }> {
    if (this.exit !== null) return Promise.resolve(this.exit);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`server did not exit within ${timeoutMs}ms\nstderr:\n${this.stderr}`)), timeoutMs);
      this.child.on("exit", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });
  }

  /** Graceful stop: close stdin and wait. Always followed by a SIGKILL backstop. */
  async stop(): Promise<void> {
    try {
      this.child.stdin.end();
    } catch {
      // already gone
    }
    try {
      await this.waitForExit();
    } catch {
      this.child.kill("SIGKILL");
      await this.waitForExit(4_000).catch(() => undefined);
    }
  }

  killNow(): void {
    try {
      this.child.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
}

interface LiveFixture {
  dir: string;
  dbPath: string;
  client: StdioClient;
  /** Read the SQLite file while the server holds it open. */
  readRows(sql: string, ...params: Array<string | number>): Array<Record<string, unknown>>;
  countRows(where?: string): number;
  /** Everything that is not the database file itself. */
  sidecarFiles(): string[];
  cleanup(): void;
}

function live(t: TestContext, label: string, project?: string, seed = true): LiveFixture {
  const dir = tempDir(label);
  const dbPath = join(dir, "blackbird.db");
  // WHY SEEDING IS OPT-IN, AND WHAT A PREVIOUS ATTEMPT GOT WRONG.
  //
  // `live()` spawns `src/mcp/server.ts` as a REAL CHILD PROCESS and speaks
  // JSON-RPC to it over stdio. That child reaches `openStore()` with no options
  // (`src/mcp/server.ts:169`), and `openStore()` no longer migrates - it refuses.
  // So a live server pointed at a fresh path cannot serve a single tool call.
  //
  // Seeding unconditionally was tried and is WRONG. It broke two tests that
  // assert LAZINESS with `existsSync(dbPath) === false` - "nothing is written
  // before the first tool call" and "initialize must not create the database
  // file". Those assertions are correct and valuable: the server must not touch
  // storage until a tool actually needs it. A seed creates the file at fixture
  // time, so the file exists before `initialize` and both assertions invert.
  // The comment written alongside that attempt claimed the assertions "still
  // hold"; the tests disproved it in the same run.
  //
  // So seeding is a PER-TEST decision, defaulting to true for the tests that
  // need a working store, and passed as `false` by the two that are specifically
  // about the server not having opened anything yet. The refusal itself is
  // asserted on its own in `tests/migration-safety.test.ts` (TASK.md 8).
  if (seed) openMigratedStore({ path: dbPath }).close();
  const client = new StdioClient(dbPath, project);
  const api: LiveFixture = {
    dir,
    dbPath,
    client,
    readRows(sql, ...params) {
      // A read-write DatabaseSync CREATES the file it names, so a read before the
      // server has opened the store would fabricate the very fact being asserted.
      if (!existsSync(dbPath)) return [];
      const reader = new DatabaseSync(dbPath);
      try {
        return reader.prepare(sql).all(...params) as Array<Record<string, unknown>>;
      } finally {
        reader.close();
      }
    },
    countRows(where) {
      const sql = where === undefined ? "SELECT COUNT(*) AS n FROM records" : `SELECT COUNT(*) AS n FROM records WHERE ${where}`;
      const rows = api.readRows(sql);
      if (rows.length === 0) return 0;
      return Number(rows[0]?.["n"] ?? -1);
    },
    sidecarFiles: () => listDirFiles(dir).filter((name) => name !== "blackbird.db"),
    async cleanup() {
      await client.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  t.after(() => api.cleanup());
  return api;
}

/**
 * Every line a server wrote to stdout must be a JSON-RPC 2.0 frame. This is the
 * assertion that a stray `console.log` fails.
 */
function assertStdoutIsJsonRpcOnly(lines: readonly string[]): void {
  assert.ok(lines.length > 0, "the server wrote nothing to stdout at all");
  for (const [index, line] of lines.entries()) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      assert.fail(`stdout line ${index + 1} is not JSON: ${JSON.stringify(line)}`);
    }
    assert.equal(parsed["jsonrpc"], "2.0", `stdout line ${index + 1} is not JSON-RPC 2.0: ${line}`);
    const hasPayload =
      Object.hasOwn(parsed, "result") || Object.hasOwn(parsed, "error") || typeof parsed["method"] === "string";
    assert.ok(hasPayload, `stdout line ${index + 1} is not a JSON-RPC response or request: ${line}`);
  }
}

function payloadOf(result: ToolResult): Record<string, unknown> {
  assert.equal(result.isError, undefined, `expected success, got an error result: ${result.content[0]?.text ?? ""}`);
  assert.ok(result.structuredContent !== undefined, "tool result carried no structuredContent");
  return result.structuredContent as Record<string, unknown>;
}

function errorText(result: ToolResult): string {
  assert.equal(result.isError, true, `expected an error result, got: ${JSON.stringify(result.structuredContent ?? null)}`);
  return result.content.map((entry) => entry.text).join("\n");
}

function errorCode(result: ToolResult): string {
  const structured = result.structuredContent as { error?: { code?: string } } | undefined;
  assert.ok(structured?.error?.code !== undefined, "error result carried no code");
  return structured.error.code;
}

/* -------------------------------------------------------------------------- */
/* tools/list: the exact model-visible surface (acceptance criteria 2 and 3)   */
/* -------------------------------------------------------------------------- */

test("tools/list returns all public tools in order", (t) => {
  const h = harness(t, "list");
  const response = h.request("tools/list");

  assert.equal(response.error, undefined);
  const tools = (response.result as { tools: Array<Record<string, unknown>> }).tools;

  // The whole array, not just its length: a missing or renamed tool fails.
  assert.deepEqual(
    tools.map((tool) => tool["name"]),
    ["memory_search", "memory_get", "memory_save", "memory_snapshot", "memory_lifecycle", "codebase_map", "error_memory", "engineering_invariants", "codebase_experience", "ai_panic", "coordination"],
  );
  assert.deepEqual(
    tools.map((tool) => tool["name"]),
    [...TOOL_NAMES],
  );
  assert.equal(tools.length, 11);

  for (const tool of tools) {
    const name = String(tool["name"]);
    assert.deepEqual(
      Object.keys(tool).sort(),
      ["description", "inputSchema", "name"],
      `${name} carries unexpected keys`,
    );
    // Requirement 2: descriptions come from TOOL_DESCRIPTIONS, verbatim.
    assert.equal(tool["description"], TOOL_DESCRIPTIONS[name as keyof typeof TOOL_DESCRIPTIONS]);
    const schema = tool["inputSchema"] as Record<string, unknown>;
    assert.equal(schema["type"], "object", `${name} inputSchema is not an object schema`);
    assert.equal(typeof schema["properties"], "object", `${name} inputSchema declares no properties`);
    assert.ok(Array.isArray(schema["required"]), `${name} inputSchema declares no required list`);
  }

  // Positive twin of the frozen source: the exported list agrees with the wire.
  assert.deepEqual(
    listTools().map((tool) => tool.name),
    [...TOOL_NAMES],
  );
  // The wire copy is a copy: mutating it cannot corrupt the server's definitions.
  const first = listTools();
  first[0]!.inputSchema["properties"] = { hijacked: true };
  assert.notDeepEqual(listTools()[0]!.inputSchema["properties"], { hijacked: true });
});

test("no tool inputSchema exposes a server-derived field", (t) => {
  const h = harness(t, "schema-scan");
  const tools = (h.request("tools/list").result as { tools: Array<Record<string, unknown>> }).tools;
  assert.equal(tools.length, 11);

  for (const tool of tools) {
    const name = String(tool["name"]);
    const schema = tool["inputSchema"] as Record<string, unknown>;
    const visit = (value: unknown, path: string): void => {
      if (Array.isArray(value)) {
        value.forEach((item, index) => visit(item, `${path}[${index}]`));
        return;
      }
      if (value === null || typeof value !== "object") return;
      const node = value as Record<string, unknown>;
      const properties = node["properties"];
      if (properties !== null && typeof properties === "object" && !Array.isArray(properties)) {
        for (const [property, child] of Object.entries(properties)) {
          assert.ok(
            !SERVER_DERIVED_FIELD_NAMES.includes(property),
            `${name}.inputSchema declares the server-derived property ${path}${property}`,
          );
          visit(child, `${path}${property}.`);
        }
      }
      const required = node["required"];
      if (Array.isArray(required)) {
        for (const property of required) {
          assert.ok(
            typeof property !== "string" || !SERVER_DERIVED_FIELD_NAMES.includes(property),
            `${name}.inputSchema requires the server-derived property ${path}${String(property)}`,
          );
        }
      }
      for (const key of ["items", "additionalProperties", "allOf", "anyOf", "oneOf", "not"]) {
        if (Object.hasOwn(node, key)) visit(node[key], `${path}${key}.`);
      }
    };
    visit(schema, "");
    for (const forbidden of SERVER_DERIVED_FIELD_NAMES) {
      assert.ok(
        !JSON.stringify((schema["required"] ?? [])).includes(`"${forbidden}"`),
        `${name}.inputSchema requires the server-derived field ${JSON.stringify(forbidden)}`,
      );
    }
  }

  // The derived trio for memory_snapshot, computed from the core's own list.
  assert.deepEqual([...SERVER_DERIVED_SNAPSHOT_FIELDS], ["timestamp", "project", "session_id"]);
  assert.deepEqual(
    [...REQUIRED_SNAPSHOT_FIELDS].filter((field) => !SNAPSHOT_CALLER_FIELDS.includes(field)),
    [...SERVER_DERIVED_SNAPSHOT_FIELDS],
    "the derived-field list must follow REQUIRED_SNAPSHOT_FIELDS, not a hand-written copy",
  );

  const snapshot = tools.find((tool) => tool["name"] === "memory_snapshot")!;
  const snapshotSchema = snapshot["inputSchema"] as Record<string, unknown>;
  for (const derived of SERVER_DERIVED_SNAPSHOT_FIELDS) {
  assert.ok(
      !JSON.stringify(snapshotSchema).includes(derived),
      `memory_snapshot.inputSchema must not expose ${derived}`,
    );
    assert.ok(
      !Object.hasOwn((snapshotSchema["properties"] ?? {}) as Record<string, unknown>, derived),
      `memory_snapshot must not accept ${derived}`,
    );
  }

  // Positive twin: project IS an argument of search and save (it merely defaults
  // to the derived project), so banning it everywhere would be wrong.
  const search = tools.find((tool) => tool["name"] === "memory_search")!;
  const save = tools.find((tool) => tool["name"] === "memory_save")!;
  assert.ok(Object.hasOwn((search["inputSchema"] as Record<string, unknown>)["properties"] as object, "project"));
  assert.ok(Object.hasOwn((save["inputSchema"] as Record<string, unknown>)["properties"] as object, "project"));
});

test("memory_snapshot requires exactly the nine caller-supplied fields", (t) => {
  const h = harness(t, "snapshot-schema");
  const tools = (h.request("tools/list").result as { tools: Array<Record<string, unknown>> }).tools;
  const schema = tools.find((tool) => tool["name"] === "memory_snapshot")!["inputSchema"] as Record<string, unknown>;

  assert.deepEqual(
    [...((schema["required"] ?? []) as string[])].sort(),
    [...SNAPSHOT_CALLER_FIELDS].sort(),
  );
  assert.equal((schema["required"] as string[]).length, 9);
  assert.deepEqual(
    Object.keys(schema["properties"] as Record<string, unknown>).sort(),
    [...SNAPSHOT_CALLER_FIELDS].sort(),
  );
  // The evidence item shape mirrors what the core validates.
  const evidence = (schema["properties"] as Record<string, unknown>)["evidence"] as Record<string, unknown>;
  const item = evidence["items"] as Record<string, unknown>;
  assert.deepEqual([...(item["required"] as string[])].sort(), ["at", "claim", "evidence", "status"]);
});

/* -------------------------------------------------------------------------- */
/* JSON-RPC framing (requirement 1)                                           */
/* -------------------------------------------------------------------------- */

test("initialize echoes every protocol version this server implements", (t) => {
  const h = harness(t, "init-echo");
  assert.deepEqual([...SUPPORTED_PROTOCOL_VERSIONS], ["2024-11-05", "2025-03-26", "2025-06-18"]);

  for (const version of SUPPORTED_PROTOCOL_VERSIONS) {
    const response = h.request("initialize", { protocolVersion: version, capabilities: {} });
    assert.equal(response.error, undefined, `initialize ${version} failed`);
    const result = response.result as Record<string, unknown>;
    assert.equal(result["protocolVersion"], version);
    assert.deepEqual(result["capabilities"], { tools: { listChanged: false } });
    // R3c-I2. The literal moved 0.1.0 -> 0.2.0 -> 0.3.0 with src/mcp/server.ts.
    // The ANTI-DRIFT half of this is tests/integration-2.test.ts, which asserts
    // SERVER_VERSION === package.json's `version` read from disk, so the two
    // cannot silently disagree again. This assertion stays a literal on purpose:
    // it is the v1 wire contract, and a test that reads its expectation from the
    // code under test proves nothing.
    assert.deepEqual(result["serverInfo"], { name: "blackbirddb", version: "0.3.0" });
  }
  assert.equal(negotiateProtocolVersion("2025-03-26").exact, true);
  assert.equal(negotiateProtocolVersion("2025-03-26").version, "2025-03-26");
});

test("initialize answers an unsupported or newer protocol version with the default instead of failing", (t) => {
  const h = harness(t, "init-fallback");

  for (const requested of ["2099-01-01", "not-a-version", 20250101, null, undefined]) {
    const response = h.request("initialize", { protocolVersion: requested, capabilities: {} });
    assert.equal(response.error, undefined, `initialize with ${JSON.stringify(requested)} must not fail`);
    const result = response.result as Record<string, unknown>;
    assert.equal(result["protocolVersion"], DEFAULT_PROTOCOL_VERSION);
    assert.ok((result["capabilities"] as Record<string, unknown>)["tools"] !== undefined);
  }

  // A missing params object entirely is the same case.
  const bare = h.request("initialize");
  assert.equal((bare.result as Record<string, unknown>)["protocolVersion"], DEFAULT_PROTOCOL_VERSION);

  assert.equal(negotiateProtocolVersion("2099-01-01").exact, false);
  assert.equal(negotiateProtocolVersion("2099-01-01").requested, "2099-01-01");
  assert.equal(negotiateProtocolVersion(undefined).requested, null);
  // The fallback is observable in the log rather than silent.
  assert.ok(h.logs.some((entry) => entry.includes("is not implemented")));
});

test("ping answers with an empty result", (t) => {
  const h = harness(t, "ping");
  const response = h.request("ping");
  assert.deepEqual(response, { jsonrpc: "2.0", id: 1, result: {} });
});

test("notifications/initialized is recorded and is never answered", (t) => {
  const h = harness(t, "notify");
  assert.equal(h.server.isInitialized(), false);
  h.notify("notifications/initialized");
  assert.equal(h.server.isInitialized(), true);

  // An unknown notification is silently ignored rather than answered or fatal.
  h.notify("notifications/cancelled", { requestId: 99 });
  h.notify("notifications/progress", { progress: 1 });

  const response = h.request("ping");
  assert.deepEqual(response.result, {});
});

test("request ids are echoed verbatim for string, numeric and null ids", (t) => {
  const h = harness(t, "ids");
  const send = (raw: string): string => h.server.handleLine(raw) ?? "";

  const stringId = JSON.parse(send(JSON.stringify({ jsonrpc: "2.0", id: "req-abc", method: "ping" }))) as JsonRpcResponse;
  assert.equal(stringId.id, "req-abc");

  const numericId = JSON.parse(send(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" }))) as JsonRpcResponse;
  assert.equal(numericId.id, 7);

  const nullId = JSON.parse(send(JSON.stringify({ jsonrpc: "2.0", id: null, method: "ping" }))) as JsonRpcResponse;
  assert.equal(nullId.id, null);
  assert.deepEqual(nullId.result, {});

  // No id at all is a notification and gets silence.
  assert.equal(h.server.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "ping" })), null);
});

test("a malformed line and an unknown method are protocol errors with the right codes", (t) => {
  const h = harness(t, "errors");

  const parseError = JSON.parse(h.server.handleLine("{not json") ?? "null") as JsonRpcResponse;
  assert.equal(parseError.id, null);
  assert.equal(parseError.error?.code, RPC_PARSE_ERROR);

  const unknown = h.request("resources/list");
  assert.equal(unknown.error?.code, RPC_METHOD_NOT_FOUND);
  assert.match(String(unknown.error?.message), /tools\/call/);

  const badVersion = JSON.parse(
    h.server.handleLine(JSON.stringify({ jsonrpc: "1.0", id: 3, method: "ping" })) ?? "null",
  ) as JsonRpcResponse;
  assert.equal(badVersion.error?.code, -32600);

  const badMethod = JSON.parse(
    h.server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 4, method: 42 })) ?? "null",
  ) as JsonRpcResponse;
  assert.equal(badMethod.error?.code, -32600);

  const badParams = JSON.parse(
    h.server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 5, method: "ping", params: [1, 2] })) ?? "null",
  ) as JsonRpcResponse;
  assert.equal(badParams.error?.code, -32602);

  // An empty line is silence, not an error: a trailing newline must not crash it.
  assert.equal(h.server.handleLine(""), null);
  assert.equal(h.server.handleLine("   "), null);

  // A JSON-RPC batch is answered as one array; MCP forbids clients from sending
  // them, so the server tolerates rather than dies.
  const batch = JSON.parse(h.server.handleLine(JSON.stringify([{ jsonrpc: "2.0", id: 8, method: "ping" }])) ?? "null");
  assert.ok(Array.isArray(batch));
  assert.equal((batch as JsonRpcResponse[])[0]?.id, 8);

  // The server is still healthy after all of that.
  assert.deepEqual(h.request("ping").result, {});
});

test("an unknown tool name is a tool error while a missing params.name is an invalid-params error", (t) => {
  const h = harness(t, "tool-errors");

  const unknownTool = h.callRaw("memory_does_not_exist", {});
  assert.equal(unknownTool.error, undefined, "an unknown tool must not be a JSON-RPC error");
  const result = unknownTool.result as unknown as ToolResult;
  assert.equal(result.isError, true);
  assert.equal(errorCode(result), "TOOL_UNKNOWN");
  assert.match(errorText(result), /memory_search, memory_get, memory_save, memory_snapshot, memory_lifecycle, codebase_map, error_memory, engineering_invariants, codebase_experience, ai_panic, coordination/);

  // Positive twin: all public tool names are accepted at this level, and a call
  // with no arguments is refused as a tool error rather than a protocol error.
  for (const name of PUBLIC_TOOLS) {
    const response = h.callRaw(name, {});
    assert.equal(response.error, undefined, `${name} must not produce a JSON-RPC error`);
    assert.equal((response.result as unknown as ToolResult).isError, true, `${name} with no arguments must be refused`);
  }

  const missingName = h.request("tools/call", { arguments: {} });
  assert.equal(missingName.error?.code, RPC_INVALID_PARAMS);

  const missingNameNotification = h.server.handleLine(
    JSON.stringify({ jsonrpc: "2.0", method: "tools/call", params: { arguments: {} } }),
  );
  assert.equal(missingNameNotification, null);
});

test("initialize succeeds and does not touch storage when the store cannot be opened", (t) => {
  const dir = tempDir("store-down");
  let attempts = 0;

  // A store that cannot be opened must not take the MCP connection down with it
  // (SPEC 9 item 15: OpenCode keeps working when memory is unavailable).
  const broken = createServer({
    openStore: () => {
      attempts++;
      throw new Error("simulated: the database file is not writable");
    },
    defaultProject: PROJECT,
    log: () => undefined,
  });
  t.after(() => broken.close());

  const initialized = JSON.parse(broken.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })) ?? "");
  assert.equal((initialized.result as Record<string, unknown>)["protocolVersion"], DEFAULT_PROTOCOL_VERSION);
  assert.equal(attempts, 0, "initialize must not open the store");

  const listed = JSON.parse(broken.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })) ?? "");
  assert.equal(((listed.result as { tools: unknown[] }).tools).length, 11);
  assert.equal(attempts, 0, "tools/list must not open the store either");

  const refused = JSON.parse(
    broken.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "memory_save", arguments: { title: "t", body: "b", kind: "fact" } } })) ?? "",
  ) as JsonRpcResponse;
  assert.equal(refused.error, undefined, "a broken store must not become a JSON-RPC error");
  const refusal = refused.result as unknown as ToolResult;
  assert.equal(refusal.isError, true);
  assert.equal(errorCode(refusal), "STORE_UNAVAILABLE");
  assert.match(errorText(refusal), /nothing was written or read/);
  assert.equal(existsSync(join(dir, "ok.db")), false, "the failing store must not have created anything");

  // Positive twin of the same call against a working store.
  const working = createServer({
    openStore: () => openMigratedStore({ path: join(dir, "ok.db") }),
    defaultProject: PROJECT,
    log: () => undefined,
  });
  t.after(() => working.close());
  const saved = JSON.parse(
    working.handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "memory_save", arguments: { title: "t", body: "b", kind: "fact" } },
      }),
    ) ?? "",
  ) as JsonRpcResponse;
  assert.equal((saved.result as unknown as ToolResult).isError, undefined);
  assert.equal(existsSync(join(dir, "ok.db")), true, "the working store must have created its file");

  // Registered last: node:test runs `after` hooks in registration order, so the
  // directory may only be removed once both handles are closed.
  t.after(() => rmSync(dir, { recursive: true, force: true }));
});

test("coordination without a trusted session identity is unattributed and leaves primary storage unchanged", (t) => {
  const h = harness(t, "coordination-separate");
  payloadOf(h.call("memory_save", { title: "primary baseline", body: "primary remains unchanged", kind: "fact" }));
  const beforeRecords = h.countRows();
  const beforeSchemaVersion = h.readRows("PRAGMA user_version")[0]?.["user_version"];
  const beforeCoordinationTables = h.readRows("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='coordination_sessions'")[0]?.["n"];

  const registration = payloadOf(h.call(
    "coordination",
    { operation: "register_session", declared_task: "shared project task" },
  ));
  assert.equal(registration.status, "UNATTRIBUTED");
  assert.equal(registration.registered, false);
  assert.equal(h.countRows(), beforeRecords);
  assert.equal(h.readRows("PRAGMA user_version")[0]?.["user_version"], beforeSchemaVersion);
  assert.equal(h.readRows("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='coordination_sessions'")[0]?.["n"], beforeCoordinationTables);
  assert.equal(existsSync(h.dbPath), true);
});

test("missing trusted identity returns UNATTRIBUTED and metadata cannot control another private session", (t) => {
  const h = harness(t, "coordination-session-boundary");
  // Coordination is intentionally read-only with respect to schema setup: the
  // current primary database must already exist before a second coordination
  // handle can be opened.
  openMigratedStore({ path: h.dbPath }).close();
  const store = openCoordinationStore({ env: { BLACKBIRD_DB: h.dbPath } });
  const victim: ToolContext = {
    coordinationStore: store,
    sessionId: "victim-session",
    coordinationSessionId: "victim-session",
    root: process.cwd(),
    defaultProject: PROJECT,
  };
  try {
    payloadOf(callTool("ai_panic", { operation: "presence_register", private_mode: true }, victim));
    payloadOf(callTool("ai_panic", {
      operation: "event_publish",
      event_type: "DISCOVERY",
      payload: { result: "victim-private-finding" },
    }, victim));

    for (const operation of ["presence_register", "presence_list", "event_feed", "presence_end"]) {
      const result = payloadOf(h.call("ai_panic", { operation }, { [SESSION_ID_META_KEY]: "victim-session" }));
      assert.equal(result.status, "UNATTRIBUTED", `${operation} must not accept caller metadata as session ownership`);
    }
    const victimRow = store.db.prepare("SELECT presence_status FROM coordination_sessions WHERE session_id=?").get("victim-session") as { presence_status?: string } | undefined;
    assert.equal(victimRow?.presence_status, "ACTIVE");
  } finally {
    store.close();
  }
});

/* -------------------------------------------------------------------------- */
/* Derived context: session_id and project (requirement 3)                    */
/* -------------------------------------------------------------------------- */

test("session_id is derived from request metadata, not from the arguments", (t) => {
  const h = harness(t, "session");

  const saved = payloadOf(
    h.call("memory_save", { title: "derived session", body: "body of the derived session record", kind: "fact" }, {
      [SESSION_ID_META_KEY]: SESSION_ID,
    }),
  );
  const id = String(saved["id"]);
  const record = payloadOf(h.call("memory_get", { id }));
  assert.equal(record["session_id"], SESSION_ID, "session_id must come from _meta");

  // The metadata is not merely a fallback: it is not an argument either.
  assert.ok(!JSON.stringify(listTools().find((tool) => tool.name === "memory_save")?.inputSchema).includes(SESSION_ID_META_KEY));

  // A call without session-bound metadata stores null, not a guess.
  const unbound = payloadOf(h.call("memory_save", { title: "unbound", body: "no session metadata here", kind: "fact" }));
  assert.equal(payloadOf(h.call("memory_get", { id: String(unbound["id"]) }))["session_id"], null);

  // CHANGED BEHAVIOUR. This assertion used to require the opposite: an explicit
  // session_id argument overrode the metadata and was stored verbatim, so a
  // caller could fabricate an attribution. SPEC.md §6's "taken from _meta when
  // the caller omits it" reads as a fallback, but the column records who
  // observed a fact, so a caller-chosen value is a permanent false account.
  const spoofed = h.call(
    "memory_save",
    { title: "spoofed", body: "invented session id", kind: "fact", session_id: "I_INVENTED_THIS" },
    { [SESSION_ID_META_KEY]: SESSION_ID },
  );
  assert.equal(spoofed.isError, true, "a caller-supplied session_id must be refused");
  assert.equal(errorCode(spoofed), "ARG_UNKNOWN");
  const spoofText = errorText(spoofed);
  assert.match(spoofText, /session_id/, "the refusal must name the offending key");
  assert.match(spoofText, /ai\.opencode\/sessionID/, "the refusal must say where the real value comes from");
  assert.equal(h.countRows("title = 'spoofed'"), 0, "the refused spoof must not write a row");
  assert.equal(
    h.countRows("session_id = 'I_INVENTED_THIS'"),
    0,
    "no row may ever carry a session_id the caller invented",
  );

  // Positive twin of that refusal: the same call without the argument stores the
  // real session taken from _meta.
  const honest = payloadOf(
    h.call("memory_save", { title: "honest", body: "no invented session id", kind: "fact" }, { [SESSION_ID_META_KEY]: SESSION_ID }),
  );
  assert.equal(payloadOf(h.call("memory_get", { id: String(honest["id"]) }))["session_id"], SESSION_ID);

  // The snapshot path derives it the same way, from the same metadata.
  const snapshot = payloadOf(h.call("memory_snapshot", snapshotArgs(), { [SESSION_ID_META_KEY]: SESSION_ID }));
  const snapshotRecord = payloadOf(h.call("memory_get", { id: String(snapshot["id"]) }));
  assert.equal((snapshotRecord["snapshot"] as Record<string, unknown>)["session_id"], SESSION_ID);
});

test("project defaults to the project of the calling session and an explicit argument wins", (t) => {
  const h = harness(t, "project");

  const defaulted = payloadOf(h.call("memory_save", { title: "default project", body: "no project argument", kind: "fact" }));
  assert.equal(payloadOf(h.call("memory_get", { id: String(defaulted["id"]) }))["project"], PROJECT);

  const explicit = payloadOf(
    h.call("memory_save", { title: "explicit project", body: "project argument given", kind: "fact", project: "other-project" }),
  );
  assert.equal(payloadOf(h.call("memory_get", { id: String(explicit["id"]) }))["project"], "other-project");

  // Search is scoped the same way.
  const scoped = payloadOf(h.call("memory_search", { query: "project" }));
  const projects = (scoped["hits"] as Array<Record<string, unknown>>).map((hit) => hit["project"]);
  assert.ok(projects.length > 0);
  assert.deepEqual(projects, [...new Set(projects)], "search must not mix projects");
  assert.ok(projects.every((project) => project === PROJECT));

  const otherProject = payloadOf(h.call("memory_search", { query: "project", project: "other-project" }));
  assert.ok(
    (otherProject["hits"] as Array<Record<string, unknown>>).every((hit) => hit["project"] === "other-project"),
    "an explicit project must scope the search",
  );

  // The snapshot document takes the derived project too.
  const snapshot = payloadOf(h.call("memory_snapshot", snapshotArgs()));
  const document = payloadOf(h.call("memory_get", { id: String(snapshot["id"]) }))["snapshot"] as Record<string, unknown>;
  assert.equal(document["project"], PROJECT);
});

test("deriveProject prefers the environment variable and falls back to the cwd basename", () => {
  assert.equal(deriveProject({ BLACKBIRD_PROJECT: "from-env" }, "C:\\any\\where"), "from-env");
  assert.equal(deriveProject({ BLACKBIRD_PROJECT: "  spaced  " }, "C:\\any\\where"), "spaced");
  // Empty or whitespace-only must fall through rather than produce an empty project.
  assert.equal(deriveProject({ BLACKBIRD_PROJECT: "" }, "C:\\work\\BlackBirdDB"), "BlackBirdDB");
  assert.equal(deriveProject({ BLACKBIRD_PROJECT: "   " }, "C:\\work\\BlackBirdDB"), "BlackBirdDB");
  assert.equal(deriveProject({}, "C:\\work\\BlackBirdDB"), "BlackBirdDB");
  assert.equal(deriveProject({}, "C:\\"), "C:\\");
  // An env bag with the variable absent entirely.
  assert.equal(deriveProject({ OTHER: "x" }, join("C:", "work", "proj")), "proj");
});

test("all public tools refuse an argument they do not declare", (t) => {
  const h = harness(t, "unknown-args");

  // Every schema says additionalProperties:false, so every tool must enforce it.
  for (const tool of listTools()) {
    assert.equal(tool.inputSchema["additionalProperties"], false, `${tool.name} does not declare a closed argument set`);
  }

  const probe: Record<string, Record<string, unknown>> = {
    memory_search: { query: "unknownargprobe" },
    memory_get: { id: "rec_0000000000000000" },
    memory_save: { title: "t", body: "b", kind: "fact" },
    memory_snapshot: snapshotArgs(),
    memory_lifecycle: { operation: "archive", record_id: "rec_0000000000000000", reason: "unknown-args probe" },
    codebase_map: { operation: "stats" },
    error_memory: { operation: "get", record_id: "rec_0000000000000000" },
    engineering_invariants: { operation: "get", id: "BBDB-UNKNOWN-001" },
    codebase_experience: { operation: "stats" },
  };

  for (const [name, base] of Object.entries(probe)) {
    const before = h.countRows();

    const bogus = h.call(name, { ...base, definitely_not_a_field: "surprise" });
    assert.equal(bogus.isError, true, `${name} accepted an undeclared argument`);
    const text = errorText(bogus);
    assert.equal(errorCode(bogus), "ARG_UNKNOWN");
    assert.match(text, /definitely_not_a_field/, `${name} must name the offending key`);
    assert.match(text, new RegExp(name), `${name} must name the tool that refused`);
    // The message lists what IS accepted, so the caller can fix the call.
    for (const accepted of acceptedProperties(name as never)) {
      assert.match(text, new RegExp(`\\b${accepted}\\b`), `${name} must list the accepted argument ${accepted}`);
    }

    // Case matters: a near-miss key is still unknown, not silently corrected.
    const wrongCase = h.call(name, { ...base, DefinItely_Not_A_Field: 1 });
    assert.equal(wrongCase.isError, true, `${name} accepted a case-variant of an unknown key`);
    assert.match(errorText(wrongCase), /DefinItely_Not_A_Field/);

    // An empty-string key is refused too.
    assert.equal(h.call(name, { ...base, "": "x" }).isError, true, `${name} accepted an empty key`);

    assert.equal(h.countRows(), before, `${name} wrote a row while refusing unknown arguments`);
  }

  // Positive twin for every tool: the declared arguments alone still work.
  assert.equal(h.call("memory_search", probe["memory_search"]!).isError, undefined);
  assert.equal(h.call("memory_get", probe["memory_get"]!).isError, true, "no such record, but not for an argument reason");
  assert.equal(errorCode(h.call("memory_get", probe["memory_get"]!)), "RECORD_NOT_FOUND");
  assert.equal(h.call("memory_save", probe["memory_save"]!).isError, undefined);
  assert.equal(h.call("memory_snapshot", probe["memory_snapshot"]!).isError, undefined);
  assert.equal(errorCode(h.call("memory_lifecycle", probe["memory_lifecycle"]!)), "RECORD_NOT_FOUND");
  assert.equal(errorCode(h.call("codebase_map", probe["codebase_map"]!)), "CODEBASE_ROOT_REQUIRED");
  assert.equal(errorCode(h.call("error_memory", probe["error_memory"]!)), "ERROR_MEMORY_RECORD_NOT_FOUND");
  const invariants = h.call("engineering_invariants", { operation: "list" });
  assert.equal(invariants.isError, undefined);
  assert.equal((invariants.structuredContent as { total: number }).total, 8);
  const experience = h.call("codebase_experience", probe["codebase_experience"]!);
  assert.equal(experience.isError, undefined);
  assert.equal((experience.structuredContent as { storage: string }).storage, "separate_sqlite");
});

test("memory_snapshot refuses a caller-supplied project instead of silently overriding it", (t) => {
  const h = harness(t, "snapshot-project");

  const withProject = h.call("memory_snapshot", { ...snapshotArgs(), project: "invented-project" });
  assert.equal(withProject.isError, true, "a caller-supplied project must be refused, not overridden");
  assert.equal(errorCode(withProject), "ARG_UNKNOWN");
  const text = errorText(withProject);
  assert.match(text, /project/, "the refusal must name the offending key");
  assert.match(text, /server-derived for memory_snapshot/, "the refusal must say the project is derived");
  assert.equal(h.countRows(), 0, "the refused snapshot must not write a row");

  // Same for the other derived fields of the snapshot document.
  for (const field of ["session_id", "timestamp"]) {
    const spoof = h.call("memory_snapshot", { ...snapshotArgs(), [field]: "anything" });
    assert.equal(spoof.isError, true, `memory_snapshot must refuse ${field}`);
    assert.match(errorText(spoof), new RegExp(field));
  }
  assert.equal(h.countRows(), 0);

  // Positive twin: the derived values are used, and the record lands in the
  // project of the calling session.
  const accepted = payloadOf(h.call("memory_snapshot", snapshotArgs(), { [SESSION_ID_META_KEY]: SESSION_ID }));
  assert.equal(accepted["created"], true);
  const document = payloadOf(h.call("memory_get", { id: String(accepted["id"]) }))["snapshot"] as Record<string, unknown>;
  assert.equal(document["project"], PROJECT);
  assert.equal(document["session_id"], SESSION_ID);
  assert.equal(h.countRows(), 1);
});

test("meta stays open, because its schema declares additionalProperties true", (t) => {
  const h = harness(t, "meta-open");

  // A declared nested key.
  const proven = payloadOf(
    h.call("memory_save", {
      title: "with meta",
      body: "annotated record",
      kind: "fact",
      status: "PROVEN",
      evidence: "node --test: pass 0 fail 0",
      meta: { evidence_kind: "test_run", arbitrary_annotation: { nested: [1, 2] }, another: "value" },
    }),
  );
  assert.equal(proven["status"], "PROVEN");
  const stored = payloadOf(h.call("memory_get", { id: String(proven["id"]) }))["meta"] as Record<string, unknown>;
  assert.deepEqual(stored["arbitrary_annotation"], { nested: [1, 2] });
  assert.equal(stored["another"], "value");

  // A snapshot evidence entry is closed, so an extra key there IS refused.
  const loose = h.call("memory_snapshot", {
    ...snapshotArgs(),
    evidence: [{ claim: "c", status: "UNPROVEN", evidence: "e", at: "2026-10-02T12:00:00.000Z", extra_note: "nope" }],
  });
  assert.equal(loose.isError, true, "the evidence item schema is closed, so it must be enforced");
  assert.equal(errorCode(loose), "ARG_UNKNOWN");
  assert.match(errorText(loose), /extra_note/);
  assert.match(errorText(loose), /\$\.evidence\[0\]/, "the refusal must point at the offending item");
  assert.equal(h.countRows("kind = 'snapshot'"), 0);
});

test("no stored record ever carries a session id other than the caller's own", (t) => {
  const h = harness(t, "attribution");

  const real = "ses_real_attribution_0001";
  const other = "ses_other_attribution_0002";

  // Three legitimate calls, each with its own _meta session.
  payloadOf(h.call("memory_save", { title: "first", body: "from the real session", kind: "fact" }, { [SESSION_ID_META_KEY]: real }));
  payloadOf(h.call("memory_save", { title: "second", body: "from the other session", kind: "fact" }, { [SESSION_ID_META_KEY]: other }));
  const snapshot = payloadOf(h.call("memory_snapshot", snapshotArgs(), { [SESSION_ID_META_KEY]: real }));

  // Every attempt to forge an attribution, in every accepted spelling.
  const forgeries: Array<Record<string, unknown>> = [
    { session_id: "I_INVENTED_THIS" },
    { session_id: real },
    { sessionId: "I_INVENTED_THIS" },
    { "ai.opencode/sessionID": "I_INVENTED_THIS" },
    { _meta: "I_INVENTED_THIS" },
    { timestamp: "2020-01-01T00:00:00.000Z" },
  ];
  for (const forgery of forgeries) {
    const key = Object.keys(forgery)[0] as string;
    const refused = h.call("memory_save", { title: "forged", body: "forged attribution", kind: "fact", ...forgery }, { [SESSION_ID_META_KEY]: real });
    assert.equal(refused.isError, true, `memory_save accepted a forged ${key}`);
    assert.match(errorText(refused), new RegExp(key.replace(/[.[\]*]/g, "\\$&")), `the refusal must name ${key}`);
  }
  // And the same for the snapshot document.
  assert.equal(h.call("memory_snapshot", { ...snapshotArgs(), session_id: "I_INVENTED_THIS" }, { [SESSION_ID_META_KEY]: real }).isError, true);

  // The invariant, checked against the file rather than against return values:
  // every row's session_id is one this test actually sent in _meta.
  const allowed = new Set([real, other]);
  const rows = h.readRows("SELECT kind, session_id FROM records");
  assert.ok(rows.length >= 3);
  for (const row of rows) {
    const value = row["session_id"];
    if (value === null) continue;
    assert.ok(allowed.has(String(value)), `row ${String(row["kind"])} carries an unattributable session_id ${String(value)}`);
  }
  assert.equal(
    h.countRows("session_id = 'I_INVENTED_THIS'"),
    0,
    "no row may carry a fabricated attribution",
  );

  // And the document body of the snapshot agrees with its column.
  const document = payloadOf(h.call("memory_get", { id: String(snapshot["id"]) }))["snapshot"] as Record<string, unknown>;
  assert.equal(document["session_id"], real);
});

test("sessionIdFromMeta accepts only a usable session id", () => {
  assert.equal(sessionIdFromMeta({ [SESSION_ID_META_KEY]: "ses_abc" }), "ses_abc");
  assert.equal(sessionIdFromMeta({ [SESSION_ID_META_KEY]: " ses_abc " }), "ses_abc");
  assert.equal(sessionIdFromMeta({}), null);
  assert.equal(sessionIdFromMeta({ [SESSION_ID_META_KEY]: "" }), null);
  assert.equal(sessionIdFromMeta({ [SESSION_ID_META_KEY]: 42 }), null);
  assert.equal(sessionIdFromMeta(null), null);
  assert.equal(sessionIdFromMeta(undefined), null);
  assert.equal(sessionIdFromMeta("nope"), null);
  assert.equal(sessionIdFromMeta([{ [SESSION_ID_META_KEY]: "ses_abc" }]), null);
});

/* -------------------------------------------------------------------------- */
/* memory_search / memory_get: the body must stay out of search results        */
/* -------------------------------------------------------------------------- */

const LONG_BODY =
  "memorysearchprobe " +
  "The MCP protocol layer is implemented in TypeScript and executed by node using native type stripping. " +
  "The storage core lives in src/core and is never reimplemented by the MCP layer. ".repeat(20);

test("memory_search results carry no body and no excerpt over 200 chars", (t) => {
  const h = harness(t, "search-shape");
  const saved = payloadOf(
    h.call("memory_save", { title: "long record", body: LONG_BODY, kind: "fact" }),
  );

  const found = payloadOf(h.call("memory_search", { query: "memorysearchprobe" }));
  const hits = found["hits"] as Array<Record<string, unknown>>;
  assert.equal(hits.length, 1);

  const serialized = JSON.stringify(found);
  // `serialized.includes("body")` stopped being a valid instrument here, and this
  // is the measurement rather than the assumption: a body-only match makes the 2.0
  // `explain` marker the literal string "MATCH:body", so a legitimate, required
  // marker trips a substring search over the payload. On this exact fixture
  // JSON.stringify(structuredContent) contains exactly one "body" - inside that
  // marker - and NO property named `body` anywhere.
  //
  // So the check the assertion was standing in for is now made directly and MORE
  // strictly: every OWN PROPERTY NAME in the payload, recursively. A substring
  // search can never tell a key from a value that happens to contain it; this can.
  const keyNames = (value: unknown, into: Set<string> = new Set()): Set<string> => {
    if (Array.isArray(value)) {
      for (const item of value) keyNames(item, into);
      return into;
    }
    if (typeof value === "object" && value !== null) {
      for (const [name, item] of Object.entries(value)) {
        into.add(name);
        keyNames(item, into);
      }
    }
    return into;
  };
  const everyKey = keyNames(found);
  assert.ok(
    !everyKey.has("body"),
    `the search result must not contain a body key; every key in it is: ${[...everyKey].sort().join(", ")}`,
  );
  assert.ok(!serialized.includes(LONG_BODY), "the search result must not contain the full body text");

  for (const hit of hits) {
    // ORDER-PINNED SUPERSET, and not weakened (build contract 26.7).
    //
    // R6 added the four 2.0 per-hit fields - source_scope, relevance,
    // stability, explain - to `structuredContent` as well as to the rendered
    // text, because a client that reads only `structuredContent` could not
    // otherwise see TASK.md 9 or TASK.md 21. Exact equality against the seven v1
    // keys could therefore not survive, so the assertion keeps BOTH of its
    // halves: the seven v1 keys are still required and still come first in v1
    // order, and the complete eleven-key list is pinned exactly so that nothing
    // can leak in unchecked. The new contract is pinned with its order, on both
    // channels, by "R6.4" in tests/integration-2.test.ts.
    assert.deepEqual(
      Object.keys(hit).slice(0, 7),
      ["id", "kind", "title", "status", "project", "updated_at", "excerpt"],
      "a search hit no longer carries the seven SPEC.md §6 v1 keys, in v1 order, first",
    );
    assert.deepEqual(
      Object.keys(hit).sort(),
      [
        "excerpt",
        "explain",
        "id",
        "kind",
        "project",
        "relevance",
        "source_scope",
        "stability",
        "status",
        "title",
        "updated_at",
      ],
      "a search hit carries fields outside the v1 SPEC.md §6 shape plus the 2.0 additions",
    );
    assert.ok(!Object.hasOwn(hit, "body"));
    const excerptChars = [...String(hit["excerpt"])].length;
    assert.ok(
      excerptChars <= EXCERPT_MAX_CHARS,
      `excerpt is ${excerptChars} chars, over the ${EXCERPT_MAX_CHARS}-char cap`,
    );
    // The cap is 200; the core reserves room for its ellipses, so the reachable
    // maximum is 197. This body must land at the cap, not somewhere below it.
    assert.ok(
      excerptChars > 150,
      `excerpt is only ${excerptChars} chars, so this assertion is not exercising the cap`,
    );
    assert.ok(
      excerptChars < [...LONG_BODY].length,
      "the excerpt must be shorter than the body it came from",
    );
  }

  // Positive twin: memory_get is the one place a whole body is returned.
  const full = payloadOf(h.call("memory_get", { id: String(saved["id"]) }));
  assert.equal(full["body"], LONG_BODY);
  assert.equal([...String(full["body"])].length, [...LONG_BODY].length);
});

test("memory_search view=compact omits only the repeated timestamp and keeps selection safety fields", (t) => {
  const h = harness(t, "search-compact-view");
  const saved = payloadOf(
    h.call("memory_save", {
      title: "compact view probe",
      body: "compact-view-probe body with a durable constraint",
      kind: "constraint",
    }),
  );
  const id = String(saved["id"]);
  const full = payloadOf(h.call("memory_search", { query: "compact-view-probe" }));
  const compact = payloadOf(h.call("memory_search", { query: "compact-view-probe", view: "compact" }));
  const fullHit = (full["hits"] as Array<Record<string, unknown>>)[0]!;
  const compactHit = (compact["hits"] as Array<Record<string, unknown>>)[0]!;

  assert.equal(fullHit["id"], id);
  assert.equal(compactHit["id"], id);
  assert.equal(Object.hasOwn(fullHit, "updated_at"), true);
  assert.equal(Object.hasOwn(compactHit, "updated_at"), false);
  for (const field of ["kind", "title", "status", "project", "excerpt", "source_scope", "relevance", "stability", "explain"]) {
    assert.deepEqual(compactHit[field], fullHit[field], `${field} changed in compact search view`);
  }
  assert.equal(Object.hasOwn(compactHit, "body"), false);

  // The opt-in projection must not make the full read unavailable.
  const fetched = payloadOf(h.call("memory_get", { id }));
  assert.equal(fetched["body"], "compact-view-probe body with a durable constraint");
});

test("memory_search refuses non-boolean history flags instead of silently treating them as false", (t) => {
  const h = harness(t, "search-boolean-types");
  payloadOf(h.call("memory_save", { title: "boolean probe", body: "history boolean probe", kind: "fact" }));
  const before = h.countRows();

  for (const field of ["include_superseded", "include_history"]) {
    const result = h.call("memory_search", { query: "boolean probe", [field]: "true" });
    assert.equal(result.isError, true, `${field} string must be refused`);
    assert.equal(errorCode(result), "ARG_INVALID");
    assert.match(errorText(result), new RegExp(`${field}.*boolean`));
    assert.equal(h.countRows(), before, `${field} refusal must not write a record`);
  }

  const numeric = h.call("memory_search", { query: "boolean probe", include_history: 1 });
  assert.equal(numeric.isError, true);
  assert.equal(errorCode(numeric), "ARG_INVALID");

  assert.equal(h.call("memory_search", { query: "boolean probe", include_history: true }).isError, undefined);
  assert.equal(h.call("memory_search", { query: "boolean probe", include_superseded: false }).isError, undefined);
});

test("memory_search defaults to 5 hits, is capped at 20, and reports truncation", (t) => {
  const h = harness(t, "search-limit");
  assert.equal(SEARCH_LIMIT_DEFAULT, 5);
  assert.equal(SEARCH_LIMIT_MAX, 20);

  for (let index = 0; index < 22; index++) {
    payloadOf(
      h.call("memory_save", {
        title: `limitprobe record ${index}`,
        body: `limitprobe body number ${index} ${"filler ".repeat(30)}`,
        kind: "fact",
      }),
    );
  }

  const byDefault = payloadOf(h.call("memory_search", { query: "limitprobe" }));
  assert.equal((byDefault["hits"] as unknown[]).length, 5);
  assert.equal(byDefault["truncated"], true);

  // R3c-I2. The count moved 18 -> 20 and the assertion's MEANING moved with it.
  //
  // v1 had NO character budget: 20 records were 20 records. 2.0 has one
  // (SCORING_POLICY.budget.maxChars = 4000, applied inside `retrieve` whatever the
  // MCP layer passes), and each of these 22 fixture records costs 216-217
  // characters - a 23-character title plus a 194-character excerpt. 4000 holds 18
  // of them and the budget drops records WHOLE, which is why the number is 18 and
  // not 19. That is TASK 8 working as specified, not a cap regression.
  //
  // So the exact count is no longer what this line is FOR. What it is for is the
  // CAP, and the cap is now asserted two ways: the request above the cap is
  // clamped, and - the case that makes the original assertion meaningful again -
  // the SAME request with a budget that fits returns the whole capped set of 20.
  // Without that second half, "fewer than 20" would pass for any reason that
  // happened to lose two records, including a real cap regression.
  const capped = payloadOf(h.call("memory_search", { query: "limitprobe", limit: 100 }));
  const cappedHits = capped["hits"] as unknown[];
  assert.ok(cappedHits.length <= SEARCH_LIMIT_MAX, `limit must cap the count at ${SEARCH_LIMIT_MAX}, got ${cappedHits.length}`);
  assert.ok(cappedHits.length < 100, `a limit of 100 must be clamped, not honoured (got ${cappedHits.length})`);
  assert.equal(capped["truncated"], true);

  // THE DISCRIMINATING CASE. One variable changed from the call above: the
  // character budget. 20 records come back, so the cap is intact at exactly 20 and
  // the budget - not the cap - is what shortened the default-budget result.
  const cappedWithRoom = payloadOf(
    h.call("memory_search", { query: "limitprobe", limit: 100, max_chars: 100000 }),
  );
  assert.equal(
    (cappedWithRoom["hits"] as unknown[]).length,
    SEARCH_LIMIT_MAX,
    "with a budget that fits, the cap itself must still deliver exactly 20",
  );
  assert.equal(cappedWithRoom["truncated"], true);

  const narrow = payloadOf(h.call("memory_search", { query: "limitprobe", limit: 3 }));
  assert.equal((narrow["hits"] as unknown[]).length, 3);
  assert.equal(narrow["truncated"], true);

  const nonFinite = h.call("memory_search", { query: "limitprobe", limit: "many" });
  assert.equal(nonFinite.isError, true);
  assert.equal(errorCode(nonFinite), "LIMIT_INVALID");

  // Positive twin of the non-finite refusal: a usable limit works.
  //
  // R3c-I2, and this is the THIRD line in this test carrying the same defect, not
  // a new one: it was simply unreachable before, because the assertion above threw
  // and ended the test before control ever got here. `limit: 22` clamps to the same
  // cap as `limit: 100` and is shortened by the same character budget, so the exact
  // `20` moved to 18 here too.
  //
  // What is left for this twin to prove is now the part that is actually its own:
  // a limit JUST above the cap and a limit FAR above the cap must agree. Before,
  // both happened to assert the same literal, so this asserted nothing beyond a
  // restatement; now it compares the two results against each other, which is a
  // statement about clamping that a literal could never be.
  const exact = payloadOf(h.call("memory_search", { query: "limitprobe", limit: 22 }));
  const exactHits = exact["hits"] as unknown[];
  assert.ok(exactHits.length > 0, "a usable limit must return hits; the refusal twin proves nothing if this is empty");
  assert.ok(exactHits.length <= SEARCH_LIMIT_MAX, `the cap must hold, got ${exactHits.length}`);
  assert.ok(exactHits.length < 22, `a limit of 22 must be clamped to the cap, got ${exactHits.length}`);
  assert.equal(exact["truncated"], true);
  assert.equal(
    exactHits.length,
    cappedHits.length,
    "a limit just above the cap and a limit far above it must return the same set",
  );

  const exactWithRoom = payloadOf(
    h.call("memory_search", { query: "limitprobe", limit: 22, max_chars: 100000 }),
  );
  assert.equal(
    (exactWithRoom["hits"] as unknown[]).length,
    SEARCH_LIMIT_MAX,
    "with a budget that fits, limit 22 must deliver the whole capped set",
  );
});

test("memory_get refuses an unknown id and returns the exact record for a known one", (t) => {
  const h = harness(t, "get");
  const saved = payloadOf(
    h.call(
      "memory_save",
      {
        title: "exact record",
        body: "the body that memory_get must return in full",
        kind: "decision",
        status: "BLOCKED",
        meta: { evidence_kind: "user_statement", note: "kept verbatim" },
      },
      { [SESSION_ID_META_KEY]: SESSION_ID },
    ),
  );
  const id = String(saved["id"]);
  assert.match(id, /^rec_[0-9a-f]{16}$/);
  assert.equal(saved["status"], "BLOCKED");

  const record = payloadOf(h.call("memory_get", { id }));
  assert.equal(record["id"], id);
  assert.equal(record["kind"], "decision");
  assert.equal(record["title"], "exact record");
  assert.equal(record["body"], "the body that memory_get must return in full");
  assert.equal(record["status"], "BLOCKED");
  assert.equal(record["project"], PROJECT);
  assert.equal(record["session_id"], SESSION_ID);
  assert.deepEqual(record["meta"], { evidence_kind: "user_statement", note: "kept verbatim" });
  // The row on disk agrees with what the tool returned.
  const rows = h.readRows("SELECT title, body, kind, status FROM records WHERE id = ?", id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.["body"], "the body that memory_get must return in full");

  const missing = h.call("memory_get", { id: "rec_0000000000000000" });
  assert.equal(missing.isError, true);
  assert.equal(errorCode(missing), "RECORD_NOT_FOUND");
  assert.match(errorText(missing), /rec_0000000000000000/);

  const noId = h.call("memory_get", {});
  assert.equal(noId.isError, true);
  assert.equal(errorCode(noId), "ARG_REQUIRED");

  const wrongType = h.call("memory_get", { id: 17 });
  assert.equal(wrongType.isError, true);
  assert.equal(errorCode(wrongType), "ARG_REQUIRED");
});

test("superseded records are hidden by default and returned with include_superseded", (t) => {
  const h = harness(t, "supersede");
  const first = payloadOf(h.call("memory_save", { title: "supersede me", body: "supersedeprobe old value", kind: "fact" }));
  const second = payloadOf(
    h.call("memory_save", { title: "replacement", body: "supersedeprobe new value", kind: "fact", supersedes: first["id"] }),
  );
  assert.equal(second["superseded"], first["id"]);

  const current = payloadOf(h.call("memory_search", { query: "supersedeprobe" }));
  const currentIds = (current["hits"] as Array<Record<string, unknown>>).map((hit) => hit["id"]);
  assert.deepEqual(currentIds, [second["id"]]);

  const all = payloadOf(h.call("memory_search", { query: "supersedeprobe", include_superseded: true }));
  const allIds = (all["hits"] as Array<Record<string, unknown>>).map((hit) => hit["id"]);
  assert.equal(allIds.length, 2);
  assert.ok(allIds.includes(String(first["id"])));
  assert.ok(allIds.includes(String(second["id"])));

  const retired = payloadOf(h.call("memory_get", { id: String(first["id"]) }));
  assert.equal(retired["status"], "SUPERSEDED");
  assert.equal(retired["superseded_by"], second["id"]);
  assert.equal(retired["body"], "supersedeprobe old value", "history is kept, not rewritten");

  // The caller cannot set that status by hand.
  const forged = h.call("memory_save", { title: "forged", body: "attempt to set SUPERSEDED", kind: "fact", status: "SUPERSEDED" });
  assert.equal(forged.isError, true);
  assert.equal(errorCode(forged), "STATUS_SUPERSEDED_NOT_SETTABLE");
  assert.match(errorText(forged), /set only by the supersede operation/);

  // Positive twin: BLOCKED is settable, and UNPROVEN is the default.
  assert.equal(payloadOf(h.call("memory_save", { title: "blocked ok", body: "honest blocker", kind: "constraint", status: "BLOCKED" }))["status"], "BLOCKED");
  assert.equal(payloadOf(h.call("memory_save", { title: "default status", body: "no status argument", kind: "fact" }))["status"], "UNPROVEN");

  const unknownStatus = h.call("memory_save", { title: "bogus", body: "status that does not exist", kind: "fact", status: "PROVENLY" });
  assert.equal(unknownStatus.isError, true);
  assert.equal(errorCode(unknownStatus), "STATUS_INVALID");
});

test("memory_lifecycle reinforces and archives through the MCP contract", (t) => {
  const h = harness(t, "lifecycle-tool");
  const saved = payloadOf(h.call("memory_save", { title: "Lifecycle MCP fact", body: "lifecycle-mcp-probe is durable.", kind: "fact" }));
  const stringStrength = h.call("memory_lifecycle", {
    operation: "reinforce",
    record_id: saved["id"],
    source_type: "test",
    source_ref: "mcp-lifecycle-string-strength",
    evidence_strength: "0.5",
  });
  assert.equal(stringStrength.isError, true);
  assert.equal(errorCode(stringStrength), "ARG_INVALID");
  const reinforced = h.call("memory_lifecycle", {
    operation: "reinforce",
    record_id: saved["id"],
    source_type: "test",
    source_ref: "mcp-lifecycle-test",
  });
  assert.notEqual(reinforced.isError, true);
  const reinforcedPayload = payloadOf(reinforced);
  assert.equal((reinforcedPayload["lifecycle"] as Record<string, unknown>)["meta"] !== null, true);
  assert.ok(JSON.stringify(reinforcedPayload).includes("mcp-lifecycle-test"));

  const archived = h.call("memory_lifecycle", {
    operation: "archive",
    record_id: saved["id"],
    reason: "MCP lifecycle regression",
    source_type: "test",
    source_ref: "mcp-lifecycle-archive",
  });
  assert.notEqual(archived.isError, true);
  const current = payloadOf(h.call("memory_search", { query: "lifecycle-mcp-probe" }));
  assert.equal((current["hits"] as unknown[]).length, 0);
  const history = payloadOf(h.call("memory_search", { query: "lifecycle-mcp-probe", include_history: true }));
  assert.equal((history["hits"] as Array<Record<string, unknown>>)[0]?.["id"], saved["id"]);
});

test("memory_lifecycle does not silently accept a different canonical_id", (t) => {
  const h = harness(t, "lifecycle-canonical-alias");
  const canonical = payloadOf(h.call("memory_save", {
    title: "Canonical alias probe",
    body: "The canonical lifecycle target is explicit.",
    kind: "fact",
    meta: { duplicate_marker: "canonical-alias-canonical" },
  }));
  const duplicate = payloadOf(h.call("memory_save", {
    title: "Canonical alias probe",
    body: "The canonical lifecycle target is explicit.",
    kind: "fact",
    meta: { duplicate_marker: "canonical-alias-duplicate" },
  }));
  const mismatch = h.call("memory_lifecycle", {
    operation: "merge",
    record_id: canonical["id"],
    canonical_id: "different-canonical",
    duplicate_id: duplicate["id"],
    reason: "reject mismatched canonical alias",
  });
  assert.equal(mismatch.isError, true);
  assert.equal(errorCode(mismatch), "CANONICAL_ID_MISMATCH");
  const acceptedAlias = h.call("memory_lifecycle", {
    operation: "merge",
    record_id: canonical["id"],
    canonical_id: canonical["id"],
    duplicate_id: duplicate["id"],
    reason: "accept matching canonical alias",
    source_type: "test",
  });
  assert.notEqual(acceptedAlias.isError, true);
});

test("memory_lifecycle refuses fields that belong to a different operation", (t) => {
  const h = harness(t, "lifecycle-operation-fields");
  const saved = payloadOf(h.call("memory_save", {
    title: "Operation field probe",
    body: "The lifecycle operation must own its arguments.",
    kind: "fact",
  }));
  const before = h.countRows();

  const ignored = h.call("memory_lifecycle", {
    operation: "archive",
    record_id: saved["id"],
    reason: "archive only",
    title: "must be rejected, not ignored",
  });
  assert.equal(ignored.isError, true);
  assert.equal(errorCode(ignored), "LIFECYCLE_ARGUMENT_NOT_APPLICABLE");
  assert.match(errorText(ignored), /title/);
  assert.equal(h.countRows(), before);

  const badOperation = h.call("memory_lifecycle", {
    operation: "retire",
    record_id: saved["id"],
  });
  assert.equal(badOperation.isError, true);
  assert.equal(errorCode(badOperation), "LIFECYCLE_OPERATION_INVALID");
  assert.match(errorText(badOperation), /reinforce, supersede, retract, merge, archive/);

  const badSource = h.call("memory_lifecycle", {
    operation: "reinforce",
    record_id: saved["id"],
    source_type: "unknown-source",
  });
  assert.equal(badSource.isError, true);
  assert.equal(errorCode(badSource), "SOURCE_TYPE_INVALID");
  assert.match(errorText(badSource), /allowed values/);
  assert.equal(h.countRows(), before);
});

/* -------------------------------------------------------------------------- */
/* Proof rules (acceptance criterion 7)                                       */
/* -------------------------------------------------------------------------- */

test("memory_save refuses status PROVEN without evidence and accepts the identical call with it", (t) => {
  const h = harness(t, "proven");

  const rowsBefore = h.countRows();

  // Refusal 1: PROVEN with no evidence and no meta at all.
  const bare = h.call("memory_save", { title: "unproven claim", body: "assertion without any evidence", kind: "fact", status: "PROVEN" });
  assert.equal(bare.isError, true, "PROVEN without evidence must be refused");
  const bareText = errorText(bare);
  assert.equal(errorCode(bare), "PROVEN_REJECTED");
  assert.match(bareText, /evidence/, "the message must name the missing evidence");
  assert.match(bareText, /meta\.evidence_kind/, "the message must name the missing evidence kind");
  assert.match(bareText, /PROVEN_REJECTED/);

  // Refusal 2: evidence text but no evidence_kind.
  const halfProof = h.call("memory_save", {
    title: "half proven",
    body: "evidence but no kind",
    kind: "fact",
    status: "PROVEN",
    evidence: "node --test: pass 61 fail 0",
  });
  assert.equal(halfProof.isError, true);
  assert.match(errorText(halfProof), /meta\.evidence_kind/);
  assert.ok(!/PROVEN requires actual evidence/.test(errorText(halfProof)), "only the unmet rule may be reported");

  // Refusal 3: evidence_kind present but not on the allowlist.
  const badKind = h.call("memory_save", {
    title: "bad kind",
    body: "invented evidence kind",
    kind: "fact",
    status: "PROVEN",
    evidence: "I believe it works",
    meta: { evidence_kind: "vibes" },
  });
  assert.equal(badKind.isError, true);
  assert.match(errorText(badKind), /vibes/);

  // Not one of those refusals wrote anything.
  assert.equal(h.countRows(), rowsBefore, "a refused save must not write a row");

  // Positive twin: the same call with an allowed evidence kind succeeds.
  const proven = h.call("memory_save", {
    title: "proven claim",
    body: "assertion backed by a real measurement",
    kind: "fact",
    status: "PROVEN",
    evidence: "node --test: pass 61 fail 0",
    meta: { evidence_kind: "test_run" },
  });
  assert.equal(proven.isError, undefined);
  const payload = payloadOf(proven);
  assert.equal(payload["status"], "PROVEN");
  assert.equal(h.countRows(), rowsBefore + 1);

  // Every allowed kind is accepted, and the stored meta carries the evidence.
  for (const kind of ALLOWED_EVIDENCE_KINDS) {
    const accepted = h.call("memory_save", {
      title: `proven by ${kind}`,
      body: `a record proven by ${kind}`,
      kind: "fact",
      status: "PROVEN",
      evidence: `observed output for ${kind}`,
      meta: { evidence_kind: kind },
    });
    assert.equal(accepted.isError, undefined, `evidence_kind ${kind} must be accepted`);
    assert.equal(payloadOf(accepted)["status"], "PROVEN");
  }
  assert.equal(h.countRows(), rowsBefore + 1 + ALLOWED_EVIDENCE_KINDS.length);

  const stored = h.readRows("SELECT meta, status FROM records WHERE id = ?", String(payload["id"]))[0];
  const meta = JSON.parse(String(stored?.["meta"])) as Record<string, unknown>;
  assert.equal(meta["evidence_kind"], "test_run");
  assert.equal(meta["evidence"], "node --test: pass 61 fail 0");
  assert.equal(stored?.["status"], "PROVEN");
});

test("retiring a PROVEN record requires an evidenced replacement, over the wire", (t) => {
  const h = harness(t, "proven-supersede");
  const save = (args: Record<string, unknown>) => h.call("memory_save", { kind: "fact", ...args });
  const proven = (title: string, body: string, pass: number) =>
    payloadOf(
      save({
        title,
        body,
        status: "PROVEN",
        evidence: `node --test: pass ${pass} fail 0`,
        meta: { evidence_kind: "test_run" },
      }),
    );
  const linkOf = (id: unknown) =>
    h.readRows("SELECT supersedes, superseded_by, status FROM records WHERE id = ?", String(id))[0] ?? {};

  // ALLOWED: an evidenced PROVEN replacement retires the older proof. Proven
  // knowledge is not immutable, or a better proof could never replace one.
  const original = proven("proven original", "the original proven value", 61);
  assert.equal(original["status"], "PROVEN");
  const rowsBefore = h.countRows();

  const better = payloadOf(
    save({
      title: "evidenced replacement",
      body: "a different value, fully proven",
      status: "PROVEN",
      evidence: "node --test: pass 92 fail 0",
      meta: { evidence_kind: "test_run" },
      supersedes: original["id"],
    }),
  );
  assert.equal(better["status"], "PROVEN");
  assert.equal(better["superseded"], original["id"]);
  assert.equal(h.countRows(), rowsBefore + 1, "an allowed supersede writes exactly one row");

  // The state, not just the return value: the old row is retired in place and
  // the new row is retrievable, with the link written on both sides.
  const retired = payloadOf(h.call("memory_get", { id: String(original["id"]) }));
  assert.equal(retired["status"], "SUPERSEDED");
  assert.equal(retired["body"], "the original proven value", "history is kept, not rewritten");
  assert.equal(linkOf(original["id"])["superseded_by"], better["id"]);
  assert.equal(linkOf(better["id"])["supersedes"], original["id"]);
  assert.equal(payloadOf(h.call("memory_get", { id: String(better["id"]) }))["status"], "PROVEN");

  // ALLOWED: the replacement's own status is NOT restricted, so an evidenced
  // BLOCKED claim is the honest way to park a contradiction over proven knowledge.
  const targetB = proven("proven second", "a second proven value", 93);
  const parked = payloadOf(
    save({
      title: "blocked replacement",
      body: "a contradiction parked for later",
      status: "BLOCKED",
      evidence: "node --test: pass 94 fail 0",
      meta: { evidence_kind: "test_run" },
      supersedes: targetB["id"],
    }),
  );
  assert.equal(parked["status"], "BLOCKED");
  assert.equal(parked["superseded"], targetB["id"]);
  assert.equal(linkOf(targetB["id"])["status"], "SUPERSEDED");

  // REJECTED: a PROVEN replacement missing its evidence, or missing its kind,
  // is refused by name and writes nothing.
  const targetC = proven("proven third", "a third proven value", 95);
  const rowsBeforeC = h.countRows();
  const noEvidence = save({
    title: "unevidenced replacement",
    body: "a different value claiming to be proven",
    status: "PROVEN",
    supersedes: targetC["id"],
  });
  assert.equal(noEvidence.isError, true);
  assert.equal(errorCode(noEvidence), "PROVEN_REJECTED");
  assert.match(errorText(noEvidence), /requires actual evidence/i);
  const noKind = save({
    title: "unkinded replacement",
    body: "a different value claiming to be proven",
    status: "PROVEN",
    evidence: "node --test: pass 96 fail 0",
    supersedes: targetC["id"],
  });
  assert.equal(noKind.isError, true);
  assert.equal(errorCode(noKind), "PROVEN_REJECTED");
  assert.match(errorText(noKind), /meta\.evidence_kind/);
  assert.equal(h.countRows(), rowsBeforeC, "a refused supersede must not write");
  assert.equal(payloadOf(h.call("memory_get", { id: String(targetC["id"]) }))["status"], "PROVEN", "the target kept its status");

  // The refusal that only the supersede rule can make. BLOCKED and UNPROVEN are
  // legal statuses on their own, so over a PROVEN target the ONLY reason to
  // refuse them is that the replacement carries no evidence of its own. The
  // error CODE is left to the implementation; what is pinned is that the call
  // is refused and that the message names the target it may not retire.
  const targetD = proven("proven fourth", "a fourth proven value", 97);
  const rowsBeforeD = h.countRows();
  for (const [title, body, status] of [
    ["blocked without evidence", "parking a contradiction with no evidence", "BLOCKED"],
    ["plain without evidence", "a plain claim with no evidence", "UNPROVEN"],
    ["blocked without a kind", "parking a contradiction with no evidence kind", "BLOCKED"],
  ] as const) {
    const refused = save({
      title,
      body,
      status,
      supersedes: targetD["id"],
      ...(title === "blocked without a kind" ? { evidence: "node --test: pass 98 fail 0" } : {}),
    });
    assert.equal(refused.isError, true, `${status} without evidence over a PROVEN target must be refused`);
    assert.match(errorText(refused), /already PROVEN/);
  }
  assert.equal(h.countRows(), rowsBeforeD, "a refused supersede must not write");
  assert.equal(payloadOf(h.call("memory_get", { id: String(targetD["id"]) }))["status"], "PROVEN", "the target kept its status");

  // Positive twin: over a NON-PROVEN target those very same unevidenced calls are
  // allowed, and they really do retire their target.
  const unproven = payloadOf(save({ title: "unproven original", body: "an unproven value", kind: "fact" }));
  const okay = payloadOf(
    save({ title: "plain replacement", body: "a replacement with no claim of proof", supersedes: unproven["id"] }),
  );
  assert.equal(okay["status"], "UNPROVEN");
  assert.equal(okay["superseded"], unproven["id"]);
  const plainRetired = payloadOf(h.call("memory_get", { id: String(unproven["id"]) }));
  assert.equal(plainRetired["status"], "SUPERSEDED");
  assert.equal(plainRetired["body"], "an unproven value", "history is kept, not rewritten");

  // ...and so is an evidenced PROVEN replacement over one, which is the same shape
  // that was allowed over a PROVEN target and refused over an unevidenced one.
  const otherUnproven = payloadOf(save({ title: "unproven second", body: "another unproven value" }));
  const provenElsewhere = payloadOf(
    save({
      title: "proven over unproven",
      body: "a proven value replacing an unproven one",
      status: "PROVEN",
      evidence: "node --test: pass 99 fail 0",
      meta: { evidence_kind: "test_run" },
      supersedes: otherUnproven["id"],
    }),
  );
  assert.equal(provenElsewhere["status"], "PROVEN");
  assert.equal(provenElsewhere["superseded"], otherUnproven["id"]);
  assert.equal(linkOf(otherUnproven["id"])["status"], "SUPERSEDED");

  // A PROVEN claim that does not supersede anything is accepted with the same
  // evidence, so the refusals above are about superseding and nothing else.
  const provenAlone = payloadOf(
    save({
      title: "proven without superseding",
      body: "a proven value in the same project",
      status: "PROVEN",
      evidence: "node --test: pass 63 fail 0",
      meta: { evidence_kind: "test_run" },
    }),
  );
  assert.equal(provenAlone["status"], "PROVEN");

  // Superseding something that does not exist is refused, not silently ignored,
  // and neither is superseding an already-superseded record.
  const rowsAtEnd = h.countRows();
  const ghost = save({ title: "ghost", body: "supersedes a missing record", supersedes: "rec_dead0000dead0000" });
  assert.equal(ghost.isError, true);
  assert.equal(errorCode(ghost), "SUPERSEDES_UNKNOWN");
  const stale = save({ title: "stale", body: "supersedes a retired record", supersedes: unproven["id"] });
  assert.equal(stale.isError, true);
  assert.equal(errorCode(stale), "ALREADY_SUPERSEDED");
  assert.equal(h.countRows(), rowsAtEnd, "neither refused supersede wrote a row");
});

/* -------------------------------------------------------------------------- */
/* Snapshots (acceptance criteria 6 and 9)                                    */
/* -------------------------------------------------------------------------- */

test("memory_snapshot refuses a document with missing fields, naming every one of them", (t) => {
  const h = harness(t, "snapshot-missing");
  const rowsBefore = h.countRows();

  const empty = h.call("memory_snapshot", {});
  assert.equal(empty.isError, true);
  assert.equal(errorCode(empty), "SNAPSHOT_INVALID");
  const text = errorText(empty);
  for (const field of SNAPSHOT_CALLER_FIELDS) {
    assert.match(text, new RegExp(`\\b${field}\\b`), `the rejection must name the field ${field}`);
  }

  // A genuinely MISSING key (as opposed to a wrong-shaped one) is reported as
  // missing, with the nested path: an evidence entry without `at`.
  const nested = h.call("memory_snapshot", {
    ...snapshotArgs(),
    evidence: [{ claim: "a claim", status: "UNPROVEN", evidence: "text" }],
  });
  assert.equal(nested.isError, true);
  const nestedText = errorText(nested);
  assert.match(nestedText, /missing required fields:[^\n]*evidence\[0\]\.at/);
  // The server-derived trio is never demanded of the caller.
  for (const field of SERVER_DERIVED_SNAPSHOT_FIELDS) {
    assert.ok(
      !new RegExp(`missing required fields:[^\\n]*\\b${field}\\b`).test(nestedText),
      `${field} is derived by the server and must never be reported as a missing argument`,
    );
    assert.ok(
      !new RegExp(`invalid fields:[^\\n]*\\b${field}\\b`).test(nestedText),
      `${field} is derived by the server and must never be reported as invalid`,
    );
  }

  // A partially filled document names only what is still missing.
  const partial = h.call("memory_snapshot", { objective: "only the objective" });
  assert.equal(partial.isError, true);
  const partialText = errorText(partial);
  assert.ok(!/\bobjective\b[^\n]*must be/.test(partialText), "objective was supplied and must not be reported");
  assert.match(partialText, /current_state/);
  assert.match(partialText, /next_action/);

  // Wrong shape is reported as invalid, not silently filled.
  const wrongShape = h.call("memory_snapshot", snapshotArgs({ completed: "not an array" }));
  assert.equal(wrongShape.isError, true);
  assert.match(errorText(wrongShape), /completed must be an array of strings/);

  // A PROVEN claim without evidence text is refused inside the snapshot too.
  const unbacked = h.call("memory_snapshot", {
    ...snapshotArgs(),
    evidence: [{ claim: "claims PROVEN", status: "PROVEN", evidence: "", at: "2026-10-02T12:00:00.000Z" }],
  });
  assert.equal(unbacked.isError, true);
  assert.match(errorText(unbacked), /claims PROVEN but carries no evidence text/);

  // Positive twin: an empty list is valid state, not a missing field.
  const emptyList = h.call("memory_snapshot", snapshotArgs({ blocked: [] }));
  assert.equal(emptyList.isError, undefined, "an empty list is valid state, not a missing field");
  assert.equal(payloadOf(emptyList)["created"], true);

  assert.equal(h.countRows(), rowsBefore + 1, "only the one valid snapshot was written");
});

test("memory_get on a snapshot returns the full twelve-field document", (t) => {
  const h = harness(t, "snapshot-get");
  const created = payloadOf(h.call("memory_snapshot", snapshotArgs(), { [SESSION_ID_META_KEY]: SESSION_ID }));
  assert.equal(created["created"], true);

  const record = payloadOf(h.call("memory_get", { id: String(created["id"]) }));
  assert.equal(record["kind"], "snapshot");
  const document = record["snapshot"] as Record<string, unknown>;
  assert.deepEqual(Object.keys(document).sort(), [...REQUIRED_SNAPSHOT_FIELDS].sort());
  assert.equal(document["objective"], "Ship the MCP protocol layer");
  assert.equal(document["project"], PROJECT);
  assert.equal(document["session_id"], SESSION_ID);
  assert.match(String(document["timestamp"]), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal((document["completed"] as string[]).length, 3);
  assert.equal((document["evidence"] as Array<Record<string, unknown>>).length, 1);

  // The snapshot also appears in search, as a title-only hit.
  const found = payloadOf(h.call("memory_search", { query: "protocol", kind: "snapshot" }));
  assert.equal((found["hits"] as Array<Record<string, unknown>>)[0]?.["id"], created["id"]);
});

test("an identical memory_snapshot writes no second row, verified by reading the SQLite file", (t) => {
  const h = harness(t, "snapshot-dedup");

  const first = payloadOf(h.call("memory_snapshot", snapshotArgs()));
  assert.equal(first["created"], true);
  assert.equal(first["superseded"], null);
  assert.equal(h.countRows("kind = 'snapshot'"), 1);
  const rowAfterFirst = h.readRows("SELECT id, status, updated_at, superseded_by FROM records")[0];
  assert.equal(rowAfterFirst?.["status"], "UNPROVEN", "a snapshot is never PROVEN by itself");

  // Exactly the same state again.
  const second = payloadOf(h.call("memory_snapshot", snapshotArgs()));
  assert.equal(second["created"], false);
  assert.equal(second["reason"], "unchanged");
  assert.equal(second["id"], first["id"]);
  assert.equal(h.countRows("kind = 'snapshot'"), 1, "the second identical snapshot must not write a row");

  // Not even an updated_at touch.
  const rowAfterSecond = h.readRows("SELECT id, status, updated_at, superseded_by FROM records")[0];
  assert.deepEqual(rowAfterSecond, rowAfterFirst, "an unchanged snapshot must not rewrite its row");

  // Even from a different session: the same state is the same state.
  const otherSession = payloadOf(h.call("memory_snapshot", snapshotArgs(), { [SESSION_ID_META_KEY]: "ses_other" }));
  assert.equal(otherSession["created"], false);
  assert.equal(h.countRows("kind = 'snapshot'"), 1);

  // A real change does write, and supersedes the previous snapshot.
  const changed = payloadOf(h.call("memory_snapshot", snapshotArgs({ next_action: "something else entirely" })));
  assert.equal(changed["created"], true);
  assert.equal(changed["superseded"], first["id"]);
  assert.equal(changed["reason"], undefined);
  assert.equal(h.countRows("kind = 'snapshot'"), 2);

  const rows = h.readRows("SELECT id, status, superseded_by FROM records ORDER BY rowid");
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.["id"], first["id"]);
  assert.equal(rows[0]?.["status"], "SUPERSEDED");
  assert.equal(rows[0]?.["superseded_by"], changed["id"]);
  assert.equal(rows[1]?.["id"], changed["id"]);
  assert.equal(rows[1]?.["superseded_by"], null);

  // Search shows only the current snapshot by default.
  const current = payloadOf(h.call("memory_search", { query: "protocol", kind: "snapshot" }));
  assert.deepEqual(
    (current["hits"] as Array<Record<string, unknown>>).map((hit) => hit["id"]),
    [changed["id"]],
  );
});

test("a repeated identical memory_save is reported as deduplicated and writes no row", (t) => {
  const h = harness(t, "save-dedup");
  const args = { title: "repeat me", body: "identicalcontent repeated verbatim", kind: "fact" as const };

  const first = payloadOf(h.call("memory_save", args));
  assert.equal(first["deduplicated"], false);
  assert.equal(h.countRows(), 1);

  const second = payloadOf(h.call("memory_save", args));
  assert.equal(second["deduplicated"], true);
  assert.equal(second["id"], first["id"], "a deduplicated save returns the existing id, not a new one");
  assert.equal(h.countRows(), 1);

  const changed = payloadOf(h.call("memory_save", { ...args, body: "identicalcontent but different" }));
  assert.equal(changed["deduplicated"], false);
  assert.notEqual(changed["id"], first["id"]);
  assert.equal(h.countRows(), 2);

  // kind=snapshot is not reachable through memory_save.
  const viaSave = h.call("memory_save", { ...args, kind: "snapshot" });
  assert.equal(viaSave.isError, true);
  assert.equal(errorCode(viaSave), "SNAPSHOT_REQUIRES_SNAPSHOT_API");
  assert.equal(h.countRows(), 2);

  const badKind = h.call("memory_save", { ...args, kind: "notebook" });
  assert.equal(badKind.isError, true);
  assert.equal(errorCode(badKind), "KIND_INVALID");
});

test("a memory_save carrying BOTH identical content and a supersedes target really retires the target", (t) => {
  const h = harness(t, "save-dedup-supersedes");
  const args = { title: "retire me", body: "dedupsupersede identical content", kind: "fact" as const };

  const target = payloadOf(h.call("memory_save", args));
  assert.equal(target["deduplicated"], false);
  assert.equal(h.countRows(), 1);

  // Identical content AND a requested transition. Dedup used to swallow the
  // transition here and answer deduplicated:true with superseded absent.
  const replacement = payloadOf(h.call("memory_save", { ...args, supersedes: target["id"] }));
  assert.equal(replacement["deduplicated"], false, "a row was written, so this is not a dedup");
  assert.equal(replacement["superseded"], target["id"], "the transition is reported to the agent");
  assert.notEqual(replacement["id"], target["id"]);
  assert.equal(h.countRows(), 2);

  // Read back through the read path: the FILE is the evidence, not the reply.
  const retired = payloadOf(h.call("memory_get", { id: String(target["id"]) }));
  assert.equal(retired["status"], "SUPERSEDED");
  assert.equal(retired["superseded_by"], replacement["id"]);

  // Positive twin: with NO supersedes the same content still dedups, so the
  // economy the fix had to carve around is still there.
  const again = payloadOf(h.call("memory_save", args));
  assert.equal(again["deduplicated"], true, "no target, no transition, dedup stands");
  assert.equal(h.countRows(), 2);
});

test("memory_save refuses loudly when the identical content belongs to a DIFFERENT record", (t) => {
  const h = harness(t, "save-supersedes-conflict");
  const live = payloadOf(h.call("memory_save", { title: "live one", body: "conflictprobe identical content", kind: "fact" }));
  const target = payloadOf(h.call("memory_save", { title: "target", body: "conflictprobe a different value", kind: "fact" }));
  assert.equal(h.countRows(), 2);

  const refused = h.call("memory_save", {
    title: "live one",
    body: "conflictprobe identical content",
    kind: "fact",
    supersedes: target["id"],
  });

  assert.equal(refused.isError, true, "the agent must never be told this succeeded");
  assert.equal(errorCode(refused), "SUPERSEDES_CONTENT_CONFLICT");
  assert.match(errorText(refused), /already stores identical content/);
  assert.ok(
    errorText(refused).includes(String(live["id"])),
    "the refusal names the conflicting record, not just the request",
  );

  assert.equal(h.countRows(), 2, "the refused call wrote nothing");
  assert.equal(payloadOf(h.call("memory_get", { id: String(target["id"]) }))["status"], "UNPROVEN", "the target is still live");
  assert.equal(payloadOf(h.call("memory_get", { id: String(target["id"]) }))["superseded_by"], null);

  // Positive twin: the identical content on its own is accepted as a dedup, so
  // the refusal is caused by the combination, not by the content.
  const plain = h.call("memory_save", { title: "live one", body: "conflictprobe identical content", kind: "fact" });
  assert.equal(plain.isError, undefined);
  assert.equal(payloadOf(plain)["deduplicated"], true);
  assert.equal(h.countRows(), 2);
});

test("callTool turns every failure into an isError result instead of throwing", (t) => {
  const exploding: ToolContext = {
    db: () => {
      throw new Error("the store is on fire");
    },
    sessionId: null,
    defaultProject: PROJECT,
  };
  const dir = tempDir("calltool");
  const workingStore = openMigratedStore({ path: join(dir, "x.db") });
  t.after(() => {
    workingStore.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const working: ToolContext = {
    db: () => workingStore.db,
    sessionId: null,
    defaultProject: PROJECT,
  };

  for (const context of [exploding, working]) {
  for (const name of [...PUBLIC_TOOLS, "nope", 42, null, undefined, ""]) {
      for (const args of [undefined, null, {}, [], "text", 7, { query: 5 }]) {
        const result = callTool(name, args, context);
        assert.equal(typeof result.content[0]?.text, "string");
        assert.ok(result.content.length >= 1);
        assert.ok(
          result.isError === true || result.isError === undefined,
          "isError must be true or absent, never false",
        );
        // Nothing about a bad call may be reported as a success payload.
        if (result.isError !== true) assert.ok(result.structuredContent !== undefined);
      }
    }
  }

  // Positive twin on the last one: a well-formed call against a working store.
  const saved = callTool("memory_save", { title: "direct", body: "direct call", kind: "fact" }, working);
  assert.equal(saved.isError, undefined);
  assert.ok((saved.structuredContent as Record<string, unknown>)["id"] !== undefined);
});

/* -------------------------------------------------------------------------- */
/* stdout protection (acceptance criterion 8)                                */
/* -------------------------------------------------------------------------- */

test("guardStdout keeps console output off stdout", () => {
  const originalWrite = process.stdout.write.bind(process.stdout);
  const capturedStdout: string[] = [];
  const capturedSink: string[] = [];
  const saved = {
    log: console.log,
    info: console.info,
    debug: console.debug,
    trace: console.trace,
    dir: console.dir,
    error: console.error,
    warn: console.warn,
  };

  try {
    (process.stdout as { write: unknown }).write = ((chunk: unknown): boolean => {
      capturedStdout.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;

    guardStdout(console, (text) => capturedSink.push(text));

    console.log("this must never reach stdout");
    console.log("count:", 3, { nested: true });
    console.info("nor this");
    console.debug("nor this either");
    console.trace("nor this");
    console.dir({ deep: 1 });
  } finally {
    (process.stdout as { write: unknown }).write = originalWrite;
    for (const [method, implementation] of Object.entries(saved)) {
      (console as unknown as Record<string, unknown>)[method] = implementation;
    }
  }

  assert.deepEqual(capturedStdout, [], "console output reached stdout");
  // Six calls: log, log, info, debug, trace, dir.
  assert.equal(capturedSink.length, 6);
  assert.match(capturedSink[0] ?? "", /this must never reach stdout/);
  assert.match(capturedSink[1] ?? "", /count: 3 \{"nested":true\}/);
  // console.error and console.warn already go to stderr and must be left alone.
  assert.equal(console.error, saved.error, "console.error must not be rebound");
  assert.equal(console.warn, saved.warn, "console.warn must not be rebound");
});

/* -------------------------------------------------------------------------- */
/* Shutdown (requirement 6)                                                    */
/* -------------------------------------------------------------------------- */

test("SIGINT and SIGTERM are both wired, and the shutdown sequence closes once and exits 0", () => {
  const emitter = new EventEmitter();
  const seen: string[] = [];
  installSignalHandlers((signal) => seen.push(signal), emitter);
  emitter.emit("SIGINT");
  emitter.emit("SIGTERM");
  emitter.emit("SIGHUP");
  assert.deepEqual(seen, ["SIGINT", "SIGTERM"], "exactly SIGINT and SIGTERM must be wired");

  const order: string[] = [];
  let closes = 0;
  const shutdown = createShutdown({
    close: () => {
      closes++;
      order.push("close");
    },
    log: (line) => order.push(`log:${line.includes("SIGTERM")}`),
    flush: (done) => {
      order.push("flush");
      done();
    },
    exit: (code) => order.push(`exit:${code}`),
  });

  assert.equal(shutdown.isStopping(), false);
  shutdown("SIGTERM");
  shutdown("SIGTERM");
  shutdown("stdin-end");

  assert.equal(closes, 1, "the store must be closed exactly once");
  assert.equal(shutdown.isStopping(), true);
  assert.deepEqual(
    order.filter((entry) => entry.startsWith("exit")),
    ["exit:0"],
    "exit(0) must happen once",
  );
  // stdout is flushed before the process leaves, or the last frame is truncated.
  assert.ok(order.indexOf("flush") < order.indexOf("exit:0"), `order was ${order.join(" -> ")}`);
  assert.ok(order.indexOf("close") < order.indexOf("flush"), `order was ${order.join(" -> ")}`);
});

test("stdio shutdown awaits async server close before flushing and exiting", async () => {
  const order: string[] = [];
  let releaseClose!: () => void;
  const closeReady = new Promise<void>((resolve) => { releaseClose = resolve; });
  const shutdown = createShutdown({
    close: () => order.push("sync-close"),
    closeAsync: async () => {
      order.push("async-close-start");
      await closeReady;
      order.push("async-close-done");
    },
    flush: (done) => {
      order.push("flush");
      done();
    },
    exit: (code) => order.push(`exit:${code}`),
  });

  shutdown("stdin-end");
  await Promise.resolve();
  assert.deepEqual(order, ["async-close-start"], "flush/exit must wait for async close");
  releaseClose();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ["async-close-start", "async-close-done", "flush", "exit:0"]);
});

test("closing the server releases the SQLite handle and later calls fail as tool errors", (t) => {
  const dir = tempDir("close");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "blackbird.db");
  const store = openMigratedStore({ path: dbPath });
  const logs: string[] = [];
  const server = createServer({ openStore: () => store, defaultProject: PROJECT, log: (line) => logs.push(line) });

  const saved = JSON.parse(
    server.handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "memory_save", arguments: { title: "closed", body: "before close", kind: "fact" } },
      }),
    ) ?? "",
  ) as JsonRpcResponse;
  assert.equal((saved.result as unknown as ToolResult).isError, undefined);
  assert.ok(existsSync(`${dbPath}-wal`), "WAL sidecars exist while a handle is open");
  assert.equal(server.isStoreOpen(), true);

  server.close();

  // SQLite removes -wal/-shm only when the last connection closes: this is the
  // observable proof that the handle was actually released, not just dropped.
  assert.equal(existsSync(`${dbPath}-wal`), false, "the WAL file survived close, so the handle was not released");
  assert.equal(existsSync(`${dbPath}-shm`), false, "the shared-memory file survived close");
  assert.equal(server.isStoreOpen(), false);
  assert.ok(logs.some((line) => line.includes("store closed")));

  // Closing again is a no-op, and a call after close is a tool error.
  server.close();
  const afterClose = JSON.parse(
    server.handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "closed" } },
      }),
    ) ?? "",
  ) as JsonRpcResponse;
  assert.equal(afterClose.error, undefined);
  const result = afterClose.result as unknown as ToolResult;
  assert.equal(result.isError, true);
  assert.equal(errorCode(result), "STORE_CLOSED");
});

/* -------------------------------------------------------------------------- */
/* Live child process: the real proof                                         */
/* -------------------------------------------------------------------------- */

async function waitFor(condition: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (condition()) return;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("full round trip over real stdio MCP: save, search finds it, get returns that exact record", { timeout: 60_000 }, async (t) => {
  const f = live(t, "roundtrip", PROJECT);
  const body = `roundtripprobe the exact body text ${"padded ".repeat(40)}`;

  const initialize = await f.client.handshake();
  assert.equal(initialize.error, undefined);
  assert.equal((initialize.result as Record<string, unknown>)["protocolVersion"], DEFAULT_PROTOCOL_VERSION);
  assert.deepEqual((initialize.result as Record<string, unknown>)["serverInfo"], {
    name: "blackbirddb",
    version: "0.3.0",
  });

  const listed = await f.client.request("tools/list");
  assert.deepEqual(
    ((listed.result as { tools: Array<Record<string, unknown>> }).tools).map((tool) => tool["name"]),
    PUBLIC_TOOLS,
  );

  const saved = payloadOf(
    await f.client.call(
      "memory_save",
      { title: "round trip record", body, kind: "fact" },
      { [SESSION_ID_META_KEY]: SESSION_ID },
    ),
  );
  const id = String(saved["id"]);
  assert.match(id, /^rec_[0-9a-f]{16}$/);
  assert.equal(saved["status"], "UNPROVEN");
  assert.equal(saved["superseded"], null);

  const found = payloadOf(await f.client.call("memory_search", { query: "roundtripprobe" }));
  const hits = found["hits"] as Array<Record<string, unknown>>;
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.["id"], id, "search must find the record that was just saved");
  assert.equal(hits[0]?.["title"], "round trip record");
  assert.equal(hits[0]?.["project"], PROJECT);

  const fetched = payloadOf(await f.client.call("memory_get", { id }));
  assert.equal(fetched["id"], id);
  assert.equal(fetched["title"], "round trip record");
  assert.equal(fetched["body"], body, "memory_get must return the exact record");
  assert.equal(fetched["session_id"], SESSION_ID, "session_id must come from _meta over the wire");
  assert.equal(fetched["status"], "UNPROVEN");

  // The same three facts, read out of the SQLite file the server wrote.
  const rows = f.readRows("SELECT id, title, body, session_id, project, status FROM records");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.["id"], id);
  assert.equal(rows[0]?.["body"], body);
  assert.equal(rows[0]?.["session_id"], SESSION_ID);

  // And the snapshot path over the same live connection.
  const snapshot = payloadOf(await f.client.call("memory_snapshot", snapshotArgs(), { [SESSION_ID_META_KEY]: SESSION_ID }));
  assert.equal(snapshot["created"], true);
  const snapshotRow = f.readRows("SELECT kind, project FROM records WHERE id = ?", String(snapshot["id"]))[0];
  assert.equal(snapshotRow?.["kind"], "snapshot");
  assert.equal(snapshotRow?.["project"], PROJECT);
  assert.equal(f.countRows(), 2);
});

test("standalone stdio server derives project from launch cwd without OpenCode metadata", { timeout: 60_000 }, async (t) => {
  const dir = tempDir("codex-cwd");
  const workspace = join(dir, "codex project with spaces");
  mkdirSync(workspace, { recursive: true });
  const dbPath = join(dir, "blackbird.db");
  openMigratedStore({ path: dbPath }).close();

  const client = new StdioClient(dbPath, undefined, workspace);
  t.after(async () => {
    await client.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const initialized = await client.handshake();
  assert.equal(initialized.error, undefined);
  const listed = await client.request("tools/list");
  assert.deepEqual(
    ((listed.result as { tools: Array<Record<string, unknown>> }).tools).map((tool) => tool["name"]),
    PUBLIC_TOOLS,
  );

  const saved = payloadOf(await client.call("memory_save", {
    title: "Codex cwd project routing",
    body: "codexcwdroutingprobe project comes from the standalone server working directory",
    kind: "fact",
  }));
  const found = payloadOf(await client.call("memory_search", {
    query: "codexcwdroutingprobe",
    scope: "project",
  }));
  assert.equal((found["hits"] as Array<Record<string, unknown>>)[0]?.["project"], "codex project with spaces");

  const fetched = payloadOf(await client.call("memory_get", { id: String(saved["id"]) }));
  assert.equal(fetched["project"], "codex project with spaces");
  assert.equal(fetched["body"], "codexcwdroutingprobe project comes from the standalone server working directory");

  await client.stop();
  assert.deepEqual(await client.waitForExit(), { code: 0, signal: null });
  assertStdoutIsJsonRpcOnly(client.stdoutLines);
});

test("a second real MCP process reopens the same SQLite file and preserves save/search/get/snapshot state", { timeout: 60_000 }, async (t) => {
  const first = live(t, "restart-first", PROJECT);
  await first.client.handshake();
  const saved = payloadOf(await first.client.call("memory_save", {
    title: "restart durable record",
    body: "restartprobe durable local sqlite memory",
    kind: "fact",
  }, { [SESSION_ID_META_KEY]: SESSION_ID }));
  const id = String(saved["id"]);
  const snapshot = payloadOf(await first.client.call("memory_snapshot", snapshotArgs({
    current_state: "restart persistence probe",
  }), { [SESSION_ID_META_KEY]: SESSION_ID }));
  assert.equal(snapshot["created"], true);
  await first.client.stop();

  const second = new StdioClient(first.dbPath, PROJECT);
  await second.handshake();
  const listed = await second.request("tools/list");
  assert.deepEqual(
    ((listed.result as { tools: Array<Record<string, unknown>> }).tools).map((tool) => tool["name"]),
    PUBLIC_TOOLS,
  );
  const found = payloadOf(await second.call("memory_search", { query: "restartprobe" }));
  assert.equal((found["hits"] as Array<Record<string, unknown>>)[0]?.["id"], id);
  assert.equal(payloadOf(await second.call("memory_get", { id }))["body"], "restartprobe durable local sqlite memory");
  const restoredSnapshot = payloadOf(await second.call("memory_get", { id: String(snapshot["id"]) }));
  assert.equal((restoredSnapshot["snapshot"] as Record<string, unknown>)["current_state"], "restart persistence probe");
  await second.stop();
});

test("the live server writes nothing but JSON-RPC frames to stdout", { timeout: 60_000 }, async (t) => {
  const f = live(t, "stdout", PROJECT);
  const c = f.client;

  await c.request("initialize", { protocolVersion: DEFAULT_PROTOCOL_VERSION, capabilities: {} });
  c.notify("notifications/initialized");
  await c.request("tools/list");
  await c.request("tools/call", {
    name: "memory_save",
    arguments: { title: "stdout probe", body: "stdoutprobe body", kind: "fact" },
    _meta: { [SESSION_ID_META_KEY]: SESSION_ID },
  });
  await c.request("tools/call", {
    name: "memory_save",
    arguments: { title: "refused", body: "stdoutprobe refused", kind: "fact", status: "PROVEN" },
  });
  await c.request("tools/call", { name: "memory_search", arguments: { query: "stdoutprobe" } });
  await c.request("tools/call", { name: "memory_snapshot", arguments: snapshotArgs() });
  await c.request("tools/call", { name: "memory_snapshot", arguments: snapshotArgs() });
  await c.request("tools/call", { name: "memory_get", arguments: { id: "rec_0000000000000000" } });
  await c.request("tools/call", { name: "not_a_tool", arguments: {} });
  await c.request("ping");
  await c.request("resources/list");
  // A raw, unparsable line: the server must answer with a parse error frame, not
  // by printing anything of its own. Eleven requests plus this one = 12 frames.
  c.child.stdin.write("{not json at all\n");
  await waitFor(() => c.stdoutLines.length >= 12, "the parse-error frame");

  assertStdoutIsJsonRpcOnly(c.stdoutLines);
  assert.equal(
    c.stdoutLines.length,
    12,
    `expected exactly one frame per request; got ${c.stdoutLines.length}:\n${c.stdoutLines.join("\n")}`,
  );
  assert.ok(!c.stdoutLines.some((line) => line.includes("[blackbirddb]")), "a diagnostic line reached stdout");
  assert.ok(!c.stdoutLines.some((line) => line.includes("ready on stdio")), "a start-up banner reached stdout");
  // Diagnostics exist, and they went to stderr. ("store closed" is asserted by
  // the stdin-end test, which is the one that has actually shut down by then.)
  assert.match(c.stderr, /ready on stdio/);
  assert.match(c.stderr, /PROVEN_REJECTED/);
  assert.match(c.stderr, /unparsable input line/);
});

test("an identical memory_snapshot over the wire writes exactly one row", { timeout: 60_000 }, async (t) => {
  // `seed = false`: this test asserts NOTHING is written before the first tool
  // call, so the fixture must not pre-create the file. It also needs a working
  // store for the snapshot itself, which the schema refusal would otherwise deny -
  // so the schema is established at the moment the server first needs it, below.
  const f = live(t, "wire-dedup", PROJECT, false);
  await f.client.handshake();

  assert.equal(existsSync(f.dbPath), false, "nothing is written before the first tool call");

  // A refused open is the NEW behaviour, not something to work around: the server
  // refuses to serve an unmigrated file, so the migration must already have run.
  // Doing it HERE - after the existence assertion above, before the first tool
  // call - keeps both facts true at once: the server wrote nothing, and the
  // database it opens is at the current schema. This mirrors what an operator
  // does once, explicitly, before starting a server.
  openMigratedStore({ path: f.dbPath }).close();

  const first = payloadOf(await f.client.call("memory_snapshot", snapshotArgs(), { [SESSION_ID_META_KEY]: SESSION_ID }));
  assert.equal(first["created"], true);
  assert.equal(f.countRows("kind = 'snapshot'"), 1);
  const before = f.readRows("SELECT id, status, updated_at FROM records")[0];

  const second = payloadOf(await f.client.call("memory_snapshot", snapshotArgs(), { [SESSION_ID_META_KEY]: "ses_other" }));
  assert.equal(second["created"], false);
  assert.equal(second["reason"], "unchanged");
  assert.equal(second["id"], first["id"]);
  assert.equal(f.countRows("kind = 'snapshot'"), 1, "the repeated snapshot wrote a second row");
  assert.deepEqual(f.readRows("SELECT id, status, updated_at FROM records")[0], before);

  const changed = payloadOf(await f.client.call("memory_snapshot", snapshotArgs({ current_state: "different now" })));
  assert.equal(changed["created"], true);
  assert.equal(changed["superseded"], first["id"]);
  assert.equal(f.countRows("kind = 'snapshot'"), 2);
  const rows = f.readRows("SELECT id, status FROM records ORDER BY rowid");
  assert.equal(rows[0]?.["status"], "SUPERSEDED");
  assert.equal(rows[1]?.["status"], "UNPROVEN");
});

test("over the wire, PROVEN without evidence is refused and with an allowed kind succeeds", { timeout: 60_000 }, async (t) => {
  const f = live(t, "wire-proven", PROJECT);
  await f.client.handshake();

  const refused = await f.client.call("memory_save", {
    title: "wire claim",
    body: "wireprovenprobe asserted without evidence",
    kind: "fact",
    status: "PROVEN",
  });
  assert.equal(refused.isError, true);
  assert.equal(errorCode(refused), "PROVEN_REJECTED");
  const text = errorText(refused);
  assert.match(text, /evidence/);
  assert.match(text, /meta\.evidence_kind/);
  assert.equal(f.countRows(), 0, "the refused save wrote a row over the wire");

  const accepted = await f.client.call("memory_save", {
    title: "wire claim",
    body: "wireprovenprobe asserted without evidence",
    kind: "fact",
    status: "PROVEN",
    evidence: "node --test: pass 61 fail 0",
    meta: { evidence_kind: "test_run" },
  });
  assert.equal(accepted.isError, undefined);
  assert.equal(payloadOf(accepted)["status"], "PROVEN");
  assert.equal(f.countRows(), 1);
  const stored = f.readRows("SELECT status FROM records")[0];
  assert.equal(stored?.["status"], "PROVEN");

  // A refusal with a positive twin on the wire for memory_get as well.
  const missing = await f.client.call("memory_get", { id: "rec_ffffffffffffffff" });
  assert.equal(missing.isError, true);
  assert.equal(errorCode(missing), "RECORD_NOT_FOUND");
  const present = payloadOf(await f.client.call("memory_get", { id: String(payloadOf(accepted)["id"]) }));
  assert.equal(present["status"], "PROVEN");
});

test("over the wire, search hits carry no body and excerpts stay within 200 chars", { timeout: 60_000 }, async (t) => {
  const f = live(t, "wire-search", PROJECT);
  await f.client.handshake();
  await f.client.call("memory_save", { title: "long wire record", body: LONG_BODY, kind: "fact" });

  const found = payloadOf(await f.client.call("memory_search", { query: "memorysearchprobe" }));
  const hits = found["hits"] as Array<Record<string, unknown>>;
  assert.equal(hits.length, 1);
  assert.ok(!JSON.stringify(found).includes(LONG_BODY));
  assert.ok(!JSON.stringify(found).includes('"body"'));
  const excerptChars = [...String(hits[0]?.["excerpt"])].length;
  assert.ok(excerptChars <= EXCERPT_MAX_CHARS, `excerpt is ${excerptChars} chars, over the cap`);
  assert.ok(excerptChars > 150, `excerpt is only ${excerptChars} chars, so the cap is not being exercised`);

  const full = payloadOf(await f.client.call("memory_get", { id: String(hits[0]?.["id"]) }));
  assert.equal(full["body"], LONG_BODY);
});

test("the live server answers initialize promptly", { timeout: 60_000 }, async (t) => {
  // `seed = false`: this test asserts the server has created NOTHING after
  // `initialize`, so the fixture must not pre-create the file either.
  const f = live(t, "startup", PROJECT, false);
  const started = Date.now();
  const initialize = await f.client.request("initialize", {
    protocolVersion: DEFAULT_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "blackbirddb-tests", version: "0.0.0" },
  });
  const elapsed = Date.now() - started;
  t.diagnostic(`initialize answered in ${elapsed}ms (node ${process.version})`);
  assert.equal(initialize.error, undefined);
  assert.ok(elapsed < 5_000, `initialize took ${elapsed}ms, which is not a fast start-up`);

  // The store is not touched until a tool is called.
  assert.equal(existsSync(f.dbPath), false, "initialize must not create the database file");
  f.client.notify("notifications/initialized");

  // The first tool call DOES open the store - and the store now refuses a file
  // at the wrong schema instead of silently migrating it (TASK.md 8). So the
  // observable proof that the store was opened is the refusal, not the file's
  // appearance: an auto-migrating server would return a successful, empty
  // result here and create the file. This assertion is therefore STRICTER than
  // the one it replaces - it distinguishes "opened and refused" from "opened,
  // migrated and searched", which the old `existsSync(...) === true` could not.
  const refused = await f.client.call("memory_search", { query: "nothingstoredyet" });
  assert.equal(errorCode(refused), "STORE_UNAVAILABLE");
  assert.match(errorText(refused), /scripts\/migrate\.ts/, "the refusal must name the migration command, not merely mention migration");
});

test("closing stdin shuts the live server down cleanly with exit code 0", { timeout: 60_000 }, async (t) => {
  const f = live(t, "stdin-end", PROJECT);
  await f.client.handshake();
  await f.client.call("memory_save", { title: "shutdown record", body: "written before shutdown", kind: "fact" });

  assert.ok(f.sidecarFiles().includes("blackbird.db-wal"), "the WAL sidecar must exist while the handle is open");
  assert.ok(f.sidecarFiles().includes("blackbird.db-shm"), "the shm sidecar must exist while the handle is open");

  f.client.child.stdin.end();
  const exit = await f.client.waitForExit();

  assert.equal(exit.code, 0, `expected a clean exit, got ${JSON.stringify(exit)}; stderr:\n${f.client.stderr}`);
  assert.deepEqual(
    f.sidecarFiles(),
    [],
    "SQLite must have checkpointed and removed -wal/-shm when the last connection closed",
  );
  assert.match(f.client.stderr, /shutting down \(stdin-end\)/);
  assert.match(f.client.stderr, /store closed/);

  // The committed data is intact and readable through a read-only connection.
  const reader = new DatabaseSync(f.dbPath, { readOnly: true });
  try {
    const rows = reader.prepare("SELECT title FROM records").all() as Array<Record<string, unknown>>;
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.["title"], "shutdown record");
  } finally {
    reader.close();
  }
});

test("a signalled live server terminates instead of hanging", { timeout: 60_000 }, async (t) => {
  // Measured limitation, not a claim: on Windows libuv terminates a child
  // unconditionally, so a SIGINT/SIGTERM sent from the parent is
  // indistinguishable from SIGKILL and the in-process handler cannot run. The
  // same run showed the graceful path checkpointing the WAL, so the signal path
  // is covered by the wiring test above and this test only proves the process
  // does not survive its signal.
  const f = live(t, "signal", PROJECT);
  await f.client.handshake();
  await f.client.call("memory_save", { title: "signalled", body: "written before the signal", kind: "fact" });

  f.client.child.kill("SIGTERM");
  const exit = await f.client.waitForExit();
  t.diagnostic(`child reported ${JSON.stringify(exit)}`);
  assert.ok(exit.signal !== null || exit.code !== null, "the signalled server must terminate");

  // A second signal after the process is gone must not throw or leave a handle.
  f.client.killNow();
  await f.client.waitForExit(4_000);
});

/* -------------------------------------------------------------------------- */
/* Global scope: the declared argument, the pass-through, and the rendering    */
/* -------------------------------------------------------------------------- */

test("memory_search and error_memory declare scope only on their search operations", (t) => {
  const h = harness(t, "scope-schema");
  const tools = (h.request("tools/list").result as { tools: Array<Record<string, unknown>> }).tools;

  const search = tools.find((tool) => tool["name"] === "memory_search")!["inputSchema"] as Record<string, unknown>;
  const scope = (search["properties"] as Record<string, unknown>)["scope"];
  assert.deepEqual(scope, { type: "string", enum: [...SEARCH_SCOPES], default: "project" });
  // Declared, not merely described: additionalProperties:false refuses anything
  // that is not in `properties`, so an undeclared scope would be ARG_UNKNOWN.
  assert.equal(search["additionalProperties"], false);
  assert.ok(acceptedProperties("memory_search").includes("scope"), "scope must be an accepted argument");
  assert.equal(h.call("memory_search", { query: "scopeschemaprobe", scope: "project" }).isError, undefined);

  for (const tool of tools) {
    const name = String(tool["name"]);
    const shouldDeclareScope = name === "memory_search" || name === "error_memory";
    assert.equal(acceptedProperties(name as never).includes("scope"), shouldDeclareScope, `${name} scope declaration`);
  }
  // Positive twin: the other three tools still accept their own arguments, so
  // the loop above is not passing because acceptedProperties returns nothing.
  assert.ok(acceptedProperties("memory_get").includes("id"));
  assert.ok(acceptedProperties("memory_save").includes("project"));
  assert.ok(acceptedProperties("memory_snapshot").includes("objective"));
});

test("memory_search without scope is unchanged, and scope='global' reaches only the global project", (t) => {
  const h = harness(t, "scope-default");
  const local = payloadOf(h.call("memory_save", { title: "local", body: "scopeglobalprobe in this project", kind: "fact" }));
  const foreign = payloadOf(
    h.call("memory_save", {
      title: "foreign",
      body: "scopeglobalprobe in a third project",
      kind: "fact",
      project: "another-project",
    }),
  );
  const global = payloadOf(
    h.call("memory_save", { title: "global", body: "scopeglobalprobe everywhere", kind: "fact", project: GLOBAL_PROJECT }),
  );
  const idsOf = (payload: Record<string, unknown>) =>
    (payload["hits"] as Array<Record<string, unknown>>).map((hit) => hit["id"]);

  // No scope and scope:"project" are the same answer, and neither sees the global
  // or the foreign row: the default really is still project-only.
  const absent = payloadOf(h.call("memory_search", { query: "scopeglobalprobe" }));
  const explicit = payloadOf(h.call("memory_search", { query: "scopeglobalprobe", scope: "project" }));
  assert.deepEqual(absent, explicit, "scope:'project' must be indistinguishable from no scope");
  assert.deepEqual(idsOf(absent), [local["id"]]);
  assert.ok(!idsOf(absent).includes(global["id"]), "a global row must not appear in a project search");
  assert.ok(!idsOf(absent).includes(foreign["id"]), "another project must not appear either");

  // The global scope ignores the caller's project and answers only from the global one.
  const globals = payloadOf(h.call("memory_search", { query: "scopeglobalprobe", scope: "global" }));
  assert.deepEqual(idsOf(globals), [global["id"]]);
  assert.ok(!idsOf(globals).includes(foreign["id"]));

  // The rows on disk agree: writing the global row needed no new tool.
  assert.equal(h.countRows(`project = '${GLOBAL_PROJECT}'`), 1);
  assert.equal(h.countRows(`project = 'another-project'`), 1);
});

test("memory_search scope='both' returns project hits before global hits and labels each hit's scope", (t) => {
  const h = harness(t, "scope-both");
  payloadOf(h.call("memory_save", { title: "local rule", body: "scopebothprobe the rule for this project", kind: "fact" }));
  payloadOf(
    h.call("memory_save", {
      title: "global rule",
      body: "scopebothprobe the rule for every project",
      kind: "fact",
      project: GLOBAL_PROJECT,
    }),
  );
  payloadOf(
    h.call("memory_save", {
      title: "third party",
      body: "scopebothprobe an unrelated project",
      kind: "fact",
      project: "another-project",
    }),
  );

  const result = h.call("memory_search", { query: "scopebothprobe", scope: "both" });
  const hits = payloadOf(result)["hits"] as Array<Record<string, unknown>>;

  assert.deepEqual(
    hits.map((hit) => hit["project"]),
    [PROJECT, GLOBAL_PROJECT],
    "every project hit precedes every global hit, and a third project never appears",
  );

  // structuredContent keeps the SPEC.md section 6 hit shape as its FIRST SEVEN KEYS
  // and adds the 2.0 fields after them (build contract 26.2, "additive only");
  // R6 moved the scope label off the rendered text alone, because a client that
  // reads only `structuredContent` could not otherwise tell a PROJECT hit from a
  // GLOBAL one. The label remains additive - `project` already identifies a global
  // hit for v1 - so this assertion is now order-pinned rather than exact-seven,
  // and it is NOT weakened: the v1 seven are still required, still first, still in
  // v1 order, and the complete list is pinned. tests/integration-2.test.ts "R6.4"
  // pins the same eleven-key order on both channels and checks the seven v1 values
  // against records.ts's own `searchRecords` oracle.
  for (const hit of hits) {
    assert.deepEqual(Object.keys(hit).slice(0, 7), [
      "id",
      "kind",
      "title",
      "status",
      "project",
      "updated_at",
      "excerpt",
    ]);
    assert.deepEqual(Object.keys(hit).sort(), [
      "excerpt",
      "explain",
      "id",
      "kind",
      "project",
      "relevance",
      "source_scope",
      "stability",
      "status",
      "title",
      "updated_at",
    ]);
  }

  // The rendered text is where the model is told which scope a hit came from.
  const rendered = result.content.map((entry) => entry.text).join("\n");
  assert.ok(rendered.includes('"source_scope": "PROJECT"'), `the project hit must be labelled PROJECT:\n${rendered}`);
  assert.ok(rendered.includes('"source_scope": "GLOBAL"'), `the global hit must be labelled GLOBAL:\n${rendered}`);
  assert.ok(
    rendered.indexOf('"source_scope": "PROJECT"') < rendered.indexOf('"source_scope": "GLOBAL"'),
    "the labels must follow the hit order",
  );
  assert.ok(!rendered.includes("another-project"), "the unrelated project must not reach the text either");
});

test("memory_search refuses an unknown scope as a tool error, never as a JSON-RPC error", (t) => {
  const h = harness(t, "scope-invalid");
  payloadOf(h.call("memory_save", { title: "row", body: "scopeinvalidprobe body", kind: "fact" }));

  const refused = h.call("memory_search", { query: "scopeinvalidprobe", scope: "everything" });
  assert.equal(refused.isError, true, "an unknown scope must be refused");
  assert.equal(errorCode(refused), "SCOPE_INVALID");
  assert.match(errorText(refused), /allowed scopes are project, global, both/);

  const wrongType = h.call("memory_search", { query: "scopeinvalidprobe", scope: 7 });
  assert.equal(wrongType.isError, true, "a non-string scope must be refused");
  assert.equal(errorCode(wrongType), "ARG_INVALID");

  // Positive twin: every declared scope is accepted on this very fixture, and
  // neither refusal wrote or changed anything.
  for (const scope of SEARCH_SCOPES) {
    assert.equal(
      h.call("memory_search", { query: "scopeinvalidprobe", scope }).isError,
      undefined,
      `the declared scope ${scope} must be accepted`,
    );
  }
  assert.equal(h.countRows(), 1);
});

test("AI Panic V2 components execute through the live stdio MCP dispatcher", { timeout: 60_000 }, async (t) => {
  const fixture = live(t, "ai-panic-v2", "ai-panic-v2-mcp-project");
  const initialized = await fixture.client.handshake();
  assert.equal(initialized.error, undefined);

  const listed = await fixture.client.request("tools/list");
  const toolDefinitions = listed.result?.["tools"] as Array<Record<string, unknown>>;
  const aiPanicTool = toolDefinitions.find((tool) => tool["name"] === "ai_panic");
  assert.ok(aiPanicTool, "the live dispatcher must register ai_panic");
  const inputSchema = aiPanicTool["inputSchema"] as { properties: Record<string, { enum?: unknown[] }> };
  const operations = new Set((inputSchema.properties["operation"]?.enum ?? []).map(String));
  for (const operation of [
    "compile_context", "get_context", "context_stats", "append_evidence", "get_evidence",
    "list_evidence", "list_execution_events", "verify_evidence_status", "invalidate_evidence", "evidence_stats",
    "protocol", "validate_protocol", "outcome_stats", "orchestrate", "dispatch_task", "verify_task", "integrate_task",
  ]) assert.ok(operations.has(operation), `live tools/list must advertise ${operation}`);

  const project = "ai-panic-v2-mcp-project";
  const stats = payloadOf(await fixture.client.call("ai_panic", { operation: "stats", project }));
  assert.equal(stats["schema_version"], 3);
  const components = stats["components"] as Record<string, Record<string, unknown>>;
  assert.deepEqual(components["context"]?.["operations"], ["compile_context", "get_context", "context_stats"]);
  assert.equal(components["context"]?.["schema_version"], 2);
  assert.deepEqual(components["evidence"]?.["operations"], ["append_evidence", "get_evidence", "list_evidence", "list_execution_events", "verify_evidence_status", "invalidate_evidence", "evidence_stats"]);
  assert.deepEqual(components["protocol"]?.["operations"], ["protocol", "validate_protocol"]);
  assert.deepEqual(components["outcome_analytics"]?.["operations"], ["outcome_stats"]);
  assert.equal(components["outcome_analytics"]?.["status"], "N/A");
  assert.equal((components["outcome_analytics"]?.["metrics"] as Record<string, unknown>)?.["provider_tokens"], null);
  assert.deepEqual(components["adaptive_orchestration"]?.["operations"], ["orchestrate"]);
  assert.deepEqual(components["adaptive_orchestration"]?.["strategies"], ["SEQUENTIAL", "BOUNDED_PARALLEL", "STAGED"]);

  const protocol = payloadOf(await fixture.client.call("ai_panic", { operation: "protocol" }));
  assert.equal(protocol["provider_neutral"], true);
  assert.deepEqual(Object.keys(protocol["contracts"] as Record<string, unknown>).sort(), ["acceptance", "agent_profile", "result", "task", "work_package"]);

  const analyzed = payloadOf(await fixture.client.call("ai_panic", {
    operation: "analyze_prompt",
    project,
    prompt: "Implement a bounded runtime integration and verify it with focused tests.",
  }));
  const created = payloadOf(await fixture.client.call("ai_panic", {
    operation: "create_plan",
    project,
    analysis_id: analyzed["analysis_id"],
    idempotency_key: "stdio-plan-once",
  }));
  const repeatedPlan = payloadOf(await fixture.client.call("ai_panic", {
    operation: "create_plan",
    project,
    analysis_id: analyzed["analysis_id"],
    idempotency_key: "stdio-plan-once",
  }));
  assert.equal(repeatedPlan["plan_id"], created["plan_id"]);
  const planId = String(created["plan_id"]);
  const executionEvents = payloadOf(await fixture.client.call("ai_panic", {
    operation: "list_execution_events", project, plan_id: planId, limit: 100,
  }));
  const executionRows = executionEvents["results"] as Array<Record<string, unknown>>;
  assert.ok(executionRows.some((event) => event["event_type"] === "PLAN_CREATED"), "stdio MCP must expose the real plan event");
  assert.ok(executionRows.some((event) => event["event_type"] === "TASK_READY"), "stdio MCP must expose ready transitions");
  const tasks = created["tasks"] as Array<Record<string, unknown>>;
  assert.ok(tasks.length > 1, "the plan should provide dependent task packages");

  const orchestration = payloadOf(await fixture.client.call("ai_panic", {
    operation: "orchestrate", project, plan_id: planId, available_parallelism: 2,
  }));
  assert.ok(["SEQUENTIAL", "BOUNDED_PARALLEL", "STAGED"].includes(String(orchestration["strategy"])));
  assert.ok(Number(orchestration["max_parallelism"]) <= 2);
  const order = orchestration["order"] as string[][];
  const layerOf = new Map(order.flatMap((group, layer) => group.map((taskId) => [taskId, layer] as const)));
  for (const task of tasks) {
    const taskId = String(task["task_id"]);
    const layer = layerOf.get(taskId);
    assert.notEqual(layer, undefined, `orchestration must schedule ${taskId}`);
    for (const dependency of task["dependencies"] as string[]) {
      assert.ok((layerOf.get(dependency) ?? Number.MAX_SAFE_INTEGER) < layer!, `${dependency} must precede ${taskId}`);
    }
  }

  const task = tasks.find((item) => String(item["task_id"]).endsWith(":implementation")) ?? tasks[0]!;
  const taskId = String(task["task_id"]);
  const context = payloadOf(await fixture.client.call("ai_panic", {
    operation: "compile_context", project, plan_id: planId, task_id: taskId,
  }));
  assert.equal(context["plan_revision"], 1);
  assert.equal(context["task_id"], taskId);
  assert.equal(context["freshness"], "UNVERIFIED");
  assert.ok(Number((context["token_budget_estimate"] as Record<string, unknown>)?.["payload_bytes"]) > 0);
  const repeatedContext = payloadOf(await fixture.client.call("ai_panic", {
    operation: "compile_context", project, plan_id: planId, task_id: taskId,
  }));
  assert.equal(repeatedContext["context_id"], context["context_id"]);
  assert.equal(repeatedContext["cache_hit"], true);
  const staleContext = payloadOf(await fixture.client.call("ai_panic", {
    operation: "get_context", project, context_id: context["context_id"], plan_id: planId, current_revision: 2,
  }));
  assert.equal(staleContext["freshness"], "STALE");
  assert.equal((payloadOf(await fixture.client.call("ai_panic", { operation: "context_stats", project }))["packages"]), 1);
  const foreignContext = await fixture.client.call("ai_panic", {
    operation: "get_context", project: "another-project", context_id: context["context_id"],
  });
  assert.equal(errorCode(foreignContext), "AI_PANIC_ARGUMENT_INVALID");

  const contractVersion = "1.0.0";
  const contracts: Array<[string, Record<string, unknown>]> = [
    ["task", { schema_version: contractVersion, task_id: taskId, plan_id: planId, goal: "Implement the scoped task", deliverables: [], acceptance_criteria: [], constraints: [], dependencies: task["dependencies"], file_scope: task["file_scope"], status: task["status"], revision: 1 }],
    ["agent_profile", { schema_version: contractVersion, agent_id: String(task["owner_role"]), specialization: "implementation", prompt_version: "1", prompt_hash: "sha256:fixture", input_contract: {}, result_contract: {}, allowed_tools: [], forbidden_actions: [], verification_requirements: [] }],
    ["work_package", { schema_version: contractVersion, plan_id: planId, task_id: taskId, plan_revision: 1, context_id: String(context["context_id"]), required_context: [], code_precedents: [], related_tests: [], verification_plan: [] }],
    ["result", { schema_version: contractVersion, plan_id: planId, task_id: taskId, agent_id: String(task["owner_role"]), revision: 1, status: "COMPLETED", summary: "Synthetic result for dispatcher integration", changes: [], checks: [], warnings: [], blockers: [], evidence_ids: [] }],
    ["acceptance", { schema_version: contractVersion, plan_id: planId, revision: 1, acceptance_criteria: [], tests: [], analyzer_id: "fixture-analyzer", verdict: "INCONCLUSIVE", remarks: [], evidence_ids: [], independent: false }],
  ];
  for (const [contractType, contract] of contracts) {
    const validation = payloadOf(await fixture.client.call("ai_panic", { operation: "validate_protocol", contract_type: contractType, contract }));
    assert.equal(validation["valid"], true, `${contractType} contract must validate`);
  }
  const invalidContract = payloadOf(await fixture.client.call("ai_panic", {
    operation: "validate_protocol", contract_type: "task", contract: { ...contracts[0]![1], status: "ACCEPTED" },
  }));
  assert.equal(invalidContract["valid"], false, "unknown critical task statuses must be rejected");

  const evidenceArgs = {
    operation: "append_evidence", project, plan_id: planId, task_id: taskId, revision: 1,
    event_type: "stdio_claim_probe", category: "CLAIMED", source: "tests/mcp.test.ts",
    source_revision: "fixture-revision", dedupe_key: "stdio-evidence-once", result: { claim: "synthetic fixture event" },
  };
  const evidence = payloadOf(await fixture.client.call("ai_panic", evidenceArgs));
  const repeatedEvidence = payloadOf(await fixture.client.call("ai_panic", evidenceArgs));
  assert.equal(repeatedEvidence["evidence_id"], evidence["evidence_id"]);
  assert.equal(repeatedEvidence["deduplicated"], true);
  const evidenceId = String(evidence["evidence_id"]);
  assert.equal((payloadOf(await fixture.client.call("ai_panic", { operation: "get_evidence", project, evidence_id: evidenceId }))["category"]), "CLAIMED");
  const listedEvidence = payloadOf(await fixture.client.call("ai_panic", { operation: "list_evidence", project, plan_id: planId }));
  assert.ok((listedEvidence["results"] as unknown[]).some((entry) => (entry as Record<string, unknown>)["evidence_id"] === evidenceId));
  assert.equal((payloadOf(await fixture.client.call("ai_panic", { operation: "verify_evidence_status", project, evidence_id: evidenceId, current_revision: 1 }))["valid"]), true);
  const foreignEvidence = await fixture.client.call("ai_panic", { operation: "get_evidence", project: "another-project", evidence_id: evidenceId });
  assert.equal(errorCode(foreignEvidence), "AI_PANIC_ARGUMENT_INVALID");
  const invalidated = payloadOf(await fixture.client.call("ai_panic", {
    operation: "invalidate_evidence", project, evidence_id: evidenceId, current_revision: 2, reason: "fixture revision advanced",
  }));
  assert.equal(invalidated["invalidated"], true);
  assert.equal((payloadOf(await fixture.client.call("ai_panic", { operation: "verify_evidence_status", project, evidence_id: evidenceId }))["valid"]), false);
  assert.equal((payloadOf(await fixture.client.call("ai_panic", {
    operation: "invalidate_evidence", project, evidence_id: evidenceId, current_revision: 2, reason: "fixture revision advanced",
  }))["idempotent"]), true);
  assert.ok(Number(payloadOf(await fixture.client.call("ai_panic", { operation: "evidence_stats", project }))["evidence"]) > 0);

  const untrustedVerdict = await fixture.client.call("ai_panic", {
    operation: "append_evidence", project, plan_id: planId, revision: 1,
    event_type: "forged_verdict", category: "INDEPENDENT_VERDICT", source: "caller", result: { verdict: "PASS" },
  });
  assert.equal(errorCode(untrustedVerdict), "AI_PANIC_ARGUMENT_INVALID");
  const forgedAcceptance = await fixture.client.call("ai_panic", {
    operation: "record_verdict", project, plan_id: planId, analyzer_id: "bbdb.overseer.v1",
    analyzer_version: "fixture", verdict: "PASS", criteria: ["all"], tests: ["none"],
    result_id: "fixture-result", result_version: "1", evidence: "caller claim",
  });
  assert.equal(errorCode(forgedAcceptance), "AI_PANIC_ANALYZER_NOT_INDEPENDENT");
  const finalization = await fixture.client.call("ai_panic", { operation: "finalize_task", project, plan_id: planId });
  assert.equal(errorCode(finalization), "AI_PANIC_FINALIZE_INCOMPLETE");
  assert.equal((payloadOf(await fixture.client.call("ai_panic", { operation: "get_plan", project, plan_id: planId }))["status"]), "ACTIVE");

  const measured = payloadOf(await fixture.client.call("ai_panic", { operation: "outcome_stats", project, plan_id: planId }));
  assert.equal(measured["status"], "MEASURED");
  assert.equal((measured["sample"] as Record<string, unknown>)["plans"], 1);
  assert.equal((measured["metrics"] as Record<string, unknown>)["provider_tokens"], null);
  const invalidOperation = await fixture.client.call("ai_panic", { operation: "unknown_v2_operation" });
  assert.equal(errorCode(invalidOperation), "AI_PANIC_OPERATION_INVALID");
  const irrelevantArgument = await fixture.client.call("ai_panic", { operation: "stats", project, prompt: "must be refused" });
  assert.equal(errorCode(irrelevantArgument), "AI_PANIC_ARGUMENT_NOT_APPLICABLE");
});

function runAiPanicBrainBridgeScenario(t: TestContext, label: string, matchDispatchReference: boolean): { bridge: Record<string, unknown>; outcomes: Array<Record<string, unknown>>; policyVersion: number } {
  const dir = tempDir(`ai-panic-brain-${label}`);
  const root = join(dir, "project");
  mkdirSync(root, { recursive: true });
  const project = `ai-panic-brain-${label}-project`;
  const now = new Date("2026-11-10T00:00:00.000Z");
  let primary: Store | null = null;
  let experience: ExperienceStore | null = null;
  let aiPanic: AiPanicStore | null = null;
  const verificationId = "registered-verify-task-receipt";
  const adapter: AgentDispatchAdapter = {
    dispatch: (request) => {
      assert.ok(aiPanic);
      const profile = getAgentProfile(request.agent_id);
      claimTask(aiPanic, {
        plan_id: request.plan_id,
        task_id: request.task_id,
        agent_id: request.agent_id,
        prompt_hash: profile.prompt_hash,
      }, project);
      submitResult(aiPanic, {
        plan_id: request.plan_id,
        task_id: request.task_id,
        agent_id: request.agent_id,
        result: { summary: "fixture execution result", evidence: ["adapter receipt"], checks: [], changed_files: [], blockers: [] },
        checks: [],
        changed_files: [],
      }, project);
      return { accepted: true, started: true, executor_id: request.agent_id, receipt_id: `receipt:${request.task_id}` };
    },
    verify: () => ({ verified: true, verification_id: verificationId }),
  };
  aiPanic = openAiPanicStore({ path: join(dir, "ai-panic.sqlite"), dispatcher: adapter });
  const server = createServer({
    openStore: () => {
      primary ??= openMigratedStore({ path: join(dir, "blackbird.db") });
      return primary;
    },
    openExperienceStore: () => {
      experience ??= openExperienceStore({ root, path: join(dir, "experience.sqlite") });
      return experience;
    },
    openAiPanicStore: () => {
      assert.ok(aiPanic);
      return aiPanic;
    },
    defaultProject: project,
    root,
    now: () => now,
    log: () => undefined,
  });
  t.after(() => {
    server.close();
    primary?.close();
    experience?.close();
    aiPanic?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  let requestId = 0;
  const call = (name: string, args: Record<string, unknown>): Record<string, unknown> => {
    const responseText = server.handleLine(JSON.stringify({
      jsonrpc: "2.0",
      id: ++requestId,
      method: "tools/call",
      params: { name, arguments: args },
    }));
    assert.ok(responseText, `MCP ${name} call must return a response`);
    const response = JSON.parse(responseText) as JsonRpcResponse;
    assert.equal(response.error, undefined, `MCP ${name} must not return a JSON-RPC error`);
    assert.ok(response.result, `MCP ${name} must return a tool result`);
    const result = response.result as unknown as ToolResult;
    assert.notEqual(result.isError, true, `MCP ${name} tool result failed: ${JSON.stringify(result)}`);
    return payloadOf(result);
  };

  const analysis = call("ai_panic", {
    operation: "analyze_prompt",
    project,
    prompt: "Trace the implementation and verify the task result.",
  });
  const plan = call("ai_panic", {
    operation: "create_plan",
    project,
    analysis_id: analysis["analysis_id"],
  });
  const planId = String(plan["plan_id"]);
  const task = (plan["tasks"] as Array<Record<string, unknown>>).find((candidate) => candidate["status"] === "READY");
  assert.ok(task, "the fixture plan must have a ready task");
  const taskId = String(task["task_id"]);
  const agentId = String(task["owner_role"]);
  const taskText = "Trace implementation and verify the registered task result.";
  const investigationId = `investigation:${taskId}`;
  const recommendation = recommendExperienceStrategy({
    task: taskText,
    project,
    root,
    scope: "PROJECT",
    task_id: taskId,
    plan_id: planId,
    investigation_id: investigationId,
    session_id: "brain-session",
    agent_id: agentId,
    currentRevision: "1",
    now,
    db: primary?.db,
    policyDb: primary?.db,
    experienceStore: experience ?? undefined,
  });
  assert.equal(recommendation.status, "OK");
  const dispatch = call("ai_panic", { operation: "dispatch_task", project, plan_id: planId, task_id: taskId, agent_id: agentId });
  assert.equal(dispatch["real_execution"], true);
  const dispatchId = String(dispatch["dispatch_id"]);
  const trace = recordExperienceBrainObservation({
    task: taskText,
    project,
    root,
    scope: "PROJECT",
    recommendation_id: String(recommendation.recommendation_id),
    session_id: "brain-session",
    task_id: taskId,
    plan_id: planId,
    investigation_id: investigationId,
    agent_id: agentId,
    currentRevision: "1",
    actions: [
      { kind: "TOOL_USE", activity: "SOURCE_SEARCH", tool_use_id: `search:${taskId}`, provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true } },
      { kind: "TOOL_USE", activity: "SOURCE_READ", tool_use_id: matchDispatchReference ? dispatchId : `read:${taskId}`, provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true } },
    ],
    provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true },
    now,
    db: primary?.db,
    policyDb: primary?.db,
    experienceStore: experience ?? undefined,
  });
  assert.equal(trace.status, "RECORDED");
  const traceRow = primary!.db.prepare("SELECT actual_strategy FROM experience_brain_decision_traces WHERE trace_id=?").get(trace.trace_id) as { actual_strategy?: unknown } | undefined;
  assert.equal(traceRow?.actual_strategy, "CODE_TRACE");
  const verification = call("ai_panic", { operation: "verify_task", project, plan_id: planId, task_id: taskId, agent_id: agentId });
  assert.equal(verification["state"], "VERIFIED");
  const bridge = verification["brain_evidence_bridge"] as Record<string, unknown>;

  const rows = new DatabaseSync(join(dir, "blackbird.db"));
  try {
    const outcomes = rows.prepare("SELECT strategy,accepted,applied,reason FROM experience_brain_outcomes WHERE project=?").all(project) as Array<Record<string, unknown>>;
    const policy = rows.prepare("SELECT policy_version FROM experience_brain_policies WHERE scope='PROJECT' AND project=?").get(project) as { policy_version?: unknown } | undefined;
    return { bridge, outcomes, policyVersion: Number(policy?.policy_version ?? 0) };
  } finally {
    rows.close();
  }
}

test("AI Panic verify_task credits Brain only when verification dispatch matches a supporting action", (t) => {
  const linked = runAiPanicBrainBridgeScenario(t, "linked", true);
  assert.equal(linked.bridge["status"], "LINKED", "the registered dispatch reference in the observed action must link the verification outcome");
  const accepted = linked.outcomes.filter((outcome) => Number(outcome["accepted"]) === 1);
  assert.equal(accepted.length, 1, "the exact dispatch-linked verification must create one accepted Brain outcome");
  assert.equal(accepted[0]?.["strategy"], "CODE_TRACE", "the linked outcome must credit the observed strategy");
  assert.equal(linked.policyVersion, 0, "one linked sample remains queued below the existing batch threshold");

  const unlinked = runAiPanicBrainBridgeScenario(t, "unlinked", false);
  assert.equal(unlinked.bridge["status"], "NOT_LINKED", "task-level verification must not be credited to unrelated action references");
  assert.match(String(unlinked.bridge["reason"] ?? ""), /action|support|link/iu);
  assert.equal(unlinked.outcomes.filter((outcome) => Number(outcome["accepted"]) === 1).length, 0, "unlinked verification must not persist an accepted Brain learning outcome");
  assert.equal(unlinked.policyVersion, 0, "unlinked verification must not advance Policy");
});
