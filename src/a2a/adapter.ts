import { extractTraceparent, injectTraceparent, type ObservabilityRuntime } from "../core/observability-runtime.ts";

export const A2A_PROTOCOL_VERSION = "1.0";
export const A2A_JSONRPC_PATH = "/a2a";
export const A2A_CARD_PATH = "/.well-known/agent-card.json";
export const A2A_TASK_NOT_FOUND = -32001;
export const A2A_UNSUPPORTED_OPERATION = -32004;
export const A2A_CONTENT_TYPE_NOT_SUPPORTED = -32005;
const MAX_ID = 200;

export interface A2AIdentity { agentId: string; projectId: string; sessionId: string; }
export interface A2ATaskStatus {
  taskId: string;
  contextId: string;
  state: string;
  createdAt: string;
  updatedAt: string;
  category: string;
  errorCategory?: string;
}
export interface A2ATaskStatusReader { read(taskId: string, identity: A2AIdentity): A2ATaskStatus | null; }
export interface A2ARequest { headers: Record<string, string | undefined>; remoteAddress?: string; }
export type A2AIdentityResolver = (request: A2ARequest) => A2AIdentity | null | Promise<A2AIdentity | null>;
export interface A2AAdapterOptions { reader: A2ATaskStatusReader; resolveIdentity?: A2AIdentityResolver; runtimeObservability?: ObservabilityRuntime | null; }

export interface A2AAgentCard {
  name: string;
  description: string;
  supportedInterfaces: Array<{ url: string; protocolBinding: string; protocolVersion: string; tenant: string }>;
  version: string;
  capabilities: { extensions: []; streaming?: false; pushNotifications?: false; extendedAgentCard?: false };
  securitySchemes: Record<string, unknown>;
  securityRequirements: Array<{ schemes: Record<string, { list: string[] }> }>;
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: Array<{ id: string; name: string; description: string; tags: string[]; examples: string[]; inputModes: string[]; outputModes: string[]; securityRequirements: [] }>;
}

function cardUrl(url: string): string { return /^https?:\/\//u.test(url) ? url : `http://127.0.0.1${url.startsWith("/") ? url : `/${url}`}`; }

export function buildAgentCard(endpointUrl: string): A2AAgentCard {
  return {
    name: "BlackBirdDB Read-only Status Adapter",
    description: "A2A v1.0 adapter exposing Agent Card discovery and authorized read-only task status. It does not create, execute, cancel, or mutate tasks.",
    supportedInterfaces: [{ url: cardUrl(endpointUrl), protocolBinding: "JSONRPC", protocolVersion: A2A_PROTOCOL_VERSION, tenant: "" }],
    version: "0.3.0",
    capabilities: { extensions: [], streaming: false, pushNotifications: false, extendedAgentCard: false },
    securitySchemes: { bearerAuth: { httpAuthSecurityScheme: { description: "Loopback PoC bearer credential mapped to a server-side test identity.", scheme: "Bearer", bearerFormat: "opaque" } } },
    securityRequirements: [{ schemes: { bearerAuth: { list: [] } } }],
    defaultInputModes: ["application/json"],
    defaultOutputModes: ["application/json"],
    skills: [{ id: "read-task-status", name: "Read task status", description: "Read a sanitized status for an authorized BBDB coordination task.", tags: ["read-only", "status"], examples: [], inputModes: ["application/json"], outputModes: ["application/json"], securityRequirements: [] }],
  };
}

function header(headers: Record<string, string | undefined>, name: string): string | undefined {
  const target = name.toLowerCase();
  const found = Object.entries(headers).find(([key]) => key.toLowerCase() === target);
  return found?.[1];
}
function rpc(id: unknown, result: unknown): Record<string, unknown> { return { jsonrpc: "2.0", id, result }; }
function error(id: unknown, code: number, message: string): Record<string, unknown> {
  const data = code === A2A_TASK_NOT_FOUND
    ? [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "TASK_NOT_FOUND", domain: "a2a-protocol.org" }]
      : code === A2A_UNSUPPORTED_OPERATION
        ? [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "UNSUPPORTED_OPERATION", domain: "a2a-protocol.org" }]
        : undefined;
  return { jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}
