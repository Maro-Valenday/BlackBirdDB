import { createHash } from "node:crypto";

export type ContinuousRequestKind =
  | "USER_TASK_REQUEST"
  | "TOOL_CONTINUATION"
  | "REASONING_CONTINUATION"
  | "SUBAGENT_REQUEST"
  | "COMPACTION_CONTINUATION"
  | "AUXILIARY_REQUEST"
  | "RETRY";

export interface ContinuousMemoryState {
  readonly sessionId: string;
  readonly project: string;
  readonly root: string;
  readonly turnId: string | null;
  readonly taskSummary: string;
  readonly toolSummaries: readonly string[];
  readonly errors: readonly string[];
  readonly fileRefs: readonly string[];
  readonly usedMemoryIds: readonly string[];
  readonly contextDigest: string;
  readonly injectionGeneration: number;
  readonly updatedAt: string;
  /** Wire-compatible timestamp spelling for cross-host envelopes. */
  readonly updated_at: string;
  readonly hostEventSequence: number;
  readonly acknowledgedEventSequence: number;
  readonly lastEventId: string | null;
  readonly lastToolUseId: string | null;
  readonly processedEventIds: readonly string[];
  readonly processedToolUseIds: readonly string[];
}

export interface ContinuousMemoryEvent {
  readonly session_id: string;
  readonly project: string;
  readonly root: string;
  readonly turn_id: string | null;
  readonly task_summary: string;
  readonly tool_summaries: readonly string[];
  readonly errors: readonly string[];
  readonly file_refs: readonly string[];
  readonly used_memory_ids: readonly string[];
  readonly context_digest: string;
  readonly injection_generation: number;
  readonly updated_at: string;
}

export interface ContinuousMemoryRequest {
  readonly sessionId: string;
  readonly project: string;
  readonly root: string;
  readonly turnId?: string | null;
  readonly prompt?: string;
  /** Privacy-safe task summary prepared by the trusted host hook. */
  readonly taskSummary?: string;
  readonly kind?: ContinuousRequestKind;
  readonly isRetry?: boolean;
  readonly isCompaction?: boolean;
  readonly isSubagent?: boolean;
  readonly isAuxiliary?: boolean;
  readonly toolName?: string;
  readonly toolResult?: unknown;
  readonly error?: unknown;
  readonly fileRefs?: readonly string[];
  readonly eventId?: string;
  readonly toolUseId?: string;
  readonly hostEvent?: boolean;
}

export interface ReadOnlyMemoryTools {
  readonly search: (query: string, limit?: number) => unknown | Promise<unknown>;
  readonly get: (id: string) => unknown | Promise<unknown>;
}

export const READ_ONLY_MEMORY_TOOL_SCHEMAS = Object.freeze([
  Object.freeze({ name: "memory_search", description: "Search eligible memory records.", inputSchema: Object.freeze({ type: "object", additionalProperties: false, properties: { query: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 20 } }, required: ["query"] }) }),
  Object.freeze({ name: "memory_get", description: "Read one eligible memory record.", inputSchema: Object.freeze({ type: "object", additionalProperties: false, properties: { id: { type: "string" } }, required: ["id"] }) }),
] as const);

const MAX_TEXT = 480;
const MAX_ITEMS = 12;
/**
 * coordination_sessions.presence_payload_json is capped at 8192 bytes. Keep
 * the internal state envelope below that limit with room for future metadata.
 */
