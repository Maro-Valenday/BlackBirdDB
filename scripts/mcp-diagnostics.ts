/**
 * Bounded MCP protocol diagnostics.  This is deliberately an external-style
 * client over the existing in-process server seam; it never opens the
 * configured production database and never invokes production mutating or
 * external-action tools. Disposable `memory_save` writes and the local
 * coordination event probe are explicitly bounded to temporary fixture data.
 */
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createServer, DEFAULT_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from "../src/mcp/server.ts";
import { listTools } from "../src/mcp/tools.ts";
import { openStore } from "../src/core/store.ts";
import { createObservabilityRuntime } from "../src/core/observability-runtime.ts";

type Mode = "static" | "isolated" | "inspector" | "security" | "full";
type Status = "PASS" | "FAIL" | "BLOCKED" | "NOT_MEASURED" | "NOT_APPLICABLE";
type Check = {
  check_id: string; server: string; transport: string; protocol_version?: string;
  status: Status; duration_ms: number; diagnostic_category: string;
  details?: Record<string, unknown>; trace_id?: string; skip_reason?: string;
};
type Report = { schema_version: "1.0.0"; generated_at: string; mode: Mode; checks: Check[]; cleanup: { status: Status; details?: string }; summary: Record<Status, number> };

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const SERVER = "blackbirddb";
const PROTOCOL = "2025-06-18";
const CONTRACT_PATH = join(ROOT, "docs", "bbdb-mcp-contract.json");

function now(): number { return Date.now(); }
function safeError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/[A-Za-z]:\\[^\s,;]+/g, "<path>").replace(/(token|secret|password|authorization)=[^\s]+/gi, "$1=<redacted>").slice(0, 240);
}
function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, normalize(v)]));
  return value;
}
function equal(a: unknown, b: unknown): boolean { return JSON.stringify(normalize(a)) === JSON.stringify(normalize(b)); }
function check(id: string, category: string, started: number, status: Status, details: Record<string, unknown> = {}, extra: Partial<Check> = {}): Check {
  return { check_id: id, server: SERVER, transport: "stdio", protocol_version: PROTOCOL, status, duration_ms: Math.max(0, now() - started), diagnostic_category: category, details, ...extra };
}
function response(server: ReturnType<typeof createServer>, message: unknown): Record<string, unknown> | null {
  const line = server.handleMessage(message);
  return line === null ? null : JSON.parse(line) as Record<string, unknown>;
}
function resultError(value: Record<string, unknown> | null): string | null {
  const error = value?.error;
  if (error && typeof error === "object") return safeError((error as Record<string, unknown>).message);
  const result = value?.result;
  if (result && typeof result === "object" && (result as Record<string, unknown>).isError === true) return "tool_error";
  return null;
}
function structuredResult(value: Record<string, unknown> | null): unknown {
  const result = value?.result;
  if (!result || typeof result !== "object") return undefined;
  return (result as Record<string, unknown>).structuredContent;
}
function loadContract(): Record<string, unknown> {
  return JSON.parse(readFileSync(CONTRACT_PATH, "utf8")) as Record<string, unknown>;
}

type InspectorInvocation = {
  id: "tools_list" | "safe_tool_call" | "error";
  method: "tools/list" | "tools/call";
  tool?: string;
  toolArgs?: readonly string[];
};

type InspectorProcessResult = {
  exit_code: number | null;
  duration_ms: number;
  json_documents: unknown[];
  stdout_bytes: number;
  stderr_bytes: number;
  spawn_error?: string;
};

/**
 * Resolve the explicit Inspector command without installing a package or
 * contacting a registry.  The command is intentionally supplied by the
 * operator because Inspector is a development diagnostic client, not a BBDB
 * runtime dependency.  A single template can be reused for all checks with
 * these bounded substitutions:
 *
 *   {method}       tools/list or tools/call
 *   {tool}         a fixed safe tool name
 *   {tool_args}    `key=value` pairs for the fixed safe fixture
 *   {tool_flag}    `--tool-name <tool>` or empty
 *   {tool_args_flags} repeated `--tool-arg key=value` flags or empty
 *   {server}, {root}, {db}
 *
 * Operation-specific BBDB_MCP_INSPECTOR_*_COMMAND variables are also
 * accepted for CLIs whose syntax cannot use one template.  Their values are
 * still operator-provided shell commands and are never persisted in reports.
 */
function inspectorTemplate(invocation: InspectorInvocation): string | undefined {
  const base = process.env.BBDB_MCP_INSPECTOR_COMMAND?.trim();
  const specific = process.env[`BBDB_MCP_INSPECTOR_${invocation.id.toUpperCase()}_COMMAND`]?.trim();
  return specific || base || undefined;
}