function notification(message: Record<string, unknown>): boolean { return !("id" in message); }
function validIdentity(identity: A2AIdentity | null): identity is A2AIdentity { return identity !== null && [identity.agentId, identity.projectId, identity.sessionId].every((value) => typeof value === "string" && value.length > 0 && value.length <= MAX_ID && !/[\0\r\n]/u.test(value)); }

export class A2AAdapter {
  private readonly options: A2AAdapterOptions;
  constructor(options: A2AAdapterOptions) { this.options = options; }
  agentCard(endpointUrl: string): A2AAgentCard { return buildAgentCard(endpointUrl); }
  async handleMessage(message: unknown, request: A2ARequest): Promise<{ body: Record<string, unknown> | null; traceparent?: string; statusCode: number }> {
    const runtime = this.options.runtimeObservability;
    const incoming = header(request.headers, "traceparent");
    const parent = incoming === undefined ? undefined : extractTraceparent(incoming);
    const span = runtime?.startSpan("integration.a2a.request", { traceparent: incoming, attributes: { component: "a2a", transport: "http", protocol_version: A2A_PROTOCOL_VERSION, traceparent_valid: incoming === undefined || parent !== undefined } });
    const trace = span === undefined ? undefined : injectTraceparent(span.context);
    const child = async <T>(name: string, fn: () => T | Promise<T>, attributes: Record<string, unknown> = {}): Promise<T> => {
      const childSpan = runtime?.startSpan(`integration.a2a.${name}`, { parent: span?.context, attributes: { component: "a2a", protocol_version: A2A_PROTOCOL_VERSION, ...attributes } });
      try {
        const result = runtime === undefined || childSpan === undefined ? await fn() : await runtime.withContext(childSpan.context, fn);
        childSpan?.end("OK");
        return result;
      } catch (caught) {
        childSpan?.recordError(caught, `A2A_${name.toUpperCase()}_ERROR`);
        childSpan?.end("ERROR");
        throw caught;
      }
    };
    const execute = async (): Promise<{ body: Record<string, unknown> | null; traceparent?: string; statusCode: number }> => {
      let parsed: unknown = message;
      if (typeof message === "string") {
        try { parsed = JSON.parse(message); } catch { span?.recordError(new Error("parse"), "A2A_PARSE_ERROR"); span?.end("ERROR"); return { body: error(null, -32700, "parse error"), traceparent: trace, statusCode: 400 }; }
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) { span?.recordError(new Error("request"), "A2A_INVALID_REQUEST"); span?.end("ERROR"); return { body: error(null, -32600, "invalid request"), traceparent: trace, statusCode: 400 }; }
      const requestMessage = parsed as Record<string, unknown>;
      const id = requestMessage.id;
      if (id !== undefined && id !== null && typeof id !== "string" && typeof id !== "number") return { body: notification(requestMessage) ? null : error(null, -32600, "invalid request"), traceparent: trace, statusCode: 400 };
      if (requestMessage.jsonrpc !== "2.0" || typeof requestMessage.method !== "string") return { body: notification(requestMessage) ? null : error(id ?? null, -32600, "invalid request"), traceparent: trace, statusCode: 400 };
      if (notification(requestMessage)) return { body: null, traceparent: trace, statusCode: 204 };
      const method = requestMessage.method;
      if (["SendMessage", "SendStreamingMessage", "CancelTask", "SubscribeToTask", "CreateTaskPushNotificationConfig", "GetTaskPushNotificationConfig", "ListTaskPushNotificationConfigs", "DeleteTaskPushNotificationConfig"].includes(method)) return { body: error(id, A2A_UNSUPPORTED_OPERATION, "operation is disabled in read-only mode"), traceparent: trace, statusCode: 400 };
      if (method !== "GetTask") return { body: error(id, -32601, "method not found"), traceparent: trace, statusCode: 404 };
      const params = requestMessage.params;
      if (params === null || typeof params !== "object" || Array.isArray(params)) return { body: error(id, -32602, "invalid params"), traceparent: trace, statusCode: 400 };
      const input = params as Record<string, unknown>;
      if (input.tenant !== undefined && input.tenant !== "") return { body: error(id, -32602, "tenant is unsupported"), traceparent: trace, statusCode: 400 };
      const taskId = input.id;
      if (typeof taskId !== "string" || taskId.length === 0 || taskId.length > MAX_ID || /[\0\r\n]/u.test(taskId)) return { body: error(id, -32602, "task id is invalid"), traceparent: trace, statusCode: 400 };
      if (input.historyLength !== undefined && (!Number.isInteger(input.historyLength) || Number(input.historyLength) < 0 || Number(input.historyLength) > 100)) return { body: error(id, -32602, "history length is invalid"), traceparent: trace, statusCode: 400 };
      let identity: A2AIdentity | null = null;
      try { identity = await child("authentication", () => this.options.resolveIdentity === undefined ? null : this.options.resolveIdentity(request)); } catch { identity = null; }
      if (!validIdentity(identity)) { span?.recordError(new Error("unauthorized"), "A2A_AUTH_REQUIRED"); span?.end("ERROR"); return { body: error(id, A2A_TASK_NOT_FOUND, "task not found or inaccessible"), traceparent: trace, statusCode: 404 }; }
      const scopedIdentity = identity;
      const scopeValid = await child("scope_validation", () => validIdentity(scopedIdentity));
      if (!scopeValid) { span?.recordError(new Error("scope"), "A2A_SCOPE_REQUIRED"); span?.end("ERROR"); return { body: error(id, A2A_TASK_NOT_FOUND, "task not found or inaccessible"), traceparent: trace, statusCode: 404 }; }
      let status: A2ATaskStatus | null = null;
      try { status = await child("task_status_read", () => this.options.reader.read(taskId, scopedIdentity)); } catch { span?.recordError(new Error("reader"), "A2A_READER_ERROR"); span?.end("ERROR"); return { body: error(id, -32603, "task status unavailable"), traceparent: trace, statusCode: 500 }; }
      if (status === null) { span?.end("OK"); return { body: error(id, A2A_TASK_NOT_FOUND, "task not found or inaccessible"), traceparent: trace, statusCode: 404 }; }
      const task = await child("response_serialization", () => ({ id: status.taskId, contextId: status.contextId, status: { state: status.state, timestamp: status.updatedAt }, artifacts: [], history: [], metadata: { category: status.category, createdAt: status.createdAt, ...(status.errorCategory === undefined ? {} : { errorCategory: status.errorCategory }), ...(span === undefined ? {} : { traceId: span.context.trace_id }) } }));
      runtime?.recordMetric("a2a.task_status.read", 1, "counter", { component: "a2a", outcome: "success" });
      span?.end("OK");
      return { body: rpc(id, task), traceparent: trace, statusCode: 200 };
    };
    try {
      const result = runtime === undefined || span === undefined ? await execute() : await runtime.withContext(span.context, execute);
      if (span !== undefined && span.record.status === "UNSET") {
        if (result.statusCode >= 400) {
          const protocolSpan = runtime?.startSpan("integration.a2a.protocol_error", { parent: span.context, attributes: { component: "a2a", protocol_version: A2A_PROTOCOL_VERSION, http_status: result.statusCode } });
          protocolSpan?.end("ERROR");
          span.recordError(new Error("protocol error"), "A2A_PROTOCOL_ERROR");
          span.end("ERROR");
        } else span.end("OK");
      }
      return result;
    }
    catch { span?.recordError(new Error("internal"), "A2A_INTERNAL_ERROR"); span?.end("ERROR"); return { body: error((message && typeof message === "object" && "id" in (message as Record<string, unknown>)) ? (message as Record<string, unknown>).id : null, -32603, "internal error"), traceparent: trace, statusCode: 500 }; }
  }
  async shutdown(): Promise<void> {
    const runtime = this.options.runtimeObservability;
    const span = runtime?.startSpan("integration.a2a.shutdown", { attributes: { component: "a2a", protocol_version: A2A_PROTOCOL_VERSION } });
    // End before shutdown so the bounded exporter flush includes this span.
    // The shutdown promise still propagates exporter failures unchanged.
    span?.end("OK");
    await runtime?.shutdown();
  }
}