const MAX_STATE_BYTES = 7_000;
const SECRET = /(?:(?:bearer)\s+|(?:api[_-]?key|access[_-]?token|token|password|authorization|secret)\s*["']?\s*[:=]\s*["']?(?:bearer\s+)?|(?:api[_-]?key|access[_-]?token|token|password|authorization|secret)\s+(?:bearer\s+)?)([^\s,}"']+)/giu;
// Coordination presence rows are intentionally stricter than the model wire
// request: workspace-coordination rejects URLs and transcript-like markers.
// Tool output frequently contains repository links or copied prompt prefixes,
// so remove those before the bounded summary is persisted.
const URL = /https?:\/\/[^\s"'<>]+/giu;
const PRIVATE_MARKER = /\b(?:system|user|assistant)\s*:\s*|\btool\s+response\s*:/giu;
const TRANSCRIPT_MARKER = /\b(?:full|conversation)\s+transcript\b/giu;
const PRIVATE_KEY_MARKER = /-----BEGIN [A-Z ]*PRIVATE KEY-----/giu;
const KNOWN_TOKEN = /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/giu;
const ABSOLUTE_PATH = /(?<![A-Za-z0-9_])(?:[A-Za-z]:[\\/]|\\\\|\/)[^\s"'<>]+/giu;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu;

function privacySafeTaskSummary(prompt: unknown): string {
  const value = bounded(prompt, 1_200).toLowerCase();
  if (value.trim() === "") return "";
  if (/\b(test(?:ing)?|verify|verification)\b|тест|провер/iu.test(value)) return "testing";
  if (/\b(review|audit)\b|ревью|аудит/iu.test(value)) return "review";
  if (/\b(debug|troubleshoot|fix)\b|отлад|диагност|исправ/iu.test(value)) return "debugging";
  if (/\b(implement|implementation|build|create)\b|реализ|созда|добав/iu.test(value)) return "implementation";
  if (/\b(investigate|investigation|research|analy[sz]e|inspect)\b|исслед|анализ|изуч/iu.test(value)) return "investigation";
  return "general";
}

function bounded(value: unknown, max = MAX_TEXT): string {
  const text = String(value ?? "")
    .replace(SECRET, "[REDACTED]")
    .replace(URL, "[URL_REDACTED]")
    .replace(PRIVATE_MARKER, "[CONTENT_REDACTED] ")
    .replace(TRANSCRIPT_MARKER, "[CONTENT_REDACTED]")
    .replace(PRIVATE_KEY_MARKER, "[REDACTED]")
    .replace(KNOWN_TOKEN, "[REDACTED]")
    .replace(ABSOLUTE_PATH, "[PATH_REDACTED]")
    .replace(CONTROL, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return Array.from(text).slice(0, max).join("");
}

// Identity fields are trusted structural metadata. Keep their canonical root
// intact so session/project isolation remains stable; content fields use the
// privacy redactions in bounded() above.
function boundedIdentity(value: unknown, max: number): string {
  const text = String(value ?? "")
    .replace(SECRET, "[REDACTED]")
    .replace(URL, "[URL_REDACTED]")
    .replace(PRIVATE_MARKER, "[CONTENT_REDACTED] ")
    .replace(TRANSCRIPT_MARKER, "[CONTENT_REDACTED]")
    .replace(PRIVATE_KEY_MARKER, "[REDACTED]")
    .replace(KNOWN_TOKEN, "[REDACTED]")
    .replace(CONTROL, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return Array.from(text).slice(0, max).join("");
}

export function summarizeToolResult(result: unknown, max = MAX_TEXT): string {
  if (result === null || result === undefined) return "";
  if (typeof result === "string" || typeof result === "number" || typeof result === "boolean") return bounded(result, max);
  if (Array.isArray(result)) return bounded(result.slice(0, 8).map((item) => summarizeToolResult(item, 120)).join("; "), max);
  if (typeof result === "object") {
    const record = result as Record<string, unknown>;
    const status = record.status === undefined ? "" : `status=${bounded(record.status, 40)} `;
    const summary = record.summary ?? record.message ?? record.error ?? record.output ?? "";
    return bounded(`${status}${summarizeToolResult(summary, max)}`, max);
  }
  return bounded(result, max);
}

export function classifyContinuousRequest(input: Pick<ContinuousMemoryRequest, "kind" | "isRetry" | "isCompaction" | "isSubagent" | "isAuxiliary" | "toolName" | "prompt">): ContinuousRequestKind {
  if (input.kind !== undefined) return input.kind;
  if (input.isRetry) return "RETRY";
  if (input.isCompaction) return "COMPACTION_CONTINUATION";
  if (input.isAuxiliary) return "AUXILIARY_REQUEST";
  if (input.isSubagent) return "SUBAGENT_REQUEST";
  if (input.toolName) return "TOOL_CONTINUATION";
  if ((input.prompt ?? "").trim().startsWith("[reasoning]")) return "REASONING_CONTINUATION";
  return "USER_TASK_REQUEST";
}

export function composeContinuousQuery(request: ContinuousMemoryRequest, state?: ContinuousMemoryState | null): string {
  const parts = [bounded(request.prompt, 700)];
  if (request.toolName) parts.push(`tool=${bounded(request.toolName, 80)}`);
  if (request.toolResult !== undefined) parts.push(`result=${summarizeToolResult(request.toolResult, 300)}`);
  if (state?.taskSummary) parts.push(`task=${bounded(state.taskSummary, 260)}`);
  if (state?.toolSummaries.length) parts.push(`recent_tools=${state.toolSummaries.slice(-3).map((item) => bounded(item, 160)).join("; ")}`);
  if (state?.errors.length) parts.push(`errors=${state.errors.slice(-2).map((item) => bounded(item, 120)).join("; ")}`);
  if (state?.fileRefs.length) parts.push(`files=${state.fileRefs.slice(-6).map((item) => bounded(item, 120)).join(",")}`);
  return bounded(parts.filter(Boolean).join(" | "), 1_200);
}

export function selectMemoryDelta(previousIds: readonly string[], currentIds: readonly string[]): string[] {
  const previous = new Set(previousIds);
  return [...new Set(currentIds.filter((id) => typeof id === "string" && id.trim() && !previous.has(id)))].slice(0, MAX_ITEMS);
}

export function contextDigest(context: string): string {
  return createHash("sha256").update(bounded(context, 8_000)).digest("hex").slice(0, 24);
}

function stateBytes(state: ContinuousMemoryState): number {
  return new TextEncoder().encode(JSON.stringify({ continuous_memory_state: state })).byteLength;
}

/**
 * Keep persisted state deterministic and below the coordination payload cap.
 * Entries are removed oldest-first, preserving identity and the newest
 * summaries. This only compacts already privacy-safe fields; it does not
 * bypass workspace validation.
 */
export function compactContinuousMemoryState(state: ContinuousMemoryState): ContinuousMemoryState {
  const next: ContinuousMemoryState = {
    ...state,
    sessionId: boundedIdentity(state.sessionId, 240),
    project: boundedIdentity(state.project, 200),
    root: boundedIdentity(state.root, 1_000),
    turnId: state.turnId === null ? null : bounded(state.turnId, 240),
    taskSummary: bounded(state.taskSummary, 480),
    contextDigest: bounded(state.contextDigest, 128),
    updatedAt: bounded(state.updatedAt, 64),
    updated_at: bounded(state.updated_at, 64),
    toolSummaries: state.toolSummaries.map((item) => bounded(item, MAX_TEXT)).filter(Boolean).slice(-MAX_ITEMS),
    errors: state.errors.map((item) => bounded(item, MAX_TEXT)).filter(Boolean).slice(-MAX_ITEMS),
    fileRefs: state.fileRefs.map((item) => bounded(item, 300)).filter(Boolean).slice(-MAX_ITEMS),
    usedMemoryIds: state.usedMemoryIds.map((item) => boundedIdentity(item, 240)).filter(Boolean).slice(-MAX_ITEMS),
    lastEventId: state.lastEventId === null ? null : boundedIdentity(state.lastEventId, 240),
    lastToolUseId: state.lastToolUseId === null ? null : boundedIdentity(state.lastToolUseId, 240),
    processedEventIds: state.processedEventIds.map((item) => boundedIdentity(item, 240)).filter(Boolean).slice(-MAX_ITEMS),
    processedToolUseIds: state.processedToolUseIds.map((item) => boundedIdentity(item, 240)).filter(Boolean).slice(-MAX_ITEMS),
  };
  if (stateBytes(next) <= MAX_STATE_BYTES) return next;

  const shrink = (key: keyof ContinuousMemoryState, max: number, identity = false): void => {
    const values = next[key];
    if (!Array.isArray(values)) return;
    const mapper = identity ? (item: string) => boundedIdentity(item, max) : (item: string) => bounded(item, max);
    (next as unknown as Record<string, readonly string[]>)[key] = values.map(mapper).filter(Boolean);
  };
  // First shorten entries so several recent summaries remain useful. Only
  // remove entries when the compact excerpts still exceed the budget.
  const shrinkPlan: Array<[keyof ContinuousMemoryState, number, boolean]> = [
    ["toolSummaries", 240, false], ["errors", 240, false], ["fileRefs", 160, false],
    ["usedMemoryIds", 120, true], ["processedEventIds", 120, true], ["processedToolUseIds", 120, true],
    ["toolSummaries", 120, false], ["errors", 120, false], ["fileRefs", 96, false],
    ["usedMemoryIds", 80, true], ["processedEventIds", 80, true], ["processedToolUseIds", 80, true],
  ];
  for (const [key, max, identity] of shrinkPlan) {
    if (stateBytes(next) <= MAX_STATE_BYTES) break;
    shrink(key, max, identity);
  }
  if (stateBytes(next) <= MAX_STATE_BYTES) return next;

  // Content summaries are still preferred over old file/id bookkeeping.
  // Remove oldest entries first while retaining the newest evidence whenever
  // the fixed envelope budget permits it.
  const trimOrder: Array<keyof Pick<ContinuousMemoryState, "toolSummaries" | "errors" | "fileRefs" | "processedEventIds" | "processedToolUseIds" | "usedMemoryIds">> = [
    "fileRefs", "processedEventIds", "processedToolUseIds", "usedMemoryIds", "toolSummaries", "errors",
  ];
  for (const key of trimOrder) {
    while (next[key].length > 0 && stateBytes(next) > MAX_STATE_BYTES) {
      (next as unknown as Record<string, readonly string[]>)[key] = next[key].slice(1);
    }
    if (stateBytes(next) <= MAX_STATE_BYTES) break;
  }
  return next;
}

export function createContinuousMemoryState(request: ContinuousMemoryRequest, now = new Date().toISOString()): ContinuousMemoryState {
  return { sessionId: boundedIdentity(request.sessionId, 240), project: boundedIdentity(request.project, 200), root: boundedIdentity(request.root, 1_000), turnId: request.turnId ? bounded(request.turnId, 240) : null, taskSummary: bounded(request.taskSummary ?? privacySafeTaskSummary(request.prompt), 480), toolSummaries: [], errors: [], fileRefs: [...(request.fileRefs ?? [])].map((item) => bounded(item, 300)).filter(Boolean).slice(0, MAX_ITEMS), usedMemoryIds: [], contextDigest: "", injectionGeneration: 0, updatedAt: now, updated_at: now, hostEventSequence: 0, acknowledgedEventSequence: 0, lastEventId: null, lastToolUseId: null, processedEventIds: [], processedToolUseIds: [] };
}

export interface ContinuousMemoryStore {
  get: (sessionIdOrIdentity: string | Pick<ContinuousMemoryState, "sessionId" | "project" | "root">) => ContinuousMemoryState | null;
  update: (request: ContinuousMemoryRequest, patch?: Partial<ContinuousMemoryState>) => ContinuousMemoryState;
  reset: (sessionIdOrIdentity: string | Pick<ContinuousMemoryState, "sessionId" | "project" | "root">) => void;
  record: (request: ContinuousMemoryRequest, context?: string, memoryIds?: readonly string[]) => ContinuousMemoryState;
}

function stateKey(value: string | Pick<ContinuousMemoryState, "sessionId" | "project" | "root">): string {
  if (typeof value === "string") return value;
  return `${boundedIdentity(value.project, 200)}\u0000${boundedIdentity(value.root, 1_000)}\u0000${boundedIdentity(value.sessionId, 240)}`;
}

export function createContinuousMemoryStore(): ContinuousMemoryStore {
  const states = new Map<string, ContinuousMemoryState>();
  const legacySession = (sessionId: string): [string, ContinuousMemoryState] | null => {
    const matches = [...states.entries()].filter(([, value]) => value.sessionId === sessionId);
    return matches.length === 1 ? matches[0]! : null;
  };
  const update = (request: ContinuousMemoryRequest, patch: Partial<ContinuousMemoryState> = {}): ContinuousMemoryState => {
    const key = stateKey({ sessionId: request.sessionId, project: request.project, root: request.root });
    const existing = states.get(key) ?? createContinuousMemoryState(request);
    const timestamp = new Date().toISOString();
    const next = compactContinuousMemoryState({ ...existing, project: boundedIdentity(request.project, 200), root: boundedIdentity(request.root, 1_000), turnId: request.turnId === undefined ? existing.turnId : request.turnId ? bounded(request.turnId, 240) : null, updatedAt: timestamp, updated_at: timestamp, ...patch });
    states.set(key, next);
    return next;
  };
  return {
    get: (sessionIdOrIdentity) => {
      if (typeof sessionIdOrIdentity === "string") return states.get(sessionIdOrIdentity)?.sessionId === sessionIdOrIdentity ? states.get(sessionIdOrIdentity)! : legacySession(sessionIdOrIdentity)?.[1] ?? null;
      return states.get(stateKey(sessionIdOrIdentity)) ?? null;
    },
    update,
    reset: (sessionIdOrIdentity) => {
      if (typeof sessionIdOrIdentity === "string") {
        const direct = states.get(sessionIdOrIdentity);
        if (direct?.sessionId === sessionIdOrIdentity) states.delete(sessionIdOrIdentity);
        else { const match = legacySession(sessionIdOrIdentity); if (match !== null) states.delete(match[0]); }
      } else states.delete(stateKey(sessionIdOrIdentity));
    },
    record: (request, context = "", memoryIds = []) => {
      const key = stateKey({ sessionId: request.sessionId, project: request.project, root: request.root });
      const previous = states.get(key) ?? createContinuousMemoryState(request);
      const eventId = request.eventId === undefined ? null : bounded(request.eventId, 240);
      const toolUseId = request.toolUseId === undefined ? null : bounded(request.toolUseId, 240);
      if (request.hostEvent === true && ((eventId !== null && previous.processedEventIds.includes(eventId)) || (toolUseId !== null && previous.processedToolUseIds.includes(toolUseId)))) return previous;
      const summary = request.toolResult === undefined ? previous.toolSummaries : [...previous.toolSummaries, summarizeToolResult(request.toolResult)].filter(Boolean).slice(-MAX_ITEMS);
      const errors = request.error === undefined ? previous.errors : [...previous.errors, summarizeToolResult(request.error)].filter(Boolean).slice(-MAX_ITEMS);
      const hostSequence = request.hostEvent === true ? previous.hostEventSequence + 1 : previous.hostEventSequence;
      const next = update(request, { taskSummary: request.taskSummary ? bounded(request.taskSummary, 480) : request.prompt ? privacySafeTaskSummary(request.prompt) || previous.taskSummary : previous.taskSummary, toolSummaries: summary, errors, fileRefs: [...new Set([...previous.fileRefs, ...(request.fileRefs ?? [])].map((item) => bounded(item, 300)).filter(Boolean))].slice(-MAX_ITEMS), usedMemoryIds: [...new Set([...previous.usedMemoryIds, ...memoryIds])].slice(-MAX_ITEMS), contextDigest: context ? contextDigest(context) : previous.contextDigest, injectionGeneration: previous.injectionGeneration + (context ? 1 : 0), hostEventSequence: hostSequence, acknowledgedEventSequence: request.hostEvent === true ? hostSequence : previous.acknowledgedEventSequence, lastEventId: eventId ?? previous.lastEventId, lastToolUseId: toolUseId ?? previous.lastToolUseId, processedEventIds: eventId === null ? previous.processedEventIds : [...new Set([...previous.processedEventIds, eventId])].slice(-MAX_ITEMS), processedToolUseIds: toolUseId === null ? previous.processedToolUseIds : [...new Set([...previous.processedToolUseIds, toolUseId])].slice(-MAX_ITEMS) });
      return next;
    },
  };
}

export function createReadOnlyMemoryToolDispatcher(tools: ReadOnlyMemoryTools) {
  return async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    if (name === "memory_search") return tools.search(bounded(args.query, 1_200), Math.min(20, Math.max(1, Number(args.limit ?? 8))));
    if (name === "memory_get") return tools.get(bounded(args.id, 240));
    throw new Error("MEMORY_TOOL_NOT_READ_ONLY_OR_UNKNOWN");
  };
}
