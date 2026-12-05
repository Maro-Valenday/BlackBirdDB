import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import { createServer as createHttpServer } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { MemoryBrainCore } from "../memory-brain/core.ts";
import { MemoryRuntimeOrchestrator, type MemoryRuntimeRetrievalService } from "../memory-runtime/orchestrator.ts";
import type { MemoryIdentity } from "../memory-brain/contracts.ts";
import { classifyProxyError } from "./error-taxonomy.ts";
import { claimDelivery, inspectRecoverableDeliveries, prepareDelivery, transitionDelivery, type DurableDeliveryRecoveryItem, type DurableDeliveryStatus } from "../core/durable-delivery.ts";
import { GLOBAL_PROJECT } from "../core/records.ts";
import { redactCredentials } from "../core/telemetry.ts";
import type { ResourceGuard } from "../core/resource-guard.ts";
import {
  classifyContinuousRequest,
  composeContinuousQuery,
  contextDigest,
  selectMemoryDelta,
  createReadOnlyMemoryToolDispatcher,
  type ReadOnlyMemoryTools,
  READ_ONLY_MEMORY_TOOL_SCHEMAS,
  type ContinuousMemoryRequest,
  type ContinuousMemoryState,
  type ContinuousRequestKind,
} from "./continuous-memory.ts";
import type { ContinuousMemoryStateBackend } from "./continuous-memory-store.ts";
import type { ObservabilityRuntime, SpanHandle } from "../core/observability-runtime.ts";

export type CodexRequestKind = "MAIN" | "AUXILIARY" | "INTERNAL" | "UNKNOWN";
export type TraceEvent = { name: string; correlationId: string; values?: Record<string, string | number | boolean> };

export interface CodexGatewayOptions {
  brain?: MemoryBrainCore;
  retrieval?: MemoryRuntimeRetrievalService;
  resolveIdentity?: (spaceId: string, sessionId: string | null, headers: IncomingHttpHeaders, body: Record<string, unknown>) => MemoryIdentity | null;
  upstreamBaseUrl: string;
  upstreamApiKey?: string;
  listenHost?: string;
  maxBodyBytes?: number;
  timeoutMs?: number;
  /** Maximum gap between upstream SSE chunks before treating the stream as stalled. */
  streamIdleTimeoutMs?: number;
  maxConcurrent?: number;
  maxRecords?: number;
  maxContextChars?: number;
  /** Explicit host allowlist; defaults to the Nodule provider only. */
  upstreamAllowedHosts?: readonly string[];
  /** Insecure HTTP is only permitted when a caller explicitly opts in. */
  allowInsecureUpstream?: boolean;
  /** Forward the incoming provider bearer when no explicit provider key is configured. */
  forwardAuthorization?: boolean;
  /** Reports whether the configured DB/worker binding is ready. */
  ready?: () => boolean;
  trace?: (event: TraceEvent) => void;
  /** Optional OpenTelemetry-shaped runtime observer; failures are fail-open. */
  observability?: ObservabilityRuntime;
  acquire?: (input: { identity: MemoryIdentity; text: string; correlationId: string; responseId?: string }) => void | Promise<void>;
  /** Injectable transport for disposable tests; production defaults to fetch. */
  fetchImpl?: typeof fetch;
  /** Bounded upstream attempts. Pilot runs must set this to 1 explicitly. */
  maxUpstreamAttempts?: 1 | 2;
  /** Injectable bounded retry sleeper for deterministic tests. */
  sleepImpl?: (delayMs: number, signal: AbortSignal) => Promise<void>;
  /** Optional local bearer credential required before accepting a request. */
  inboundBearerToken?: string;
  /** Require a resolved session/project identity for every main request. */
  requireIdentity?: boolean;
  /** Strict one-turn guard for the controlled production pilot. */
  pilotMode?: boolean;
  /** Require an acknowledged host hook state before forwarding main requests. */
  requireWorkingStateAck?: boolean;
  /** Maximum retained pilot request fingerprints. */
  pilotRequestCacheSize?: number;
  /** Optional persisted state for per-forward retrieval and delta injection. */
  workingState?: ContinuousMemoryStateBackend;
  /** Optional V23-backed durable receipt store. No receipt schema is created here. */
  deliveryReceiptsDb?: DatabaseSync;
  /** Read-only startup inventory of receipts requiring recovery review. */
  onDeliveryRecovery?: (items: readonly DurableDeliveryRecoveryItem[]) => void;
  /** Per-identity read-only memory bridge for on-demand model tools. */
  memoryTools?: (identity: MemoryIdentity) => ReadOnlyMemoryTools;
  /** Optional observe-only resource instrumentation; it never controls user processes. */
  resourceGuard?: ResourceGuard;
}

const HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "host", "content-length"]);
// Only forward headers that describe the HTTP/OpenAI wire request. Session,
// proxy, cookie and arbitrary local x-* headers must stay inside BBDB.
const FORWARDABLE_HEADERS = new Set([
  "accept", "accept-encoding", "accept-language", "content-language", "idempotency-key",
  "openai-beta", "openai-organization", "openai-project", "originator", "traceparent",
  "tracestate", "user-agent", "x-request-id",
]);
const AUX_PATHS = ["/responses/compact", "/memories/trace_summarize", "/realtime/calls"];
// Codex Responses requests can legitimately contain a compacted turn and
// bounded tool/context metadata larger than the historical 2 MiB default.
// Use the existing finite ingress cap as the default so ordinary large turns
// are not rejected at an arbitrary lower threshold. The optional entrypoint
// control can lower this value, but it can never raise the 16 MiB hard cap.
const MAX_DEFAULT_BODY = 16 * 1024 * 1024;
const MAX_DEFAULT_CONTEXT = 6_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 300_000;
const MAX_REQUEST_TIMEOUT_MS = 3_600_000;
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 60_000;
const MAX_STREAM_IDLE_TIMEOUT_MS = 120_000;
const MAX_SSE_EVENT_BYTES = 1 * 1024 * 1024;
const MAX_SSE_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_SSE_DIAGNOSTIC_CHARS = 64 * 1024;
const MAX_RESPONSE_BODY_BYTES = 16 * 1024 * 1024;
const MAX_RESPONSE_DIAGNOSTIC_CHARS = 8 * 1024 * 1024;
const MAX_UPSTREAM_ERROR_BODY_CHARS = 8 * 1024;
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const RESPONSE_FORWARDABLE_HEADERS = new Set([
  "content-type", "cache-control", "retry-after",
  "ratelimit-limit", "ratelimit-remaining", "ratelimit-reset",
  "x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset",
  "x-request-id", "request-id", "openai-request-id", "traceparent", "tracestate",
]);

interface ActiveDeliveryReceipt {
  deliveryId: string;
  idempotencyKey: string;
  fencingToken: string;
  status: DurableDeliveryStatus;
}

interface SseReplay {
  output: Buffer;
  assembled: string;
  completed: boolean;
  pendingDoneFrame: Buffer;
  responseId: string | null;
  completedPayload: Record<string, unknown> | null;
  readError: unknown;
  bodyMissing: boolean;
  malformed: boolean;
}

async function readSseReplay(response: Response, signal: AbortSignal, idleTimeoutMs: number): Promise<SseReplay> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try { reader = response.body?.getReader(); } catch (error) {
    return { output: Buffer.alloc(0), assembled: "", completed: false, pendingDoneFrame: Buffer.alloc(0), responseId: null, completedPayload: null, readError: error, bodyMissing: false, malformed: false };
  }
  if (!reader) return { output: Buffer.alloc(0), assembled: "", completed: false, pendingDoneFrame: Buffer.alloc(0), responseId: null, completedPayload: null, readError: null, bodyMissing: true, malformed: false };
  let assembled = "";
  let completed = false;
  let sseWireBuffer = Buffer.alloc(0);
  let sseOutput = Buffer.alloc(0);
  let pendingDoneFrame = Buffer.alloc(0);
  let holdingDoneFrame = false;
  let responseId: string | null = null;
  let completedPayload: Record<string, unknown> | null = null;
  let malformed = false;
  const appendOutput = (current: Buffer, next: Buffer): Buffer => {
    if (current.length + next.length > MAX_SSE_BUFFER_BYTES) throw new Error("UPSTREAM_SSE_BUFFER_TOO_LARGE");
    return Buffer.concat([current, next]);
  };
  const appendDiagnostic = (current: string, next: string): string => bounded(`${current}${next}`, MAX_SSE_DIAGNOSTIC_CHARS);
  const inspectSseLine = (lineBytes: Buffer): void => {
    if (lineBytes.length > MAX_SSE_EVENT_BYTES) throw new Error("UPSTREAM_SSE_EVENT_TOO_LARGE");
    const line = lineBytes.toString("utf8").replace(/\r?\n$/u, "");
    if (holdingDoneFrame) {
      if (pendingDoneFrame.length + lineBytes.length > MAX_SSE_BUFFER_BYTES) throw new Error("UPSTREAM_SSE_BUFFER_TOO_LARGE");
      pendingDoneFrame = Buffer.concat([pendingDoneFrame, lineBytes]);
      if (line.trim() === "") holdingDoneFrame = false;
      return;
    }
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data) return;
    if (data === "[DONE]") { if (pendingDoneFrame.length + lineBytes.length > MAX_SSE_BUFFER_BYTES) throw new Error("UPSTREAM_SSE_BUFFER_TOO_LARGE"); pendingDoneFrame = Buffer.concat([pendingDoneFrame, lineBytes]); holdingDoneFrame = true; return; }
    try {
      const event = JSON.parse(data) as Record<string, unknown>;
      if (event.type === "response.completed") {
        const responsePayload = event.response;
        if (responsePayload === null || typeof responsePayload !== "object" || Array.isArray(responsePayload)) malformed = true;
        const status = responsePayload && typeof responsePayload === "object" ? (responsePayload as Record<string, unknown>).status : undefined;
        completed = status === "completed" && Boolean(responsePayload && typeof responsePayload === "object");
        if (responsePayload && typeof responsePayload === "object") {
          completedPayload = responsePayload as Record<string, unknown>;
          responseId = typeof completedPayload.id === "string" ? completedPayload.id : responseId;
          assembled = bounded(extractResponseText(completedPayload), MAX_SSE_DIAGNOSTIC_CHARS);
        }
      }
      if (event.type === "response.output_text.delta" && typeof event.delta === "string") assembled = appendDiagnostic(assembled, event.delta);
      const eventResponse = event.response;
      if (eventResponse && typeof eventResponse === "object" && typeof (eventResponse as Record<string, unknown>).id === "string") responseId = (eventResponse as Record<string, unknown>).id as string;
    } catch { malformed = true; /* client stream remains untouched */ }
  };
  const forwardSseChunk = (chunk: Buffer): void => {
    if (sseWireBuffer.length + chunk.length > MAX_SSE_BUFFER_BYTES) throw new Error("UPSTREAM_SSE_BUFFER_TOO_LARGE");
    sseWireBuffer = Buffer.concat([sseWireBuffer, chunk]);
    while (true) {
      const newline = sseWireBuffer.indexOf(0x0a);
      if (newline < 0) break;
      const lineBytes = sseWireBuffer.subarray(0, newline + 1);
      sseWireBuffer = sseWireBuffer.subarray(newline + 1);
      const line = lineBytes.toString("utf8").replace(/\r?\n$/u, "");
      const isDone = line.startsWith("data:") && line.slice(5).trim() === "[DONE]";
      inspectSseLine(lineBytes);
       if (!isDone && !holdingDoneFrame && pendingDoneFrame.length === 0) sseOutput = appendOutput(sseOutput, lineBytes);
       else if (!isDone && !holdingDoneFrame && pendingDoneFrame.length > 0 && line.trim() !== "") { sseOutput = appendOutput(sseOutput, Buffer.concat([pendingDoneFrame, lineBytes])); pendingDoneFrame = Buffer.alloc(0); }
    }
  };
  let readError: unknown = null;
  const readNext = (): Promise<ReadableStreamReadResult<Uint8Array>> => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); reject(new Error("UPSTREAM_STREAM_IDLE_TIMEOUT")); }, idleTimeoutMs);
    const onAbort = (): void => { clearTimeout(timer); reject(new Error("REQUEST_ABORTED")); };
    signal.addEventListener("abort", onAbort, { once: true });
    reader.read().then((value) => { clearTimeout(timer); signal.removeEventListener("abort", onAbort); resolve(value); }, (error: unknown) => { clearTimeout(timer); signal.removeEventListener("abort", onAbort); reject(error); });
  });
  try {
    while (true) {
      const next = await readNext();
      if (next.done) break;
      forwardSseChunk(Buffer.from(next.value));
    }
  } catch (error) {
    readError = error;
    try { await reader.cancel(); } catch { /* stream is already closed */ }
  }
  if (sseWireBuffer.length > 0) {
    try {
      const trailing = sseWireBuffer;
      const line = trailing.toString("utf8").replace(/\r?\n$/u, "");
      const isDone = line.startsWith("data:") && line.slice(5).trim() === "[DONE]";
      inspectSseLine(trailing);
      if (!isDone && !holdingDoneFrame && pendingDoneFrame.length === 0) sseOutput = appendOutput(sseOutput, trailing);
    } catch (error) { readError = error; }
  }
  return { output: sseOutput, assembled, completed, pendingDoneFrame, responseId, completedPayload, readError, bodyMissing: false, malformed };
}

