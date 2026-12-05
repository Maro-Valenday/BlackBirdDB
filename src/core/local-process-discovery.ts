import { execFile } from "node:child_process";
import { basename, win32 } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type LocalRuntime = "CODEX" | "OPENCODE" | "OLLAMA" | "LLAMA_SERVER" | "UNKNOWN";
export type ProcessDiscoveryConfidence = "HIGH" | "MEDIUM" | "UNKNOWN";

export interface LocalProcessSnapshot {
  pid: number;
  ppid: number | null;
  parent_process_created_at: string | null;
  executable_path: string | null;
  process_created_at: string | null;
  working_directory: null;
  observed_at: string;
  runtime: LocalRuntime;
  model: null;
  source: "PROCESS_DISCOVERY";
  confidence: ProcessDiscoveryConfidence;
}

export interface ProcessIdentity {
  pid: number;
  process_created_at: string;
  executable_path: string;
}

export type RawProcessListProvider = () => Promise<unknown>;

export const OLLAMA_RUNTIME_MARKER_PATTERN = String.raw`(?i)(?:^|\s)serve(?:\s|$)`;
export const LLAMA_SERVER_RUNTIME_MARKER_PATTERN = String.raw`(?i)(?:^|\s)(?:--model|--model-url|--hf-repo|--alias|-m)(?:=|\s)`;

const POWERSHELL_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$processes = @(Get-CimInstance -ClassName Win32_Process)",
  "$created = @{}; foreach ($process in $processes) { if ($process.CreationDate) { $created[[string]$process.ProcessId] = $process.CreationDate.ToUniversalTime().ToString('o') } }",
  "$processes | Select-Object @{Name='pid';Expression={[int]$_.ProcessId}},@{Name='ppid';Expression={[int]$_.ParentProcessId}},@{Name='executable_path';Expression={$_.ExecutablePath}},@{Name='process_created_at';Expression={if ($_.CreationDate) {$_.CreationDate.ToUniversalTime().ToString('o')} else {$null}}},@{Name='parent_process_created_at';Expression={$created[[string]$_.ParentProcessId]}},@{Name='runtime_marker';Expression={$name=[System.IO.Path]::GetFileName([string]$_.ExecutablePath).ToLowerInvariant();$command=$_.CommandLine;if ($name -eq 'ollama.exe') {$command -match '" + OLLAMA_RUNTIME_MARKER_PATTERN + "'} elseif ($name -eq 'llama-server.exe') {$command -match '" + LLAMA_SERVER_RUNTIME_MARKER_PATTERN + "'} else {$false}}} | ConvertTo-Json -Compress -Depth 2",
].join("; ");

function validPid(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function safePath(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 4_096 || value.includes("\0")) return null;
  const normalized = value.replace(/[\u0000-\u001f\u007f]/gu, "").trim();
  return normalized === "" ? null : normalized;
}

function safeTimestamp(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 80) return null;
  const timestamp = new Date(value);
  return Number.isFinite(timestamp.getTime()) ? timestamp.toISOString() : null;
}

function runtimeFor(executablePath: string | null, runtimeMarker: unknown): LocalRuntime {
  if (executablePath === null) return "UNKNOWN";
  const name = win32.basename(executablePath).toLowerCase();
  if (name === "codex.exe" || name === "codex") return "CODEX";
  if (name === "opencode.exe" || name === "opencode") return "OPENCODE";
  if (runtimeMarker === true && (name === "ollama.exe" || name === "ollama")) return "OLLAMA";
  if (runtimeMarker === true && (name === "llama-server.exe" || name === "llama-server")) return "LLAMA_SERVER";
  return "UNKNOWN";
}

function rowsFrom(value: unknown): unknown[] {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return [];
    try { return rowsFrom(JSON.parse(trimmed) as unknown); } catch { return []; }
  }
  if (Array.isArray(value)) return value;
  return value !== null && typeof value === "object" ? [value] : [];
}

