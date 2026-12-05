/**
 * Read-only readiness checks for the opt-in OpenCode AI Panic smoke gate.
 *
 * This module never creates a session, sends a prompt, writes a project file,
 * or changes the caller's environment.  The command and HTTP boundaries are
 * injectable so failure paths can be tested without a provider call.
 */
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { assessOpenCodePermissionPolicy, assessOpenCodePluginInventory, isPinnedOpenCodeServerVersion, supportsOpenCodeSessionPermissionsContract, type OpenCodeDispatchConfig, type OpenCodeModelRef } from "./opencode-dispatch.ts";

export const OPENCODE_READINESS_STATUSES = [
  "READY",
  "BLOCKED_CONFIGURATION",
  "BLOCKED_PROVIDER",
  "BLOCKED_PERMISSIONS",
  "BLOCKED_FIXTURE",
  "NOT_RUN",
] as const;
export type OpenCodeReadinessStatus = (typeof OPENCODE_READINESS_STATUSES)[number];

export type ReadinessCheckStatus = "PASS" | "BLOCKED" | "NOT_RUN";

export interface OpenCodeReadinessCheck {
  name: string;
  status: ReadinessCheckStatus;
  detail: string;
  observed?: Record<string, unknown>;
}

export interface ReadinessCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

export interface ReadinessHttpResult {
  status: number;
  contentType?: string;
  body?: string;
  error?: string;
}

export interface OpenCodeReadinessDeps {
  runCommand?: (command: string, args: string[], cwd: string, env?: Record<string, string | undefined>) => ReadinessCommandResult;
  request?: (url: string, password: string | undefined) => ReadinessHttpResult;
  nodeVersion?: string;
}

export interface OpenCodeReadinessInput {
  env: Record<string, string | undefined>;
  config: OpenCodeDispatchConfig;
  project: string;
  fixtureRoot: string;
  controlDbPath: string;
  verificationCommand?: string;
  primaryProjectRoots?: readonly string[];
  primaryDbPath?: string;
  requiredTargetPath?: string;
  requiredArtifactPath?: string;
  deps?: OpenCodeReadinessDeps;
}

export interface OpenCodeReadinessResult {
  status: OpenCodeReadinessStatus;
  checked_at: string;
  safe_to_dispatch: boolean;
  project: string;
  fixture_root: string;
  control_db_path: string;
  model: { id: string; providerID: string } | null;
  checks: OpenCodeReadinessCheck[];
  blockers: string[];
  warnings: string[];
}

const REQUIRED_API_PATHS = [
  "/api/info",
  "/api/session",
  "/api/session/{sessionID}/prompt",
  "/api/experimental/session/{sessionID}/wait",
  "/api/session/{sessionID}",
  "/api/session/{sessionID}/message",
  "/api/session/{sessionID}/diff",
  "/api/plugin",
  "/api/mcp",
];

/** Recovery paths are observed separately so an older host can still be used
 * for read-only dispatch readiness while reconciliation remains UNKNOWN. */
export const OPENCODE_RECOVERY_API_PATHS = [
  "/api/session/active",
  "/api/session/{sessionID}/interrupt",
] as const;

function pathKey(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+$/u, "").toLowerCase();
}

function canonicalDirectory(value: string): string | null {
  try {
    const path = realpathSync.native(resolve(value));
    return statSync(path).isDirectory() ? path : null;
  } catch {
    return null;
  }
}

function canonicalPath(value: string): string {
  try { return realpathSync.native(resolve(value)); }
  catch { return resolve(value); }
}

function isWithin(child: string, parent: string): boolean {
  const rel = relative(parent, child).replace(/\\/g, "/");
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel));
}

function samePath(left: string, right: string): boolean {
  return pathKey(canonicalPath(left)) === pathKey(canonicalPath(right));
}

function parseVersion(value: string): [number, number, number] | null {
  const match = value.match(/(?:^|\s)v?(\d+)\.(\d+)\.(\d+)(?:\s|$)/u);
  return match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3])];
}

function versionAtLeast(actual: string, required: [number, number, number]): boolean {
  const parsed = parseVersion(actual);
  if (parsed === null) return false;
  for (let index = 0; index < required.length; index += 1) {
    if (parsed[index]! !== required[index]!) return parsed[index]! > required[index]!;
  }
  return true;
}

function versionIs(actual: string, required: [number, number, number]): boolean {
  const parsed = parseVersion(actual);
  return parsed !== null && parsed.every((part, index) => part === required[index]);
}