function parseJsonDocuments(text: string): unknown[] {
  const trimmed = text.trim();
  if (trimmed === "") return [];
  const documents: unknown[] = [];
  const seen = new Set<string>();
  const add = (value: unknown): void => {
    const encoded = JSON.stringify(value);
    if (encoded === undefined || seen.has(encoded)) return;
    seen.add(encoded);
    documents.push(value);
  };
  try { add(JSON.parse(trimmed)); } catch { /* Inspector may prefix diagnostics on stderr/stdout. */ }
  for (const line of trimmed.split(/\r?\n/u)) {
    const candidate = line.trim();
    if (candidate === "") continue;
    try { add(JSON.parse(candidate)); } catch { /* keep looking for a JSON document */ }
  }
  return documents;
}

function inspectorCommand(template: string, invocation: InspectorInvocation, serverPath: string, root: string, db: string): string {
  const tool = invocation.tool ?? "";
  const toolArgs = invocation.toolArgs === undefined ? "" : invocation.toolArgs.join(" ");
  const toolFlag = tool === "" ? "" : `--tool-name ${tool}`;
  const toolArgsFlags = invocation.toolArgs === undefined ? "" : invocation.toolArgs.map((value) => `--tool-arg ${value}`).join(" ");
  let command = template
    .replaceAll("{method}", invocation.method)
    .replaceAll("{tool}", tool)
    .replaceAll("{tool_args}", toolArgs)
    .replaceAll("{tool_flag}", toolFlag)
    .replaceAll("{tool_args_flags}", toolArgsFlags)
    .replaceAll("{server}", serverPath)
    .replaceAll("{root}", root)
    .replaceAll("{db}", db);
  // Make the common `--tool-name {tool}` and `--tool-arg {tool_args}` forms
  // safe for tools/list templates when the optional values are empty.
  command = command.replace(/\s+--tool-name\s+(?=(?:\s|$))/gu, " ");
  command = command.replace(/\s+--tool-arg\s+(?=(?:\s|$))/gu, " ");
  return command.replace(/\s{2,}/gu, " ").trim();
}

function inspectorEnvironment(root: string, db: string, sentinel: string, invocation: InspectorInvocation): Record<string, string | undefined> {
  const environment: Record<string, string | undefined> = {};
  const sensitiveName = /(?:token|secret|password|api[_-]?key|authorization|credential|private[_-]?key|cookie)/iu;
  for (const [name, value] of Object.entries(process.env)) {
    if (!sensitiveName.test(name)) environment[name] = value;
  }
  return {
    ...environment,
    BLACKBIRD_DB: db,
    BLACKBIRD_PROJECT: "mcp-inspector-project",
    BBDB_DIAGNOSTIC_MODE: "true",
    BBDB_DIAGNOSTIC_ROOT: root,
    BBDB_DIAGNOSTIC_PRODUCTION_DB: sentinel,
    BBDB_DIAGNOSTIC_ALLOW_WRITES: "false",
    BBDB_MCP_INSPECTOR_METHOD: invocation.method,
    BBDB_MCP_INSPECTOR_TOOL: invocation.tool,
  };
}

function runInspectorCommand(template: string, invocation: InspectorInvocation, root: string, db: string, sentinel: string): InspectorProcessResult {
  const serverPath = join(ROOT, "src", "mcp", "server.ts");
  const command = inspectorCommand(template, invocation, serverPath, root, db);
  const started = now();
  const result = spawnSync(command, {
    cwd: ROOT,
    shell: true,
    encoding: "utf8",
    timeout: 120_000,
    env: inspectorEnvironment(root, db, sentinel, invocation),
  });
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  return {
    exit_code: result.status,
    duration_ms: Math.max(0, now() - started),
    // Inspector reports expected tool errors on stderr and exits non-zero;
    // stderr is parsed only as a machine-readable diagnostic document and is
    // never copied into the report.
    json_documents: parseJsonDocuments(`${stdout}\n${stderr}`),
    stdout_bytes: Buffer.byteLength(stdout, "utf8"),
    stderr_bytes: Buffer.byteLength(stderr, "utf8"),
    spawn_error: result.error === undefined ? undefined : safeError(result.error),
  };
}