function transitionReceipt(
  db: DatabaseSync,
  receipt: ActiveDeliveryReceipt,
  status: DurableDeliveryStatus,
  reason?: string,
): void {
  const next = transitionDelivery(db, {
    deliveryId: receipt.deliveryId,
    fencingToken: receipt.fencingToken,
    status,
    ...(reason === undefined ? {} : { reason }),
  });
  receipt.status = next.status;
}

function bounded(value: string, max: number): string { return Array.from(value).slice(0, max).join(""); }
function parseRetryAfterMs(value: string | null, now = Date.now()): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (/^-?\d+$/u.test(trimmed)) {
    if (trimmed.startsWith("-")) return null;
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds)) return Number.MAX_SAFE_INTEGER;
    return Math.min(Number.MAX_SAFE_INTEGER, seconds * 1_000);
  }
  // Do not let Date.parse reinterpret malformed numeric forms (for example
  // `-1` or `1.5`) as historical calendar dates.
  if (/^[+-]?\d+(?:\.\d+)?$/u.test(trimmed)) return null;
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return null;
  return Math.max(0, timestamp - now);
}
type Upstream429Category = "temporary" | "quota_exhausted" | "concurrency" | "unknown";
function classifyUpstream429(body: string, headers: Headers): Upstream429Category {
  const normalized = body.slice(0, 8_192).toLowerCase();
  if (/(?:insufficient[_ -]?quota|quota[^\n]{0,80}(?:exhaust|deplet|exceed)|(?:balance|credit)[^\n]{0,80}(?:exhaust|deplet|insufficient|zero)|billing|payment required|account[^\n]{0,40}(?:deplet|suspend))/u.test(normalized)) return "quota_exhausted";
  if (/(?:concurr|parallel[^\n]{0,40}(?:limit|request)|max[_ -]?concurrent|concurrency[_ -]?limit)/u.test(normalized)) return "concurrency";
  if (/(?:rate[_ -]?limit|rate limited|too many requests|temporar|try again|retry[- ]after|throttl|overload|busy)/u.test(normalized) || headers.has("retry-after")) return "temporary";
  return "unknown";
}
async function boundedResponseText(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (size < maxBytes) {
      const next = await reader.read();
      if (next.done) break;
      const chunk = Buffer.from(next.value);
      const remaining = maxBytes - size;
      chunks.push(chunk.subarray(0, remaining));
      size += Math.min(chunk.length, remaining);
      if (chunk.length > remaining) break;
    }
  } finally { try { await reader.cancel(); } catch { /* bounded probe */ } }
  return Buffer.concat(chunks).toString("utf8");
}
async function readResponseTextBounded(response: Response, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) return { text: "", truncated: false };
  const chunks: Buffer[] = [];
  let size = 0;
  let truncated = false;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      const chunk = Buffer.from(next.value);
      const remaining = maxBytes - size;
      if (remaining <= 0) { truncated = true; break; }
      if (chunk.length > remaining) {
        chunks.push(chunk.subarray(0, remaining));
        size += remaining;
        truncated = true;
        break;
      }
      chunks.push(chunk);
      size += chunk.length;
    }
  } finally {
    if (truncated) { try { await reader.cancel(); } catch { /* bounded response probe */ } }
  }
  return { text: Buffer.concat(chunks).toString("utf8"), truncated };
}
function forwardResponseHeaders(res: import("node:http").ServerResponse, response: Response): void {
  for (const [key, value] of response.headers) if (RESPONSE_FORWARDABLE_HEADERS.has(key.toLowerCase())) res.setHeader(key, value);
}
function safeUpstreamErrorBody(text: string, status: number): string {
  const safe = bounded(redactCredentials(text), MAX_UPSTREAM_ERROR_BODY_CHARS).trim();
  return safe || JSON.stringify({ error: "UPSTREAM_ERROR", upstream_status: status });
}
function defaultRetrySleep(delayMs: number, signal: AbortSignal): Promise<void> {
  if (delayMs <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error("REQUEST_ABORTED"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}
function safeEvidenceRef(value: string): string {
  const normalized = value.trim();
  if (!normalized) return "";
  const opaque = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/u;
  if (opaque.test(normalized) && !/(?:bearer|token|secret|api[_-]?key)/iu.test(normalized)) return normalized;
  return `ref:${createHash("sha256").update(normalized).digest("hex").slice(0, 20)}`;
}
function traceRecordValues(records: readonly { id: string; meta: Record<string, unknown> }[]): { memory_ids: string; evidence_refs: string } {
  const ids = [...new Set(records.map((record) => record.id).filter(Boolean))].slice(0, 32).join(",");
  const refs: string[] = [];
  for (const record of records) {
    const value = record.meta.evidence_refs ?? record.meta.evidence_ref;
    if (Array.isArray(value)) refs.push(...value.filter((item): item is string => typeof item === "string"));
    else if (typeof value === "string") refs.push(value);
  }
  return { memory_ids: ids, evidence_refs: [...new Set(refs.map(safeEvidenceRef).filter(Boolean))].slice(0, 32).join("|") };
}
function header(headers: IncomingHttpHeaders, key: string): string | null {
  const value = headers[key.toLowerCase()];
  return Array.isArray(value) ? value[0] ?? null : typeof value === "string" ? value : null;
}
function sessionId(headers: IncomingHttpHeaders, body: Record<string, unknown>, rejectConflicts = false): string | null {
  const metadata = body.client_metadata;
  const metadataSession = metadata && typeof metadata === "object" ? (metadata as Record<string, unknown>).session_id : undefined;
  const candidates = [header(headers, "session-id"), typeof metadataSession === "string" ? metadataSession : null, header(headers, "x-parent-conversation-id")]
    .map((value) => value?.trim() ? bounded(value.trim(), 240) : null)
    .filter((value): value is string => value !== null);
  const distinct = [...new Set(candidates)];
  if (rejectConflicts && distinct.length > 1) throw new Error("SESSION_IDENTITY_CONFLICT");
  return distinct[0] ?? null;
}
function sessionFingerprint(value: string | null): string {
  return value === null ? "none" : createHash("sha256").update(value).digest("hex").slice(0, 16);
}
function turnId(body: Record<string, unknown>): string | null {
  const metadata = body.client_metadata;
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const values = metadata as Record<string, unknown>;
  const direct = values.turn_id;
  if (typeof direct === "string" && direct.trim()) return bounded(direct.trim(), 240);
  const nested = values["x-codex-turn-metadata"];
  if (typeof nested === "string") {
    try {
      const parsed = JSON.parse(nested) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        const nestedTurn = (parsed as Record<string, unknown>).turn_id;
        if (typeof nestedTurn === "string" && nestedTurn.trim()) return bounded(nestedTurn.trim(), 240);
      }
    } catch { /* malformed optional metadata falls back to body fingerprint */ }
  } else if (nested !== null && typeof nested === "object" && !Array.isArray(nested)) {
    const nestedTurn = (nested as Record<string, unknown>).turn_id;
    if (typeof nestedTurn === "string" && nestedTurn.trim()) return bounded(nestedTurn.trim(), 240);
  }
  return null;
}
function requestIdentity(headers: IncomingHttpHeaders, body: Record<string, unknown>): string | null {
  const value = header(headers, "idempotency-key") ?? header(headers, "x-request-id");
  if (value?.trim()) return bounded(value.trim(), 240);
  const bodyValue = body.request_id;
  return typeof bodyValue === "string" && bodyValue.trim() ? bounded(bodyValue.trim(), 240) : null;
}
function requestFingerprint(path: string, spaceId: string, sid: string, body: Record<string, unknown>, turn: string | null, requestId: string | null): string {
  const material = { path, spaceId, sid, turn_id: turn, request_id: requestId, body };
  return createHash("sha256").update(JSON.stringify(material)).digest("hex");
}
function classify(path: string, headers: IncomingHttpHeaders, body: Record<string, unknown>): CodexRequestKind {
  const normalized = path.toLowerCase();
  if (AUX_PATHS.some((suffix) => normalized.endsWith(suffix))) return "AUXILIARY";
  if (header(headers, "x-openai-memgen-request")?.toLowerCase() === "true") return "AUXILIARY";
  const metadata = body.client_metadata;
  const thread = metadata && typeof metadata === "object" ? (metadata as Record<string, unknown>).thread_source : undefined;
  if (thread === "memory_consolidation" || thread === "system") return "INTERNAL";
  if (normalized.endsWith("/responses") || normalized.endsWith("/v1/responses")) return "MAIN";
  return "UNKNOWN";
}
function userText(body: Record<string, unknown>): string {
  const input = body.input;
  if (!Array.isArray(input)) return "";
  for (let i = input.length - 1; i >= 0; i -= 1) {
    const item = input[i];
    if (!item || typeof item !== "object") continue;
    const value = item as Record<string, unknown>;
    if (value.type !== "message" || value.role !== "user" || !Array.isArray(value.content)) continue;
    return bounded(value.content.filter((part): part is Record<string, unknown> => Boolean(part && typeof part === "object" && (part as Record<string, unknown>).type === "input_text" && typeof (part as Record<string, unknown>).text === "string")).map((part) => String(part.text)).join("\n").trim(), 6_000);
  }
  return "";
}

function metadata(body: Record<string, unknown>): Record<string, unknown> {
  const value = body.client_metadata;
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

const REQUEST_METADATA_RESTRICTED_KEY = /(?:prompt|transcript|conversation|messages?|tool[_-]?output|shell[_-]?output|file[_-]?(?:content|path|ref)|source[_-]?(?:content|path|ref)|private[_-]?(?:content|data|path)|continuous[_-]?memory|(?:workspace|project)[_-]?(?:root|state|path)|(?:canonical[_-]?root|working[_-]?directory)|(?:api[_-]?key|access[_-]?token|client[_-]?secret|password|authorization|private[_-]?key|bearer|token|secret)|(?:^|[_-])(?:env(?:ironment)?|variables?)(?:$|[_-]))/iu;
const REQUEST_METADATA_RESTRICTED_VALUE = /(?:\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b|\bBearer\s+[A-Za-z0-9._~+/=-]{12,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:full|conversation)\s+transcript\b|\b(?:system|user|assistant)\s*:\s*|\btool\s+response\s*:|https?:\/\/[^\s"'<>:@/]+:[^\s"'<>@/]+@|(?<![A-Za-z0-9_])(?:[A-Za-z]:[\\/]|\\\\|\/)[^\s"'<>]+|(?:%[A-Za-z_][A-Za-z0-9_]*%|\$[A-Za-z_][A-Za-z0-9_]*))/iu;
const REQUEST_METADATA_MAX_DEPTH = 8;
const REQUEST_METADATA_MAX_ITEMS = 64;
const REQUEST_METADATA_MAX_STRING_BYTES = 4_096;
const CODEX_ROLE_PATH = /^\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/u;

function validateRequestMetadataValue(value: unknown, depth: number, path: string, allowRoleAgentName = false): void {
  if (depth > REQUEST_METADATA_MAX_DEPTH) throw new Error("REQUEST_METADATA_INVALID");
  if (typeof value === "string") {
    if (Buffer.byteLength(value, "utf8") > REQUEST_METADATA_MAX_STRING_BYTES) throw new Error("REQUEST_METADATA_TOO_LARGE");
    if (allowRoleAgentName && path.endsWith(".agent_name") && CODEX_ROLE_PATH.test(value)) return;
    if (REQUEST_METADATA_RESTRICTED_VALUE.test(value)) throw new Error("REQUEST_METADATA_RESTRICTED");
    return;
  }
  if (value === null || typeof value === "number" || typeof value === "boolean") return;
  if (Array.isArray(value)) {
    if (value.length > REQUEST_METADATA_MAX_ITEMS) throw new Error("REQUEST_METADATA_TOO_LARGE");
    value.forEach((entry, index) => validateRequestMetadataValue(entry, depth + 1, `${path}[${index}]`, allowRoleAgentName));
    return;
  }
  if (typeof value !== "object") throw new Error("REQUEST_METADATA_INVALID");
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > REQUEST_METADATA_MAX_ITEMS) throw new Error("REQUEST_METADATA_TOO_LARGE");
  for (const [key, entry] of entries) {
    if (REQUEST_METADATA_RESTRICTED_KEY.test(key)) throw new Error("REQUEST_METADATA_RESTRICTED");
    const turnMetadata = path === "client_metadata" && key === "x-codex-turn-metadata";
    if (turnMetadata && typeof entry === "string") {
      if (Buffer.byteLength(entry, "utf8") > REQUEST_METADATA_MAX_STRING_BYTES) throw new Error("REQUEST_METADATA_TOO_LARGE");
      let parsed: unknown;
      try { parsed = JSON.parse(entry) as unknown; } catch { throw new Error("REQUEST_METADATA_INVALID"); }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("REQUEST_METADATA_INVALID");
      validateRequestMetadataValue(parsed, depth + 1, `${path}.${key}`, true);
    } else {
      validateRequestMetadataValue(entry, depth + 1, `${path}.${key}`, allowRoleAgentName);
    }
  }
}

function validateRequestMetadata(body: Record<string, unknown>): void {
  for (const name of ["metadata", "client_metadata"] as const) {
    const value = body[name];
    if (value === undefined || value === null) continue;
    if (typeof value !== "object" || Array.isArray(value)) throw new Error("REQUEST_METADATA_INVALID");
    validateRequestMetadataValue(value, 0, name);
  }
}

function metadataText(body: Record<string, unknown>, ...keys: string[]): string | null {
  const values = metadata(body);
  for (const key of keys) {
    const value = values[key];
    if (typeof value === "string" && value.trim() !== "") return bounded(value.trim(), 240);
  }
  return null;
}

function previousResponseId(body: Record<string, unknown>): string | null {
  return typeof body.previous_response_id === "string" && body.previous_response_id.trim() !== ""
    ? bounded(body.previous_response_id.trim(), 240)
    : null;
}

function safeFileRef(value: string, root: string): string {
  const normalized = value.replace(/\\/gu, "/").trim();
  const rootNormalized = root.replace(/\\/gu, "/").replace(/\/+$/u, "");
  const candidateLower = normalized.toLocaleLowerCase("en-US");
  const rootLower = rootNormalized.toLocaleLowerCase("en-US");
  const absolute = normalized.startsWith("/") || /^[A-Za-z]:\//u.test(normalized);
  if (!absolute) {
    const relative = normalized.replace(/^\.\//u, "");
    if (relative === "" || relative === "." || relative.split("/").includes("..")) {
      return `path:${createHash("sha256").update(normalized).digest("hex").slice(0, 24)}`;
    }
    return bounded(relative, 240);
  }
  if (candidateLower === rootLower) return ".";
  const prefix = `${rootLower}/`;
  if (candidateLower.startsWith(prefix)) {
    const relative = normalized.slice(rootNormalized.length + 1);
    if (!relative.split("/").includes("..")) return bounded(relative, 240);
  }
  return `path:${createHash("sha256").update(normalized).digest("hex").slice(0, 24)}`;
}

function extractFileRefs(body: Record<string, unknown>, root: string): string[] {
  const encoded = JSON.stringify(body.input ?? "");
  if (encoded === undefined) return [];
  const refs = encoded.match(/(?:[A-Za-z]:[\\/]|\/)[^"'\s]{1,240}\.(?:c|cc|cpp|cs|go|java|js|jsx|json|md|py|rs|sql|toml|ts|tsx|yaml|yml)(?=["'\s,}])/giu) ?? [];
  return [...new Set(refs.map((value) => safeFileRef(value, root)))].slice(0, 16);
}

function latestToolResult(body: Record<string, unknown>): { name: string; result: unknown; error?: unknown } | null {
  const input = body.input;
  if (!Array.isArray(input)) return null;
  for (let index = input.length - 1; index >= 0; index -= 1) {
    const item = input[index];
    if (!item || typeof item !== "object") continue;
    const value = item as Record<string, unknown>;
    const type = String(value.type ?? "");
    if (type === "function_call_output" || type === "tool_result" || (type === "message" && value.role === "tool")) {
      const result = value.output ?? value.content ?? value.result ?? "";
      const text = typeof result === "string" ? result : JSON.stringify(result);
      const isError = /(?:^|\b)(?:error|failed|failure|exception|traceback|exit\s*code\s*[1-9])/iu.test(String(text ?? ""));
      return { name: bounded(String(value.name ?? value.tool_name ?? type), 120), result, ...(isError ? { error: result } : {}) };
    }
  }
  return null;
}

function continuousRequestKind(path: string, kind: CodexRequestKind, body: Record<string, unknown>): ContinuousRequestKind {
  if (kind !== "MAIN") return "AUXILIARY_REQUEST";
  const meta = metadata(body);
  const requestKind = typeof meta.request_kind === "string" ? meta.request_kind.toLowerCase() : "";
  const threadSource = typeof meta.thread_source === "string" ? meta.thread_source.toLowerCase() : "";
  const isCompaction = path.toLowerCase().endsWith("/responses/compact") || /compact|compaction/u.test(requestKind) || /compact/u.test(threadSource);
  const isRetry = requestKind === "retry" || meta.retry === true;
  const isSubagent = typeof meta.agent_type === "string" || typeof meta.subagent_kind === "string" || typeof meta.parent_thread_id === "string";
  const tool = latestToolResult(body);
  return classifyContinuousRequest({ isCompaction, isRetry, isSubagent, isAuxiliary: false, toolName: tool?.name, prompt: userText(body) });
}

function continuousRequest(identity: MemoryIdentity, path: string, kind: CodexRequestKind, body: Record<string, unknown>): ContinuousMemoryRequest {
  const tool = latestToolResult(body);
  const requestKind = continuousRequestKind(path, kind, body);
  const meta = metadata(body);
  const request: ContinuousMemoryRequest = {
    sessionId: identity.session,
    project: identity.project,
    root: identity.root,
    turnId: turnId(body),
    prompt: userText(body),
    kind: requestKind,
    isRetry: requestKind === "RETRY",
    isCompaction: requestKind === "COMPACTION_CONTINUATION",
    isSubagent: requestKind === "SUBAGENT_REQUEST",
    isAuxiliary: kind !== "MAIN",
    ...(tool === null ? {} : { toolName: tool.name, toolResult: tool.result, ...(tool.error === undefined ? {} : { error: tool.error }) }),
    fileRefs: extractFileRefs(body, identity.root),
  };
  // Keep a continuity marker available for diagnostics without treating it as
  // an identity source. It is never persisted in the working-state payload.
  void previousResponseId(body);
  void metadataText(body, "turn_id", "request_kind");
  void meta;
  return request;
}

function responseStateRequest(base: ContinuousMemoryRequest, text: string, calls: { names: readonly string[]; count: number }): ContinuousMemoryRequest {
  return {
    ...base,
    prompt: undefined,
    kind: "REASONING_CONTINUATION",
    toolName: calls.count > 0 ? `model:${calls.names.join(",").slice(0, 120)}` : "model_response",
    toolResult: { status: "model_response", summary: bounded(text, 700), tool_calls: calls.count },
    error: undefined,
  };
}

function injectContinuous(
  body: Record<string, unknown>,
  context: string,
  correlationId: string,
  generation: number,
): { body: Record<string, unknown>; injected: boolean; digest: string; injectedBytes: number; reason?: string } {
  const digest = contextDigest(context);
  const marker = `<!-- BBDB_MEMORY_PROXY digest=${digest} generation=${generation} -->`;
  const input = body.input;
  if (!Array.isArray(input) || input.length === 0) return { body, injected: false, digest, injectedBytes: 0, reason: "input_missing" };
  const candidates = input.map((item, index) => ({ item, index })).filter(({ item }) => item && typeof item === "object" && (item as Record<string, unknown>).type === "message" && Array.isArray((item as Record<string, unknown>).content));
  const selected = candidates.find(({ item }) => (item as Record<string, unknown>).role === "developer") ?? candidates[0];
  const copy = JSON.parse(JSON.stringify(body)) as Record<string, unknown>;
  const copyInput = copy.input as unknown[];
  const injectedText = `${marker}\n${bounded(context, MAX_DEFAULT_CONTEXT)}\n<!-- BBDB_MEMORY_PROXY_END correlation=${bounded(correlationId, 120)} -->`;
  if (selected === undefined) {
    // Responses continuations may contain only function_call_output items.
    // Add a developer message so retrieval remains effective without mutating
    // the tool result or relying on a missing user/developer item.
    copyInput.unshift({ type: "message", role: "developer", content: [{ type: "input_text", text: injectedText }] });
    return { body: copy, injected: true, digest, injectedBytes: Buffer.byteLength(injectedText) };
  }
  const content = (selected.item as Record<string, unknown>).content as unknown[];
  if (content.some((part) => typeof part === "object" && part !== null && String((part as Record<string, unknown>).text ?? "").includes(marker))) return { body, injected: false, digest, injectedBytes: 0, reason: "already_injected" };
  const copySelected = copyInput[selected.index] as Record<string, unknown>;
  (copySelected.content as unknown[]).push({ type: "input_text", text: injectedText });
  return { body: copy, injected: true, digest, injectedBytes: Buffer.byteLength(injectedText) };
}
function inject(body: Record<string, unknown>, context: string, correlationId: string): { body: Record<string, unknown>; injected: boolean; digest: string; injectedBytes: number; reason?: string } {
  const digest = createHash("sha256").update(context).digest("hex").slice(0, 24);
  const marker = `<!-- BBDB_MEMORY_PROXY digest=${digest} -->`;
  const input = body.input;
  if (!Array.isArray(input) || input.length === 0) return { body, injected: false, digest, injectedBytes: 0, reason: "input_missing" };
  const candidateIndices = input.map((item, index) => ({ item, index })).filter(({ item }) => item && typeof item === "object" && (item as Record<string, unknown>).type === "message" && Array.isArray((item as Record<string, unknown>).content));
  const selected = candidateIndices.find(({ item }) => (item as Record<string, unknown>).role === "developer");
  const copy = JSON.parse(JSON.stringify(body)) as Record<string, unknown>;
  const copyInput = copy.input as unknown[];
  const injectedText = `${marker}\n${bounded(context, MAX_DEFAULT_CONTEXT)}\n<!-- BBDB_MEMORY_PROXY_END correlation=${bounded(correlationId, 120)} -->`;
  if (selected === undefined) {
    // Keep proxy instructions separate from user content when no developer
    // message was supplied by the caller.
    copyInput.unshift({ type: "message", role: "developer", content: [{ type: "input_text", text: injectedText }] });
    return { body: copy, injected: true, digest, injectedBytes: Buffer.byteLength(injectedText) };
  }
  const content = (selected.item as Record<string, unknown>).content as unknown[];
  if (content.some((part) => typeof part === "object" && part !== null && String((part as Record<string, unknown>).text ?? "").includes("BBDB_MEMORY_PROXY digest="))) return { body, injected: false, digest, injectedBytes: 0, reason: "already_injected" };
  const copySelected = copyInput[selected.index] as Record<string, unknown>;
  (copySelected.content as unknown[]).push({ type: "input_text", text: injectedText });
  return { body: copy, injected: true, digest, injectedBytes: Buffer.byteLength(injectedText) };
}
function extractResponseText(payload: Record<string, unknown>): string {
  const output = payload.output;
  if (!Array.isArray(output)) return typeof payload.output_text === "string" ? bounded(payload.output_text, 12_000) : "";
  const chunks: string[] = [];
  for (const item of output) {
    if (!item || typeof item !== "object") continue;
    const content = (item as Record<string, unknown>).content;
    if (!Array.isArray(content)) continue;
    for (const part of content) if (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string") chunks.push(String((part as Record<string, unknown>).text));
  }
  return bounded(chunks.join("\n").trim(), 12_000);
}
function toolCallSummary(payload: Record<string, unknown>): { count: number; names: string[]; call_ids: string[] } {
  const output = payload.output;
  if (!Array.isArray(output)) return { count: 0, names: [], call_ids: [] };
  const calls = output.filter((item) => item && typeof item === "object" && ["function_call", "tool_call"].includes(String((item as Record<string, unknown>).type)));
  return {
    count: calls.length,
    names: [...new Set(calls.map((item) => typeof (item as Record<string, unknown>).name === "string" ? bounded(String((item as Record<string, unknown>).name), 120) : "").filter(Boolean))].slice(0, 16),
    call_ids: [...new Set(calls.map((item) => typeof (item as Record<string, unknown>).call_id === "string" ? bounded(String((item as Record<string, unknown>).call_id), 120) : "").filter(Boolean))].slice(0, 16),
  };
}
function restrictContext(context: string | null, ids: ReadonlySet<string>, maxChars: number): string {
  if (!context) return "";
  const lines = context.split(/\r?\n/u);
  const kept: string[] = [];
  for (const line of lines) {
    if (line.startsWith("BBDB memory reference data:") || line.trim() === "") { kept.push(line); continue; }
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (typeof parsed.id === "string" && ids.has(parsed.id)) kept.push(line);
    } catch { /* malformed renderer lines are not trusted for injection */ }
  }
  return bounded(kept.join("\n"), maxChars);
}
function upstreamUrl(base: string, route: string, allowedHosts: readonly string[], allowInsecure: boolean): string {
  const parsed = new URL(base);
  if (parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error("UPSTREAM_URL_INVALID");
  if ((!allowInsecure && parsed.protocol !== "https:") || !allowedHosts.some((host) => host.toLowerCase() === parsed.hostname.toLowerCase())) throw new Error("UPSTREAM_HOST_NOT_ALLOWED");
  if (parsed.protocol === "https:" && parsed.port !== "" && parsed.port !== "443") throw new Error("UPSTREAM_PORT_NOT_ALLOWED");
  const basePath = parsed.pathname.replace(/\/+$/u, "").replace(/\/v1$/u, "");
  parsed.pathname = `${basePath}${route}`;
  parsed.search = "";
  return parsed.toString();
}
function upstreamRoute(path: string): string {
  const match = path.match(/^\/codex\/[^/]+(?<route>\/v1\/responses(?:\/compact)?|\/responses(?:\/compact)?|\/memories\/trace_summarize|\/realtime\/calls)$/u);
  const route = match?.groups?.route ?? "/v1/responses";
  if (route === "/responses" || route === "/responses/compact") return `/v1${route}`;
  return route;
}
function copyHeaders(headers: IncomingHttpHeaders, apiKey?: string, forwardAuthorization = false): Record<string, string> {
  const result: Record<string, string> = {};
  const incomingAuthorization = header(headers, "authorization");
  for (const [key, value] of Object.entries(headers)) {
    const normalized = key.toLowerCase();
    // The local proxy has no provider credential of its own. Do not forward a
    // local auth header, cookies, client/session identity or arbitrary x-*.
    if (HOP.has(normalized) || normalized === "authorization" || normalized === "cookie" || normalized === "set-cookie" || normalized.startsWith("x-forwarded-") || normalized === "x-real-ip" || normalized.startsWith("x-bbdb-") || normalized === "session-id" || normalized === "x-parent-conversation-id" || normalized === "x-openai-memgen-request") continue;
    if (FORWARDABLE_HEADERS.has(normalized) && typeof value === "string") result[normalized] = value;
  }
  if (apiKey?.trim()) result.authorization = `Bearer ${apiKey.trim()}`;
  else if (forwardAuthorization && incomingAuthorization?.trim()) result.authorization = incomingAuthorization.trim();
  return result;
}

function hasExpectedBearer(headers: IncomingHttpHeaders, expectedToken: string | undefined): boolean {
  if (expectedToken === undefined) return true;
  const value = header(headers, "authorization");
  if (value === null || !/^Bearer\s+\S+$/u.test(value)) return false;
  const supplied = value.replace(/^Bearer\s+/u, "");
  const expected = expectedToken.trim();
  if (expected === "" || supplied.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(supplied, "utf8"), Buffer.from(expected, "utf8"));
}
function contentLength(headers: IncomingHttpHeaders): number | null {
  const value = header(headers, "content-length");
  if (value === null || value.trim() === "") return null;
  if (!/^\d+$/u.test(value.trim())) throw new Error("REQUEST_CONTENT_LENGTH_INVALID");
  const parsed = Number(value.trim());
  if (!Number.isSafeInteger(parsed)) throw new Error("REQUEST_CONTENT_LENGTH_INVALID");
  return parsed;
}
async function readBody(req: IncomingMessage, limit: number, expectedLength: number | null = null): Promise<string> {
  let size = 0; const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk as Uint8Array);
    size += buffer.length;
    if (size > limit) {
      // Continue consuming the current request so Node can close or reuse the
      // connection cleanly; never retain the oversized payload in memory.
      req.resume();
      throw new Error("REQUEST_BODY_TOO_LARGE");
    }
    chunks.push(buffer);
  }
  if (expectedLength !== null && size !== expectedLength) throw new Error("REQUEST_BODY_LENGTH_MISMATCH");
  return Buffer.concat(chunks).toString("utf8");
}

export function createCodexGateway(options: CodexGatewayOptions) {
  const maxBody = Math.max(64 * 1024, Math.min(16 * 1024 * 1024, options.maxBodyBytes ?? MAX_DEFAULT_BODY));
  const timeoutMs = Math.max(500, Math.min(MAX_REQUEST_TIMEOUT_MS, options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS));
  const streamIdleTimeoutMs = Math.max(500, Math.min(MAX_STREAM_IDLE_TIMEOUT_MS, options.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS));
  const maxConcurrent = Math.max(1, Math.min(64, options.maxConcurrent ?? 8));
  const pilotMode = options.pilotMode === true;
  const requireIdentity = options.requireIdentity === true;
  const maxUpstreamAttempts = pilotMode ? 1 : options.maxUpstreamAttempts ?? 2;
  if (maxUpstreamAttempts !== 1 && maxUpstreamAttempts !== 2) throw new Error("UPSTREAM_ATTEMPT_LIMIT_INVALID");
  const allowedHosts = (options.upstreamAllowedHosts ?? ["nodule-provider.store"]).map((host) => host.trim().toLowerCase()).filter(Boolean);
  if (allowedHosts.length === 0) throw new Error("UPSTREAM_ALLOWLIST_EMPTY");
  const runtime = new MemoryRuntimeOrchestrator({ ...(options.brain === undefined ? {} : { brain: options.brain }), ...(options.retrieval === undefined ? {} : { retrieval: options.retrieval }), maxRecords: options.maxRecords ?? 8, maxChars: options.maxContextChars ?? MAX_DEFAULT_CONTEXT, defaultTimeoutMs: Math.min(timeoutMs, 500), maxTimeoutMs: Math.min(timeoutMs, 1_000) });
  if (options.deliveryReceiptsDb !== undefined && options.onDeliveryRecovery !== undefined) {
    // Discovery is deliberately read-only. It neither claims receipts nor
    // attempts provider reconciliation; the integration layer owns that policy.
    options.onDeliveryRecovery(inspectRecoverableDeliveries(options.deliveryReceiptsDb));
  }
  let active = 0;
  const pilotRequestCache = new Map<string, number>();
  const pilotRequestCacheSize = Math.max(16, Math.min(4_096, options.pilotRequestCacheSize ?? 2_048));
  const acquiredResponses = new Set<string>();
  const pendingResponses = new Set<string>();
  const rememberResponse = async (identity: MemoryIdentity, text: string, correlationId: string, responseId?: string): Promise<boolean> => {
    if (options.acquire === undefined) return false;
    const identityKey = `${identity.project}\u0000${identity.root}\u0000${responseId ?? correlationId}`;
    if (acquiredResponses.has(identityKey) || pendingResponses.has(identityKey)) return false;
    pendingResponses.add(identityKey);
    try {
      await options.acquire({ identity, text, correlationId, ...(responseId === undefined ? {} : { responseId }) });
      acquiredResponses.add(identityKey);
      // Keep the idempotency cache bounded in a long-lived proxy process.
      if (acquiredResponses.size > 2_048) acquiredResponses.delete(acquiredResponses.values().next().value as string);
      return true;
    } finally {
      pendingResponses.delete(identityKey);
    }
  };
  const server = createHttpServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (req.method === "GET" && (path === "/healthz" || path === "/readyz")) {
      const ready = options.ready?.() ?? true;
      res.statusCode = path === "/readyz" && !ready ? 503 : 200;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ status: path === "/healthz" ? "ok" : ready ? "ready" : "not_ready", service: "blackbird-memory-proxy", endpoint: path.slice(1) }));
      return;
    }
    if (req.method !== "POST" || !/^\/codex\/[^/]+(?:\/v1)?\/(?:responses(?:\/compact)?|memories\/trace_summarize|realtime\/calls|memory\/tools)$/u.test(path)) { res.statusCode = 404; res.end("not found"); return; }
    if (!hasExpectedBearer(req.headers, options.inboundBearerToken)) { res.statusCode = 401; res.setHeader("www-authenticate", "Bearer"); res.end(JSON.stringify({ error: "PROXY_AUTH_INVALID" })); return; }
    if (requireIdentity && options.ready !== undefined && !options.ready()) { res.statusCode = 503; res.setHeader("content-type", "application/json; charset=utf-8"); res.end(JSON.stringify({ error: "PROXY_NOT_READY" })); return; }
    const suppliedCorrelation = header(req.headers, "x-correlation-id");
    const correlationId = suppliedCorrelation?.trim()
      ? `req:${createHash("sha256").update(suppliedCorrelation).digest("hex").slice(0, 24)}`
      : randomUUID();
    if (active >= maxConcurrent) {
      options.trace?.({ name: "local_429_rejected", correlationId, values: { source: "bbdb", category: "concurrency", status: 429, active, max_concurrent: maxConcurrent } });
      res.statusCode = 429;
      // Make local admission backpressure explicit to callers.  This is a
      // local capacity signal, not an upstream provider rate limit; the short
      // bounded delay avoids a tight client retry loop without creating a
      // waiting queue in the proxy.
      res.setHeader("retry-after", "1");
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ error: "proxy concurrency limit", source: "bbdb", category: "concurrency" }));
      return;
    }
    active += 1;
    const routeKind = path.endsWith("/memory/tools") ? "memory_tools" : path.endsWith("/responses/compact") ? "responses_compact" : path.includes("/responses") ? "responses" : "other";
    const requestSpan: SpanHandle | undefined = options.observability?.startSpan("proxy.request", {
      traceparent: header(req.headers, "traceparent") ?? undefined,
      context: { request_id: correlationId },
      attributes: { component: "memory-proxy", route: routeKind, method: req.method },
    });
    let requestSpanError: unknown = null;
    options.observability?.recordMetric("bbdb.proxy.requests", 1, "counter", { route: routeKind, method: req.method });
    options.resourceGuard?.observeRequestStarted();
    let observedSse = false;
    let removeAbortHandlers: (() => void) | null = null;
    let deliveryReceipt: ActiveDeliveryReceipt | null = null;
    let upstreamCompleted = false;
    // Once fetch has been invoked, any later exception can be caused by a
    // provider-side transport or response stream. Keep that boundary so an
    // arbitrary provider exception is never reflected as a raw client error.
    let upstreamRequestStarted = false;
    try {
      const encoding = header(req.headers, "content-encoding")?.trim().toLowerCase();
      if (encoding !== undefined && encoding !== "" && encoding !== "identity") {
        req.resume();
        throw new Error("REQUEST_CONTENT_ENCODING_UNSUPPORTED");
      }
      const declaredLength = contentLength(req.headers);
      if (declaredLength !== null && declaredLength > maxBody) {
        req.resume();
        options.trace?.({ name: "local_413_rejected", correlationId, values: { source: "bbdb", category: "request_payload_too_large", status: 413, declared_bytes: declaredLength, limit_bytes: maxBody } });
        throw new Error("REQUEST_BODY_TOO_LARGE");
      }
      const raw = await readBody(req, maxBody, declaredLength);
      options.trace?.({ name: "request_body_received", correlationId, values: { bytes: Buffer.byteLength(raw, "utf8"), declared_bytes: declaredLength ?? -1, limit_bytes: maxBody } });
      const parsed = JSON.parse(raw) as unknown;
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("REQUEST_BODY_INVALID");
      const body = parsed as Record<string, unknown>;
      validateRequestMetadata(body);
      const spaceMatch = path.match(/^\/codex\/([^/]+)/u); const spaceId = spaceMatch?.[1] ?? "";
      const kind = classify(path, req.headers, body); options.trace?.({ name: "request_classified", correlationId, values: { kind, spaceId } });
      let outbound = body; let identity: MemoryIdentity | null = null; const sid = sessionId(req.headers, body, requireIdentity); const turn = turnId(body); const requestId = requestIdentity(req.headers, body);
      let continuousRequestValue: ContinuousMemoryRequest | null = null;
      let continuousState: ContinuousMemoryState | null = null;
      let continuousKind: ContinuousRequestKind | null = null;
      const memoryToolRoute = path.toLowerCase().endsWith("/memory/tools");
      const compactionRoute = path.toLowerCase().endsWith("/responses/compact");
      if ((kind === "MAIN" || memoryToolRoute || compactionRoute) && options.resolveIdentity !== undefined) identity = options.resolveIdentity(spaceId, sid, req.headers, body);
      if (memoryToolRoute) {
        if (identity === null || options.memoryTools === undefined) throw new Error(identity === null ? "GLOBAL_IDENTITY_REQUIRED" : "MEMORY_TOOLS_UNAVAILABLE");
        const name = typeof body.name === "string" ? body.name : "";
        const args = body.arguments !== null && typeof body.arguments === "object" && !Array.isArray(body.arguments) ? body.arguments as Record<string, unknown> : {};
        const dispatch = createReadOnlyMemoryToolDispatcher(options.memoryTools(identity));
        const result = await dispatch(name, args);
        options.trace?.({ name: "on_demand_memory_call", correlationId, values: { tool: name, session_fingerprint: sessionFingerprint(identity.session) } });
        res.statusCode = 200;
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ name, result, read_only: true, schemas: READ_ONLY_MEMORY_TOOL_SCHEMAS }));
        return;
      }
      if ((kind === "MAIN" || compactionRoute) && requireIdentity && identity === null) throw new Error("GLOBAL_IDENTITY_REQUIRED");
      if (pilotMode && kind !== "MAIN") throw new Error("PILOT_ROUTE_NOT_ALLOWED");
      if (pilotMode && identity === null) {
        options.trace?.({ name: "pilot_binding_rejected", correlationId, values: { reason: "identity_unresolved", session_fingerprint: sessionFingerprint(sid) } });
        throw new Error("PILOT_SESSION_BINDING_REQUIRED");
      }
      if (pilotMode && identity !== null) options.trace?.({ name: "pilot_binding_resolved", correlationId, values: { actual_session_fingerprint: sessionFingerprint(sid), approved_session_fingerprint: sessionFingerprint(identity.session) } });
      if (pilotMode && sid !== null) {
        const fingerprint = requestFingerprint(path, spaceId, sid, body, turn, requestId);
        if (pilotRequestCache.has(fingerprint)) {
          options.trace?.({ name: "pilot_duplicate_blocked", correlationId, values: { session_fingerprint: sessionFingerprint(sid) } });
          throw new Error("PILOT_TURN_ALREADY_ATTEMPTED");
        }
        pilotRequestCache.set(fingerprint, Date.now());
        while (pilotRequestCache.size > pilotRequestCacheSize) pilotRequestCache.delete(pilotRequestCache.keys().next().value as string);
      }
      if (kind === "MAIN" && identity !== null) {
        if (options.workingState !== undefined) {
          continuousRequestValue = continuousRequest(identity, path, kind, body);
          continuousKind = continuousRequestValue.kind ?? "USER_TASK_REQUEST";
          let stateFailure: unknown = null;
          try {
            const prior = options.workingState.get(identity);
            if (options.requireWorkingStateAck === true) {
              if (prior === null || prior.hostEventSequence === 0) throw new Error("HOST_EVENT_MISSING");
              if (prior.acknowledgedEventSequence < prior.hostEventSequence) throw new Error("WORKING_STATE_STALE");
            }
            if (continuousKind === "COMPACTION_CONTINUATION") options.workingState.reset(identity, continuousRequestValue);
            continuousState = options.workingState.record(identity, continuousRequestValue);
            options.trace?.({ name: "session_state_updated", correlationId, values: { request_kind: continuousKind, session_fingerprint: sessionFingerprint(identity.session), state_present: prior !== null, tool_result: continuousRequestValue.toolResult !== undefined } });
          } catch (error) {
            stateFailure = error;
            options.trace?.({ name: "session_state_update_error", correlationId, values: { code: error instanceof Error ? error.message.slice(0, 120) : "STATE_UPDATE_FAILED" } });
            continuousState = null;
          }
          if (stateFailure !== null) throw stateFailure;
          if (options.requireWorkingStateAck === true) {
            if (continuousState === null || continuousState.hostEventSequence === 0) throw new Error("HOST_EVENT_MISSING");
            if (continuousState.acknowledgedEventSequence < continuousState.hostEventSequence) throw new Error("WORKING_STATE_STALE");
          }
        }
        const query = options.workingState === undefined
          ? userText(body)
          : composeContinuousQuery(continuousRequestValue!, continuousState);
        // PROJECT/GLOBAL and SESSION are separate bounded lanes. The runtime
        // intentionally keeps project records session-neutral, so a gateway
        // request needs both lanes to deliver project knowledge and the
        // current conversation without crossing another session boundary.
        const laneChars = Math.max(256, Math.floor((options.maxContextChars ?? MAX_DEFAULT_CONTEXT) / 2));
        const [projectStable, globalStable, session] = await Promise.all([
          runtime.deliver({ identity, query, policy: "PROJECT", maxRecords: options.maxRecords, maxChars: laneChars, deliveryKey: `${correlationId}:project` }),
          // The brain is bound to the caller identity, so GLOBAL recall must
          // query both scopes first and then retain only GLOBAL_PROJECT rows.
          runtime.deliver({ identity, query, policy: "GLOBAL", maxRecords: 32, maxChars: options.maxContextChars ?? MAX_DEFAULT_CONTEXT, deliveryKey: `${correlationId}:global` }),
          runtime.deliver({ identity, query, policy: "SESSION", maxRecords: options.maxRecords, maxChars: laneChars, deliveryKey: `${correlationId}:session` }),
        ]);
        const retrievedRecords = [...session.records, ...projectStable.records, ...globalStable.records];
        const retrievedTrace = traceRecordValues(retrievedRecords);
        options.trace?.({ name: "memory_retrieved", correlationId, values: {
          session_fingerprint: sessionFingerprint(identity.session),
          project_scope: identity.project,
          ...retrievedTrace,
          project_records: projectStable.records.length,
          global_records: globalStable.records.length,
          session_records: session.records.length,
          elapsed_ms: projectStable.elapsed_ms + globalStable.elapsed_ms + session.elapsed_ms,
        } });
        const projectRecords = projectStable.records.filter((record) => record.session_id === null);
        const globalRecords = globalStable.records.filter((record) => record.project === GLOBAL_PROJECT && record.session_id === null);
        const projectContext = restrictContext(projectStable.context, new Set(projectRecords.map((record) => record.id)), laneChars);
        const globalContext = restrictContext(globalStable.context, new Set(globalRecords.map((record) => record.id)), laneChars);
        const seen = new Set<string>();
        const sessionContext = session.records.filter((record) => { if (seen.has(record.id)) return false; seen.add(record.id); return true; }).length > 0 ? session.context : "";
        const contextText = bounded([sessionContext, projectContext, globalContext].filter((part): part is string => typeof part === "string" && part.trim() !== "").join("\n"), options.maxContextChars ?? MAX_DEFAULT_CONTEXT);
        const composedDigest = createHash("sha256").update(contextText).digest("hex").slice(0, 24);
        const allRecordIds = retrievedRecords.map((record) => record.id);
        const deltaIds = options.workingState === undefined || continuousState === null
          ? allRecordIds
          : selectMemoryDelta(continuousState.usedMemoryIds, allRecordIds);
        const deltaContext = options.workingState === undefined || continuousState === null
          ? contextText
          : deltaIds.length > 0
            ? restrictContext(contextText, new Set(deltaIds), options.maxContextChars ?? MAX_DEFAULT_CONTEXT)
            : "";
        options.trace?.({ name: "memory_composed", correlationId, values: {
          session_fingerprint: sessionFingerprint(identity.session),
          project_scope: identity.project,
          ...retrievedTrace,
          digest: composedDigest,
          records: session.records.length + projectRecords.length + globalRecords.length,
          bytes: Buffer.byteLength(contextText),
          token_estimate: Math.ceil(Buffer.byteLength(contextText) / 4),
          request_kind: continuousKind ?? "LEGACY",
          memories_injected: deltaIds.length,
          memory_context_version: composedDigest,
          injection_generation: continuousState?.injectionGeneration ?? 0,
        } });
        if (contextText) {
          const result = options.workingState === undefined || continuousState === null
            ? inject(body, contextText, correlationId)
            : deltaContext
              ? injectContinuous(body, deltaContext, correlationId, continuousState.injectionGeneration + 1)
              : { body, injected: false, digest: composedDigest, injectedBytes: 0, reason: "no_context_delta" };
          outbound = result.body;
          if (result.injected && options.deliveryReceiptsDb !== undefined) {
            const requestIdHash = createHash("sha256").update(requestId ?? correlationId).digest("hex");
            const rootHash = createHash("sha256").update(identity.root).digest("hex");
            const sessionHash = createHash("sha256").update(identity.session).digest("hex");
            const payloadDigest = createHash("sha256").update(JSON.stringify(outbound) ?? "").digest("hex");
            const memoryRevision = createHash("sha256").update(JSON.stringify(retrievedRecords.map((record) => ({
              id: record.id,
              content_hash: record.content_hash,
              status: record.status,
              superseded_by: record.superseded_by,
            })))).digest("hex");
            const snapshotId = `proxy-context:${result.digest}`;
            const idempotencyKey = createHash("sha256").update(JSON.stringify({
              project: identity.project,
              root: rootHash,
              session: sessionHash,
              request: requestIdHash,
              snapshot: snapshotId,
              payload: payloadDigest,
            })).digest("hex");
            const prepared = prepareDelivery(options.deliveryReceiptsDb, {
              idempotencyKey,
              project: identity.project,
              root: rootHash,
              session: sessionHash,
              requestId: requestIdHash,
              snapshotId,
              memoryRevision,
              codeRevision: "proxy-context-v1",
              payloadDigest,
            });
            const claim = claimDelivery(options.deliveryReceiptsDb, prepared.deliveryId, timeoutMs + 30_000);
            if (claim?.fencingToken === null || claim === null) throw new Error("DELIVERY_RECEIPT_ALREADY_CLAIMED");
            deliveryReceipt = { deliveryId: claim.deliveryId, idempotencyKey: prepared.idempotencyKey, fencingToken: claim.fencingToken, status: claim.status };
            options.trace?.({ name: "delivery_receipt_prepared", correlationId, values: { status: "PREPARED", snapshot_digest: result.digest } });
          }
          if (options.workingState !== undefined && continuousState !== null && result.injected) {
            try { continuousState = options.workingState.record(identity, continuousRequestValue!, deltaContext, deltaIds); } catch (error) { options.trace?.({ name: "session_state_update_error", correlationId, values: { code: error instanceof Error ? error.message.slice(0, 120) : "INJECTION_STATE_UPDATE_FAILED" } }); }
          }
          options.trace?.({ name: result.injected ? "request_injected" : "injection_skipped", correlationId, values: { session_fingerprint: sessionFingerprint(identity.session), project_scope: identity.project, ...retrievedTrace, digest: result.digest, records: session.records.length + projectRecords.length + globalRecords.length, bytes: result.injectedBytes, injected_bytes: result.injectedBytes, body_bytes: result.injected ? Buffer.byteLength(JSON.stringify(outbound)) : 0, token_estimate: Math.ceil(result.injectedBytes / 4), reason: result.reason ?? "unknown", request_kind: continuousKind ?? "LEGACY", context_delta_size: result.injectedBytes, duplicate_injection_count: result.reason === "already_injected" ? 1 : 0 } });
        }
      } else if (compactionRoute && identity !== null && options.workingState !== undefined) {
        const compactionRequest = continuousRequest(identity, path, kind, body);
        options.workingState.reset(identity, compactionRequest);
        options.trace?.({ name: "session_state_updated", correlationId, values: { request_kind: "COMPACTION_CONTINUATION", session_fingerprint: sessionFingerprint(identity.session), state_present: true, tool_result: false } });
      } else options.trace?.({ name: "recall_skipped", correlationId, values: { reason: kind === "MAIN" ? "identity_unresolved" : kind } });
      const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), timeoutMs);
      const requestDeadline = Date.now() + timeoutMs;
      const abortOnClientClose = (): void => { if (!res.writableEnded) controller.abort(); };
      req.once("aborted", abortOnClientClose);
      res.once("close", abortOnClientClose);
      removeAbortHandlers = () => {
        req.removeListener("aborted", abortOnClientClose);
        res.removeListener("close", abortOnClientClose);
      };
      let response: Response;
      let streamReplay: SseReplay | null = null;
      try {
        let lastError: unknown = null;
        for (let attempt = 0; attempt < maxUpstreamAttempts; attempt += 1) {
          // Once fetch is invoked, the provider may have accepted the request
          // even when the transport throws before a Response is available.
          // Retrying would risk duplicating model work or tool side effects.
          let outboundAttemptStarted = false;
          try {
            const target = upstreamUrl(options.upstreamBaseUrl, upstreamRoute(path), allowedHosts, options.allowInsecureUpstream === true);
            if (deliveryReceipt !== null && (deliveryReceipt.status === "PREPARED" || deliveryReceipt.status === "UNKNOWN")) {
              transitionReceipt(options.deliveryReceiptsDb!, deliveryReceipt, "SUBMITTED");
              options.trace?.({ name: "delivery_receipt_submitted", correlationId, values: { status: "SUBMITTED" } });
            }
            options.trace?.({ name: "outbound_request_sent", correlationId, values: { route: upstreamRoute(path), attempt: attempt + 1, body_bytes: Buffer.byteLength(JSON.stringify(outbound)) } });
            const outboundHeaders = copyHeaders(req.headers, options.upstreamApiKey, options.forwardAuthorization === true);
            if (deliveryReceipt !== null && outboundHeaders["idempotency-key"] === undefined) outboundHeaders["idempotency-key"] = deliveryReceipt.idempotencyKey;
            streamReplay = null;
            outboundAttemptStarted = true;
            upstreamRequestStarted = true;
            response = await (options.fetchImpl ?? fetch)(target, { method: "POST", headers: { ...outboundHeaders, "content-type": "application/json" }, body: JSON.stringify(outbound), signal: controller.signal, redirect: "error" });
            if (response.status === 413) options.trace?.({ name: "upstream_413_observed", correlationId, values: { source: "upstream", category: "payload_too_large", status: 413, attempt: attempt + 1 } });
            if (response.ok && (response.headers.get("content-type") ?? "").includes("text/event-stream")) {
              streamReplay = await readSseReplay(response, controller.signal, streamIdleTimeoutMs);
              const streamBufferFailure = streamReplay.readError instanceof Error && (streamReplay.readError.message === "UPSTREAM_SSE_EVENT_TOO_LARGE" || streamReplay.readError.message === "UPSTREAM_SSE_BUFFER_TOO_LARGE");
              if (streamReplay.completed) break;
              // An incomplete SSE may already contain an accepted model/tool
              // operation. The provider's idempotency semantics are not
              // authoritative here, so retrying would duplicate side effects.
              // Preserve the partial replay for reconciliation and return the
              // existing diagnostic 502 path below.
              const streamFailureCode = streamBufferFailure
                ? streamReplay.readError instanceof Error ? streamReplay.readError.message : "UPSTREAM_SSE_BUFFER_TOO_LARGE"
                : streamReplay.readError instanceof Error && streamReplay.readError.message === "UPSTREAM_STREAM_IDLE_TIMEOUT" ? "UPSTREAM_STREAM_IDLE_TIMEOUT"
                  : streamReplay.readError === null ? "SSE_INCOMPLETE" : "SSE_TRANSPORT_ERROR";
              if (deliveryReceipt !== null && (deliveryReceipt.status === "SUBMITTED" || deliveryReceipt.status === "ACCEPTED")) {
                transitionReceipt(options.deliveryReceiptsDb!, deliveryReceipt, "UNKNOWN", streamFailureCode);
              }
              options.trace?.({ name: "upstream_stream_retry_suppressed", correlationId, values: { reason_code: streamFailureCode, outcome: "UNKNOWN" } });
              break;
            }
            let retryCategory: Upstream429Category | null = null;
            if (response.status === 429) {
              let retryBody = "";
              try { retryBody = await boundedResponseText(response.clone(), 8_192); } catch { /* classification remains unknown */ }
              retryCategory = classifyUpstream429(retryBody, response.headers);
              options.trace?.({ name: "upstream_429_observed", correlationId, values: {
                source: "upstream", category: retryCategory, status: 429, attempt: attempt + 1,
                retry_after_present: response.headers.has("retry-after"),
              } });
            }
            const retryable429 = response.status !== 429 || retryCategory === "temporary" || retryCategory === "concurrency";
            const willRetry = RETRYABLE_STATUS.has(response.status) && retryable429 && attempt < maxUpstreamAttempts - 1;
            if (response.ok) {
              if (deliveryReceipt !== null && deliveryReceipt.status === "SUBMITTED") {
                transitionReceipt(options.deliveryReceiptsDb!, deliveryReceipt, "ACCEPTED");
                options.trace?.({ name: "delivery_receipt_accepted", correlationId, values: { status: "ACCEPTED", upstream_status: response.status } });
              }
              options.trace?.({ name: "upstream_accepted", correlationId, values: { status: response.status, attempt: attempt + 1 } });
            } else if (!willRetry && deliveryReceipt !== null && deliveryReceipt.status !== "FAILED") {
              transitionReceipt(options.deliveryReceiptsDb!, deliveryReceipt, "FAILED", `upstream_http_${response.status}`);
              options.trace?.({ name: "delivery_receipt_failed", correlationId, values: { status: "FAILED", upstream_status: response.status } });
            }
            if (!willRetry) break;
            try { await response.body?.cancel(); } catch { /* retry remains bounded */ }
            const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
            const requestedDelayMs = retryAfterMs ?? Math.min(250, 50 * (attempt + 1));
            const remainingMs = Math.max(0, requestDeadline - Date.now());
            if (requestedDelayMs > remainingMs) {
              options.trace?.({ name: "upstream_retry_skipped", correlationId, values: { source: "upstream", category: retryCategory ?? "transient", status: response.status, attempt: attempt + 1, reason: "deadline", delay_ms: requestedDelayMs } });
              break;
            }
            options.trace?.({ name: "upstream_retry_scheduled", correlationId, values: { source: "upstream", category: retryCategory ?? "transient", status: response.status, attempt: attempt + 1, delay_ms: requestedDelayMs, retry_after: retryAfterMs !== null } });
            await (options.sleepImpl ?? defaultRetrySleep)(requestedDelayMs, controller.signal);
          } catch (error) {
            lastError = error;
            if (outboundAttemptStarted) {
              if (deliveryReceipt !== null && (deliveryReceipt.status === "SUBMITTED" || deliveryReceipt.status === "ACCEPTED")) {
                transitionReceipt(options.deliveryReceiptsDb!, deliveryReceipt, "UNKNOWN", "transport_outcome_unknown");
                options.trace?.({ name: "delivery_receipt_unknown", correlationId, values: { status: "UNKNOWN", reason_code: "network_disconnect" } });
              }
              const transportMessage = error instanceof Error ? error.message : "NETWORK_DISCONNECTED";
              const transportError = classifyProxyError(transportMessage);
              const safeTransportError = transportError.category === "INTERNAL_ERROR" ? classifyProxyError("NETWORK_DISCONNECTED") : transportError;
              options.trace?.({ name: "upstream_transport_outcome_unknown", correlationId, values: { category: safeTransportError.category, reason_code: safeTransportError.reasonCode, http_status: safeTransportError.httpStatus } });
              throw error;
            }
            if (attempt === maxUpstreamAttempts - 1 || controller.signal.aborted) {
              if (deliveryReceipt !== null && (deliveryReceipt.status === "SUBMITTED" || deliveryReceipt.status === "ACCEPTED")) {
                transitionReceipt(options.deliveryReceiptsDb!, deliveryReceipt, "UNKNOWN", "transport_outcome_unknown");
                options.trace?.({ name: "delivery_receipt_unknown", correlationId, values: { status: "UNKNOWN" } });
              } else if (deliveryReceipt !== null && deliveryReceipt.status === "PREPARED") {
                transitionReceipt(options.deliveryReceiptsDb!, deliveryReceipt, "FAILED", "submission_not_started");
                options.trace?.({ name: "delivery_receipt_failed", correlationId, values: { status: "FAILED" } });
              }
              throw error;
            }
          }
        }
        if (!response!) throw lastError ?? new Error("UPSTREAM_REQUEST_FAILED");
      } finally {
        clearTimeout(timer);
      }
      const contentType = response.headers.get("content-type") ?? "";
      const isSse = contentType.includes("text/event-stream");
      if (isSse) { observedSse = true; options.resourceGuard?.observeSseStarted(); }
      if (streamReplay?.completed) upstreamCompleted = true;
      const reader = streamReplay === null ? response.body?.getReader() : null;
      if (!reader && streamReplay === null) {
        if (isSse && response.ok) {
          if (deliveryReceipt !== null && (deliveryReceipt.status === "SUBMITTED" || deliveryReceipt.status === "ACCEPTED")) {
            transitionReceipt(options.deliveryReceiptsDb!, deliveryReceipt, "UNKNOWN", "upstream_stream_incomplete");
          }
          options.trace?.({ name: "upstream_stream_incomplete", correlationId, values: { response_id_present: false, pending_done: false, body_missing: true } });
          res.statusCode = 502;
          res.setHeader("content-type", "application/json; charset=utf-8");
          res.end(JSON.stringify({ error: "upstream_stream_incomplete", upstream_status: response.status }));
          return;
        }
        res.statusCode = response.status; forwardResponseHeaders(res, response);
        const boundedResponse = await readResponseTextBounded(response, MAX_RESPONSE_BODY_BYTES);
        const text = boundedResponse.text;
        if (boundedResponse.truncated) {
          options.trace?.({ name: "upstream_response_too_large", correlationId, values: { source: "upstream", status: response.status, limit_bytes: MAX_RESPONSE_BODY_BYTES } });
          if (deliveryReceipt !== null && (deliveryReceipt.status === "SUBMITTED" || deliveryReceipt.status === "ACCEPTED")) {
            transitionReceipt(options.deliveryReceiptsDb!, deliveryReceipt, "UNKNOWN", "upstream_response_too_large");
          }
          res.statusCode = response.status;
          forwardResponseHeaders(res, response);
          res.setHeader("content-type", "application/json; charset=utf-8");
          res.end(JSON.stringify({ error: "UPSTREAM_RESPONSE_TOO_LARGE", upstream_status: response.status }));
          return;
        }
        options.trace?.({ name: "model_response_received", correlationId, values: { status: response.status, streamed: false, bytes: Buffer.byteLength(text) } });
        let payload: Record<string, unknown> | null = null;
        if (response.ok && text.trim()) {
          try { payload = JSON.parse(text) as Record<string, unknown>; } catch { payload = null; }
          upstreamCompleted = payload?.status === "completed";
        }
        if (response.ok && identity !== null && text.trim()) {
          const extracted = payload ? extractResponseText(payload) : bounded(text, 12_000);
          const responseTools = payload ? toolCallSummary(payload) : { count: 0, names: [], call_ids: [] };
          if (responseTools.count > 0) options.trace?.({ name: "response_tool_calls", correlationId, values: { count: responseTools.count, names: responseTools.names.join(","), call_ids: responseTools.call_ids.join(",") } });
          if (options.workingState !== undefined && continuousRequestValue !== null) {
            try { continuousState = options.workingState.record(identity, responseStateRequest(continuousRequestValue, extracted, responseTools)); options.trace?.({ name: "session_state_updated", correlationId, values: { request_kind: "MODEL_RESPONSE", session_fingerprint: sessionFingerprint(identity.session), state_present: true, tool_result: true } }); }
            catch (error) { options.trace?.({ name: "session_state_update_error", correlationId, values: { code: error instanceof Error ? error.message.slice(0, 120) : "RESPONSE_STATE_UPDATE_FAILED" } }); }
          }
          if (extracted.trim()) {
            const key = payload && typeof payload.id === "string" ? payload.id : correlationId;
            try {
              const recorded = await rememberResponse(identity, extracted, correlationId, key);
              options.trace?.({ name: recorded ? "memory_extracted" : "memory_extraction_skipped", correlationId, values: { chars: extracted.length, reason: recorded ? "accepted" : "duplicate" } });
            } catch (error) {
              options.trace?.({ name: "memory_extraction_error", correlationId, values: { code: error instanceof Error ? error.message.slice(0, 120) : "ACQUISITION_FAILED" } });
            }
          }
        }
        if (deliveryReceipt !== null && deliveryReceipt.status === "ACCEPTED" && upstreamCompleted) {
          transitionReceipt(options.deliveryReceiptsDb!, deliveryReceipt, "COMPLETED");
          options.trace?.({ name: "delivery_receipt_completed", correlationId, values: { status: "COMPLETED" } });
        }
        res.end(response.ok ? text : safeUpstreamErrorBody(text, response.status));
        return;
      }
      let assembled = streamReplay?.assembled ?? ""; let completed = streamReplay?.completed ?? false; let sseWireBuffer = Buffer.alloc(0); let sseOutput = streamReplay?.output ?? Buffer.alloc(0); let pendingDoneFrame = streamReplay?.pendingDoneFrame ?? Buffer.alloc(0); let holdingDoneFrame = false; let responseId: string | null = streamReplay?.responseId ?? null; let completedPayload: Record<string, unknown> | null = streamReplay?.completedPayload ?? null; let sseMalformed = streamReplay?.malformed ?? false;
      const appendSseOutput = (current: Buffer, next: Buffer): Buffer => {
        if (current.length + next.length > MAX_SSE_BUFFER_BYTES) throw new Error("UPSTREAM_SSE_BUFFER_TOO_LARGE");
        return Buffer.concat([current, next]);
      };
      const appendSseDiagnostic = (current: string, next: string): string => bounded(`${current}${next}`, MAX_SSE_DIAGNOSTIC_CHARS);
      const inspectSseLine = (lineBytes: Buffer): void => {
        if (lineBytes.length > MAX_SSE_EVENT_BYTES) throw new Error("UPSTREAM_SSE_EVENT_TOO_LARGE");
        const line = lineBytes.toString("utf8").replace(/\r?\n$/u, "");
        if (holdingDoneFrame) {
          if (pendingDoneFrame.length + lineBytes.length > MAX_SSE_BUFFER_BYTES) throw new Error("UPSTREAM_SSE_BUFFER_TOO_LARGE");
          pendingDoneFrame = Buffer.concat([pendingDoneFrame, lineBytes]);
          if (line.trim() === "") holdingDoneFrame = false;
          return;
        }
        if (!line.startsWith("data:")) return;
        const data = line.slice(5).trim();
        if (!data) return;
        if (data === "[DONE]") { if (pendingDoneFrame.length + lineBytes.length > MAX_SSE_BUFFER_BYTES) throw new Error("UPSTREAM_SSE_BUFFER_TOO_LARGE"); pendingDoneFrame = Buffer.concat([pendingDoneFrame, lineBytes]); holdingDoneFrame = true; return; }
        try {
          const event = JSON.parse(data) as Record<string, unknown>;
          if (event.type === "response.completed") {
            const responsePayload = event.response;
            if (responsePayload === null || typeof responsePayload !== "object" || Array.isArray(responsePayload)) sseMalformed = true;
            const status = responsePayload && typeof responsePayload === "object" ? (responsePayload as Record<string, unknown>).status : undefined;
            completed = status === "completed" && Boolean(responsePayload && typeof responsePayload === "object");
            upstreamCompleted = completed;
            if (responsePayload && typeof responsePayload === "object") {
              completedPayload = responsePayload as Record<string, unknown>;
              responseId = typeof completedPayload.id === "string" ? completedPayload.id : responseId;
              assembled = bounded(extractResponseText(completedPayload), MAX_SSE_DIAGNOSTIC_CHARS);
            }
          }
          if (event.type === "response.output_text.delta" && typeof event.delta === "string") assembled = appendSseDiagnostic(assembled, event.delta);
          const response = event.response;
          if (response && typeof response === "object" && typeof (response as Record<string, unknown>).id === "string") responseId = (response as Record<string, unknown>).id as string;
        } catch { sseMalformed = true; /* client stream remains untouched */ }
      };
      const forwardSseChunk = (chunk: Buffer): void => {
        if (sseWireBuffer.length + chunk.length > MAX_SSE_BUFFER_BYTES) throw new Error("UPSTREAM_SSE_BUFFER_TOO_LARGE");
        sseWireBuffer = Buffer.concat([sseWireBuffer, chunk]);
        while (true) {
          const newline = sseWireBuffer.indexOf(0x0a);
          if (newline < 0) break;
          const lineEnd = newline + 1;
          const lineBytes = sseWireBuffer.subarray(0, lineEnd);
          sseWireBuffer = sseWireBuffer.subarray(lineEnd);
          const line = lineBytes.toString("utf8").replace(/\r?\n$/u, "");
          const isDone = line.startsWith("data:") && line.slice(5).trim() === "[DONE]";
          inspectSseLine(lineBytes);
          if (!isDone && !holdingDoneFrame && pendingDoneFrame.length === 0) sseOutput = appendSseOutput(sseOutput, lineBytes);
          else if (!isDone && !holdingDoneFrame && pendingDoneFrame.length > 0 && line.trim() !== "") { sseOutput = appendSseOutput(sseOutput, Buffer.concat([pendingDoneFrame, lineBytes])); pendingDoneFrame = Buffer.alloc(0); }
        }
      };
      let streamReadError: unknown = streamReplay?.readError ?? null;
      const nonSseChunks: Buffer[] = [];
      let responseBytes = streamReplay === null ? 0 : streamReplay.output.length;
      if (streamReplay === null) try {
        while (true) {
          const next = await reader!.read();
          if (next.done) break;
          const chunk = Buffer.from(next.value);
          if (contentType.includes("text/event-stream")) forwardSseChunk(chunk);
          else {
            if (responseBytes + chunk.length > MAX_RESPONSE_BODY_BYTES) throw new Error("UPSTREAM_RESPONSE_TOO_LARGE");
            responseBytes += chunk.length;
            nonSseChunks.push(chunk);
            assembled = bounded(`${assembled}${chunk.toString("utf8")}`, MAX_RESPONSE_DIAGNOSTIC_CHARS);
          }
        }
      } catch (error) {
        streamReadError = error;
        try { await reader?.cancel(); } catch { /* stream is already closed */ }
        if (isSse && response.ok && !res.destroyed && !res.writableEnded) {
          options.trace?.({ name: "upstream_stream_transport_error", correlationId, values: { response_id_present: responseId !== null } });
        } else if (error instanceof Error && error.message === "UPSTREAM_RESPONSE_TOO_LARGE") {
          options.trace?.({ name: "upstream_response_too_large", correlationId, values: { source: "upstream", status: response.status, limit_bytes: MAX_RESPONSE_BODY_BYTES } });
          if (deliveryReceipt !== null && (deliveryReceipt.status === "SUBMITTED" || deliveryReceipt.status === "ACCEPTED")) {
            transitionReceipt(options.deliveryReceiptsDb!, deliveryReceipt, "UNKNOWN", "upstream_response_too_large");
          }
          if (!res.headersSent && !res.writableEnded) {
            res.statusCode = 502;
            res.setHeader("content-type", "application/json; charset=utf-8");
            res.end(JSON.stringify({ error: "UPSTREAM_RESPONSE_TOO_LARGE", upstream_status: response.status }));
          } else if (!res.writableEnded) res.end();
          return;
        } else throw error;
      }
      if (streamReplay === null && contentType.includes("text/event-stream") && streamReadError === null && sseWireBuffer.length > 0) {
        const trailing = sseWireBuffer;
        const line = trailing.toString("utf8").replace(/\r?\n$/u, "");
        const isDone = line.startsWith("data:") && line.slice(5).trim() === "[DONE]";
        inspectSseLine(trailing);
        if (!isDone && !holdingDoneFrame && pendingDoneFrame.length === 0) sseOutput = appendSseOutput(sseOutput, trailing);
        sseWireBuffer = Buffer.alloc(0);
      }
      if (isSse && response.ok && !completed) {
        const failureCode = streamReadError instanceof Error && streamReadError.message === "UPSTREAM_STREAM_IDLE_TIMEOUT" ? "upstream_stream_idle_timeout" : streamReadError instanceof Error && streamReadError.message === "UPSTREAM_SSE_EVENT_TOO_LARGE" ? "upstream_sse_event_too_large" : streamReadError instanceof Error && streamReadError.message === "UPSTREAM_SSE_BUFFER_TOO_LARGE" ? "upstream_sse_buffer_too_large" : streamReadError === null ? "upstream_stream_incomplete" : "upstream_stream_transport_error";
        if (deliveryReceipt !== null && (deliveryReceipt.status === "SUBMITTED" || deliveryReceipt.status === "ACCEPTED")) {
          transitionReceipt(options.deliveryReceiptsDb!, deliveryReceipt, "UNKNOWN", failureCode);
        }
        options.trace?.({ name: "upstream_stream_incomplete", correlationId, values: { response_id_present: responseId !== null, pending_done: pendingDoneFrame.length > 0, malformed: sseMalformed, category: sseMalformed ? "SSE_MALFORMED" : "SSE_INCOMPLETE" } });
        if (sseMalformed) options.trace?.({ name: "upstream_sse_malformed", correlationId, values: { source: "upstream", status: response.status } });
        res.statusCode = 502;
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ error: failureCode, upstream_status: response.status }));
        return;
      }
      if (!isSse) {
        res.statusCode = response.status;
        forwardResponseHeaders(res, response);
        const body = Buffer.concat(nonSseChunks);
        if (response.ok) res.write(body);
        else res.write(Buffer.from(safeUpstreamErrorBody(body.toString("utf8"), response.status), "utf8"));
      }
      if (isSse) {
        if (pendingDoneFrame.length > 0) sseOutput = Buffer.concat([sseOutput, pendingDoneFrame]);
        res.statusCode = response.status; forwardResponseHeaders(res, response);
        if (sseOutput.length > 0) res.write(sseOutput);
      }
      options.trace?.({ name: "model_response_received", correlationId, values: { status: response.status, streamed: contentType.includes("text/event-stream"), bytes: Buffer.byteLength(assembled), completed } });
      if (completedPayload) { const tools = toolCallSummary(completedPayload); if (tools.count > 0) options.trace?.({ name: "response_tool_calls", correlationId, values: { count: tools.count, names: tools.names.join(","), call_ids: tools.call_ids.join(",") } }); }
      if (response.ok && identity !== null && (completed || !contentType.includes("text/event-stream"))) {
        let payload: Record<string, unknown> | null = null;
        try { payload = JSON.parse(assembled) as Record<string, unknown>; } catch { payload = null; }
        if (payload?.status === "completed") upstreamCompleted = true;
        const text = payload ? extractResponseText(payload) : bounded(assembled, 12_000);
        const responseTools = completedPayload ? toolCallSummary(completedPayload) : payload ? toolCallSummary(payload) : { count: 0, names: [], call_ids: [] };
        if (options.workingState !== undefined && continuousRequestValue !== null) {
          try { continuousState = options.workingState.record(identity, responseStateRequest(continuousRequestValue, text, responseTools)); options.trace?.({ name: "session_state_updated", correlationId, values: { request_kind: "MODEL_RESPONSE", session_fingerprint: sessionFingerprint(identity.session), state_present: true, tool_result: true } }); }
          catch (error) { options.trace?.({ name: "session_state_update_error", correlationId, values: { code: error instanceof Error ? error.message.slice(0, 120) : "RESPONSE_STATE_UPDATE_FAILED" } }); }
        }
        if (text.trim()) { const key = payload && typeof payload.id === "string" ? payload.id : correlationId; try { const recorded = await rememberResponse(identity, text, correlationId, key); options.trace?.({ name: recorded ? "memory_extracted" : "memory_extraction_skipped", correlationId, values: { chars: text.length, reason: recorded ? "accepted" : "duplicate" } }); } catch (error) { options.trace?.({ name: "memory_extraction_error", correlationId, values: { code: error instanceof Error ? error.message.slice(0, 120) : "ACQUISITION_FAILED" } }); } }
      }
      if (deliveryReceipt !== null && deliveryReceipt.status === "ACCEPTED" && upstreamCompleted) {
        transitionReceipt(options.deliveryReceiptsDb!, deliveryReceipt, "COMPLETED");
        options.trace?.({ name: "delivery_receipt_completed", correlationId, values: { status: "COMPLETED" } });
      }
      res.end(); options.trace?.({ name: "response_delivered", correlationId, values: { status: response.status, completed, streamed: contentType.includes("text/event-stream"), stream_read_error: streamReadError !== null } });
    } catch (error) {
      requestSpanError = error;
      let failure = error;
      if (deliveryReceipt !== null) {
        try {
          if (deliveryReceipt.status === "ACCEPTED" && upstreamCompleted) {
            transitionReceipt(options.deliveryReceiptsDb!, deliveryReceipt, "COMPLETED");
          } else if (deliveryReceipt.status === "SUBMITTED" || deliveryReceipt.status === "ACCEPTED") {
            transitionReceipt(options.deliveryReceiptsDb!, deliveryReceipt, "UNKNOWN", "transport_outcome_unknown");
          } else if (deliveryReceipt.status === "PREPARED") {
            transitionReceipt(options.deliveryReceiptsDb!, deliveryReceipt, "FAILED", "submission_not_started");
          }
        } catch (receiptError) {
          const receiptCode = receiptError instanceof Error ? receiptError.message : "";
          failure = receiptCode === "DATABASE_BUSY" || receiptCode === "DATABASE_LOCKED"
            ? receiptError
            : new Error("DURABLE_DELIVERY_STATE_FAILED");
        }
      }
      const message = failure instanceof Error ? failure.message : "PROXY_ERROR";
      const normalizedError = classifyProxyError(message);
      // Never expose undici's raw `fetch failed` (or a provider/network
      // exception carrying private endpoint details).  Keep legacy stable
      // error strings for the existing local validation paths and replace only
      // network transport failures with the taxonomy's public code.
      const responseMessage = message === "REQUEST_ABORTED"
        ? "REQUEST_ABORTED"
        : normalizedError.category === "NETWORK_DISCONNECTED"
        ? normalizedError.publicCode
        : upstreamRequestStarted && normalizedError.category === "INTERNAL_ERROR"
        ? "NETWORK_DISCONNECTED"
        : message;
      // Headers may already be on the wire (for example after a provider
      // stream fails). A second HTTP response is impossible and would leave
      // Codex with a malformed stream, so only close the current response.
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        options.trace?.({ name: "proxy_error_after_headers", correlationId, values: { code: responseMessage, category: normalizedError.category, reason_code: normalizedError.reasonCode } });
        return;
      }
      res.statusCode = responseMessage === "REQUEST_BODY_TOO_LARGE" || responseMessage === "REQUEST_METADATA_TOO_LARGE" ? 413 : responseMessage === "REQUEST_CONTENT_ENCODING_UNSUPPORTED" ? 415 : responseMessage === "REQUEST_BODY_INVALID" || responseMessage === "REQUEST_CONTENT_LENGTH_INVALID" || responseMessage === "REQUEST_BODY_LENGTH_MISMATCH" || responseMessage === "REQUEST_METADATA_INVALID" || responseMessage === "REQUEST_METADATA_RESTRICTED" || responseMessage === "GLOBAL_IDENTITY_REQUIRED" ? 400 : responseMessage === "SESSION_IDENTITY_CONFLICT" ? 400 : responseMessage === "PROXY_NOT_READY" || responseMessage === "WORKING_STATE_STALE" || responseMessage === "HOST_EVENT_MISSING" || responseMessage === "DATABASE_BUSY" || responseMessage === "DATABASE_LOCKED" ? 503 : responseMessage === "PILOT_ROUTE_NOT_ALLOWED" ? 400 : responseMessage === "PILOT_SESSION_BINDING_REQUIRED" || responseMessage === "PILOT_TURN_ALREADY_ATTEMPTED" || responseMessage === "DELIVERY_RECEIPT_ALREADY_CLAIMED" ? 409 : responseMessage === "REQUEST_ABORTED" ? 499 : normalizedError.httpStatus;
      if (!res.writableEnded) res.end(JSON.stringify({ error: responseMessage, ...(responseMessage === "REQUEST_BODY_TOO_LARGE" ? { source: "bbdb", category: "request_payload_too_large" } : normalizedError.category === "NETWORK_DISCONNECTED" ? { source: "bbdb", category: normalizedError.reasonCode } : {}) }));
      options.trace?.({ name: "proxy_error", correlationId, values: { code: responseMessage, category: normalizedError.category, origin: normalizedError.origin, http_status: normalizedError.httpStatus, retryable: normalizedError.retryable, reason_code: normalizedError.reasonCode } });
    }
    finally {
      // The handlers stay attached while the response body is streamed so a
      // client cancellation can abort the provider fetch. Normal close after
      // res.end() is ignored by abortOnClientClose via writableEnded.
      removeAbortHandlers?.();
      if (observedSse) options.resourceGuard?.observeSseFinished();
      options.resourceGuard?.observeRequestFinished();
      if (requestSpanError !== null) requestSpan?.recordError(requestSpanError, "PROXY_REQUEST_ERROR");
      requestSpan?.setAttributes({ streamed: observedSse, outcome: requestSpanError === null ? "ok" : "error" });
      requestSpan?.addEvent("proxy.response.completed", { streamed: observedSse });
      requestSpan?.end(requestSpanError === null ? "OK" : requestSpanError instanceof Error && requestSpanError.message === "REQUEST_ABORTED" ? "CANCELLED" : "ERROR");
      options.observability?.recordMetric("bbdb.proxy.requests.completed", 1, "counter", { route: routeKind, outcome: requestSpanError === null ? "ok" : "error", streamed: observedSse });
      active -= 1;
    }
  });
  return server;
}

export async function startCodexGateway(options: CodexGatewayOptions & { port?: number }): Promise<ReturnType<typeof createCodexGateway>> {
  const server = createCodexGateway(options); await new Promise<void>((resolve) => server.listen(options.port ?? 0, options.listenHost ?? "127.0.0.1", resolve)); return server;
}