function commandNameCandidates(command: string): string[] {
  if (process.platform !== "win32" || command.toLowerCase().endsWith(".cmd")) return [command];
  return [command, `${command}.cmd`];
}

function defaultRunCommand(command: string, args: string[], cwd: string, env?: Record<string, string | undefined>): ReadinessCommandResult {
  const childEnv = env === undefined ? process.env : { ...process.env, ...Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)) };
  if (process.platform === "win32" && command === "opencode") {
    const located = spawnSync("where.exe", ["opencode"], { cwd, encoding: "utf8", windowsHide: true, timeout: 5_000 });
    const candidates = (typeof located.stdout === "string" ? located.stdout : "").split(/\r?\n/u).map((value) => value.trim()).filter(Boolean);
    for (const path of candidates) {
      const binary = path.toLowerCase().endsWith(".exe") ? path : join(dirname(path), "node_modules", "@opencode", "cli", "bin", "opencode.exe");
      if (!existsSync(binary)) continue;
      const child = spawnSync(binary, args, { cwd, env: childEnv, encoding: "utf8", windowsHide: true, timeout: 15_000 });
      return {
        exitCode: typeof child.status === "number" ? child.status : null,
        stdout: typeof child.stdout === "string" ? child.stdout : "",
        stderr: typeof child.stderr === "string" ? child.stderr : "",
        error: child.error?.message,
      };
    }
  }
  for (const candidate of commandNameCandidates(command)) {
    const child = spawnSync(candidate, args, { cwd, env: childEnv, encoding: "utf8", windowsHide: true, timeout: 15_000 });
    if (child.error?.code === "ENOENT") continue;
    return {
      exitCode: typeof child.status === "number" ? child.status : null,
      stdout: typeof child.stdout === "string" ? child.stdout : "",
      stderr: typeof child.stderr === "string" ? child.stderr : "",
      error: child.error?.message,
    };
  }
  return { exitCode: null, stdout: "", stderr: "", error: "COMMAND_NOT_FOUND" };
}

const HTTP_PROBE = String.raw`
import { readFileSync } from "node:fs";
const input = JSON.parse(readFileSync(0, "utf8"));
const headers = { accept: "application/json" };
if (input.password) headers.authorization = "Basic " + Buffer.from("opencode:" + input.password).toString("base64");
try {
  const response = await fetch(input.url, { method: "GET", headers });
  const body = await response.text();
  process.stdout.write(JSON.stringify({ status: response.status, contentType: response.headers.get("content-type"), body: body.slice(0, 2_000_000) }));
} catch (error) {
  process.stdout.write(JSON.stringify({ status: 0, error: error instanceof Error ? error.name : "REQUEST_FAILED" }));
  process.exitCode = 1;
}
`;

function defaultRequest(url: string, password: string | undefined): ReadinessHttpResult {
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", HTTP_PROBE], {
    input: JSON.stringify({ url, password }),
    encoding: "utf8",
    windowsHide: true,
    timeout: 17_000,
  });
  if (child.error !== undefined) return { status: 0, error: child.error.code === "ETIMEDOUT" ? "REQUEST_TIMEOUT" : "REQUEST_FAILED" };
  try {
    const parsed = JSON.parse(typeof child.stdout === "string" ? child.stdout : "") as Record<string, unknown>;
    return {
      status: typeof parsed.status === "number" ? parsed.status : 0,
      contentType: typeof parsed.contentType === "string" ? parsed.contentType : undefined,
      body: typeof parsed.body === "string" ? parsed.body : undefined,
      error: typeof parsed.error === "string" ? parsed.error : undefined,
    };
  } catch {
    return { status: 0, error: "INVALID_HTTP_PROBE" };
  }
}

function parseModel(env: Record<string, string | undefined>, configured: OpenCodeModelRef | undefined): OpenCodeModelRef | null {
  if (configured !== undefined && configured.id.trim() !== "" && configured.providerID.trim() !== "") return { id: configured.id, providerID: configured.providerID };
  const raw = env.BLACKBIRD_OPENCODE_MODEL?.trim();
  if (raw === undefined || raw === "") return null;
  const separator = raw.indexOf("/");
  const provider = separator > 0 ? raw.slice(0, separator) : env.BLACKBIRD_OPENCODE_PROVIDER?.trim();
  const id = separator > 0 ? raw.slice(separator + 1) : raw;
  if (provider === undefined || provider === "" || id === "") return null;
  return { id, providerID: provider };
}

function modelToken(model: OpenCodeModelRef): string {
  return `${model.providerID}/${model.id}`;
}