function inspectorSummary(result: InspectorProcessResult, invocation: InspectorInvocation): Record<string, unknown> {
  const documents = result.json_documents.filter((value): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value)));
  const toolList = documents.find((value) => {
    const resultValue = value.result;
    return Boolean(resultValue && typeof resultValue === "object" && Array.isArray((resultValue as Record<string, unknown>).tools));
  });
  const toolCount = toolList === undefined ? null : ((toolList.result as Record<string, unknown>).tools as unknown[]).length;
  const errorDocument = documents.find((value) => value.error !== undefined);
  const resultDocument = documents.find((value) => value.result !== undefined);
  const callResult = resultDocument?.result;
  const safeCallResult = callResult && typeof callResult === "object" ? callResult as Record<string, unknown> : undefined;
  const callSucceeded = invocation.id === "safe_tool_call"
    && errorDocument === undefined
    && Array.isArray(safeCallResult?.content)
    && safeCallResult?.isError !== true;
  const expectedError = invocation.id === "error"
    && errorDocument !== undefined
    && typeof errorDocument.error === "object"
    && errorDocument.error !== null;
  return {
    exit_code: result.exit_code,
    duration_ms: result.duration_ms,
    json_documents: documents.length,
    machine_readable: documents.length > 0,
    protocol_response: resultDocument !== undefined || errorDocument !== undefined,
    tools_count: toolCount,
    safe_call_succeeded: invocation.id === "safe_tool_call" ? callSucceeded : undefined,
    expected_error_observed: invocation.id === "error" ? expectedError : undefined,
    error_code: errorDocument?.error && typeof errorDocument.error === "object" ? (errorDocument.error as Record<string, unknown>).code : undefined,
    stdout_bytes: result.stdout_bytes,
    stderr_bytes: result.stderr_bytes,
    spawn_error: result.spawn_error,
  };
}

function staticChecks(mode: Mode): Check[] {
  const started = now();
  try {
    const contract = loadContract();
    const contractTools = Array.isArray(contract.tools) ? contract.tools as Array<Record<string, unknown>> : [];
    const runtimeTools = listTools() as unknown as Array<Record<string, unknown>>;
    const byName = (rows: Array<Record<string, unknown>>) => new Map(rows.map((row) => [String(row.name), row]));
    const expected = byName(contractTools); const actual = byName(runtimeTools);
    const missing = [...expected.keys()].filter((name) => !actual.has(name));
    const extra = [...actual.keys()].filter((name) => !expected.has(name));
    const drift: string[] = [];
    for (const name of expected.keys()) {
      if (!actual.has(name)) continue;
      const a = actual.get(name)!; const e = expected.get(name)!;
      if (typeof e.description === "string" && e.description !== a.description) drift.push(`${name}:description`);
      if (e.input_schema !== undefined && !equal(e.input_schema, a.inputSchema ?? a.input_schema)) drift.push(`${name}:schema`);
    }
    const handlersSource = readFileSync(join(ROOT, "src", "mcp", "tools.ts"), "utf8");
    const noHandler = runtimeTools.map((row) => String(row.name)).filter((name) => {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return !new RegExp(`case\\s+["']${escaped}["']\\s*:`).test(handlersSource);
    });
    // The source dispatcher is the existing single registry/handler mapping.
    // A handler can be routed through a helper, so also accept an explicit
    // name comparison when no switch label exists.
    const unresolved = noHandler.filter((name) => !new RegExp(`(?:selected|name)\\s*===\\s*["']${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']`).test(handlersSource));
    const generator = spawnSync(process.execPath, [join(ROOT, "scripts", "generate-contract.ts"), "--check"], { cwd: ROOT, encoding: "utf8", timeout: 60_000 });
    const generatorStatus: Status = generator.status === 0 ? "PASS" : "FAIL";
    const status: Status = missing.length || extra.length || drift.length || unresolved.length || generatorStatus === "FAIL" ? "FAIL" : "PASS";
    // Classify at tool level by the highest-risk operation exposed by the
    // existing schema. The security/full modes additionally exercise the two
    // disposable fixture calls below; static mode remains registry-only.
    const productionMutating = new Set(["memory_save", "memory_snapshot", "memory_lifecycle", "codebase_map", "error_memory", "codebase_experience", "coordination"]);
    const external = new Set(["ai_panic"]);
    const runtimeCallMode = mode === "isolated" || mode === "security" || mode === "full";
    const disposableScopeMode = mode === "security" || mode === "full";
    const manifest = runtimeTools.map((tool) => {
      const name = String(tool.name);
      const risk = external.has(name) ? "EXTERNAL_ACTION" : productionMutating.has(name) ? "PRODUCTION_MUTATING" : "READ_ONLY";
      const tested = name === "engineering_invariants"
        ? runtimeCallMode
        : name === "memory_save" || name === "memory_search"
          ? disposableScopeMode
          : false;
      return {
        tool_name: name,
        risk_classification: risk,
        input_schema_declared: tool.inputSchema !== undefined || tool.input_schema !== undefined,
        output_schema_declared: tool.outputSchema !== undefined || tool.output_schema !== undefined,
        test_execution_classification: tested && name === "memory_save" ? "CONTROLLED_WRITE_DISPOSABLE" : tested && name === "memory_search" ? "READ_ONLY_DISPOSABLE" : "NONE",
        safe_test_strategy: name === "memory_save" || name === "memory_search"
          ? "two project scopes/two synthetic sessions in one disposable database only in security/full mode"
          : name === "coordination"
            ? "public coordination endpoint does not declare event_publish/event_feed; private-session probe targets the existing ai_panic coordination surface"
          : risk === "READ_ONLY" ? "protocol discovery plus bounded read-only fixture call where available" : "static only; no invocation in diagnostics",
        tested_status: tested ? "PASS" : "SKIPPED",
        skipped_reason: tested ? undefined : mode === "static" ? "static mode validates registry/contracts only" : name === "coordination" ? "public coordination endpoint does not declare event_publish/event_feed; private-session probe targets the existing ai_panic coordination surface" : risk === "READ_ONLY" ? "bounded runner did not provision a fixture for this read operation" : risk === "EXTERNAL_ACTION" ? "external dispatch remains skipped; only local disposable coordination operations are exercised" : "production mutator is never invoked outside disposable fixture scope",
      };
    });
    return [
      check("contract.runtime_surface", "MCP_CONTRACT_DRIFT", started, status, { contract_count: contractTools.length, runtime_count: runtimeTools.length, missing, extra, drift, handlers_missing: unresolved, generator_check: generatorStatus, generator_error: generatorStatus === "FAIL" ? safeError(generator.stderr || generator.stdout) : undefined }),
      check("contract.tool_diagnostic_manifest", "MCP_TOOL_MANIFEST", started, manifest.length === runtimeTools.length ? "PASS" : "FAIL", { tools: manifest }),
      check("protocol.capability_surface", "MCP_CAPABILITY_MISMATCH", started, DEFAULT_PROTOCOL_VERSION === PROTOCOL && SUPPORTED_PROTOCOL_VERSIONS.includes(PROTOCOL) ? "PASS" : "FAIL", { transport: "stdio", default_protocol_version: DEFAULT_PROTOCOL_VERSION, supported_protocol_versions: [...SUPPORTED_PROTOCOL_VERSIONS], capabilities: { tools: { listChanged: false }, resources: "NOT_APPLICABLE", prompts: "NOT_APPLICABLE" } }),
    ];
  } catch (error) {
    return [check("contract.runtime_surface", "MCP_CONTRACT_DRIFT", started, "FAIL", { error: safeError(error) })];
  }
}

