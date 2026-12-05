/** Evidence-driven, transport-free boundary for experimental Codex App Server use. */
import type { MemoryRuntimeContextPackage, MemoryRuntimeRequest, MemoryRuntimeOrchestrator } from "../orchestrator.ts";

export type CapabilityStatus = "SUPPORTED" | "BLOCKED" | "NOT_MEASURED";
export interface CapabilityReport { status: CapabilityStatus; reason: string; evidence?: string[]; }
export interface CodexProtocolEvidence {
  protocol: { verified: boolean; version?: string; source?: string; methods?: readonly string[] };
  identity?: { clientName?: string; clientVersion?: string; serverName?: string; serverVersion?: string };
  appServerEndpoint?: { kind: "stdio" | "websocket" | "unix"; address: string };
  hostToolResultCapability?: boolean;
  directContextInjectionCapability?: boolean;
  officialProcess?: { kind: "codex-cli" | "codex-desktop"; pid: number; identity: string };
}
export type CodexAppServerMode = "app-server-client" | "official-process-injection";
export interface CodexAppServerCapabilities {
  mode: CodexAppServerMode; protocol: CapabilityReport; directContextInjection: CapabilityReport;
  hostExecutedToolResults: CapabilityReport; appServerClient: CapabilityReport; officialProcessInjection: CapabilityReport;
}
export interface ContextInjectionRequest { context: unknown; method: string; }
export interface ToolResultRequest { toolCallId: string; result: unknown; }
export type AdapterResult<T> = { ok: true; value: T } | { ok: false; status: "BLOCKED" | "NOT_MEASURED"; reason: string };
export interface CodexAppServerTransport { request(method: string, params: unknown): Promise<unknown>; }
export type ToolOutputValue = string | readonly Record<string, unknown>[];
export interface HostToolOutput { threadId: string; name: string; namespace?: string | null; output: ToolOutputValue; retain: boolean; }
export type AsyncAdapterResult<T> = { ok: true; value: T } | { ok: false; status: "BLOCKED" | "NOT_MEASURED" | "TRANSPORT_ERROR"; reason: string };
export interface CodexAppServerAdapter {
  readonly kind: "codex-app-server"; readonly mode: CodexAppServerMode;
  capabilities(): CodexAppServerCapabilities;
  injectContext(request: ContextInjectionRequest): AdapterResult<never>;
  submitToolResult(request: ToolResultRequest): AdapterResult<never>;
  injectContextAsync(threadId: string, items: readonly unknown[]): Promise<AsyncAdapterResult<unknown>>;
  executeHostToolResult(request: HostToolOutput): Promise<AsyncAdapterResult<unknown>>;
  buildContext(request: MemoryRuntimeRequest): Promise<MemoryRuntimeContextPackage>;
}

const REQUIRED = ["initialize", "thread/start"] as const;
const DIRECT_CONTEXT_METHOD = "thread/inject_items" as const;
const HOST_TOOL_RESULT_METHOD = "turn/start" as const;
const result = (status: CapabilityStatus, reason: string, evidence?: string[]): CapabilityReport => evidence?.length ? { status, reason, evidence } : { status, reason };

export function inspectCodexAppServerCapabilities(e: CodexProtocolEvidence, mode: CodexAppServerMode = "app-server-client"): CodexAppServerCapabilities {
  const methods = e.protocol.methods ?? [];
  const verified = e.protocol.verified && REQUIRED.every((method) => methods.includes(method));
  const evidence = [e.protocol.source, e.protocol.version].filter((v): v is string => Boolean(v));
  const protocol = verified ? result("SUPPORTED", "Installed App Server protocol methods are explicitly evidenced.", evidence) : result("BLOCKED", "App Server protocol support is not verified for this adapter.", evidence);
  const identified = Boolean(e.identity?.serverName && e.identity?.serverVersion);
  const appServerClient = verified && identified && e.appServerEndpoint?.address.trim() ? result("SUPPORTED", "Verified protocol, server identity, and caller-owned endpoint are present.") : result("BLOCKED", "Verified protocol, server identity, and endpoint are all required; no client is started.");
  const directContextInjection = e.directContextInjectionCapability === false
    ? result("BLOCKED", "Host explicitly reported direct context injection unsupported.")
    : appServerClient.status !== "SUPPORTED"
      ? result("BLOCKED", "A verified App Server client is required before direct context injection can be used.")
      : !methods.includes(DIRECT_CONTEXT_METHOD)
        ? result("BLOCKED", `${DIRECT_CONTEXT_METHOD} is absent from the verified protocol method set.`)
        : e.directContextInjectionCapability === true
          ? result("SUPPORTED", "Host supplied explicit direct-context injection evidence.")
          : result("NOT_MEASURED", "Direct context injection was not proven by an authorized handshake.");
  const hostExecutedToolResults = e.hostToolResultCapability === false
    ? result("BLOCKED", "Host explicitly reported tool-result execution unsupported.")
    : appServerClient.status !== "SUPPORTED"
      ? result("BLOCKED", "A verified App Server client is required before host tool results can be submitted.")
      : !methods.includes(HOST_TOOL_RESULT_METHOD)
        ? result("BLOCKED", `${HOST_TOOL_RESULT_METHOD} is absent from the verified protocol method set.`)
        : e.hostToolResultCapability === true
          ? result("SUPPORTED", "Host supplied explicit tool-result execution evidence.")
          : result("NOT_MEASURED", "Host tool-result execution was not measured.");
  const officialProcessInjection = e.officialProcess ? result("NOT_MEASURED", "A process identity alone does not prove injection authorization.") : result("BLOCKED", "No official Codex CLI/Desktop process identity was supplied.");
  return { mode, protocol, directContextInjection, hostExecutedToolResults, appServerClient, officialProcessInjection };
}