/** Parse the bounded fields returned by the local Win32_Process query. */
export function parseWindowsProcessList(value: unknown, observedAt = new Date().toISOString()): LocalProcessSnapshot[] {
  const output: LocalProcessSnapshot[] = [];
  const at = safeTimestamp(observedAt) ?? new Date().toISOString();
  for (const item of rowsFrom(value)) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    const pid = Number(row.pid ?? row.ProcessId);
    if (!validPid(pid)) continue;
    const rawPpid = Number(row.ppid ?? row.ParentProcessId);
    const ppid = validPid(rawPpid) ? rawPpid : null;
    const executablePath = safePath(row.executable_path ?? row.ExecutablePath);
    const processCreatedAt = safeTimestamp(row.process_created_at ?? row.CreationDate);
    // Only a derived boolean crosses the PowerShell boundary; command lines may contain secrets.
    const runtime = runtimeFor(executablePath, row.runtime_marker);
    output.push({
      pid,
      ppid,
      parent_process_created_at: safeTimestamp(row.parent_process_created_at ?? row.ParentCreationDate),
      executable_path: executablePath,
      process_created_at: processCreatedAt,
      working_directory: null,
      observed_at: at,
      runtime,
      model: null,
      source: "PROCESS_DISCOVERY",
      confidence: runtime === "UNKNOWN" || processCreatedAt === null || executablePath === null ? "UNKNOWN" : "MEDIUM",
    });
  }
  return output;
}

/** A PID match is insufficient; creation time and executable must also match. */
export function sameProcessIdentity(left: ProcessIdentity | null | undefined, right: ProcessIdentity | null | undefined): boolean {
  return left !== null && left !== undefined && right !== null && right !== undefined
    && left.pid === right.pid
    && left.process_created_at === right.process_created_at
    && left.executable_path.toLowerCase() === right.executable_path.toLowerCase();
}

export function processIdentityOf(snapshot: LocalProcessSnapshot | null | undefined): ProcessIdentity | null {
  if (snapshot === null || snapshot === undefined || snapshot.process_created_at === null || snapshot.executable_path === null) return null;
  return { pid: snapshot.pid, process_created_at: snapshot.process_created_at, executable_path: snapshot.executable_path };
}

/** Returns the parent identity only when its PID and creation time were observed. */
export function parentIdentityOf(
  child: LocalProcessSnapshot,
  processes: readonly LocalProcessSnapshot[],
): ProcessIdentity | null {
  if (child.ppid === null || child.process_created_at === null) return null;
  const parent = processes.find((candidate) => candidate.pid === child.ppid);
  if (parent === undefined || parent.process_created_at === null || parent.executable_path === null
    || child.parent_process_created_at !== parent.process_created_at) return null;
  if (Date.parse(parent.process_created_at) > Date.parse(child.process_created_at)) return null;
  return processIdentityOf(parent);
}

/** Local process discovery is opt-in at the call site and unavailable off Windows. */
export async function discoverLocalProcesses(options: {
  platform?: NodeJS.Platform;
  now?: Date;
  provider?: RawProcessListProvider;
  timeoutMs?: number;
  maxBufferBytes?: number;
} = {}): Promise<LocalProcessSnapshot[]> {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") return [];
  const observedAt = (options.now ?? new Date()).toISOString();
  const timeoutMs = Math.max(250, Math.min(10_000, Math.trunc(options.timeoutMs ?? 3_000)));
  const maxBuffer = Math.max(16_384, Math.min(2_000_000, Math.trunc(options.maxBufferBytes ?? 1_000_000)));
  let raw: unknown;
  if (options.provider !== undefined) {
    raw = await options.provider();
  } else {
    const result = await execFileAsync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", POWERSHELL_SCRIPT], {
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer,
      encoding: "utf8",
      windowsVerbatimArguments: false,
    });
    raw = result.stdout;
  }
  return parseWindowsProcessList(raw, observedAt);
}

export function executableName(snapshot: LocalProcessSnapshot): string | null {
  return snapshot.executable_path === null ? null : basename(snapshot.executable_path);
}