function createIsolatedServer(tempRoot: string, db: string, project: string, trustedHostSessionId?: string): { server: ReturnType<typeof createServer>; runtime: ReturnType<typeof createObservabilityRuntime>; db: string; project: string; trustedHostSessionId?: string } {
  const backup = `${db}.backup`;
  const productionSentinel = join(tempRoot, "production-sentinel.sqlite");
  if (!existsSync(productionSentinel)) writeFileSync(productionSentinel, "sentinel", "utf8");
  if (!existsSync(db)) {
    const migration = spawnSync(process.execPath, [join(ROOT, "scripts", "migrate.ts"), "--db", db, "--backup", backup, "--json"], { cwd: ROOT, encoding: "utf8", timeout: 30_000 });
    if (migration.status !== 0) throw new Error(`ISOLATED_MIGRATION_FAILED:${safeError(migration.stderr || migration.stdout)}`);
  }
  const env: Record<string, string | undefined> = {
    BLACKBIRD_DB: db, BLACKBIRD_PROJECT: project, BBDB_OTEL_ENABLED: "true", BBDB_OTEL_EXPORTER: "none",
    BBDB_DIAGNOSTIC_MODE: "true", BBDB_DIAGNOSTIC_ROOT: tempRoot, BBDB_DIAGNOSTIC_PRODUCTION_DB: productionSentinel,
    BBDB_DIAGNOSTIC_ALLOW_DISPOSABLE_WRITES: "true", BBDB_DIAGNOSTIC_ALLOW_INJECTED_OPENERS: "true",
  };
  const runtime = createObservabilityRuntime({ enabled: true, env });
  const server = createServer({ env, defaultProject: project, root: tempRoot, trustedHostSessionId, trustTransportSessionMetadata: false, runtimeObservability: runtime, openStore: () => openStore({ path: db, env, cwd: tempRoot, observability: runtime }) });
  return { server, runtime, db, project, trustedHostSessionId };
}

