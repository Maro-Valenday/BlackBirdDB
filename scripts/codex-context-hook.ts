import {
  codexHookOutput,
  parseCodexHookInput,
  readHookStdin,
  runCodexContextHook,
  type CodexHookEvent,
} from "../src/codex/automatic-context-hook.ts";
import {
  parseCoordinationHookInput,
  runCoordinationSessionHook,
} from "../src/codex/coordination-session-hook.ts";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { diagnosticModeEnabled, guardDiagnosticPath } from "../src/core/diagnostic-isolation.ts";
import { resolveHookProcessIdentity } from "../src/core/hook-process-identity.ts";
import { runCodexRuntimeEntrypoint } from "../src/codex/codex-runtime-entrypoint.ts";
import { createObservabilityRuntime } from "../src/core/observability-runtime.ts";
function canonical(path: string): string | null {
  try { return realpathSync.native(resolve(path)).toLowerCase(); } catch { return null; }
}

function pathWithin(root: string, target: string): boolean {
  const canonicalRoot = canonical(root);
  const canonicalTarget = canonical(target);
  return canonicalRoot !== null && canonicalTarget !== null
    && (canonicalTarget === canonicalRoot || canonicalTarget.startsWith(`${canonicalRoot}\\`));
}

interface HookOptions {
  event: CodexHookEvent;
  databasePath?: string;
  registerSession: boolean;
  runtimeAppServer: boolean;
  runtimeExecutable?: string;
  runtimeProject?: string;
  runtimeRoot?: string;
  runtimeSession?: string;
  runtimeQuery?: string;
  runtimeThreadId?: string;
}

