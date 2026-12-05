import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";

// These are process ids that must never be inspected as proxy-owned or stopped
// by lifecycle operations. 5116 is a user-owned Codex/MCP process protected by
// the deployment contract; keep the historical guards as well.
export const PROTECTED_PIDS = new Set([5116, 9196, 20004]);
export const DEFAULT_PROXY_HOST = "127.0.0.1";
export const DEFAULT_PROXY_PORT = 8787;
export const DEFAULT_RESTART_BACKOFF_MS = Object.freeze([1_000, 2_000, 5_000, 10_000, 30_000]);

export type ProxyLifecycleMode = "disposable" | "production";
export type ProxyLifecycleCommand = "install" | "status" | "start" | "stop" | "uninstall";
export const DEFAULT_TASK_NAME = "BBDB Memory Proxy";
const LEGACY_TASK_NAME = "BlackBirdDB-MemoryProxy";

export interface ProxyLifecycleConfig {
  stateDir: string;
  dbPath: string;
  project: string;
  root: string;
  upstreamBaseUrl: string;
  host?: string;
  port?: number;
  mode?: ProxyLifecycleMode;
  taskName?: string;
  nodePath?: string;
  scriptPath?: string;
  repoRoot?: string;
  logsDir?: string;
  providerKeyEnv?: string;
  /** Explicitly enable production global session resolution. */
  globalMode?: boolean;
}

export interface ProxyConfigValidation {
  ok: boolean;
  errors: string[];
  normalized: Required<Pick<ProxyLifecycleConfig, "stateDir" | "dbPath" | "project" | "root" | "upstreamBaseUrl" | "host" | "port" | "mode" | "taskName" | "nodePath" | "scriptPath" | "repoRoot" | "logsDir" | "providerKeyEnv" | "globalMode">>;
}

export interface ProxyState {
  schema: 1;
  pid: number;
  started_at: string;
  state_dir: string;
  db_path: string;
  project: string;
  root: string;
  host: string;
  port: number;
  upstream_host: string;
  mode: ProxyLifecycleMode;
  log_path: string;
  restart_attempt: number;
  lock_token?: string;
  process_start_time?: string;
  process_image?: string;
}

export interface ProcessFingerprint {
  start_time: string;
  image_path: string;
}

export interface ProxyLock {
  schema: 1;
  pid: number;
  created_at: string;
  token: string;
}

export interface SupervisorLock {
  schema: 1;
  pid: number;
  created_at: string;
  token: string;
}

export interface ProxyStatus {
  state: "RUNNING" | "STOPPED" | "STALE" | "BLOCKED";
  pid: number | null;
  process_alive: boolean;
  liveness: "PASS" | "FAIL" | "NOT_MEASURED";
  readiness: "PASS" | "FAIL" | "NOT_MEASURED";
  reason: string;
  metadata: ProxyState | null;
}

export interface TaskSchedulerPlan {
  taskName: string;
  launcherPath: string;
  hiddenLauncherPath: string;
  launcherCommand: string;
  createCommand: string[];
  deleteCommand: string[];
  registration: "DRY_RUN_ONLY" | "EXPLICIT_APPLY_REQUIRED";
  expected: {
    action: string;
    trigger: string;
    runLevel: string;
    principal: string | null;
    workingDirectory: string;
  };
}

export interface TaskSchedulerInspection {
  exists: boolean;
  owned: boolean;
  /** True when the task is BBDB-owned but still points at the legacy .cmd action. */
  upgradeRequired?: boolean;
  reason: string;
  output: string;
}