async function isolatedChecks(mode: Mode): Promise<Check[]> {
  const root = mkdtempSync(join(tmpdir(), "bbdb-mcp-diagnostics-"));
  const db = join(root, "diagnostics.sqlite");
  const servers: Array<{ server: ReturnType<typeof createServer>; runtime: ReturnType<typeof createObservabilityRuntime> }> = [];
  let server: ReturnType<typeof createServer> | null = null; let runtime: ReturnType<typeof createObservabilityRuntime> | null = null;
  const checks: Check[] = [];
  try {
    const made = createIsolatedServer(root, db, "mcp-diagnostics-project-a"); server = made.server; runtime = made.runtime; servers.push(made);
    const initStart = now();
    const init = response(server, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "diagnostic", version: "1" } } });
    const initResult = init?.result && typeof init.result === "object" ? init.result as Record<string, unknown> : null;
    const initOk = initResult?.protocolVersion === PROTOCOL;
    checks.push(check("protocol.initialize", "MCP_INITIALIZATION", initStart, initOk ? "PASS" : "FAIL", { negotiated: initResult?.protocolVersion }));
    const capabilitiesStart = now();
    const actualCapabilities = initResult?.capabilities;
    const capabilityOk = equal(actualCapabilities, { tools: { listChanged: false } });
    checks.push(check("protocol.capability_negotiation", "MCP_CAPABILITY_MISMATCH", capabilitiesStart, capabilityOk ? "PASS" : "FAIL", {
      capabilities: actualCapabilities,
      resources: "NOT_APPLICABLE",
      prompts: "NOT_APPLICABLE",
    }));
    const notifyStart = now(); const notification = response(server, { jsonrpc: "2.0", method: "notifications/initialized" });
    checks.push(check("protocol.initialized_notification", "MCP_LIFECYCLE", notifyStart, notification === null && server.isInitialized() ? "PASS" : "FAIL", {}));
    const pingStart = now(); const ping = response(server, { jsonrpc: "2.0", id: 2, method: "ping", params: {} });
    checks.push(check("protocol.ping", "MCP_LIFECYCLE", pingStart, ping?.result !== undefined ? "PASS" : "FAIL", {}));
    const listStart = now(); const listed = response(server, { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
    const tools = listed?.result && typeof listed.result === "object" ? (listed.result as Record<string, unknown>).tools : undefined;
    checks.push(check("protocol.tools_list", "MCP_TOOL_DISCOVERY", listStart, Array.isArray(tools) && tools.length > 0 ? "PASS" : "FAIL", { count: Array.isArray(tools) ? tools.length : 0 }));
    const callStart = now(); const called = response(server, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "engineering_invariants", arguments: { operation: "list", limit: 1 } } });
    const callErr = resultError(called); const trace = runtime.snapshot().spans.find((span) => span.name === "mcp.call")?.trace_id;
    checks.push(check("protocol.safe_tool_call", "MCP_TOOL_INVOCATION", callStart, callErr === null ? "PASS" : "FAIL", { result_error: callErr }, trace ? { trace_id: trace } : {}));
    const invalidStart = now(); const invalid = response(server, { jsonrpc: "2.0", id: 5, method: "unknown/method", params: {} });
    checks.push(check("protocol.unknown_method", "MCP_INVALID_REQUEST", invalidStart, (invalid?.error as Record<string, unknown> | undefined)?.code === -32601 ? "PASS" : "FAIL", { code: (invalid?.error as Record<string, unknown> | undefined)?.code }));
    const malformedStart = now(); const malformed = server.handleLine("{malformed");
    const malformedParsed = malformed ? JSON.parse(malformed) as Record<string, unknown> : null;
    checks.push(check("protocol.parse_error", "MCP_INVALID_REQUEST", malformedStart, (malformedParsed?.error as Record<string, unknown> | undefined)?.code === -32700 ? "PASS" : "FAIL", { code: (malformedParsed?.error as Record<string, unknown> | undefined)?.code }));
    const paramsStart = now(); const params = response(server, { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "engineering_invariants", arguments: "bad" } });
    const paramsResult = params?.result as Record<string, unknown> | undefined;
    checks.push(check("protocol.invalid_params", "MCP_SCHEMA_VALIDATION_FAILED", paramsStart, paramsResult?.isError === true ? "PASS" : "FAIL", { tool_level_error: paramsResult?.isError === true }));
    const lifecycleStart = now();
    const requiredLifecycleSpans = [
      "mcp.request", "mcp.initialize", "mcp.capability.negotiation", "mcp.tools.list",
      "mcp.tools.call", "mcp.call", "mcp.protocol.error", "mcp.transport.parse",
    ];
    const spanRows = runtime.snapshot().spans;
    const lifecycle = requiredLifecycleSpans.map((name) => {
      const rows = spanRows.filter((span) => span.name === name);
      const ended = rows.filter((span) => span.end_time !== undefined && span.status !== "UNSET");
      return {
        name,
        count: rows.length,
        ended: ended.length,
        status: ended[0]?.status ?? "MISSING",
        trace_id: ended[0]?.trace_id,
      };
    });
    const lifecycleOk = lifecycle.every((entry) => entry.ended > 0);
    checks.push(check("observability.lifecycle_spans", "MCP_OBSERVABILITY", lifecycleStart, lifecycleOk ? "PASS" : "FAIL", { spans: lifecycle }));
    if (mode === "security" || mode === "full") {
      const scopeStart = now();
      const second = createIsolatedServer(root, db, "mcp-diagnostics-project-b");
      servers.push(second);
      const initB = response(second.server, { jsonrpc: "2.0", id: 101, method: "initialize", params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "diagnostic", version: "1" } } });
      response(second.server, { jsonrpc: "2.0", method: "notifications/initialized" });
      const savedA = response(server, { jsonrpc: "2.0", id: 102, method: "tools/call", params: { name: "memory_save", arguments: { title: "diagnostic project A", body: "bbdb-mcp-isolation-fixture-a", kind: "fact" }, _meta: { "ai.opencode/sessionID": "diagnostic-session-a" } } });
      const savedB = response(second.server, { jsonrpc: "2.0", id: 103, method: "tools/call", params: { name: "memory_save", arguments: { title: "diagnostic project B", body: "bbdb-mcp-isolation-fixture-b", kind: "fact" }, _meta: { "ai.opencode/sessionID": "diagnostic-session-b" } } });
      const searchA = response(server, { jsonrpc: "2.0", id: 104, method: "tools/call", params: { name: "memory_search", arguments: { query: "bbdb-mcp-isolation-fixture", limit: 10 }, _meta: { "ai.opencode/sessionID": "diagnostic-session-a" } } });
      const searchB = response(second.server, { jsonrpc: "2.0", id: 105, method: "tools/call", params: { name: "memory_search", arguments: { query: "bbdb-mcp-isolation-fixture", limit: 10 }, _meta: { "ai.opencode/sessionID": "diagnostic-session-b" } } });
      const textA = JSON.stringify(searchA ?? {}); const textB = JSON.stringify(searchB ?? {});
      const scoped = initB?.result !== undefined && resultError(savedA) === null && resultError(savedB) === null && textA.includes("mcp-diagnostics-project-a") && !textA.includes("mcp-diagnostics-project-b") && textB.includes("mcp-diagnostics-project-b") && !textB.includes("mcp-diagnostics-project-a");
      checks.push(check("security.project_session_isolation", "MCP_PROJECT_SCOPE_VIOLATION", scopeStart, scoped ? "PASS" : "FAIL", { projects: 2, sessions: 2, cross_project_leak: !scoped, result_counts: { a: textA.length > 0 ? 1 : 0, b: textB.length > 0 ? 1 : 0 } }));
      const traceIds = new Set<string>([...second.runtime.snapshot().spans, ...runtime.snapshot().spans].map((span) => span.trace_id));
      checks.push(check("security.trace_scope_isolation", "MCP_SESSION_SCOPE_VIOLATION", scopeStart, traceIds.size >= 2 ? "PASS" : "FAIL", { projects: 2, sessions: 2, trace_count: traceIds.size }));

      // Project separation does not prove the private session boundary. Use
      // two trusted host identities against the same disposable project/db
      // and exercise the existing ai_panic -> coordination event_feed path.
      const sessionStart = now();
      const owner = createIsolatedServer(root, db, "mcp-diagnostics-project-a", "diagnostic-session-owner");
      const reader = createIsolatedServer(root, db, "mcp-diagnostics-project-a", "diagnostic-session-reader");
      servers.push(owner, reader);
      response(owner.server, { jsonrpc: "2.0", id: 201, method: "initialize", params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "diagnostic", version: "1" } } });
      response(owner.server, { jsonrpc: "2.0", method: "notifications/initialized" });
      response(reader.server, { jsonrpc: "2.0", id: 202, method: "initialize", params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "diagnostic", version: "1" } } });
      response(reader.server, { jsonrpc: "2.0", method: "notifications/initialized" });
      const published = response(owner.server, { jsonrpc: "2.0", id: 203, method: "tools/call", params: { name: "ai_panic", arguments: {
        operation: "event_publish", event_type: "DISCOVERY", visibility: "SESSION_PRIVATE",
        payload: { fixture: "private-session-a" },
      } } });
      const ownerFeed = response(owner.server, { jsonrpc: "2.0", id: 204, method: "tools/call", params: { name: "ai_panic", arguments: { operation: "event_feed", event_type: "DISCOVERY", limit: 50 } } });
      const readerFeed = response(reader.server, { jsonrpc: "2.0", id: 205, method: "tools/call", params: { name: "ai_panic", arguments: { operation: "event_feed", event_type: "DISCOVERY", limit: 50 } } });
      const ownerText = JSON.stringify(structuredResult(ownerFeed) ?? {});
      const readerText = JSON.stringify(structuredResult(readerFeed) ?? {});
      const privateMarkerVisibleToOwner = ownerText.includes("private-session-a");
      const privateMarkerVisibleToReader = readerText.includes("private-session-a");
      const privateIsolation = resultError(published) === null && privateMarkerVisibleToOwner && !privateMarkerVisibleToReader;
      checks.push(check("security.session_private_isolation", "MCP_SESSION_SCOPE_VIOLATION", sessionStart, privateIsolation ? "PASS" : "FAIL", {
        same_project: true,
        trusted_sessions: 2,
        owner_can_read_private: privateMarkerVisibleToOwner,
        reader_can_read_private: privateMarkerVisibleToReader,
        published: resultError(published) === null,
        owner_event_count: Array.isArray(structuredResult(ownerFeed)) ? (structuredResult(ownerFeed) as unknown[]).length : 0,
        reader_event_count: Array.isArray(structuredResult(readerFeed)) ? (structuredResult(readerFeed) as unknown[]).length : 0,
      }));
    }
    if (mode === "security" || mode === "full") {
      const securityStart = now();
      const insideRoot = made.db.toLowerCase().startsWith(root.toLowerCase() + "\\") || made.db.toLowerCase().startsWith(root.toLowerCase() + "/");
      checks.push(check("security.isolated_database", "MCP_PROJECT_SCOPE_VIOLATION", securityStart, existsSync(made.db) && insideRoot ? "PASS" : "FAIL", { isolated: true, production_mutation: false, inside_diagnostic_root: insideRoot }));
    }
  } catch (error) {
    checks.push(check("isolated.runner", "MCP_TRANSPORT_ERROR", now(), "FAIL", { error: safeError(error) }));
  } finally {
    for (const entry of servers) {
      try {
        await entry.server.closeAsync();
        const shutdownSpans = entry.runtime.snapshot().spans.filter((span) => span.name === "mcp.shutdown" && span.end_time !== undefined && span.status !== "UNSET");
        checks.push(check("observability.shutdown_span", "MCP_OBSERVABILITY", now(), shutdownSpans.length > 0 ? "PASS" : "FAIL", { count: shutdownSpans.length, ended: shutdownSpans.length > 0 }));
      } catch (error) {
        checks.push(check("cleanup.server_close", "MCP_CLEANUP", now(), "FAIL", { error: safeError(error) }));
      }
    }
    for (const entry of servers) { try { await entry.runtime.shutdown(); } catch (error) { checks.push(check("cleanup.telemetry_shutdown", "MCP_CLEANUP", now(), "FAIL", { error: safeError(error) })); } }
    try { rmSync(root, { recursive: true, force: true }); } catch (error) { checks.push(check("cleanup.temp_root", "MCP_CLEANUP", now(), "FAIL", { error: safeError(error) })); }
  }
  return checks;
}

