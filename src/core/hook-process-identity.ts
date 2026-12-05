import { execFile } from "node:child_process";
import { win32 } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const MAX_CHAIN_DEPTH = 8;
const MAX_OUTPUT_BYTES = 256_000;

export type HookRuntime = "CODEX" | "OPENCODE";

export interface HookProcessIdentity {
  pid: number;
  ppid: number | null;
  process_created_at: string;
  parent_process_created_at: string | null;
  executable_path: string;
}

interface RawProcessIdentity {
  pid: number;
  ppid: number | null;
  process_created_at: string | null;
  parent_process_created_at: string | null;
  executable_path: string | null;
}

export interface HookProcessIdentityResult {
  hook: HookProcessIdentity | null;
  agent: HookProcessIdentity | null;
}

export type HookProcessChainProvider = (pid: number, maxDepth: number) => Promise<unknown>;

export interface ResolveHookProcessIdentityOptions {
  pid: number;
  ppid: number;
  runtime: HookRuntime;
  platform?: NodeJS.Platform;
  provider?: HookProcessChainProvider;
  timeoutMs?: number;
  maxBufferBytes?: number;
}

const POWERSHELL_SCRIPT = (pid: number, depth: number): string => [
  "$ErrorActionPreference = 'Stop'",
  `$current = ${pid}`,
  "$rows = @()",
  `for ($i = 0; $i -lt ${depth} -and $current -gt 0; $i++) {`,
  "  $item = Get-CimInstance -ClassName Win32_Process -Filter \"ProcessId = $current\"",
  "  if ($null -eq $item) { break }",
  "  $parentId = [int]$item.ParentProcessId",
  "  $parent = $null",
  "  if ($parentId -gt 0) { $parent = Get-CimInstance -ClassName Win32_Process -Filter \"ProcessId = $parentId\" }",
  "  $createdAt = $null",
  "  if ($item.CreationDate) { $createdAt = $item.CreationDate.ToUniversalTime().ToString('o') }",
  "  $parentCreatedAt = $null",
  "  if ($null -ne $parent -and $parent.CreationDate) { $parentCreatedAt = $parent.CreationDate.ToUniversalTime().ToString('o') }",
  "  $rows += [pscustomobject]@{ pid=[int]$item.ProcessId; ppid=$parentId; executable_path=$item.ExecutablePath; process_created_at=$createdAt; parent_process_created_at=$parentCreatedAt }",
  "  $current = $parentId",
  "}",
  "$rows | ConvertTo-Json -Compress -Depth 2",
].join("; ");

function validPid(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function timestamp(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 80) return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

function executablePath(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "" || value.length > 4_096 || value.includes("\0")) return null;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/gu, "").trim();
  return cleaned === "" || !win32.isAbsolute(cleaned) ? null : cleaned;
}

function rowsFrom(value: unknown): unknown[] {
  if (typeof value === "string") {
    if (value.length > MAX_OUTPUT_BYTES) return [];
    const trimmed = value.trim();
    if (trimmed === "") return [];
    try { return rowsFrom(JSON.parse(trimmed) as unknown); } catch { return []; }
  }
  if (Array.isArray(value)) return value.slice(0, MAX_CHAIN_DEPTH);
  return value !== null && typeof value === "object" ? [value] : [];
}

function parseChain(value: unknown): RawProcessIdentity[] {
  return rowsFrom(value).flatMap((item) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return [];
    const row = item as Record<string, unknown>;
    const pid = Number(row.pid ?? row.ProcessId);
    if (!validPid(pid)) return [];
    const rawPpid = Number(row.ppid ?? row.ParentProcessId);
    const ppid = validPid(rawPpid) ? rawPpid : null;
    return [{
      pid,
      ppid,
      process_created_at: timestamp(row.process_created_at ?? row.CreationDate),
      parent_process_created_at: timestamp(row.parent_process_created_at ?? row.ParentCreationDate),
      executable_path: executablePath(row.executable_path ?? row.ExecutablePath),
    }];
  });
}

function identity(row: RawProcessIdentity): HookProcessIdentity | null {
  if (row.process_created_at === null || row.executable_path === null) return null;
  return {
    pid: row.pid,
    ppid: row.ppid,
    process_created_at: row.process_created_at,
    parent_process_created_at: row.parent_process_created_at,
    executable_path: row.executable_path,
  };
}

function runtimeMatches(path: string, runtime: HookRuntime): boolean {
  const name = win32.basename(path).toLowerCase();
  return runtime === "CODEX"
    ? name === "codex.exe" || name === "codex"
    : name === "opencode.exe" || name === "opencode";
}

function verifiedRuntime(
  chain: readonly RawProcessIdentity[],
  runtime: HookRuntime,
  expectedPpid: number,
): HookProcessIdentity | null {
  if (chain.length === 0 || chain[0]!.ppid !== expectedPpid) return null;
  for (let index = 0; index < chain.length; index += 1) {
    const current = chain[index]!;
    if (current.process_created_at === null || current.executable_path === null) return null;
    if (index > 0) {
      const child = chain[index - 1]!;
      if (child.ppid !== current.pid
        || child.parent_process_created_at !== current.process_created_at
        || Date.parse(current.process_created_at) > Date.parse(child.process_created_at!)) return null;
    }
    if (runtimeMatches(current.executable_path, runtime)) return identity(current);
    if (current.ppid === null) return null;
  }
  return null;
}

async function queryProcessChain(pid: number, maxDepth: number, options: ResolveHookProcessIdentityOptions): Promise<unknown> {
  if (options.provider !== undefined) return options.provider(pid, maxDepth);
  const script = POWERSHELL_SCRIPT(pid, maxDepth);
  const result = await execFileAsync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true,
    timeout: Math.max(250, Math.min(5_000, Math.trunc(options.timeoutMs ?? 1_500))),
    maxBuffer: Math.max(16_384, Math.min(MAX_OUTPUT_BYTES, Math.trunc(options.maxBufferBytes ?? MAX_OUTPUT_BYTES))),
    encoding: "utf8",
    windowsVerbatimArguments: false,
  });
  return result.stdout;
}

/** Verifies the current hook process and a supported runtime ancestor on Windows. */
export async function resolveHookProcessIdentity(
  options: ResolveHookProcessIdentityOptions,
): Promise<HookProcessIdentityResult> {
  const empty: HookProcessIdentityResult = { hook: null, agent: null };
  const platform = options.platform ?? process.platform;
  if (platform !== "win32" || !validPid(options.pid) || !validPid(options.ppid)) return empty;

  let chain: RawProcessIdentity[];
  try {
    const raw = await queryProcessChain(options.pid, MAX_CHAIN_DEPTH, options);
    chain = parseChain(raw);
  } catch {
    return empty;
  }

  const current = chain[0];
  if (current === undefined || current.pid !== options.pid || current.ppid !== options.ppid) return empty;
  const hook = identity(current);
  if (hook === null) return empty;
  return {
    hook,
    agent: verifiedRuntime(chain, options.runtime, options.ppid),
  };
}
