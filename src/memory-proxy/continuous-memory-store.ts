import type { DatabaseSync } from "node:sqlite";

import type { MemoryIdentity } from "../memory-brain/contracts.ts";
import { deriveWorkspaceIdentity, listPresence, touchPresence, type WorkspaceIdentity } from "../core/workspace-coordination.ts";
import {
  compactContinuousMemoryState,
  createContinuousMemoryState,
  createContinuousMemoryStore,
  type ContinuousMemoryRequest,
  type ContinuousMemoryState,
} from "./continuous-memory.ts";

/**
 * Persistent working state is stored in the existing coordination presence
 * row. It is deliberately not a memory record and never contains a prompt,
 * transcript, or raw tool output.
 */
export interface ContinuousMemoryStateBackend {
  get(identity: MemoryIdentity): ContinuousMemoryState | null;
  record(identity: MemoryIdentity, request: ContinuousMemoryRequest, context?: string, memoryIds?: readonly string[]): ContinuousMemoryState;
  reset(identity: MemoryIdentity, request?: Partial<ContinuousMemoryRequest>): ContinuousMemoryState;
}

export function createInMemoryContinuousMemoryStore(): ContinuousMemoryStateBackend {
  const transient = createContinuousMemoryStore();
  return {
    get(identity) { return transient.get({ sessionId: identity.session, project: identity.project, root: identity.root }); },
    record(identity, request, context = "", memoryIds = []) {
      const normalized = requestFor(identity, request);
      const prior = transient.get({ sessionId: identity.session, project: identity.project, root: identity.root });
      if (prior !== null) transient.update(normalized, prior);
      return transient.record(normalized, context, memoryIds);
    },
    reset(identity, patch = {}) {
      const normalized = requestFor(identity, patch);
      const prior = transient.get({ sessionId: identity.session, project: identity.project, root: identity.root });
      const next = prior === null ? createContinuousMemoryState(normalized) : { ...prior, usedMemoryIds: [], contextDigest: "", injectionGeneration: prior.injectionGeneration + 1, updatedAt: new Date().toISOString(), updated_at: new Date().toISOString() };
      transient.reset({ sessionId: identity.session, project: identity.project, root: identity.root });
      return transient.update(normalized, next);
    },
  };
}

interface PresenceRow { session_id?: unknown; visibility?: unknown; payload_json?: unknown; }

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function parseState(value: unknown): ContinuousMemoryState | null {
  const row = asRecord(value);
  if (row === null || typeof row.sessionId !== "string" || typeof row.project !== "string" || typeof row.root !== "string") return null;
  if (typeof row.turnId !== "string" && row.turnId !== null) return null;
  if (typeof row.taskSummary !== "string" || !Array.isArray(row.toolSummaries) || !Array.isArray(row.errors) || !Array.isArray(row.fileRefs) || !Array.isArray(row.usedMemoryIds)) return null;
  if (typeof row.contextDigest !== "string" || typeof row.injectionGeneration !== "number" || typeof row.updatedAt !== "string") return null;
  const updatedAt = typeof row.updated_at === "string" ? row.updated_at : row.updatedAt;
  return compactContinuousMemoryState({
    sessionId: row.sessionId,
    project: row.project,
    root: row.root,
    turnId: row.turnId,
    taskSummary: row.taskSummary,
    toolSummaries: row.toolSummaries.filter((item): item is string => typeof item === "string").slice(-12),
    errors: row.errors.filter((item): item is string => typeof item === "string").slice(-12),
    fileRefs: row.fileRefs.filter((item): item is string => typeof item === "string").slice(-12),
    usedMemoryIds: row.usedMemoryIds.filter((item): item is string => typeof item === "string").slice(-12),
    contextDigest: row.contextDigest,
    injectionGeneration: Math.max(0, Math.trunc(row.injectionGeneration)),
    updatedAt: row.updatedAt,
    updated_at: updatedAt,
    hostEventSequence: typeof row.hostEventSequence === "number" ? Math.max(0, Math.trunc(row.hostEventSequence)) : 0,
    acknowledgedEventSequence: typeof row.acknowledgedEventSequence === "number" ? Math.max(0, Math.trunc(row.acknowledgedEventSequence)) : 0,
    lastEventId: typeof row.lastEventId === "string" ? row.lastEventId : null,
    lastToolUseId: typeof row.lastToolUseId === "string" ? row.lastToolUseId : null,
    processedEventIds: Array.isArray(row.processedEventIds) ? row.processedEventIds.filter((item): item is string => typeof item === "string").slice(-12) : [],
    processedToolUseIds: Array.isArray(row.processedToolUseIds) ? row.processedToolUseIds.filter((item): item is string => typeof item === "string").slice(-12) : [],
  });
}