export interface ProxyReadinessOptions {
  timeoutMs?: number;
  pollMs?: number;
  fetchImpl?: typeof fetch;
  start?: boolean;
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function safePath(value: string): string {
  return resolve(value);
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.toLowerCase();
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1" || normalized === "[::1]";
}

function safeTaskName(name: string): string {
  return name || DEFAULT_TASK_NAME;
}

function taskNameInNamespace(name: string): boolean {
  if (name === DEFAULT_TASK_NAME || name === LEGACY_TASK_NAME) return true;
  const prefix = name.startsWith(`${DEFAULT_TASK_NAME}-`) ? DEFAULT_TASK_NAME : name.startsWith(`${LEGACY_TASK_NAME}-`) ? LEGACY_TASK_NAME : "";
  const suffix = prefix === "" ? "" : name.slice(prefix.length + 1);
  return suffix.length >= 1 && suffix.length <= 60 && /^[A-Za-z0-9_.-]+$/u.test(suffix);
}

function parseUpstream(raw: string, mode: ProxyLifecycleMode): { url: string; host: string; error?: string } {
  let parsed: URL;
  try { parsed = new URL(raw); } catch { return { url: raw, host: "", error: "UPSTREAM_URL_INVALID" }; }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return { url: raw, host: parsed.hostname, error: "UPSTREAM_URL_MUST_NOT_CONTAIN_CREDENTIALS_OR_QUERY" };
  if (parsed.hostname.toLowerCase() !== "nodule-provider.store") return { url: raw, host: parsed.hostname, error: "UPSTREAM_HOST_NOT_ALLOWED" };
  if (mode === "production" && parsed.protocol !== "https:") return { url: raw, host: parsed.hostname, error: "PRODUCTION_UPSTREAM_MUST_USE_HTTPS" };
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return { url: raw, host: parsed.hostname, error: "UPSTREAM_PROTOCOL_INVALID" };
  if (parsed.port !== "" && parsed.port !== "443") return { url: raw, host: parsed.hostname, error: "UPSTREAM_PORT_NOT_ALLOWED" };
  const pathname = parsed.pathname.replace(/\/+$/u, "");
  if (pathname !== "" && pathname !== "/v1") return { url: raw, host: parsed.hostname, error: "UPSTREAM_PATH_INVALID" };
  parsed.pathname = pathname;
  return { url: parsed.toString().replace(/\/$/u, ""), host: parsed.hostname };
}

export function validateProxyConfig(input: ProxyLifecycleConfig): ProxyConfigValidation {
  const mode = input.mode ?? "disposable";
  const stateDir = safePath(clean(input.stateDir));
  const dbPath = safePath(clean(input.dbPath));
  const project = clean(input.project);
  const root = clean(input.root);
  const host = clean(input.host) || DEFAULT_PROXY_HOST;
  const port = input.port ?? DEFAULT_PROXY_PORT;
  const taskName = safeTaskName(clean(input.taskName) || DEFAULT_TASK_NAME);
  const repoRoot = safePath(clean(input.repoRoot) || process.cwd());
  const nodePath = safePath(clean(input.nodePath) || process.execPath);
  const scriptPath = safePath(clean(input.scriptPath) || join(repoRoot, "scripts", "memory-proxy.ts"));
  const logsDir = safePath(clean(input.logsDir) || join(stateDir, "logs"));
  const providerKeyEnv = clean(input.providerKeyEnv) || "BBDB_PROXY_UPSTREAM_API_KEY";
  const globalMode = input.globalMode === true;
  const upstream = parseUpstream(clean(input.upstreamBaseUrl), mode);
  const errors: string[] = [];
  if (!clean(input.stateDir)) errors.push("STATE_DIR_REQUIRED");
  if (!clean(input.dbPath)) errors.push("DB_PATH_REQUIRED");
  if (!isAbsolute(dbPath)) errors.push("DB_PATH_MUST_BE_ABSOLUTE");
  if (!project) errors.push("PROJECT_REQUIRED");
  if (!root) errors.push("ROOT_REQUIRED");
  if (!isLoopbackHost(host)) errors.push("PROXY_HOST_MUST_BE_LOOPBACK");
  if (!Number.isInteger(port) || port < 1 || port > 65535) errors.push("PROXY_PORT_INVALID");
  if (!upstream.error) {
    if (mode === "production" && !upstream.url.startsWith("https://")) errors.push("PRODUCTION_UPSTREAM_MUST_USE_HTTPS");
  } else errors.push(upstream.error);
  if (!providerKeyEnv || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(providerKeyEnv)) errors.push("PROVIDER_KEY_ENV_INVALID");
  if (!taskNameInNamespace(taskName)) errors.push("TASK_NAME_OUTSIDE_BBDB_NAMESPACE");
  if (mode !== "disposable" && mode !== "production") errors.push("LIFECYCLE_MODE_INVALID");
  return {
    ok: errors.length === 0,
    errors: [...new Set(errors)],
    normalized: { stateDir, dbPath, project, root, upstreamBaseUrl: upstream.url, host, port, mode, taskName, nodePath, scriptPath, repoRoot, logsDir, providerKeyEnv, globalMode },
  };
}

export function statePath(stateDir: string): string { return join(stateDir, "proxy-state.json"); }
export function lockPath(stateDir: string): string { return join(stateDir, "proxy.lock"); }
export function stopRequestPath(stateDir: string): string { return join(stateDir, "stop.request"); }

export function requestProxyStop(stateDir: string): void {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(stopRequestPath(stateDir), `${new Date().toISOString()}\n`, { encoding: "utf8", mode: 0o600 });
}

export function clearProxyStopRequest(stateDir: string): void {
  try { unlinkSync(stopRequestPath(stateDir)); } catch { /* no pending stop is the normal state */ }
}

export function proxyStopRequested(stateDir: string): boolean { return existsSync(stopRequestPath(stateDir)); }

export function readProxyState(stateDir: string): ProxyState | null {
  try {
    const parsed = JSON.parse(readFileSync(statePath(stateDir), "utf8")) as Partial<ProxyState>;
    if (parsed.schema !== 1 || !Number.isInteger(parsed.pid) || PROTECTED_PIDS.has(Number(parsed.pid))) return null;
    return parsed as ProxyState;
  } catch { return null; }
}

export function writeProxyState(state: ProxyState): void {
  mkdirSync(state.state_dir, { recursive: true });
  writeFileSync(statePath(state.state_dir), `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

export function readProxyLock(stateDir: string): ProxyLock | null {
  try {
    const parsed = JSON.parse(readFileSync(lockPath(stateDir), "utf8")) as Partial<ProxyLock>;
    if (parsed.schema !== 1 || !Number.isInteger(parsed.pid) || typeof parsed.token !== "string" || parsed.token.length < 16) return null;
    return parsed as ProxyLock;
  } catch { return null; }
}

export function proxyStateOwned(stateDir: string, state: ProxyState): boolean {
  const lock = readProxyLock(stateDir);
  return lock !== null && lock.pid === state.pid && typeof state.lock_token === "string" && state.lock_token.length >= 16 && lock.token === state.lock_token;
}

export function parseProcessFingerprint(raw: string): ProcessFingerprint | null {
  try {
    const parsed = JSON.parse(raw) as Partial<ProcessFingerprint>;
    if (typeof parsed.start_time !== "string" || !parsed.start_time || typeof parsed.image_path !== "string" || !parsed.image_path) return null;
    return { start_time: parsed.start_time, image_path: parsed.image_path };
  } catch { return null; }
}

export function captureProcessFingerprint(pid: number, runner: typeof execFileSync = execFileSync): ProcessFingerprint | null {
  if (!Number.isInteger(pid) || pid <= 0 || PROTECTED_PIDS.has(pid) || process.platform !== "win32") return null;
  try {
    const script = `[pscustomobject]@{StartTime=(Get-Process -Id ${pid}).StartTime.ToUniversalTime().ToString('o');Path=(Get-Process -Id ${pid}).Path}|ConvertTo-Json -Compress`;
    const output = runner("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true }) as unknown as string;
    return parseProcessFingerprint(output);
  } catch { return null; }
}

export function captureProcessFingerprintWithRetry(
  pid: number,
  runner: typeof execFileSync = execFileSync,
  attempts = 5,
  delayMs = 15,
): ProcessFingerprint | null {
  const limit = Math.max(1, Math.min(5, Math.trunc(attempts)));
  for (let attempt = 0; attempt < limit; attempt += 1) {
    const fingerprint = captureProcessFingerprint(pid, runner);
    if (fingerprint !== null) return fingerprint;
    if (attempt + 1 < limit && delayMs > 0) {
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(50, Math.trunc(delayMs))); } catch { /* unavailable wait primitive */ }
    }
  }
  return null;
}

export function processFingerprintMatches(state: ProxyState, reader: (pid: number) => ProcessFingerprint | null = captureProcessFingerprint): boolean {
  if (!state.process_start_time && !state.process_image) return true;
  if (!state.process_start_time || !state.process_image) return false;
  const current = reader(state.pid);
  return current !== null && current.start_time === state.process_start_time && current.image_path.toLowerCase() === state.process_image.toLowerCase();
}

export function removeProxyState(stateDir: string): void {
  try { unlinkSync(statePath(stateDir)); } catch { /* absent state is already removed */ }
}

export function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || PROTECTED_PIDS.has(pid)) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

export function acquireProxyLock(stateDir: string, pid = process.pid, now = new Date().toISOString(), token = randomUUID()): ProxyLock {
  if (PROTECTED_PIDS.has(pid)) throw new Error("PROTECTED_PID_FORBIDDEN");
  mkdirSync(stateDir, { recursive: true });
  const path = lockPath(stateDir);
  const lock: ProxyLock = { schema: 1, pid, created_at: now, token };
  try {
    const fd = openSync(path, "wx", 0o600);
    try { writeFileSync(fd, `${JSON.stringify(lock)}\n`, "utf8"); } finally { closeSync(fd); }
    return lock;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    let existing: Partial<ProxyLock> = {};
    try { existing = JSON.parse(readFileSync(path, "utf8")) as Partial<ProxyLock>; } catch { /* stale/corrupt lock */ }
    const existingPid = Number(existing.pid);
    if (processIsAlive(existingPid)) throw new Error("PROXY_ALREADY_RUNNING");
    try { unlinkSync(path); } catch { throw new Error("PROXY_LOCK_STALE_UNREADABLE"); }
    return acquireProxyLock(stateDir, pid, now, token);
  }
}

export function releaseProxyLock(stateDir: string, pid = process.pid): boolean {
  const path = lockPath(stateDir);
  try {
    const existing = JSON.parse(readFileSync(path, "utf8")) as Partial<ProxyLock>;
    if (Number(existing.pid) !== pid) return false;
    unlinkSync(path);
    return true;
  } catch { return false; }
}

/**
 * A supervisor lock is separate from the child proxy lock. The supervisor
 * must claim its slot before spawning a detached child, otherwise two task
 * launcher instances can both pass the child-state check and race at spawn.
 */
export function supervisorLockPath(stateDir: string): string {
  return join(stateDir, "supervisor.lock");
}

export function acquireSupervisorLock(stateDir: string, pid = process.pid, now = new Date().toISOString(), token = randomUUID()): SupervisorLock | null {
  if (PROTECTED_PIDS.has(pid)) throw new Error("PROTECTED_PID_FORBIDDEN");
  mkdirSync(stateDir, { recursive: true });
  const path = supervisorLockPath(stateDir);
  const lock: SupervisorLock = { schema: 1, pid, created_at: now, token };
  try {
    const fd = openSync(path, "wx", 0o600);
    try { writeFileSync(fd, `${JSON.stringify(lock)}\n`, "utf8"); } finally { closeSync(fd); }
    return lock;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    let existing: Partial<SupervisorLock> = {};
    try { existing = JSON.parse(readFileSync(path, "utf8")) as Partial<SupervisorLock>; } catch { /* stale/corrupt lock */ }
    const existingPid = Number(existing.pid);
    if (processIsAlive(existingPid)) return null;
    try { unlinkSync(path); } catch { throw new Error("SUPERVISOR_LOCK_STALE_UNREADABLE"); }
    return acquireSupervisorLock(stateDir, pid, now, token);
  }
}

export function releaseSupervisorLock(stateDir: string, pid = process.pid, token?: string): boolean {
  const path = supervisorLockPath(stateDir);
  try {
    const existing = JSON.parse(readFileSync(path, "utf8")) as Partial<SupervisorLock>;
    if (Number(existing.pid) !== pid || (token !== undefined && existing.token !== token)) return false;
    unlinkSync(path);
    return true;
  } catch { return false; }
}

export async function probeProxyHealth(host: string, port: number, timeoutMs = 1_000, fetchImpl: typeof fetch = fetch): Promise<{ liveness: "PASS" | "FAIL"; readiness: "PASS" | "FAIL"; details: Record<string, unknown> }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(100, Math.min(10_000, timeoutMs)));
  const probe = async (path: string): Promise<boolean> => {
    try {
      const response = await fetchImpl(`http://${host}:${port}${path}`, { method: "GET", signal: controller.signal });
      return response.ok;
    } catch { return false; }
  };
  try {
    const liveness = await probe("/healthz");
    const readiness = liveness && await probe("/readyz");
    return { liveness: liveness ? "PASS" : "FAIL", readiness: readiness ? "PASS" : "FAIL", details: { host, port } };
  } finally { clearTimeout(timer); }
}

