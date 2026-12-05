import { homedir } from "node:os";
import { join, posix } from "node:path";
import { execFileSync } from "node:child_process";

import {
  buildTaskSchedulerPlan,
  type ProxyLifecycleConfig,
  type TaskSchedulerPlan,
  validateProxyConfig,
} from "./lifecycle.ts";

/** Registration backends are user-scoped and never own the proxy process itself. */
export type ProxyRegistrationKind = "task-scheduler" | "systemd-user" | "launchd-agent" | "unsupported";

export interface RegistrationCommand {
  executable: string;
  args: string[];
}

export interface ProxyRegistrationPlan {
  platform: NodeJS.Platform;
  kind: ProxyRegistrationKind;
  supported: boolean;
  identifier: string;
  registrationPath: string | null;
  content: string | null;
  install: RegistrationCommand | null;
  uninstall: RegistrationCommand | null;
  status: RegistrationCommand | null;
  scheduler: TaskSchedulerPlan | null;
  reason: string;
}

export interface RegistrationRuntime {
  /** Test seam for disposable platform plans; production uses real probes. */
  commandAvailable?: (command: string, args: readonly string[]) => boolean;
  /** Optional native GUI uid supplied by the platform bootstrap. */
  uid?: string | null;
}

const SYSTEMD_UNIT = "bbdb-memory-proxy.service";
const LAUNCHD_LABEL = "com.blackbirddb.memory-proxy";

function home(env: Record<string, string | undefined> = process.env): string {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
}

function repoRoot(config: ProxyLifecycleConfig): string {
  return config.repoRoot?.trim() || process.cwd();
}

function managerArgs(config: ProxyLifecycleConfig): string[] {
  const n = validateProxyConfig(config);
  if (!n.ok) throw new Error(`PROXY_CONFIG_INVALID:${n.errors.join(",")}`);
  const value = n.normalized;
  return [
    join(value.repoRoot, "scripts", "memory-proxy-manager.ts"),
    "run",
    "--state-dir", value.stateDir,
    "--db", value.dbPath,
    "--project", value.project,
    "--root", value.root,
    "--repo-root", value.repoRoot,
    "--upstream", value.upstreamBaseUrl,
    "--host", value.host,
    "--port", String(value.port),
    "--mode", value.mode,
    "--logs-dir", value.logsDir,
    ...(value.globalMode ? ["--global-mode"] : []),
  ];
}