function workspace(identity: MemoryIdentity): WorkspaceIdentity {
  return deriveWorkspaceIdentity(identity.root, identity.project);
}

function requestFor(identity: MemoryIdentity, request?: Partial<ContinuousMemoryRequest>): ContinuousMemoryRequest {
  return {
    sessionId: identity.session,
    project: identity.project,
    root: identity.root,
    ...(request?.turnId === undefined ? {} : { turnId: request.turnId }),
    ...(request?.prompt === undefined ? {} : { prompt: request.prompt }),
    ...(request?.taskSummary === undefined ? {} : { taskSummary: request.taskSummary }),
    ...(request?.kind === undefined ? {} : { kind: request.kind }),
    ...(request?.isRetry === undefined ? {} : { isRetry: request.isRetry }),
    ...(request?.isCompaction === undefined ? {} : { isCompaction: request.isCompaction }),
    ...(request?.isSubagent === undefined ? {} : { isSubagent: request.isSubagent }),
    ...(request?.isAuxiliary === undefined ? {} : { isAuxiliary: request.isAuxiliary }),
    ...(request?.toolName === undefined ? {} : { toolName: request.toolName }),
    ...(request?.toolResult === undefined ? {} : { toolResult: request.toolResult }),
    ...(request?.error === undefined ? {} : { error: request.error }),
    ...(request?.fileRefs === undefined ? {} : { fileRefs: request.fileRefs }),
    ...(request?.eventId === undefined ? {} : { eventId: request.eventId }),
    ...(request?.toolUseId === undefined ? {} : { toolUseId: request.toolUseId }),
    ...(request?.hostEvent === undefined ? {} : { hostEvent: request.hostEvent }),
  };
}

function readRow(db: DatabaseSync, identity: MemoryIdentity): { row: PresenceRow | null; state: ContinuousMemoryState | null } {
  const ws = workspace(identity);
  const row = listPresence(db, ws, identity.session, identity.session).find((entry) => String(entry.session_id ?? "") === identity.session) as PresenceRow | undefined;
  if (row === undefined) return { row: null, state: null };
  let payload: unknown = {};
  try { payload = JSON.parse(typeof row.payload_json === "string" ? row.payload_json : "{}"); } catch { payload = {}; }
  const record = asRecord(payload);
  return { row, state: parseState(record?.continuous_memory_state) };
}

function writeState(db: DatabaseSync, identity: MemoryIdentity, state: ContinuousMemoryState, row: PresenceRow | null): ContinuousMemoryState {
  const compacted = compactContinuousMemoryState(state);
  const ws = workspace(identity);
  const visibility = row?.visibility === "SESSION_PRIVATE" ? "SESSION_PRIVATE" : "PROJECT_SHARED";
  touchPresence(db, ws, identity.session, 30 * 60 * 1_000, undefined, { continuous_memory_state: compacted }, visibility);
  return compacted;
}

export function createCoordinationContinuousMemoryStore(db: DatabaseSync): ContinuousMemoryStateBackend {
  return {
    get(identity) {
      try { return readRow(db, identity).state; } catch { return null; }
    },
    record(identity, request, context = "", memoryIds = []) {
      const normalized = requestFor(identity, request);
      const current = readRow(db, identity);
      const transient = createContinuousMemoryStore();
      if (current.state !== null) transient.update(normalized, current.state);
      const next = transient.record(normalized, context, memoryIds);
      return writeState(db, identity, next, current.row);
    },
    reset(identity, patch = {}) {
      const normalized = requestFor(identity, patch);
      const current = readRow(db, identity);
      const base = current.state ?? createContinuousMemoryState(normalized);
      const next: ContinuousMemoryState = {
        ...base,
        turnId: normalized.turnId === undefined ? base.turnId : normalized.turnId ?? null,
        usedMemoryIds: [],
        contextDigest: "",
        injectionGeneration: base.injectionGeneration + 1,
        updatedAt: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        hostEventSequence: base.hostEventSequence,
        acknowledgedEventSequence: base.acknowledgedEventSequence,
        lastEventId: base.lastEventId,
        lastToolUseId: base.lastToolUseId,
        processedEventIds: base.processedEventIds,
        processedToolUseIds: base.processedToolUseIds,
      };
      return writeState(db, identity, next, current.row);
    },
  };
}