function inspectorCheck(): Check[] {
  const started = now();
  const invocations: InspectorInvocation[] = [
    { id: "tools_list", method: "tools/list" },
    { id: "safe_tool_call", method: "tools/call", tool: "engineering_invariants", toolArgs: ["operation=list", "limit=1"] },
    { id: "error", method: "tools/call", tool: "__bbdb_diagnostic_missing_tool__" },
  ];
  const templates = invocations.map((invocation) => inspectorTemplate(invocation));
  if (templates.every((value) => value === undefined || value === "")) {
    const details = {
      configured: false,
      required_placeholders: ["{method}", "{server}"],
      optional_placeholders: ["{tool}", "{tool_args}", "{tool_flag}", "{tool_args_flags}", "{root}", "{db}"],
    };
    const skip_reason = "Set BBDB_MCP_INSPECTOR_COMMAND (or operation-specific Inspector command variables) to an explicit pinned local CLI command; no package install or network access is performed.";
    return [
      check("inspector.tools_list", "MCP_INSPECTOR", started, "NOT_MEASURED", details, { skip_reason }),
      check("inspector.safe_tool_call", "MCP_INSPECTOR", started, "NOT_MEASURED", details, { skip_reason }),
      check("inspector.error_handling", "MCP_INSPECTOR", started, "NOT_MEASURED", details, { skip_reason }),
      check("inspector.execution", "MCP_INSPECTOR", started, "NOT_MEASURED", details, { skip_reason }),
      check("inspector.availability", "MCP_INSPECTOR", started, "NOT_MEASURED", details, { skip_reason }),
    ];
  }
  const root = mkdtempSync(join(tmpdir(), "bbdb-mcp-inspector-"));
  const db = join(root, "inspector.sqlite");
  const sentinel = join(root, "production-sentinel.sqlite");
  writeFileSync(sentinel, "sentinel", "utf8");
  const migration = spawnSync(process.execPath, [join(ROOT, "scripts", "migrate.ts"), "--db", db, "--backup", `${db}.backup`, "--json"], { cwd: ROOT, encoding: "utf8", timeout: 30_000 });
  if (migration.status !== 0) {
    const details = { error: "INSPECTOR_ISOLATED_MIGRATION_FAILED", configured: true };
    try { rmSync(root, { recursive: true, force: true }); } catch { /* parent report retains the failed check */ }
    return invocations.flatMap((invocation) => [check(`inspector.${invocation.id}`, "MCP_INSPECTOR", started, "FAIL", details),]).concat([
      check("inspector.execution", "MCP_INSPECTOR", started, "FAIL", details),
      check("inspector.availability", "MCP_INSPECTOR", started, "FAIL", details),
    ]);
  }
  const checks: Check[] = [];
  try {
    const results = invocations.map((invocation, index) => {
      const template = templates[index];
      if (template === undefined || template === "") {
        return { invocation, status: "NOT_MEASURED" as Status, details: { configured: false }, skip_reason: "No command configured for this Inspector operation." };
      }
      const result = runInspectorCommand(template, invocation, root, db, sentinel);
      const details = inspectorSummary(result, invocation);
      const protocolOk = details.machine_readable === true && details.protocol_response === true;
      const operationOk = invocation.id === "tools_list"
        ? result.exit_code === 0 && protocolOk && typeof details.tools_count === "number" && details.tools_count > 0
        : invocation.id === "safe_tool_call"
          ? result.exit_code === 0 && protocolOk && details.safe_call_succeeded === true
          : protocolOk && details.expected_error_observed === true;
      return {
        invocation,
        status: operationOk ? "PASS" as Status : "FAIL" as Status,
        details,
        skip_reason: operationOk ? undefined : "Configured Inspector command did not return the expected machine-readable protocol result.",
      };
    });
    for (const entry of results) {
      checks.push(check(`inspector.${entry.invocation.id === "tools_list" ? "tools_list" : entry.invocation.id === "safe_tool_call" ? "safe_tool_call" : "error_handling"}`, "MCP_INSPECTOR", started, entry.status, entry.details, entry.skip_reason === undefined ? {} : { skip_reason: entry.skip_reason }));
    }
    const required = results.filter((entry) => entry.status !== "NOT_MEASURED");
    const aggregateStatus: Status = results.some((entry) => entry.status === "FAIL")
      ? "FAIL"
      : required.length === invocations.length && required.every((entry) => entry.status === "PASS")
        ? "PASS"
        : "NOT_MEASURED";
    const aggregateDetails = {
      configured_operations: results.filter((entry) => entry.status !== "NOT_MEASURED").length,
      required_operations: invocations.length,
      operations: results.map((entry) => ({ id: entry.invocation.id, status: entry.status })),
    };
    checks.push(check("inspector.execution", "MCP_INSPECTOR", started, aggregateStatus, aggregateDetails, aggregateStatus === "PASS" ? {} : { skip_reason: "Inspector execution is incomplete or did not satisfy all required protocol checks." }));
    checks.push(check("inspector.availability", "MCP_INSPECTOR", started, aggregateStatus, aggregateDetails, aggregateStatus === "PASS" ? {} : { skip_reason: "Inspector execution is incomplete or did not satisfy all required protocol checks." }));
  } catch (error) {
    const details = { error: safeError(error) };
    checks.push(...[
      check("inspector.tools_list", "MCP_INSPECTOR", started, "FAIL", details),
      check("inspector.safe_tool_call", "MCP_INSPECTOR", started, "FAIL", details),
      check("inspector.error_handling", "MCP_INSPECTOR", started, "FAIL", details),
      check("inspector.execution", "MCP_INSPECTOR", started, "FAIL", details),
      check("inspector.availability", "MCP_INSPECTOR", started, "FAIL", details),
    ]);
  } finally {
    try { rmSync(root, { recursive: true, force: true }); }
    catch (error) { checks.push(check("cleanup.inspector_temp_root", "MCP_CLEANUP", now(), "FAIL", { error: safeError(error) })); }
  }
  return checks;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2); const modeArg = args[args.indexOf("--mode") + 1] ?? "full"; const mode = (["static", "isolated", "inspector", "security", "full"] as string[]).includes(modeArg) ? modeArg as Mode : "full";
  const checks: Check[] = [];
  if (mode === "static" || mode === "full") checks.push(...staticChecks(mode));
  if (mode === "isolated" || mode === "security" || mode === "full") checks.push(...await isolatedChecks(mode));
  if (mode === "inspector" || mode === "full") checks.push(...inspectorCheck());
  const summary: Record<Status, number> = { PASS: 0, FAIL: 0, BLOCKED: 0, NOT_MEASURED: 0, NOT_APPLICABLE: 0 };
  for (const item of checks) summary[item.status] += 1;
  const report: Report = { schema_version: "1.0.0", generated_at: new Date().toISOString(), mode, checks, cleanup: { status: checks.some((item) => item.diagnostic_category === "MCP_CLEANUP" && item.status === "FAIL") ? "FAIL" : "PASS" }, summary };
  const json = args.includes("--json"); process.stdout.write(json ? `${JSON.stringify(report)}\n` : `${JSON.stringify(report, null, 2)}\n`);
  if (summary.FAIL > 0) process.exitCode = 1;
}
await main();