function systemdEscape(value: string): string {
  return value
    .replace(/\\/gu, "\\\\")
    .replace(/\s/gu, "\\x20")
    .replace(/"/gu, "\\x22")
    .replace(/'/gu, "\\x27");
}

function xmlEscape(value: string): string {
  return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;").replace(/'/gu, "&apos;");
}

function systemdPath(env: Record<string, string | undefined>): string {
  return posix.join(env.XDG_CONFIG_HOME?.trim() || posix.join(home(env), ".config"), "systemd", "user", SYSTEMD_UNIT);
}

function launchdPath(env: Record<string, string | undefined>): string {
  return posix.join(home(env), "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
}

function commandAvailable(command: string, args: readonly string[], runtime: RegistrationRuntime): boolean {
  if (runtime.commandAvailable !== undefined) {
    try { return runtime.commandAvailable(command, args); } catch { return false; }
  }
  try {
    execFileSync(command, [...args], { stdio: "ignore", windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

function systemdUserAvailable(runtime: RegistrationRuntime): boolean {
  return commandAvailable("systemctl", ["--user", "show-environment"], runtime);
}

function launchdAvailable(runtime: RegistrationRuntime): boolean {
  return commandAvailable("launchctl", ["help"], runtime);
}

function launchdUid(env: Record<string, string | undefined>, runtime: RegistrationRuntime): string | null {
  const supplied = runtime.uid?.trim() || env.USER_UID?.trim() || env.UID?.trim();
  if (supplied !== undefined && supplied !== "") return /^\d+$/u.test(supplied) ? supplied : null;
  const nativeUid = typeof process.getuid === "function" ? String(process.getuid()) : "";
  return nativeUid !== "" && /^\d+$/u.test(nativeUid) ? nativeUid : null;
}

function systemdContent(config: ProxyLifecycleConfig): string {
  const n = validateProxyConfig(config);
  if (!n.ok) throw new Error(`PROXY_CONFIG_INVALID:${n.errors.join(",")}`);
  const value = n.normalized;
  const executable = systemdEscape(value.nodePath);
  const args = managerArgs(value).map(systemdEscape).join(" ");
  return [
    "[Unit]",
    "Description=BlackBirdDB Memory Proxy",
    "After=default.target",
    "",
    "[Service]",
    `WorkingDirectory=${systemdEscape(value.repoRoot)}`,
    `ExecStart=${executable} ${args}`,
    "Restart=on-failure",
    "RestartSec=5",
    "StartLimitIntervalSec=60",
    "StartLimitBurst=5",
    "NoNewPrivileges=true",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

function launchdContent(config: ProxyLifecycleConfig): string {
  const n = validateProxyConfig(config);
  if (!n.ok) throw new Error(`PROXY_CONFIG_INVALID:${n.errors.join(",")}`);
  const value = n.normalized;
  const args = [value.nodePath, ...managerArgs(value)];
  const argumentXml = args.map((arg) => `    <string>${xmlEscape(arg)}</string>`).join("\n");
  const out = join(value.logsDir, "manager.stdout.log");
  const err = join(value.logsDir, "manager.stderr.log");
  return [
    "<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
    "<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">",
    "<plist version=\"1.0\">",
    "<dict>",
    `  <key>Label</key><string>${xmlEscape(LAUNCHD_LABEL)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    argumentXml,
    "  </array>",
    "  <key>RunAtLoad</key><true/>",
    "  <key>KeepAlive</key><true/>",
    "  <key>ThrottleInterval</key><integer>5</integer>",
    `  <key>WorkingDirectory</key><string>${xmlEscape(value.repoRoot)}</string>`,
    `  <key>StandardOutPath</key><string>${xmlEscape(out)}</string>`,
    `  <key>StandardErrorPath</key><string>${xmlEscape(err)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

function unsupported(platform: NodeJS.Platform): ProxyRegistrationPlan {
  return {
    platform,
    kind: "unsupported",
    supported: false,
    identifier: "unsupported",
    registrationPath: null,
    content: null,
    install: null,
    uninstall: null,
    status: null,
    scheduler: null,
    reason: `PLATFORM_NOT_SUPPORTED:${platform}`,
  };
}

/** Build an inspectable, user-scoped registration plan without performing I/O. */
export function buildProxyRegistrationPlan(
  config: ProxyLifecycleConfig,
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
  runtime: RegistrationRuntime = {},
): ProxyRegistrationPlan {
  if (platform === "win32") {
    const scheduler = buildTaskSchedulerPlan(config);
    return {
      platform,
      kind: "task-scheduler",
      supported: true,
      identifier: scheduler.taskName,
      registrationPath: scheduler.launcherPath,
      content: null,
      install: { executable: scheduler.createCommand[0], args: scheduler.createCommand.slice(1) },
      uninstall: { executable: scheduler.deleteCommand[0], args: scheduler.deleteCommand.slice(1) },
      status: { executable: "schtasks.exe", args: ["/Query", "/TN", scheduler.taskName, "/FO", "LIST", "/V"] },
      scheduler,
      reason: "WINDOWS_TASK_SCHEDULER_USER_SCOPE",
    };
  }
  if (platform === "linux") {
    if (!systemdUserAvailable(runtime)) return unsupported(platform);
    const path = systemdPath(env);
    return {
      platform,
      kind: "systemd-user",
      supported: true,
      identifier: SYSTEMD_UNIT,
      registrationPath: path,
      content: systemdContent(config),
      install: { executable: "systemctl", args: ["--user", "enable", "--now", SYSTEMD_UNIT] },
      uninstall: { executable: "systemctl", args: ["--user", "disable", "--now", SYSTEMD_UNIT] },
      status: { executable: "systemctl", args: ["--user", "show", SYSTEMD_UNIT, "--property=LoadState,ActiveState,SubState,FragmentPath"] },
      scheduler: null,
      reason: "SYSTEMD_USER_SERVICE",
    };
  }
  if (platform === "darwin") {
    if (!launchdAvailable(runtime)) return unsupported(platform);
    const path = launchdPath(env);
    const uid = launchdUid(env, runtime);
    if (uid === null) return unsupported(platform);
    return {
      platform,
      kind: "launchd-agent",
      supported: true,
      identifier: LAUNCHD_LABEL,
      registrationPath: path,
      content: launchdContent(config),
      install: { executable: "launchctl", args: ["bootstrap", `gui/${uid}`, path] },
      uninstall: { executable: "launchctl", args: ["bootout", `gui/${uid}`, path] },
      status: { executable: "launchctl", args: ["print", `gui/${uid}/${LAUNCHD_LABEL}`] },
      scheduler: null,
      reason: "LAUNCHD_USER_AGENT",
    };
  }
  return unsupported(platform);
}