export async function readProxyStatus(config: ProxyLifecycleConfig, fetchImpl: typeof fetch = fetch): Promise<ProxyStatus> {
  const validated = validateProxyConfig(config);
  if (!validated.ok) return { state: "BLOCKED", pid: null, process_alive: false, liveness: "NOT_MEASURED", readiness: "NOT_MEASURED", reason: validated.errors.join(","), metadata: null };
  const state = readProxyState(validated.normalized.stateDir);
  if (state === null) return { state: "STOPPED", pid: null, process_alive: false, liveness: "NOT_MEASURED", readiness: "NOT_MEASURED", reason: "STATE_ABSENT", metadata: null };
  if (!processIsAlive(state.pid)) return { state: "STALE", pid: state.pid, process_alive: false, liveness: "NOT_MEASURED", readiness: "NOT_MEASURED", reason: "PID_NOT_RUNNING", metadata: state };
  if (!isLoopbackHost(state.host) || state.host !== validated.normalized.host || state.port !== validated.normalized.port) return { state: "BLOCKED", pid: state.pid, process_alive: true, liveness: "NOT_MEASURED", readiness: "NOT_MEASURED", reason: "STATE_ENDPOINT_MISMATCH", metadata: state };
  if (!proxyStateOwned(validated.normalized.stateDir, state)) return { state: "BLOCKED", pid: state.pid, process_alive: true, liveness: "NOT_MEASURED", readiness: "NOT_MEASURED", reason: "STATE_OWNERSHIP_UNVERIFIED", metadata: state };
  if (!processFingerprintMatches(state)) return { state: "BLOCKED", pid: state.pid, process_alive: true, liveness: "NOT_MEASURED", readiness: "NOT_MEASURED", reason: "PROCESS_FINGERPRINT_MISMATCH", metadata: state };
  const health = await probeProxyHealth(state.host, state.port, 1_000, fetchImpl);
  const running = health.liveness === "PASS";
  return { state: running ? "RUNNING" : "STALE", pid: state.pid, process_alive: true, liveness: health.liveness, readiness: health.readiness, reason: running ? "HEALTHY" : "PROCESS_ALIVE_BUT_UNHEALTHY", metadata: state };
}