export function createCodexAppServerAdapter(evidence: CodexProtocolEvidence, mode: CodexAppServerMode = "app-server-client", orchestrator?: Pick<MemoryRuntimeOrchestrator, "buildContext">, transport?: CodexAppServerTransport): CodexAppServerAdapter {
  const capabilities = inspectCodexAppServerCapabilities(evidence, mode);
  const blocked = (reason: string): AdapterResult<never> => ({ ok: false, status: "BLOCKED", reason });
  const call = async (method: string, params: unknown): Promise<AsyncAdapterResult<unknown>> => {
    if (!transport) return { ok: false, status: "NOT_MEASURED", reason: "No caller-supplied App Server transport is available." };
    try { return { ok: true, value: await transport.request(method, params) }; }
    catch (error) { return { ok: false, status: "TRANSPORT_ERROR", reason: error instanceof Error ? error.message : "App Server transport failed." }; }
  };
  return {
    kind: "codex-app-server", mode, capabilities: () => capabilities,
    injectContext: (request) => !request.method.trim() ? blocked("Context injection method is required; no protocol method was inferred.") : capabilities.directContextInjection.status !== "SUPPORTED" ? blocked(capabilities.directContextInjection.reason) : blocked("Context injection transport is not implemented in this boundary."),
    submitToolResult: (request) => !request.toolCallId.trim() ? blocked("A real tool call ID is required; the adapter never fabricates IDs.") : capabilities.hostExecutedToolResults.status !== "SUPPORTED" ? blocked(capabilities.hostExecutedToolResults.reason) : blocked("Tool-result transport is not implemented in this boundary."),
    injectContextAsync: async (threadId, items) => {
      if (!threadId.trim()) return { ok: false, status: "BLOCKED", reason: "A real thread ID is required; the adapter never fabricates IDs." };
      if (!Array.isArray(items)) return { ok: false, status: "BLOCKED", reason: "Context items must be an array." };
      if (capabilities.directContextInjection.status !== "SUPPORTED") return { ok: false, status: "BLOCKED", reason: capabilities.directContextInjection.reason };
      return call("thread/inject_items", { threadId, items });
    },
    executeHostToolResult: async (request) => {
      if (!request.threadId.trim() || !request.name.trim()) return { ok: false, status: "BLOCKED", reason: "threadId and name are required; no identifiers are fabricated." };
      if (typeof request.retain !== "boolean") return { ok: false, status: "BLOCKED", reason: "retain must be a boolean." };
      if (typeof request.output !== "string" && (!Array.isArray(request.output) || request.output.some((item) => item === null || typeof item !== "object" || Array.isArray(item)))) return { ok: false, status: "BLOCKED", reason: "toolOutput.output must be a string or Responses content-item array." };
      if (capabilities.hostExecutedToolResults.status !== "SUPPORTED") return { ok: false, status: "BLOCKED", reason: capabilities.hostExecutedToolResults.reason };
      return call(HOST_TOOL_RESULT_METHOD, { threadId: request.threadId, input: [], toolOutput: { name: request.name, namespace: request.namespace ?? null, output: request.output, retain: request.retain } });
    },
    buildContext: (request) => orchestrator ? orchestrator.buildContext(request) : Promise.reject(new Error("MEMORY_RUNTIME_ORCHESTRATOR_REQUIRED")),
  };
}

