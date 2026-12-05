import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { resolve } from "node:path";

export type SqliteFileOwnerAccess = "READ" | "WRITE" | "UNKNOWN";
export type SqliteFileOwnerPathStatus = "NOT_MEASURED" | "NO_OWNERS_REPORTED" | "OWNERS_REPORTED";

export interface SqliteFileOwner {
  pid: number;
  processName: string | null;
  executablePath: string | null;
  parentProcessId: number | null;
  creationTime: string | null;
  access: SqliteFileOwnerAccess;
}

export interface SqliteFileOwnerPath {
  path: string;
  exists: boolean | null;
  status: SqliteFileOwnerPathStatus;
  owners: SqliteFileOwner[];
}

export interface SqliteFileOwnerInventory {
  observedAt: string;
  method: string;
  complete: false;
  limitations: string[];
  files: SqliteFileOwnerPath[];
}

interface RestartManagerOwner {
  pid: number;
  processName: string | null;
  executablePath: string | null;
  parentProcessId: number | null;
  creationTime: string | null;
}

interface RestartManagerFileResult {
  path: string;
  status: "NOT_MEASURED" | "NO_OWNERS_REPORTED" | "OWNERS_REPORTED";
  owners: RestartManagerOwner[];
}

function fileExists(path: string): boolean | null {
  try {
    statSync(path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? false : null;
  }
}

const RM_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$source = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class BbdbRestartManager {
  [StructLayout(LayoutKind.Sequential)] public struct FILETIME { public uint Low; public uint High; }
  [StructLayout(LayoutKind.Sequential)] public struct UNIQUE_PROCESS { public int Pid; public FILETIME Start; }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct PROCESS_INFO {
    public UNIQUE_PROCESS Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=256)] public string AppName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=64)] public string ServiceName;
    public uint AppType;
    public uint AppStatus;
    public uint SessionId;
    [MarshalAs(UnmanagedType.Bool)] public bool Restartable;
  }
  [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)] public static extern int RmStartSession(out uint handle, int flags, StringBuilder key);
  [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)] public static extern int RmRegisterResources(uint handle, uint fileCount, string[] files, uint appCount, [In] UNIQUE_PROCESS[] apps, uint serviceCount, string[] services);
  [DllImport("rstrtmgr.dll")] public static extern int RmGetList(uint handle, out uint needed, ref uint count, [In, Out] PROCESS_INFO[] affected, ref uint reasons);
  [DllImport("rstrtmgr.dll")] public static extern int RmEndSession(uint handle);
  public static PROCESS_INFO[] ForFile(string path) {
    uint session; var key = new StringBuilder(33);
    int result = RmStartSession(out session, 0, key);
    if (result != 0) throw new InvalidOperationException("RMStartSession:" + result);
    try {
      result = RmRegisterResources(session, 1, new string[] { path }, 0, new UNIQUE_PROCESS[0], 0, new string[0]);
      if (result != 0) throw new InvalidOperationException("RMRegisterResources:" + result);
      uint needed, count = 0, reasons = 0;
      result = RmGetList(session, out needed, ref count, null, ref reasons);
      if (result == 0) return new PROCESS_INFO[0];
      if (result != 234) throw new InvalidOperationException("RmGetList:" + result);
      var list = new PROCESS_INFO[needed]; count = needed;
      result = RmGetList(session, out needed, ref count, list, ref reasons);
      if (result != 0) throw new InvalidOperationException("RmGetList:" + result);
      if (count == list.Length) return list;
      var exact = new PROCESS_INFO[count]; Array.Copy(list, exact, count); return exact;
    } finally { RmEndSession(session); }
  }
}
'@
Add-Type -TypeDefinition $source -ErrorAction Stop
$paths = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__PATHS_B64__')) | ConvertFrom-Json
$results = @()
foreach ($path in $paths) {
  try {
    $rows = [BbdbRestartManager]::ForFile([string]$path)
    $owners = @()
    foreach ($row in $rows) {
      $proc = $null; $parent = $null; $name = $null; $exe = $null; $created = $null
      try {
        $proc = Get-Process -Id $row.Process.Pid -ErrorAction Stop
        $name = $proc.ProcessName
        try { $exe = $proc.Path } catch {}
        try { $created = $proc.StartTime.ToUniversalTime().ToString('o') } catch {}
      } catch {}
      try {
        $cim = Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId=' + [int]$row.Process.Pid) -ErrorAction Stop
        if ($null -ne $cim) { $parent = [int]$cim.ParentProcessId; if ($null -eq $exe) { $exe = $cim.ExecutablePath }; if ($null -eq $name -and $cim.Name) { $name = [IO.Path]::GetFileNameWithoutExtension($cim.Name) } }
      } catch {}
      if ($null -eq $created) { try { $ticks = ([long]$row.Process.Start.High -shl 32) -bor [long]$row.Process.Start.Low; $created = [DateTime]::FromFileTimeUtc($ticks).ToString('o') } catch {} }
      $owners += [pscustomobject]@{ pid=[int]$row.Process.Pid; processName=$name; executablePath=$exe; parentProcessId=$parent; creationTime=$created }
    }
    $results += [pscustomobject]@{ path=[string]$path; status=($(if ($owners.Count -gt 0) { 'OWNERS_REPORTED' } else { 'NO_OWNERS_REPORTED' })); owners=@($owners) }
  } catch {
    $results += [pscustomobject]@{ path=[string]$path; status='NOT_MEASURED'; owners=@() }
  }
}
ConvertTo-Json -InputObject @($results) -Depth 8 -Compress
`;

function notMeasured(paths: readonly string[], observedAt: string, reason: string): SqliteFileOwnerInventory {
  return {
    observedAt,
    method: "Windows Restart Manager (rstrtmgr.dll)",
    complete: false,
    limitations: [reason, "Restart Manager does not enumerate every arbitrary open file handle; an empty result cannot prove absence of owners."],
    files: paths.map((path) => ({
      path,
      exists: fileExists(path),
      status: "NOT_MEASURED",
      owners: [],
    })),
  };
}

/** Reports Restart Manager owners only; this API cannot prove complete handle absence. */
export function inspectSqliteFileOwners(inputPaths: readonly string[]): SqliteFileOwnerInventory {
  const observedAt = new Date().toISOString();
  const paths = [...new Set(inputPaths.map((path) => resolve(path)))];
  if (process.platform !== "win32") return notMeasured(paths, observedAt, "Restart Manager is available only on Windows.");
  if (paths.length === 0) return {
    observedAt,
    method: "Windows Restart Manager (rstrtmgr.dll)",
    complete: false,
    limitations: ["No file paths were supplied.", "Restart Manager does not enumerate every arbitrary open file handle."],
    files: [],
  };

  try {
    const encodedPaths = Buffer.from(JSON.stringify(paths), "utf8").toString("base64");
    const script = RM_SCRIPT.replace("__PATHS_B64__", encodedPaths);
    const encodedScript = Buffer.from(script, "utf16le").toString("base64");
    const raw = execFileSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encodedScript], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15000,
      maxBuffer: 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const parsed = JSON.parse(raw) as RestartManagerFileResult[];
    if (!Array.isArray(parsed)) throw new Error("Restart Manager returned an unexpected result shape");
    const byPath = new Map(parsed.map((item) => [resolve(item.path).toLowerCase(), item]));
    return {
      observedAt,
      method: "Windows Restart Manager (rstrtmgr.dll)",
      complete: false,
      limitations: ["Restart Manager reports registered applications that request resources; it does not enumerate every arbitrary open file handle.", "Access mode is not exposed by Restart Manager and is always UNKNOWN."],
      files: paths.map((path) => {
        const result = byPath.get(path.toLowerCase());
        if (!result || !["NOT_MEASURED", "NO_OWNERS_REPORTED", "OWNERS_REPORTED"].includes(result.status)) {
          return { path, exists: fileExists(path), status: "NOT_MEASURED", owners: [] };
        }
        const owners = result.owners.map((owner) => ({ ...owner, access: "UNKNOWN" as const }));
        return { path, exists: fileExists(path), status: result.status, owners };
      }),
    };
  } catch (error) {
    const reason = error instanceof Error && error.name === "TimeoutError"
      ? "Restart Manager inspection timed out."
      : "Restart Manager or process metadata inspection failed, including possible access denial.";
    return notMeasured(paths, observedAt, reason);
  }
}