/**
 * Ensure a proxy is live and ready before a caller sends its first request.
 * The state/lock checks remain the ownership boundary; readiness is only
 * reported after both /healthz and /readyz respond successfully.
 */
export async function ensureProxyReady(config: ProxyLifecycleConfig, options: ProxyReadinessOptions = {}): Promise<ProxyStatus> {
  const timeoutMs = Math.max(250, Math.min(60_000, Math.trunc(options.timeoutMs ?? 10_000)));
  const pollMs = Math.max(25, Math.min(2_000, Math.trunc(options.pollMs ?? 100)));
  const fetchImpl = options.fetchImpl ?? fetch;
  const validated = validateProxyConfig(config);
  if (!validated.ok) throw new Error(`PROXY_CONFIG_INVALID:${validated.errors.join(",")}`);
  if (proxyStopRequested(validated.normalized.stateDir)) throw new Error("PROXY_STOP_REQUESTED");
  let status = await readProxyStatus(validated.normalized, fetchImpl);
  if (status.state === "STOPPED" || status.state === "STALE") {
    if (options.start === false) throw new Error(`PROXY_NOT_READY:${status.reason}`);
    launchProxy(validated.normalized);
  } else if (status.state === "BLOCKED") {
    throw new Error(`PROXY_NOT_READY:${status.reason}`);
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    status = await readProxyStatus(validated.normalized, fetchImpl);
    if (status.state === "RUNNING" && status.readiness === "PASS") return status;
    if (proxyStopRequested(validated.normalized.stateDir)) throw new Error("PROXY_STOP_REQUESTED");
    await new Promise((resolveDelay) => setTimeout(resolveDelay, pollMs));
  }
  throw new Error(`PROXY_READINESS_TIMEOUT:${status.reason}`);
}

