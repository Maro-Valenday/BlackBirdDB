import type { MemoryIdentity } from "../memory-brain/contracts.ts";
import { MemoryBrainCore } from "../memory-brain/core.ts";
import { dbPathFromEnv, openStore, type Store } from "../core/store.ts";
import { diagnosticModeEnabled, guardDiagnosticPath } from "../core/diagnostic-isolation.ts";
import { createMemoryRuntimeOrchestrator, type MemoryRuntimeOrchestrator } from "../memory-runtime/orchestrator.ts";
import { deliverCodexRuntimeContextViaStdio, type CodexRuntimeDeliveryResult } from "./codex-runtime-integration.ts";
import type { CodexAppServerStdioOptions } from "./app-server-stdio-client.ts";

export interface CodexRuntimeEntrypointOptions {
  readonly enabled?: boolean;
  readonly dbPath: string;
  readonly identity: MemoryIdentity;
  readonly query: string;
  readonly threadId?: string;
  readonly stdio: CodexAppServerStdioOptions;
  readonly maxRecords?: number;
  readonly maxChars?: number;
  readonly timeoutMs?: number;
  readonly env?: Record<string, string | undefined>;
  /** Test/caller injection; production callers should provide dbPath instead. */
  readonly orchestrator?: Pick<MemoryRuntimeOrchestrator, "retrieve">;
}

const blocked = (reason: string): CodexRuntimeDeliveryResult => ({ status: "BLOCKED", reason });

/**
 * Explicit caller-owned runtime entrypoint. It is inert unless enabled=true;
 * it never discovers an existing Codex process or claims Desktop/CLI injection.
 */
export async function runCodexRuntimeEntrypoint(options: CodexRuntimeEntrypointOptions): Promise<CodexRuntimeDeliveryResult> {
  if (options.enabled !== true) return blocked("Codex runtime entrypoint is opt-in and disabled by default.");
  if (!options.dbPath.trim()) return blocked("A caller-supplied database path is required.");

  const env = options.env ?? process.env;
  if (diagnosticModeEnabled(env)) {
    try { guardDiagnosticPath({ env, path: options.dbPath, readonly: true }); }
    catch (error) { return blocked(error instanceof Error ? error.message : "Diagnostic database path was rejected."); }
  }

  let store: Store | undefined;
  let orchestrator = options.orchestrator;
  if (orchestrator === undefined) {
    try {
      store = openStore({ path: options.dbPath, readonly: true, busyTimeoutMs: options.timeoutMs });
      orchestrator = createMemoryRuntimeOrchestrator({
        retrieval: {
          retrieve: ({ identity, query, maxRecords, maxChars, includeGlobal }) => {
            const brain = new MemoryBrainCore({ identity, db: store!.db }).start();
            try { return brain.retrieve({ query, maxRecords, maxChars, includeGlobal }); }
            finally { brain.stop(); }
          },
        },
        defaultTimeoutMs: options.timeoutMs,
        maxTimeoutMs: options.timeoutMs,
        maxRecords: options.maxRecords,
        maxChars: options.maxChars,
      });
    } catch (error) {
      return blocked(error instanceof Error ? error.message : "Caller database could not be opened.");
    }
  }

  try {
    return await deliverCodexRuntimeContextViaStdio({
      identity: options.identity,
      query: options.query,
      threadId: options.threadId,
      maxRecords: options.maxRecords,
      maxChars: options.maxChars,
      timeoutMs: options.timeoutMs,
      stdio: options.stdio,
      orchestrator,
    });
  } finally {
    store?.db.close();
  }
}

export function defaultCodexRuntimeDatabase(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string {
  return dbPathFromEnv(env, cwd);
}
