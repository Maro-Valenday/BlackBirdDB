import type { MemoryIdentity } from "../memory-brain/contracts.ts";
import {
  createMemoryRuntimeOrchestrator,
  type MemoryRuntimeContextPackage,
  type MemoryRuntimeOrchestrator,
  type MemoryRuntimeOrchestratorOptions,
  type MemoryRuntimeRequest,
  type MemoryRuntimePolicy,
} from "../memory-runtime/orchestrator.ts";
import {
  createCodexAppServerAdapter,
  type AsyncAdapterResult,
  type CodexAppServerAdapter,
  type CodexAppServerMode,
  type CodexAppServerTransport,
  type CodexProtocolEvidence,
} from "../memory-runtime/adapters/codex-app-server-adapter.ts";
import { connectCodexAppServerStdio, type CodexAppServerStdioOptions } from "./app-server-stdio-client.ts";

export type CodexRuntimeDeliveryStatus = "DELIVERED" | "BLOCKED" | "NOT_MEASURED" | "TRANSPORT_ERROR";

export interface CodexRuntimeIntegrationOptions {
  readonly identity: MemoryIdentity;
  readonly threadId: string;
  readonly query: string;
  readonly policy?: MemoryRuntimePolicy;
  readonly maxRecords?: number;
  readonly maxChars?: number;
  readonly timeoutMs?: number;
  readonly orchestrator?: Pick<MemoryRuntimeOrchestrator, "retrieve">;
  readonly orchestratorOptions?: MemoryRuntimeOrchestratorOptions;
  readonly adapter?: Pick<CodexAppServerAdapter, "injectContextAsync">;
  readonly protocolEvidence?: CodexProtocolEvidence;
  readonly transport?: CodexAppServerTransport;
  readonly mode?: CodexAppServerMode;
}

export interface CodexRuntimeDeliveryResult {
  readonly status: CodexRuntimeDeliveryStatus;
  readonly reason: string;
  readonly package?: MemoryRuntimeContextPackage;
  readonly adapterResult?: AsyncAdapterResult<unknown>;
}

export interface CodexRuntimeStdioDeliveryOptions extends Omit<CodexRuntimeIntegrationOptions, "threadId" | "transport" | "protocolEvidence" | "adapter" | "mode"> {
  readonly stdio: CodexAppServerStdioOptions;
  readonly threadId?: string;
  /** Generated local contract evidence; absent evidence keeps this path observe-only. */
  readonly serverVersion?: string;
  readonly protocolMethods?: readonly string[];
  readonly protocolSource?: string;
}

const missingBinding = (reason: string): CodexRuntimeDeliveryResult => ({ status: "BLOCKED", reason });

/**
 * Caller-owned bridge for one Codex App Server context delivery.
 * It deliberately does not discover a host thread, launch a process, or infer
 * transport/protocol support. The caller supplies those bindings and evidence.
 */
export async function deliverCodexRuntimeContext(options: CodexRuntimeIntegrationOptions): Promise<CodexRuntimeDeliveryResult> {
  const threadId = options.threadId.trim();
  if (!threadId) return missingBinding("A real Codex thread ID is required; no thread ID is fabricated.");

  const orchestrator = options.orchestrator
    ?? (options.orchestratorOptions === undefined ? undefined : createMemoryRuntimeOrchestrator(options.orchestratorOptions));
  if (orchestrator === undefined) return missingBinding("Memory runtime orchestrator binding is unavailable.");

  let adapter = options.adapter;
  if (adapter === undefined && options.protocolEvidence !== undefined) {
    // This delivery path calls retrieve() itself. The adapter's optional
    // buildContext() surface is intentionally left unbound so a caller cannot
    // accidentally create a second retrieval path behind this integration.
    adapter = createCodexAppServerAdapter(options.protocolEvidence, options.mode ?? "app-server-client", undefined, options.transport);
  }
  if (adapter === undefined) return missingBinding("Codex App Server adapter binding is unavailable.");

  const request: MemoryRuntimeRequest = {
    identity: options.identity,
    query: options.query,
    policy: options.policy,
    maxRecords: options.maxRecords,
    maxChars: options.maxChars,
    timeoutMs: options.timeoutMs,
  };
  let context: MemoryRuntimeContextPackage;
  try {
    // Retrieval is intentionally completed before any host transport call.
    context = await orchestrator.retrieve(request);
  } catch (error) {
    return { status: "BLOCKED", reason: error instanceof Error ? error.message : "Memory runtime retrieval failed." };
  }
  if (context.status === "empty" || context.context === null) {
    return { status: "BLOCKED", reason: `Memory runtime returned ${context.reason}; no context was injected.`, package: context };
  }

  const adapterResult = await adapter.injectContextAsync(threadId, [{ type: "text", text: context.context }]);
  if (adapterResult.ok) return { status: "DELIVERED", reason: "Memory context was retrieved and submitted through the caller-owned Codex transport.", package: context, adapterResult };
  return { status: adapterResult.status, reason: adapterResult.reason, package: context, adapterResult };
}

/** Launches one explicitly supplied app-server process and always closes it. */
export async function deliverCodexRuntimeContextViaStdio(options: CodexRuntimeStdioDeliveryOptions): Promise<CodexRuntimeDeliveryResult> {
  const serverVersion = options.serverVersion?.trim();
  const protocolMethods = options.protocolMethods?.map((method) => method.trim()).filter(Boolean) ?? [];
  if (!serverVersion || protocolMethods.length === 0) return { status: "NOT_MEASURED", reason: "Generated App Server version and method evidence are required; delivery remains OBSERVE_ONLY." };
  const requiredMethods = ["initialize", "thread/start", "thread/inject_items"];
  if (requiredMethods.some((method) => !protocolMethods.includes(method))) return { status: "NOT_MEASURED", reason: "Generated App Server method evidence does not cover the requested delivery operation." };
  const connected = await connectCodexAppServerStdio(options.stdio);
  if (!connected.ok) return { status: connected.status, reason: connected.reason };
  const client = connected.value;
  try {
    let threadId = options.threadId?.trim() ?? "";
    if (!threadId) {
      const started = await client.startThread();
      if (!started.ok) return { status: started.status, reason: started.reason };
      threadId = started.value.threadId;
    }
    return await deliverCodexRuntimeContext({
      ...options,
      threadId,
      transport: client,
      protocolEvidence: {
        protocol: { verified: true, version: serverVersion, source: options.protocolSource ?? "codex app-server generate-json-schema (caller supplied)", methods: protocolMethods },
        identity: { serverName: "codex-app-server", serverVersion },
        appServerEndpoint: { kind: "stdio", address: "caller-owned" },
        directContextInjectionCapability: true,
      },
      mode: "app-server-client",
    });
  } finally {
    await client.close();
  }
}

// Explicit caller-owned entrypoint; this never discovers or injects into an existing process.
export { connectCodexAppServerStdio } from "./app-server-stdio-client.ts";