function quoteArg(value: string): string {
  // Windows command paths already use single separators. Doubling every
  // backslash produces literal `C:\\Users` paths in .cmd launchers.
  return `\"${value.replace(/"/gu, "\\\"")}\"`;
}

const SCHTASKS_TR_MAX = 261;
const LAUNCHER_MARKER = "BBDB_MEMORY_PROXY_LAUNCHER_V1";
const HIDDEN_LAUNCHER_MARKER = "BBDB_MEMORY_PROXY_HIDDEN_LAUNCHER_V1";
function normalizeWindowsSeparators(value: string): string {
  return value.replace(/(^|[^\\])\\{2,}/gu, "$1\\");
}

function launcherPathFor(stateDir: string, taskName: string): string {
  const preferred = join(stateDir, "bbdb-proxy-task.cmd");
  if (quoteArg(preferred).length <= SCHTASKS_TR_MAX - 8) return preferred;
  const digest = createHash("sha256").update(`${stateDir}\n${taskName}`).digest("hex").slice(0, 20);
  const base = process.env.ProgramData?.trim() || "C:\\ProgramData";
  return join(base, "BlackBirdDB", `proxy-task-${digest}.cmd`);
}

function hiddenLauncherPathFor(launcherPath: string): string {
  return launcherPath.replace(/\.cmd$/iu, ".vbs");
}

function vbsString(value: string): string {
  return `"${value.replace(/"/gu, `""`)}"`;
}

export function writeTaskLauncher(plan: TaskSchedulerPlan): void {
  mkdirSync(dirname(plan.launcherPath), { recursive: true });
  const content = `@echo off\r\nrem ${LAUNCHER_MARKER}\r\ncd /d ${quoteArg(plan.expected.workingDirectory)}\r\n${plan.launcherCommand}\r\n`;
  if (existsSync(plan.launcherPath)) {
    let existing = "";
    try { existing = readFileSync(plan.launcherPath, "utf8"); } catch { throw new Error("TASK_LAUNCHER_UNREADABLE"); }
    if (!existing.startsWith(`@echo off\r\nrem ${LAUNCHER_MARKER}\r\n`)) throw new Error("TASK_LAUNCHER_OWNERSHIP_MISMATCH");
  }
  writeFileSync(plan.launcherPath, content, { encoding: "utf8", mode: 0o600 });

  const hiddenPath = plan.hiddenLauncherPath || hiddenLauncherPathFor(plan.launcherPath);
  const hiddenContent = [
    "Option Explicit",
    `' ${HIDDEN_LAUNCHER_MARKER}`,
    `Dim shell: Set shell = CreateObject("WScript.Shell")`,
    `shell.CurrentDirectory = ${vbsString(plan.expected.workingDirectory)}`,
    `shell.Run ${vbsString(plan.launcherCommand)}, 0, True`,
    "",
  ].join("\r\n");
  if (existsSync(hiddenPath)) {
    let existing = "";
    try { existing = readFileSync(hiddenPath, "utf8"); } catch { throw new Error("TASK_LAUNCHER_UNREADABLE"); }
    if (!existing.startsWith(`Option Explicit\r\n' ${HIDDEN_LAUNCHER_MARKER}\r\n`)) throw new Error("TASK_LAUNCHER_OWNERSHIP_MISMATCH");
  }
  writeFileSync(hiddenPath, hiddenContent, { encoding: "utf8", mode: 0o600 });
}

export function removeOwnedTaskLauncher(plan: TaskSchedulerPlan): boolean {
  let removed = false;
  try {
    const content = readFileSync(plan.launcherPath, "utf8");
    if (content.startsWith(`@echo off\r\nrem ${LAUNCHER_MARKER}\r\n`)) { unlinkSync(plan.launcherPath); removed = true; }
  } catch { /* absent or unreadable launcher is handled below */ }
  const hiddenPath = plan.hiddenLauncherPath || hiddenLauncherPathFor(plan.launcherPath);
  try {
    const content = readFileSync(hiddenPath, "utf8");
    if (content.startsWith(`Option Explicit\r\n' ${HIDDEN_LAUNCHER_MARKER}\r\n`)) { unlinkSync(hiddenPath); removed = true; }
  } catch { /* absent hidden launcher is normal */ }
  return removed;
}

