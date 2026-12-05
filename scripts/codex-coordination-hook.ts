import {
  parseCoordinationHookInput,
  runCoordinationSessionHook,
  type CoordinationHookEvent,
} from "../src/codex/coordination-session-hook.ts";
import {
  codexHookOutput,
  parseCodexHookInput,
  runCodexContextHook,
} from "../src/codex/automatic-context-hook.ts";
import { diagnosticModeEnabled, guardDiagnosticPath } from "../src/core/diagnostic-isolation.ts";
import { resolveHookProcessIdentity } from "../src/core/hook-process-identity.ts";

const SESSION_ADDITIONAL_CONTEXT_LIMIT = 3_500;

function boundedContext(value: string, maxChars: number): string {
  return Array.from(value).slice(0, maxChars).join("").trim();
}

function parseEvent(argv: string[]): CoordinationHookEvent | null {
  if (argv.length !== 2 || argv[0] !== "--event") return null;
  const event = argv[1];
  return event === "SessionStart" || event === "UserPromptSubmit" || event === "SessionEnd" ? event : null;
}

async function readStdin(maxBytes = 1_048_576): Promise<string | null> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > maxBytes) return null;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function outputFor(
  event: CoordinationHookEvent,
  result: ReturnType<typeof runCoordinationSessionHook>,
  memoryContext: string,
): Record<string, unknown> {
  const sections: string[] = [];
  // Memory must remain visible when the host enforces the SessionStart
  // additionalContextLimit. The coordination snapshot is useful, but it is
  // lower priority and is truncated after the memory section has been kept.
  if (memoryContext.trim() !== "") sections.push(memoryContext.trim());
  if (event === "SessionStart" && result.status === "REGISTERED") sections.push(result.snapshot);
  const additionalContext = boundedContext(sections.join("\n\n"), SESSION_ADDITIONAL_CONTEXT_LIMIT);
  if (additionalContext === "") return {};
  return codexHookOutput(event as "SessionStart" | "UserPromptSubmit", additionalContext) as Record<string, unknown>;
}

async function main(): Promise<void> {
  const runtimeEnv: Record<string, string | undefined> = { ...process.env };
  if (diagnosticModeEnabled(runtimeEnv)) {
    try {
      const guarded = guardDiagnosticPath({ env: runtimeEnv, path: runtimeEnv.BLACKBIRD_DB });
      if (guarded === null) throw new Error("DIAGNOSTIC_PROFILE_INCOMPLETE");
      runtimeEnv.BLACKBIRD_DB = guarded.path;
    } catch (error) {
      process.stderr.write(`[BBDB_COORDINATION] ${error instanceof Error ? error.message : "diagnostic database rejected"}\n`);
      process.stdout.write("{}\n");
      return;
    }
  }
  const event = parseEvent(process.argv.slice(2));
  if (event === null) {
    process.stderr.write("[BBDB_COORDINATION] INVALID_HOOK_ARGUMENTS\n");
    process.stdout.write("{}\n");
    return;
  }

  const raw = await readStdin();
  const input = raw === null ? null : parseCoordinationHookInput(raw, event);
  if (input === null) {
    process.stderr.write("[BBDB_COORDINATION] UNATTRIBUTED lifecycle identity is missing or invalid; no database was accessed\n");
    process.stdout.write("{}\n");
    return;
  }

  // The validated lifecycle payload is the authoritative session identity.
  // CODEX_SESSION_ID is optional corroboration when the host provides it.
  const rawHostSessionId = runtimeEnv.CODEX_SESSION_ID;
  const hostSessionId = rawHostSessionId === undefined || rawHostSessionId.trim() === ""
    ? undefined
    : rawHostSessionId;
  if (hostSessionId !== undefined && (hostSessionId.length > 256 || hostSessionId.includes("\0") || hostSessionId !== input.session_id)) {
    process.stderr.write("[BBDB_COORDINATION] host session identity is mismatched or invalid; hook state was not accessed\n");
    process.stdout.write("{}\n");
    return;
  }

  if (runtimeEnv.BBDB_HOOK_ENFORCE_TRUSTED_DB?.trim().toLowerCase() === "true"
    && (runtimeEnv.BBDB_HOOK_TRUSTED_DB_PATH?.trim() ?? "") === "") {
    process.stderr.write("[BBDB_COORDINATION] trusted database path is required when hook enforcement is enabled\n");
    process.stdout.write("{}\n");
    return;
  }

  const isolatedTest = ["BBDB_TEST_HARNESS_CONTEXT", "BBDB_TEST_RUN_ID", "BBDB_TEST_HARNESS_RUN_ID", "NODE_TEST_CONTEXT"]
    .some((key) => (runtimeEnv[key] ?? "").trim() !== "");
  const processIdentity = input.event === "SessionStart" && !isolatedTest
    ? await resolveHookProcessIdentity({ pid: process.pid, ppid: process.ppid, runtime: "CODEX" })
    : undefined;
  const result = runCoordinationSessionHook(input, runtimeEnv, processIdentity);
  if (result.status !== "REGISTERED" && result.status !== "HEARTBEAT" && result.status !== "FINISHED") {
    process.stderr.write(`[BBDB_COORDINATION] ${result.status} ${"reason" in result ? result.reason : result.error_code}\n`);
  }
  let memoryContext = "";
  const memoryEnabled = ["1", "true", "on", "yes"].includes((runtimeEnv.BBDB_MEMORY_BRAIN ?? "").trim().toLowerCase());
  if (memoryEnabled && (event === "SessionStart" || event === "UserPromptSubmit")) {
    const memoryInput = parseCodexHookInput(raw, event);
    if (memoryInput !== null) {
      try { memoryContext = runCodexContextHook(memoryInput, runtimeEnv, undefined, processIdentity); } catch { memoryContext = ""; }
    }
  }
  process.stdout.write(`${JSON.stringify(outputFor(event, result, memoryContext))}\n`);
}

main().catch(() => {
  process.stderr.write("[BBDB_COORDINATION] UNAVAILABLE unexpected adapter failure\n");
  process.stdout.write("{}\n");
});