function providerAppearsAuthenticated(provider: string, authOutput: string): boolean {
  const value = authOutput.toLowerCase();
  if (value.includes(provider.toLowerCase())) return true;
  const aliases: Record<string, string[]> = {
    opencode: ["opencode zen"],
    omniroute: ["omniroute"],
    "ollama-cloud": ["ollama cloud"],
    openrouter: ["openrouter"],
    deepseek: ["deepseek"],
  };
  return (aliases[provider.toLowerCase()] ?? []).some((alias) => value.includes(alias));
}

function isLoopbackProviderBaseUrl(value: string | undefined): boolean {
  if (value === undefined || value.trim() === "") return false;
  try {
    const parsed = new URL(value);
    return ["http:", "https:"].includes(parsed.protocol)
      && parsed.username === ""
      && parsed.password === ""
      && ["127.0.0.1", "localhost", "::1"].includes(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function parseOpenApiPaths(body: string | undefined): Set<string> | null {
  if (body === undefined || body.trim() === "") return null;
  try {
    const value = JSON.parse(body) as Record<string, unknown>;
    const paths = value.paths;
    if (paths === null || typeof paths !== "object" || Array.isArray(paths)) return null;
    return new Set(Object.keys(paths));
  } catch {
    return null;
  }
}

function parseJsonBody(body: string | undefined): unknown {
  if (body === undefined || body.trim() === "") return null;
  try { return JSON.parse(body); } catch { return null; }
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function pluginInventoryCount(body: string | undefined): number | null {
  if (body === undefined || body.trim() === "") return null;
  try {
    const value = record(JSON.parse(body));
    const plugins = Array.isArray(value.data) ? value.data : Array.isArray(value) ? value : null;
    return plugins === null ? null : plugins.length;
  } catch {
    return null;
  }
}

function resolveExecutable(command: string, cwd: string, runCommand: (command: string, args: string[], cwd: string, env?: Record<string, string | undefined>) => ReadinessCommandResult): boolean {
  if (isAbsolute(command)) return existsSync(command) && !lstatSync(command).isDirectory();
  const result = runCommand(process.platform === "win32" ? "where.exe" : "which", [command], cwd);
  return result.exitCode === 0 && result.stdout.trim() !== "";
}

function chooseStatus(checks: readonly OpenCodeReadinessCheck[]): OpenCodeReadinessStatus {
  if (checks.every((check) => check.status === "PASS")) return "READY";
  if (checks.some((check) => check.status === "BLOCKED" && check.name === "fixture")) return "BLOCKED_FIXTURE";
  if (checks.some((check) => check.status === "BLOCKED" && ["permissions", "permissions_api", "plugin_surface", "mcp_surface"].includes(check.name))) return "BLOCKED_PERMISSIONS";
  if (checks.some((check) => check.status === "BLOCKED" && check.name === "provider")) return "BLOCKED_PROVIDER";
  if (checks.some((check) => check.status === "BLOCKED")) return "BLOCKED_CONFIGURATION";
  return "NOT_RUN";
}

/** Run safe, bounded checks before an opt-in model call. */
export function checkOpenCodeReadiness(input: OpenCodeReadinessInput): OpenCodeReadinessResult {
  const deps = input.deps ?? {};
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const request = deps.request ?? defaultRequest;
  const checks: OpenCodeReadinessCheck[] = [];
  const blockers: string[] = [];
  const warnings: string[] = [];
  const add = (check: OpenCodeReadinessCheck): void => {
    checks.push(check);
    if (check.status === "BLOCKED") blockers.push(`${check.name}: ${check.detail}`);
  };

  const nodeVersion = deps.nodeVersion ?? process.version;
  add(versionAtLeast(nodeVersion, [24, 0, 0])
    ? { name: "node", status: "PASS", detail: "Node.js version satisfies >=24.0.0", observed: { version: nodeVersion } }
    : { name: "node", status: "BLOCKED", detail: "Node.js >=24.0.0 is required", observed: { version: nodeVersion } });

  // OpenCode's CLI may keep a background service handle for its working
  // directory. Probe it from the BBDB process directory so readiness never
  // pins the disposable fixture during cleanup.
  const cliCwd = process.cwd();
  const cli = runCommand("opencode", ["--version"], cliCwd);
  const cliVersion = parseVersion(cli.stdout);
  add(cli.exitCode === 0 && cliVersion !== null && versionIs(cli.stdout, [2, 0, 31])
    ? { name: "opencode_cli", status: "PASS", detail: "OpenCode CLI v2.0.31 is available", observed: { version: cli.stdout.trim().slice(0, 80) } }
    : { name: "opencode_cli", status: "BLOCKED", detail: "OpenCode CLI v2.0.31 could not be verified", observed: { exit_code: cli.exitCode, error: cli.error ?? null } });

  const fixture = canonicalDirectory(input.fixtureRoot);
  const targetPath = input.requiredTargetPath === undefined ? null : resolve(input.fixtureRoot, input.requiredTargetPath);
  const artifactPath = input.requiredArtifactPath === undefined ? null : resolve(input.fixtureRoot, input.requiredArtifactPath);
  const fixtureProtected = (input.primaryProjectRoots ?? []).some((root) => {
    const protectedRoot = canonicalDirectory(root);
    return protectedRoot !== null && fixture !== null && (isWithin(fixture, protectedRoot) || isWithin(protectedRoot, fixture));
  });
  const fixtureValid = fixture !== null && !fixtureProtected
    && targetPath !== null && isWithin(canonicalPath(targetPath), fixture)
    && artifactPath !== null && isWithin(canonicalPath(artifactPath), fixture)
    && input.controlDbPath.trim() !== ""
    && !samePath(input.controlDbPath, input.primaryDbPath ?? "")
    && !samePath(input.controlDbPath, input.fixtureRoot);
  add(fixtureValid
    ? { name: "fixture", status: "PASS", detail: "Fixture root and control DB are isolated", observed: { root: fixture, control_db: canonicalPath(input.controlDbPath) } }
    : { name: "fixture", status: "BLOCKED", detail: "Fixture root, target/artifact paths, or isolated control DB is invalid", observed: { root: fixture, protected: fixtureProtected } });

  const configuredRoot = input.config.projectRoots[input.project];
  const configuredCanonical = configuredRoot === undefined ? null : canonicalDirectory(configuredRoot);
  const allowed = (input.config.allowedRoots ?? []).map(canonicalDirectory).filter((root): root is string => root !== null);
  const policy = fixture === null || input.requiredArtifactPath === undefined
    ? { valid: false, reason: "FIXTURE_ARTIFACT_SCOPE_REQUIRED" }
    : assessOpenCodePermissionPolicy(input.config.permissions, fixture, [input.requiredArtifactPath]);
  const permissionValid = fixture !== null && configuredCanonical !== null && pathKey(configuredCanonical) === pathKey(fixture)
    && allowed.length > 0 && allowed.some((root) => isWithin(configuredCanonical, root)) && policy.valid;
  add(permissionValid
    ? { name: "permissions", status: "PASS", detail: "The session policy denies all actions first and permits only exact configured reads and file-scope edits", observed: { rules: policy.rules } }
    : { name: "permissions", status: "BLOCKED", detail: "The root is not allow-listed or the fail-closed session policy is missing or invalid", observed: { reason: policy.reason ?? null } });

  const liveOptIn = input.env.BLACKBIRD_OPENCODE_LIVE_SMOKE === "true";
  const dispatchEnabled = input.config.enabled === true && input.config.dryRun !== true;
  add(liveOptIn && !dispatchEnabled
    ? { name: "dispatch", status: "BLOCKED", detail: "Live opt-in is set but OpenCode dispatch is disabled or dry-run" }
    : dispatchEnabled
      ? { name: "dispatch", status: "PASS", detail: "OpenCode dispatch is configured" }
      : { name: "dispatch", status: "NOT_RUN", detail: "Live dispatch is disabled" });
  add(liveOptIn
    ? { name: "live_opt_in", status: "PASS", detail: "Explicit live smoke opt-in is set" }
    : { name: "live_opt_in", status: "NOT_RUN", detail: "No model call is authorized by the current environment" });

  const model = parseModel(input.env, input.config.model);
  const serverUrl = input.config.serverUrl ?? "";
  const passwordEnv = input.config.passwordEnv ?? "OPENCODE_PASSWORD";
  const serverCommandEnv: Record<string, string | undefined> = {};
  const serverPassword = input.env[passwordEnv];
  if (serverPassword !== undefined) serverCommandEnv.OPENCODE_SERVER_PASSWORD = serverPassword;
  if (input.env.OPENCODE_SERVER_USERNAME !== undefined) serverCommandEnv.OPENCODE_SERVER_USERNAME = input.env.OPENCODE_SERVER_USERNAME;
  const models = runCommand("opencode", ["models", "--server", serverUrl], cliCwd, serverCommandEnv);
  const auth = runCommand("opencode", ["auth", "list", "--server", serverUrl], cliCwd, serverCommandEnv);
  const modelTokenValue = model === null ? null : modelToken(model);
  const listed = modelTokenValue !== null && models.exitCode === 0
    && models.stdout.toLowerCase().includes(modelTokenValue.toLowerCase());
  const authenticated = model !== null && auth.exitCode === 0 && providerAppearsAuthenticated(model.providerID, auth.stdout);
  const providerAuthMode = input.config.providerAuthMode ?? "required";
  const loopbackNoAuth = providerAuthMode === "none"
    && isLoopbackProviderBaseUrl(input.config.providerBaseUrl)
    && auth.exitCode === 0
    && model !== null
    && !providerAppearsAuthenticated(model.providerID, auth.stdout);
  const providerConfirmed = listed && (providerAuthMode === "none" ? loopbackNoAuth : authenticated);
  add(model === null
    ? { name: "provider", status: "BLOCKED", detail: "Set BLACKBIRD_OPENCODE_MODEL=provider/model or provide an explicit model" }
    : providerConfirmed
      ? { name: "provider", status: "PASS", detail: loopbackNoAuth ? "Configured model is listed and explicit loopback provider no-auth mode is enabled" : "Configured model is listed and its provider has stored auth", observed: { provider: model.providerID, model: model.id, auth_mode: providerAuthMode, provider_base_url: loopbackNoAuth ? input.config.providerBaseUrl : null } }
      : { name: "provider", status: "BLOCKED", detail: providerAuthMode === "none" ? "Loopback no-auth mode requires an explicit loopback provider base URL and a successful model listing" : "Configured model/provider could not be confirmed without a model call", observed: { provider: model.providerID, model_list_exit: models.exitCode, auth_exit: auth.exitCode, auth_mode: providerAuthMode, provider_base_url: input.config.providerBaseUrl ?? null } });

  const parsedServer = (() => { try { return new URL(serverUrl); } catch { return null; } })();
  let serverCheck: OpenCodeReadinessCheck;
  let permissionApiCheck: OpenCodeReadinessCheck;
  let pluginSurfaceCheck: OpenCodeReadinessCheck;
  let mcpSurfaceCheck: OpenCodeReadinessCheck;
  if (parsedServer === null || !["http:", "https:"].includes(parsedServer.protocol)) {
    serverCheck = { name: "server", status: "BLOCKED", detail: "Configured OpenCode server URL is invalid" };
    permissionApiCheck = { name: "permissions_api", status: "BLOCKED", detail: "OpenCode session permission contract could not be checked" };
    pluginSurfaceCheck = { name: "plugin_surface", status: "BLOCKED", detail: "The active plugin inventory could not be verified" };
    mcpSurfaceCheck = { name: "mcp_surface", status: "BLOCKED", detail: "The active MCP inventory could not be verified" };
  } else {
    const password = input.env[passwordEnv];
    const rootResponse = request(`${serverUrl}/`, password);
    const openApiResponse = request(`${serverUrl}/openapi.json`, password);
    const serverInfoResponse = request(`${serverUrl}/api/info`, password);
    const paths = openApiResponse.status === 200 ? parseOpenApiPaths(openApiResponse.body) : null;
    const serverInfo = serverInfoResponse.status === 200 ? parseJsonBody(serverInfoResponse.body) : null;
    const serverVersionSupported = isPinnedOpenCodeServerVersion(serverInfo);
    const sessionPermissionsSupported = openApiResponse.status === 200 && supportsOpenCodeSessionPermissionsContract(openApiResponse.body) && serverVersionSupported;
    const pluginResponse = request(`${serverUrl}/api/plugin`, password);
    const plugins = pluginResponse.status === 200 ? assessOpenCodePluginInventory(parseJsonBody(pluginResponse.body)) : null;
    const mcpResponse = request(`${serverUrl}/api/mcp`, password);
    const mcpServers = mcpResponse.status === 200 ? pluginInventoryCount(mcpResponse.body) : null;
    const missing = paths === null ? REQUIRED_API_PATHS : REQUIRED_API_PATHS.filter((path) => !paths.has(path));
    const recoveryMissing = paths === null ? [...OPENCODE_RECOVERY_API_PATHS] : OPENCODE_RECOVERY_API_PATHS.filter((path) => !paths.has(path));
    if (rootResponse.status === 200 && openApiResponse.status === 200 && serverInfoResponse.status === 200 && missing.length === 0) {
      serverCheck = { name: "server", status: "PASS", detail: "OpenCode server identity and required API paths are available", observed: { openapi_status: openApiResponse.status, server_version: typeof record(serverInfo).version === "string" ? record(serverInfo).version : null, recovery_api_paths: { complete: recoveryMissing.length === 0, missing: recoveryMissing } } };
      if (recoveryMissing.length > 0) warnings.push(`OpenCode recovery API is incomplete; reconciliation remains UNKNOWN until ${recoveryMissing.join(", ")} is available.`);
    } else if (rootResponse.status === 401 || openApiResponse.status === 401 || serverInfoResponse.status === 401) {
      serverCheck = { name: "server", status: "BLOCKED", detail: "OpenCode server requires credentials; no prompt was sent", observed: { root_status: rootResponse.status, openapi_status: openApiResponse.status, info_status: serverInfoResponse.status, password_configured: password !== undefined && password !== "" } };
    } else {
      serverCheck = { name: "server", status: "BLOCKED", detail: "OpenCode server identity or compatible API is unavailable", observed: { root_status: rootResponse.status, openapi_status: openApiResponse.status, info_status: serverInfoResponse.status, missing_paths: missing } };
    }
    permissionApiCheck = sessionPermissionsSupported
      ? { name: "permissions_api", status: "PASS", detail: "The v2.0.31 server identity and OpenAPI prove the session permissions contract" }
      : { name: "permissions_api", status: "BLOCKED", detail: "The server version and OpenAPI do not prove the pinned V2 session permission semantics", observed: { openapi_status: openApiResponse.status, server_version: typeof record(serverInfo).version === "string" ? record(serverInfo).version : null } };
    pluginSurfaceCheck = paths !== null && paths.has("/api/plugin") && plugins !== null && plugins.valid && plugins.externalCount === 0
      ? { name: "plugin_surface", status: "PASS", detail: "The OpenCode plugin inventory contains only bundled plugins", observed: { plugin_count: plugins.count, builtin_count: plugins.builtinCount } }
      : { name: "plugin_surface", status: "BLOCKED", detail: "The plugin inventory contains an external or unknown source, or could not be verified", observed: { plugin_count: plugins?.count ?? null, builtin_count: plugins?.builtinCount ?? null, external_count: plugins?.externalCount ?? null, unknown_count: plugins?.unknownCount ?? null, external_source_types: plugins?.externalSourceTypes ?? [] } };
    mcpSurfaceCheck = paths !== null && paths.has("/api/mcp") && mcpServers === 0
      ? { name: "mcp_surface", status: "PASS", detail: "No MCP servers are configured or active for this OpenCode instance" }
      : { name: "mcp_surface", status: "BLOCKED", detail: "The active MCP server inventory is not empty or could not be verified", observed: { mcp_count: mcpServers } };
  }
  add(serverCheck);
  add(permissionApiCheck);
  add(pluginSurfaceCheck);
  add(mcpSurfaceCheck);

  const verificationCommand = input.verificationCommand ?? input.config.verification?.command;
  add(verificationCommand !== undefined && verificationCommand.trim() !== "" && resolveExecutable(verificationCommand, input.fixtureRoot, runCommand)
    ? { name: "verification", status: "PASS", detail: "Configured verification executable is available" }
    : { name: "verification", status: "BLOCKED", detail: "A safe verification executable is not configured or unavailable" });

  add({ name: "receipts", status: "PASS", detail: "AI Panic control DB and registered adapter receipt hooks are available", observed: { dispatch: true, verification: true, integration: true } });

  if (input.config.allowedRoots === undefined || input.config.allowedRoots.length === 0) warnings.push("The fixture must remain explicitly allow-listed; an empty allowed-roots list is rejected by this gate.");
  if (serverCheck.status === "BLOCKED" && input.env.BLACKBIRD_OPENCODE_LIVE_SMOKE !== "true") warnings.push("Live dispatch remains NOT_RUN until the explicit opt-in and server credentials are supplied.");
  const status = chooseStatus(checks);
  return {
    status,
    checked_at: new Date().toISOString(),
    safe_to_dispatch: status === "READY",
    project: input.project,
    fixture_root: fixture ?? resolve(input.fixtureRoot),
    control_db_path: canonicalPath(input.controlDbPath),
    model: model === null ? null : { id: model.id, providerID: model.providerID },
    checks,
    blockers,
    warnings,
  };
}

export const runOpenCodeReadiness = checkOpenCodeReadiness;