function options(argv: string[]): HookOptions {
  let event: CodexHookEvent = "UserPromptSubmit";
  let eventSeen = false;
  let databasePath: string | undefined;
  let registerSession = false;
  let runtimeAppServer = false;
  const values: Partial<Record<"runtimeExecutable" | "runtimeProject" | "runtimeRoot" | "runtimeSession" | "runtimeQuery" | "runtimeThreadId", string>> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index]!;
    if (name === "--runtime-app-server") { if (runtimeAppServer) throw new Error("unsupported or duplicate argument --runtime-app-server"); runtimeAppServer = true; continue; }
    if (name === "--register-session") { if (registerSession) throw new Error("unsupported or duplicate argument --register-session"); registerSession = true; continue; }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${name} requires a value`);
    if (name === "--event" && (value === "UserPromptSubmit" || value === "SessionStart" || value === "PostToolUse") && !eventSeen) { event = value; eventSeen = true; }
    else if (name === "--db" && databasePath === undefined) databasePath = value;
    else if (name === "--runtime-executable" && values.runtimeExecutable === undefined) values.runtimeExecutable = value;
    else if (name === "--runtime-project" && values.runtimeProject === undefined) values.runtimeProject = value;
    else if (name === "--runtime-root" && values.runtimeRoot === undefined) values.runtimeRoot = value;
    else if (name === "--runtime-session" && values.runtimeSession === undefined) values.runtimeSession = value;
    else if (name === "--runtime-query" && values.runtimeQuery === undefined) values.runtimeQuery = value;
    else if (name === "--runtime-thread-id" && values.runtimeThreadId === undefined) values.runtimeThreadId = value;
    else throw new Error(`unsupported or duplicate argument ${name}`);
    index += 1;
  }
  return { event, runtimeAppServer, registerSession, ...(databasePath === undefined ? {} : { databasePath }), ...values };
}

async function main(): Promise<void> {
  let output: Record<string, unknown> = {};
  let cli: ReturnType<typeof options>;
  try { cli = options(process.argv.slice(2)); }
  catch (error) {
    process.stderr.write(`[BBDB_AUTO_CONTEXT] ${error instanceof Error ? error.message : "invalid arguments"}\n`);
    process.stdout.write("{}\n");
    return;
  }
  const raw = await readHookStdin();
  const input = raw === null ? null : parseCodexHookInput(raw, cli.event);
  const coordinationInput = raw === null || (cli.event !== "SessionStart" && cli.event !== "UserPromptSubmit")
    ? null
    : parseCoordinationHookInput(raw, cli.event);
  const runtimeEnv: Record<string, string | undefined> = { ...process.env };
  const runtimeRequested = cli.runtimeAppServer || runtimeEnv.BBDB_CODEX_RUNTIME_ENABLE?.trim().toLowerCase() === "true";
  if (runtimeRequested && cli.databasePath === undefined && runtimeEnv.BBDB_CODEX_RUNTIME_DB?.trim()) {
    cli = { ...cli, databasePath: runtimeEnv.BBDB_CODEX_RUNTIME_DB.trim() };
  }
  if (diagnosticModeEnabled(runtimeEnv)) {
    try {
      const diagnosticPath = cli.databasePath ?? runtimeEnv.BLACKBIRD_DB;
      const guarded = guardDiagnosticPath({ env: runtimeEnv, path: diagnosticPath });
      if (guarded === null) throw new Error("DIAGNOSTIC_PROFILE_INCOMPLETE");
      runtimeEnv.BLACKBIRD_DB = guarded.path;
      cli = { ...cli, databasePath: guarded.path };
    } catch (error) {
      process.stderr.write(`[BBDB_AUTO_CONTEXT] ${error instanceof Error ? error.message : "diagnostic database rejected"}\n`);
      process.stdout.write("{}\n");
      return;
    }
  }
  const runtimeEnabled = runtimeRequested;
  let trustedDatabasePath: string | undefined;
  if (cli.databasePath !== undefined) {
    try {
      if (!isAbsolute(cli.databasePath)) throw new Error("database path must be absolute");
      const candidate = resolve(cli.databasePath);
      if (!lstatSync(candidate, { throwIfNoEntry: false })) {
        // A missing path is an unavailable configured database, not a source
        // to inspect. Keep the hook fail-open so SessionStart can restore a
        // checkpoint without memory access.
        trustedDatabasePath = candidate;
      } else {
        const stat = lstatSync(candidate);
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("database path must be a regular non-symlink file");
        trustedDatabasePath = realpathSync.native(candidate);
      }
      // The installed command's --db value is the host-selected configuration.
      // BLACKBIRD_DB may be a process-wide test/default path and must not make
      // an explicitly configured hook command fail. A separately supplied
      // BBDB_HOOK_TRUSTED_DB_PATH remains an explicit allow-list boundary.
      const preconfigured = runtimeEnv.BBDB_HOOK_TRUSTED_DB_PATH?.trim();
      if (preconfigured !== undefined && preconfigured !== "") {
        if (!isAbsolute(preconfigured) || canonical(preconfigured) !== trustedDatabasePath.toLowerCase()) throw new Error("database path does not match the trusted configured database");
      }
      const allowedRoot = runtimeEnv.BBDB_HOOK_ALLOWED_DB_ROOT?.trim() || runtimeEnv.BBDB_CANARY_DB_ROOT?.trim();
      if (allowedRoot !== undefined && allowedRoot !== "" && !pathWithin(allowedRoot, trustedDatabasePath)) throw new Error("database path is outside the allowed hook database root");
      const enforceTrusted = runtimeEnv.BBDB_HOOK_ENFORCE_TRUSTED_DB?.trim().toLowerCase() === "true";
      if (enforceTrusted && (preconfigured === undefined || preconfigured === "")) throw new Error("trusted database path is required when hook enforcement is enabled");
    } catch (error) {
      process.stderr.write(`[BBDB_AUTO_CONTEXT] ${error instanceof Error ? error.message : "invalid database path"}\n`);
      process.stdout.write("{}\n");
      return;
    }
  }
  if (runtimeEnabled) {
    try {
      const executable = cli.runtimeExecutable ?? runtimeEnv.BBDB_CODEX_RUNTIME_EXECUTABLE?.trim();
      const project = cli.runtimeProject ?? runtimeEnv.BBDB_CODEX_RUNTIME_PROJECT?.trim();
      const root = cli.runtimeRoot ?? runtimeEnv.BBDB_CODEX_RUNTIME_ROOT?.trim();
      const session = cli.runtimeSession ?? runtimeEnv.BBDB_CODEX_RUNTIME_SESSION?.trim();
      const query = cli.runtimeQuery ?? runtimeEnv.BBDB_CODEX_RUNTIME_QUERY?.trim();
      const threadId = cli.runtimeThreadId ?? runtimeEnv.BBDB_CODEX_RUNTIME_THREAD_ID?.trim();
      if (!trustedDatabasePath || !executable || !project || !root || !session || !query || !threadId) throw new Error("runtime mode requires explicit db, executable, project, root, session, query, and real thread ID bindings");
      if (!isAbsolute(root)) throw new Error("runtime root path must be absolute");
      const result = await runCodexRuntimeEntrypoint({
        enabled: true, dbPath: trustedDatabasePath, identity: { project, root, session }, query, threadId,
        stdio: { executable, clientName: "blackbirddb-hook-runtime", clientVersion: "1", env: runtimeEnv },
      });
      process.stdout.write(`${JSON.stringify(result)}\n`);
      return;
    } catch (error) {
      const reason = error instanceof Error ? error.message : "runtime entrypoint rejected";
      process.stderr.write(`[BBDB_AUTO_CONTEXT] ${reason}\n`);
      process.stdout.write(`${JSON.stringify({ status: "BLOCKED", reason })}\n`);
      return;
    }
  }
  const configuredGlobal = process.env.BBDB_AUTO_CONTEXT_INCLUDE_GLOBAL?.trim();
  const env = {
    ...runtimeEnv,
    // Global recall is an explicit opt-in. Keep the host hook project-scoped
    // when the setting is absent so legacy global records cannot leak into a
    // normal Codex session through the fallback path.
    BBDB_AUTO_CONTEXT_INCLUDE_GLOBAL: configuredGlobal === undefined || configuredGlobal === "" ? "false" : configuredGlobal,
    ...(trustedDatabasePath === undefined ? {} : { BLACKBIRD_DB: trustedDatabasePath, BBDB_HOOK_TRUSTED_DB_PATH: trustedDatabasePath, BBDB_HOOK_ENFORCE_TRUSTED_DB: "true" }),
  };
  const rawHostSessionId = env.CODEX_SESSION_ID;
  const hostSessionId = rawHostSessionId?.trim();
  const hostIdentityPresent = hostSessionId !== undefined && hostSessionId !== "";
  const validHostSession = hostIdentityPresent && rawHostSessionId !== undefined && rawHostSessionId.length <= 200 && !rawHostSessionId.includes("\0");
  if (input !== null && hostIdentityPresent && (!validHostSession || rawHostSessionId !== input.session_id)) {
    process.stderr.write("[BBDB_AUTO_CONTEXT] host session identity is unavailable or mismatched; hook state was not accessed\n");
  } else if (input !== null) {
    if (!hostIdentityPresent) process.stderr.write("[BBDB_AUTO_CONTEXT] CODEX_SESSION_ID unavailable; using validated hook payload session identity\n");
    const isolatedTest = ["BBDB_TEST_HARNESS_CONTEXT", "BBDB_TEST_RUN_ID", "BBDB_TEST_HARNESS_RUN_ID", "NODE_TEST_CONTEXT"]
      .some((key) => (runtimeEnv[key] ?? "").trim() !== "");
    const processIdentity = input.event === "SessionStart" && !isolatedTest
      ? await resolveHookProcessIdentity({ pid: process.pid, ppid: process.ppid, runtime: "CODEX" })
      : undefined;
    // In bridge-only mode coordinateHookEvent below is the sole durable
    // Working State path for UserPromptSubmit. The separate coordination
    // adapter would reopen the same primary database and contend with that
    // write, so retain its explicit SessionStart registration while avoiding
    // the duplicate prompt heartbeat. PostToolUse has no parallel lifecycle
    // adapter and continues through the context hook.
    const bridgeOnlyPrompt = runtimeEnv.BBDB_HOST_HOOK_BRIDGE_ONLY?.trim().toLowerCase() === "true"
      && cli.event === "UserPromptSubmit";
    if (cli.registerSession && coordinationInput !== null && !bridgeOnlyPrompt) {
      const coordination = runCoordinationSessionHook(coordinationInput, runtimeEnv, processIdentity);
      if (coordination.status !== "REGISTERED" && coordination.status !== "HEARTBEAT") {
        process.stderr.write(`[BBDB_AUTO_CONTEXT] session registration ${coordination.status === "UNAVAILABLE" ? "unavailable" : "rejected"}\n`);
      }
    }
    const observability = createObservabilityRuntime({ env: runtimeEnv });
    try {
      output = codexHookOutput(cli.event, runCodexContextHook(input, env, trustedDatabasePath, processIdentity, undefined, observability)) as Record<string, unknown>;
    } finally {
      await observability.shutdown();
    }
  }
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

main().catch(() => {
  process.stdout.write("{}\n");
});