function launcherBindsWorkingDirectory(plan: TaskSchedulerPlan): boolean {
  try {
    const content = readFileSync(plan.launcherPath, "utf8");
    const expected = normalizeWindowsSeparators(`cd /d ${quoteArg(plan.expected.workingDirectory)}`).toLowerCase();
    return content.startsWith(`@echo off\r\nrem ${LAUNCHER_MARKER}\r\n`)
      && content.split(/\r?\n/u).some((line) => normalizeWindowsSeparators(line.trim()).toLowerCase() === expected);
  } catch { return false; }
}

export function buildTaskSchedulerPlan(config: ProxyLifecycleConfig): TaskSchedulerPlan {
  const validated = validateProxyConfig(config);
  if (!validated.ok) throw new Error(`PROXY_CONFIG_INVALID:${validated.errors.join(",")}`);
  const n = validated.normalized;
  const taskName = n.taskName;
  const manager = join(n.repoRoot, "scripts", "memory-proxy-manager.ts");
  const args = [manager, "run", "--state-dir", n.stateDir, "--db", n.dbPath, "--project", n.project, "--root", n.root, "--repo-root", n.repoRoot, "--upstream", n.upstreamBaseUrl, "--host", n.host, "--port", String(n.port), "--mode", n.mode, ...(n.globalMode ? ["--global-mode"] : [])];
  const launcherCommand = `${quoteArg(n.nodePath)} ${args.map(quoteArg).join(" ")}`;
  const launcherPath = launcherPathFor(n.stateDir, taskName);
  const hiddenLauncherPath = hiddenLauncherPathFor(launcherPath);
  const wscriptPath = join(process.env.WINDIR?.trim() || "C:\\Windows", "System32", "wscript.exe");
  const taskCommand = `${quoteArg(wscriptPath)} //B //NoLogo ${quoteArg(hiddenLauncherPath)}`;
  if (taskCommand.length > SCHTASKS_TR_MAX) throw new Error("TASK_SCHEDULER_COMMAND_TOO_LONG");
  const principal = process.env.USERDOMAIN && process.env.USERNAME
    ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}`
    : process.env.USERNAME || process.env.USER || null;
  return {
    taskName,
    launcherPath,
    hiddenLauncherPath,
    launcherCommand,
    createCommand: ["schtasks.exe", "/Create", "/TN", taskName, "/SC", "ONLOGON", "/RL", "LIMITED", "/F", "/TR", taskCommand],
    deleteCommand: ["schtasks.exe", "/Delete", "/TN", taskName, "/F"],
    registration: "EXPLICIT_APPLY_REQUIRED",
    expected: { action: taskCommand, trigger: "ONLOGON", runLevel: "LIMITED", principal, workingDirectory: n.repoRoot },
  };
}

export function inspectTaskScheduler(plan: TaskSchedulerPlan, queryOutput: string | null): TaskSchedulerInspection {
  if (queryOutput === null) return { exists: false, owned: false, upgradeRequired: false, reason: "TASK_ABSENT", output: "" };
  const output = queryOutput;
  const normalized = output.replace(/\r/gu, "").toLowerCase();
  const field = (name: string): string => {
    const match = output.match(new RegExp(`^${name}\\s*:\\s*(.*)$`, "imu"));
    return (match?.[1] ?? "").trim();
  };
  const taskName = field("TaskName").replace(/^\\/u, "").toLowerCase();
  const action = field("Task To Run").toLowerCase();
  const trigger = field("Schedule Type").toLowerCase();
  const runLevel = field("Run Level").toLowerCase();
  const logonMode = field("Logon Mode").toLowerCase();
  const principal = field("Run As User").toLowerCase();
  const workingDirectory = (field("Start In") || field("Working Directory")).toLowerCase();
  const requiredAction = plan.expected.action.toLowerCase();
  const normalizeAction = (value: string): string => value
    .replace(/"/gu, "")
    // Preserve a leading UNC `\\server` prefix, but tolerate legacy BBDB
    // launchers that serialized ordinary path separators as doubled slashes.
    .replace(/(^|[^\\])\\{2,}/gu, "$1\\")
    .replace(/\s+/gu, " ").trim();
  const legacyAction = normalizeAction(quoteArg(plan.launcherPath).toLowerCase());
  const normalizedAction = normalizeAction(action);
  const currentAction = normalizeAction(requiredAction);
  const legacyActionMatches = action !== "" && normalizedAction === legacyAction && normalizedAction !== currentAction;
  const actionMatches = action !== "" && (normalizedAction === currentAction || legacyActionMatches);
  const triggerMatches = trigger.includes("onlogon") || trigger.includes("at log on") || trigger.includes("at logon");
  const currentUsername = process.env.USERNAME?.trim().toLowerCase() ?? "";
  const expectedPrincipal = plan.expected.principal?.toLowerCase() ?? null;
  const principalMatches = expectedPrincipal === null
    ? principal !== ""
    : principal !== "" && (
      principal === expectedPrincipal
      || (currentUsername !== "" && principal === currentUsername && expectedPrincipal.endsWith(`\\${currentUsername}`))
    );
  // `schtasks /Query /V` on some Windows builds omits Run Level entirely.
  // Interactive-only logon is the bounded legacy representation of LIMITED;
  // explicit Highest or any other value must still fail closed.
  const runLevelMatches = runLevel.includes("limited")
    || (runLevel === "" && logonMode.includes("interactive only") && actionMatches && principalMatches);
  const workingDirectoryMatches = (workingDirectory !== ""
    && workingDirectory !== "n/a"
    && workingDirectory.replace(/[\\/]+$/gu, "") === plan.expected.workingDirectory.toLowerCase().replace(/[\\/]+$/gu, ""))
    || (workingDirectory === "n/a" && launcherBindsWorkingDirectory(plan));
  const owned = taskName === plan.taskName.toLowerCase()
    && actionMatches
    && triggerMatches
    && runLevelMatches
    && principalMatches
    && workingDirectoryMatches
    && normalized.includes("taskname:");
  return {
    exists: true,
    owned,
    upgradeRequired: owned && legacyActionMatches,
    reason: owned ? (legacyActionMatches ? "TASK_OWNED_BY_BBDB_LEGACY" : "TASK_OWNED_BY_BBDB") : "TASK_OWNERSHIP_MISMATCH",
    output,
  };
}

export function restartBackoff(attempt: number): number {
  const index = Math.max(0, Math.min(DEFAULT_RESTART_BACKOFF_MS.length - 1, Math.trunc(attempt)));
  return DEFAULT_RESTART_BACKOFF_MS[index] ?? DEFAULT_RESTART_BACKOFF_MS.at(-1)!;
}

const PROXY_RUNTIME_ENV = new Set([
  "BBDB_PROXY_GLOBAL_MODE",
  "BBDB_PROXY_PILOT_MODE",
  "BBDB_PROXY_PILOT_BINDING_FILE",
  "BBDB_PROXY_SESSION_ALLOWLIST",
  "BBDB_PROXY_TRACE",
  "BBDB_PROXY_MAX_BODY_BYTES",
  "BBDB_PROXY_MAX_UPSTREAM_ATTEMPTS",
  "BBDB_PROXY_WORKER_SESSION",
  "BBDB_PROXY_WORKER_INTERVAL_MS",
]);

// These are process/runtime settings needed to start Node and resolve the
// primary user's auth.json. Credentials, Codex configuration, Node injection
// flags, and unrelated application settings deliberately stay out.
const BASE_RUNTIME_ENV = new Set([
  "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP", "OS",
  "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "PROGRAMFILES", "PROGRAMFILES(X86)",
  "PROGRAMW6432", "HOMEDRIVE", "HOMEPATH", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
  "LANG", "LC_ALL",
]);

const MAX_RUNTIME_ENV_VALUE = 8_192;

function runtimeEnvKey(key: string): string { return key.toUpperCase(); }

function validateRuntimeControls(environment: Record<string, string>): void {
  const globalMode = environment.BBDB_PROXY_GLOBAL_MODE;
  if (globalMode !== undefined && globalMode !== "" && globalMode !== "0" && globalMode !== "1") throw new Error("BBDB_PROXY_GLOBAL_MODE_INVALID");
  const pilotMode = environment.BBDB_PROXY_PILOT_MODE;
  if (pilotMode !== undefined && pilotMode !== "" && pilotMode !== "0" && pilotMode !== "1") throw new Error("BBDB_PROXY_PILOT_MODE_INVALID");
  const trace = environment.BBDB_PROXY_TRACE;
  if (trace !== undefined && trace !== "" && trace !== "0" && trace !== "1") throw new Error("BBDB_PROXY_TRACE_INVALID");
  const maxBody = environment.BBDB_PROXY_MAX_BODY_BYTES;
  if (maxBody !== undefined && (!/^\d+$/u.test(maxBody) || Number(maxBody) < 64 * 1024 || Number(maxBody) > 16 * 1024 * 1024)) throw new Error("BBDB_PROXY_MAX_BODY_BYTES_INVALID");
  const attempts = environment.BBDB_PROXY_MAX_UPSTREAM_ATTEMPTS;
  if (attempts !== undefined && attempts !== "1" && attempts !== "2") throw new Error("BBDB_PROXY_MAX_UPSTREAM_ATTEMPTS_INVALID");
  const workerSession = environment.BBDB_PROXY_WORKER_SESSION;
  if (workerSession !== undefined && (workerSession.length > 240 || /[\r\n\0]/u.test(workerSession))) throw new Error("BBDB_PROXY_WORKER_SESSION_INVALID");
  const workerInterval = environment.BBDB_PROXY_WORKER_INTERVAL_MS;
  if (workerInterval !== undefined && (!/^\d+$/u.test(workerInterval) || Number(workerInterval) < 100 || Number(workerInterval) > 86_400_000)) throw new Error("BBDB_PROXY_WORKER_INTERVAL_MS_INVALID");
  const binding = environment.BBDB_PROXY_PILOT_BINDING_FILE;
  if (binding !== undefined && (binding.length > 4_096 || /[\r\n\0]/u.test(binding))) throw new Error("BBDB_PROXY_PILOT_BINDING_FILE_INVALID");
  const allowlist = environment.BBDB_PROXY_SESSION_ALLOWLIST;
  if (allowlist !== undefined && (allowlist.length > MAX_RUNTIME_ENV_VALUE || /[\r\n\0]/u.test(allowlist))) throw new Error("BBDB_PROXY_SESSION_ALLOWLIST_INVALID");
}

function sanitizeRuntimeEnvironment(environment: NodeJS.ProcessEnv, includeBase: boolean): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(environment)) {
    if (value === undefined) continue;
    const normalized = runtimeEnvKey(key);
    if ((!includeBase || !BASE_RUNTIME_ENV.has(normalized)) && !PROXY_RUNTIME_ENV.has(normalized)) continue;
    if (value.length > MAX_RUNTIME_ENV_VALUE || /[\r\n\0]/u.test(value)) throw new Error(`PROXY_RUNTIME_ENV_INVALID:${key}`);
    result[key] = value;
  }
  validateRuntimeControls(Object.fromEntries(Object.entries(result).map(([key, value]) => [runtimeEnvKey(key), value])));
  return result;
}

export function sanitizeProxyEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
  _legacyProviderKeyEnv = "BBDB_PROXY_UPSTREAM_API_KEY",
): Record<string, string> {
  return sanitizeRuntimeEnvironment(environment, true);
}

function sanitizeProxyControlEnvironment(environment: NodeJS.ProcessEnv): Record<string, string> {
  return sanitizeRuntimeEnvironment(environment, false);
}

export function launchProxy(config: ProxyLifecycleConfig, extraEnv: Record<string, string> = {}): ChildProcess {
  const validated = validateProxyConfig(config);
  if (!validated.ok) throw new Error(`PROXY_CONFIG_INVALID:${validated.errors.join(",")}`);
  const n = validated.normalized;
  const existing = readProxyState(n.stateDir);
  if (existing !== null && processIsAlive(existing.pid)) throw new Error("PROXY_ALREADY_RUNNING");
  mkdirSync(n.stateDir, { recursive: true });
  mkdirSync(n.logsDir, { recursive: true });
  const logPath = join(n.logsDir, "proxy.log");
  // A numeric descriptor is ready synchronously. Passing a freshly-created
  // WriteStream can race spawn() before its fd is assigned on Windows.
  const logFd = openSync(logPath, "a");
  let child: ChildProcess;
  try {
    child = spawn(n.nodePath, [n.scriptPath], {
      cwd: n.repoRoot,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", logFd, logFd],
      // Upstream credentials are loaded by the child from the primary user's
      // .codex/auth.json. Never propagate a credential-bearing environment
      // variable or the legacy provider-key selector to that child.
      env: { ...sanitizeProxyEnvironment(process.env, "BBDB_AUTH_JSON_ONLY"), ...sanitizeProxyControlEnvironment(extraEnv), BLACKBIRD_DB: n.dbPath, BBDB_PROXY_PROJECT: n.project, BBDB_PROXY_ROOT: n.root, BBDB_PROXY_UPSTREAM: n.upstreamBaseUrl, BBDB_PROXY_HOST: n.host, BBDB_PROXY_PORT: String(n.port), BBDB_PROXY_STATE_DIR: n.stateDir, BBDB_PROXY_MODE: n.mode, BBDB_PROXY_GLOBAL_MODE: n.globalMode ? "1" : "0", BBDB_PROXY_LOG_PATH: logPath },
    });
  } finally {
    closeSync(logFd);
  }
  if (child.pid === undefined || PROTECTED_PIDS.has(child.pid)) throw new Error("PROXY_CHILD_PID_INVALID");
  let lock: ProxyLock;
  try {
    lock = acquireProxyLock(n.stateDir, child.pid);
  } catch (error) {
    child.kill("SIGTERM");
    throw error;
  }
  const fingerprint = captureProcessFingerprintWithRetry(child.pid);
  const state: ProxyState = { schema: 1, pid: child.pid, started_at: new Date().toISOString(), state_dir: n.stateDir, db_path: n.dbPath, project: n.project, root: n.root, host: n.host, port: n.port, upstream_host: new URL(n.upstreamBaseUrl).hostname, mode: n.mode, log_path: logPath, restart_attempt: 0, lock_token: lock.token, process_start_time: fingerprint?.start_time, process_image: fingerprint?.image_path };
  writeProxyState(state);
  const cleanup = () => {
    const current = readProxyState(n.stateDir);
    if (current?.pid === child.pid) removeProxyState(n.stateDir);
    releaseProxyLock(n.stateDir, child.pid);
  };
  child.once("exit", cleanup);
  child.once("error", cleanup);
  child.unref();
  return child;
}

export function commandPlan(command: ProxyLifecycleCommand, config: ProxyLifecycleConfig): Record<string, unknown> {
  const validated = validateProxyConfig(config);
  if (!validated.ok) return { command, ok: false, errors: validated.errors, registration: "DRY_RUN_ONLY" };
  const n = validated.normalized;
  if (command === "install" || command === "uninstall") return { command, ok: true, dry_run: true, task: buildTaskSchedulerPlan(n) };
  return { command, ok: true, dry_run: true, state_dir: n.stateDir, db_path: n.dbPath, host: n.host, port: n.port, upstream_host: new URL(n.upstreamBaseUrl).hostname, mode: n.mode, restart_backoff_ms: [...DEFAULT_RESTART_BACKOFF_MS] };
}
