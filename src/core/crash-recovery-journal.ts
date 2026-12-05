import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { claimDelivery, getDurableDelivery, prepareDelivery, transitionDelivery } from "./durable-delivery.ts";
import { listCoordinationEvents, publishCoordinationEvent, type WorkspaceIdentity } from "./workspace-coordination.ts";

export type RecoveryStatus = "ACTIVE" | "REQUEST_FAILED" | "TURN_IN_PROGRESS" | "TURN_COMPLETED" | "TURN_FAILED" | "OUTCOME_UNKNOWN" | "RECOVERY_PENDING" | "RECONCILING" | "WAITING_RESOURCE" | "WAITING_UPSTREAM" | "RESUMABLE" | "RESUMING" | "RECOVERED" | "MANUAL_INTERVENTION_REQUIRED" | "ABANDONED";
export type RecoveryStateLevel = "HTTP_REQUEST" | "MODEL_ATTEMPT" | "CODEX_TURN" | "USER_TASK";
export type RecoveryDurability = "DURABLE" | "PROCESS_LOCAL" | "UNAVAILABLE";

const RECOVERY_STATUSES = ["ACTIVE", "REQUEST_FAILED", "TURN_IN_PROGRESS", "TURN_COMPLETED", "TURN_FAILED", "OUTCOME_UNKNOWN", "RECOVERY_PENDING", "RECONCILING", "WAITING_RESOURCE", "WAITING_UPSTREAM", "RESUMABLE", "RESUMING", "RECOVERED", "MANUAL_INTERVENTION_REQUIRED", "ABANDONED"] as const satisfies readonly RecoveryStatus[];
const RECOVERY_STATE_LEVELS = ["HTTP_REQUEST", "MODEL_ATTEMPT", "CODEX_TURN", "USER_TASK"] as const satisfies readonly RecoveryStateLevel[];
const isRecoveryStatus = (value: unknown): value is RecoveryStatus => typeof value === "string" && (RECOVERY_STATUSES as readonly string[]).includes(value);
const isRecoveryStateLevel = (value: unknown): value is RecoveryStateLevel => typeof value === "string" && (RECOVERY_STATE_LEVELS as readonly string[]).includes(value);

export interface RecoveryCheckpoint {
  goal: string;
  completedStages: string[];
  completedOperations: string[];
  currentStage: string;
  unfinishedTasks: string[];
  knownErrors: string[];
  changedFiles: string[];
  filesystemEvidence: string[];
  nextChecks: string[];
  verified: boolean;
}

export interface RecoveryRecord {
  recoveryId: string;
  projectId: string;
  sessionId: string;
  sessionScope: string;
  threadId: string;
  turnId: string | null;
  promptReference: string | null;
  promptFingerprint: string | null;
  provider: string | null;
  model: string | null;
  stateLevel: RecoveryStateLevel;
  taskStatus: RecoveryStatus;
  checkpoint: RecoveryCheckpoint | null;
  lastCompletedAction: string | null;
  completedToolCalls: string[];
  unfinishedOperations: string[];
  modelRequestState: string | null;
  upstreamOutcome: string | null;
  deliveryState: string | null;
  errorCategory: string | null;
  createdAt: string;
  updatedAt: string;
  recoveryAttempts: number;
  idempotencyKey: string;
  recoveryKey: string;
  durabilityStatus: RecoveryDurability;
  claimId: string | null;
  fencingToken: string | null;
  claimExpiresAt: string | null;
  version: number;
}

export interface RecoveryJournalOptions {
  db?: DatabaseSync;
  identity?: WorkspaceIdentity;
  sessionId?: string;
  now?: () => string;
}

const MAX_LIST = 64;
const boundedList = (values: readonly string[] | undefined): string[] => [...new Set((values ?? []).filter((value) => typeof value === "string" && value.trim()).map((value) => value.trim().slice(0, 512)))].slice(0, MAX_LIST);
const text = (value: string | null | undefined, max = 512): string | null => typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;
const fingerprint = (value: string): string => createHash("sha256").update(value).digest("hex");
const safeKey = (value: string): string => /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/u.test(value) ? value : `ref:${fingerprint(value).slice(0, 32)}`;
const nowIso = (): string => new Date().toISOString();

function checkpoint(value: RecoveryCheckpoint | null | undefined): RecoveryCheckpoint | null {
  if (value === null || value === undefined) return null;
  return { goal: String(value.goal ?? "").slice(0, 2_000), completedStages: boundedList(value.completedStages), completedOperations: boundedList(value.completedOperations), currentStage: String(value.currentStage ?? "").slice(0, 512), unfinishedTasks: boundedList(value.unfinishedTasks), knownErrors: boundedList(value.knownErrors), changedFiles: boundedList(value.changedFiles), filesystemEvidence: boundedList(value.filesystemEvidence), nextChecks: boundedList(value.nextChecks), verified: value.verified === true };
}

function serializable(record: RecoveryRecord): Record<string, unknown> {
  // Coordination event redaction rejects fields that look like raw prompts.
  // Keep the semantic reference/fingerprint while using neutral storage keys.
  // Lease identifiers/tokens remain in the durable-delivery row. They are
  // deliberately excluded from the coordination event payload so redaction
  // never mistakes operational fencing data for credentials.
  return { recovery_id: record.recoveryId, project_id: record.projectId, session_id: record.sessionId, session_scope: record.sessionScope, thread_id: record.threadId, turn_id: record.turnId, source_reference: record.promptReference, prompt_fingerprint: record.promptFingerprint, provider: record.provider, model: record.model, state_level: record.stateLevel, task_status: record.taskStatus, checkpoint: record.checkpoint, last_completed_action: record.lastCompletedAction, completed_tool_calls: record.completedToolCalls, unfinished_operations: record.unfinishedOperations, model_request_state: record.modelRequestState, upstream_outcome: record.upstreamOutcome, delivery_state: record.deliveryState, error_category: record.errorCategory, created_at: record.createdAt, updated_at: record.updatedAt, recovery_attempts: record.recoveryAttempts, idempotency_key: record.idempotencyKey, recovery_key: record.recoveryKey, durability_status: record.durabilityStatus, version: record.version };
}

function fromPayload(value: unknown): RecoveryRecord | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const id = typeof row.recovery_id === "string" ? row.recovery_id : null;
  if (!id) return null;
  const level = row.state_level;
  const status = row.task_status;
  if (!isRecoveryStateLevel(level) || !isRecoveryStatus(status)) return null;
  const list = (key: string): string[] => Array.isArray(row[key]) ? row[key].filter((item): item is string => typeof item === "string").slice(0, MAX_LIST) : [];
  const base = row as any;
  const projectId = text(base.project_id, 256); const sessionId = text(base.session_id, 256); const threadId = text(base.thread_id, 256);
  if (!projectId || !sessionId || !threadId) return null;
  const key = safeKey(String(base.recovery_key ?? base.idempotency_key ?? id));
  const durability = base.durability_status === "DURABLE" || base.durability_status === "UNAVAILABLE" ? base.durability_status : "PROCESS_LOCAL";
  return { recoveryId: id, projectId, sessionId, sessionScope: text(base.session_scope, 256) ?? "SESSION_PRIVATE", threadId, turnId: text(base.turn_id), promptReference: text(base.source_reference ?? base.prompt_reference), promptFingerprint: text(base.source_fingerprint ?? base.prompt_fingerprint, 128), provider: text(base.provider), model: text(base.model), stateLevel: level, taskStatus: status, checkpoint: checkpoint(base.checkpoint as RecoveryCheckpoint | null), lastCompletedAction: text(base.last_completed_action), completedToolCalls: list("completed_tool_calls"), unfinishedOperations: list("unfinished_operations"), modelRequestState: text(base.model_request_state), upstreamOutcome: text(base.upstream_outcome), deliveryState: text(base.delivery_state), errorCategory: text(base.error_category), createdAt: text(base.created_at, 64) ?? nowIso(), updatedAt: text(base.updated_at, 64) ?? nowIso(), recoveryAttempts: Number.isSafeInteger(base.recovery_attempts) ? Math.max(0, Number(base.recovery_attempts)) : 0, idempotencyKey: key, recoveryKey: key, durabilityStatus: durability, claimId: text(base.claim_id), fencingToken: text(base.fencing_token), claimExpiresAt: text(base.claim_expires_at), version: Number.isSafeInteger(base.version) ? Math.max(1, Number(base.version)) : 1 };
}

export class CrashRecoveryJournal {
  private readonly records = new Map<string, RecoveryRecord>();
  private readonly options: RecoveryJournalOptions;
  constructor(options: RecoveryJournalOptions = {}) { this.options = options; }

  create(input: Partial<RecoveryRecord> & { projectId: string; sessionId: string; threadId: string; stateLevel?: RecoveryStateLevel }): RecoveryRecord {
    const createdAt = this.options.now?.() ?? nowIso();
    const key = safeKey(input.idempotencyKey ?? `${input.projectId}:${input.sessionId}:${input.threadId}:${input.turnId ?? "none"}`);
    // Resolve the durable event before generating a process-local recovery id.
    // Two independent processes can enter create() concurrently, so the
    // in-memory map (and a list read performed before either publish) cannot
    // establish identity. The coordination event's stable source dedupe key
    // is the authoritative create boundary; publishCoordinationEvent still
    // arbitrates the race inside its immediate transaction.
    const existing = this.findPersistedByIdempotency(key) ?? this.findByIdempotency(key);
    if (existing) return existing;
    const id = input.recoveryId ?? `recovery_${randomUUID()}`;
    const record: RecoveryRecord = { recoveryId: id, projectId: input.projectId.slice(0, 256), sessionId: input.sessionId.slice(0, 256), sessionScope: input.sessionScope?.slice(0, 256) ?? "SESSION_PRIVATE", threadId: input.threadId.slice(0, 256), turnId: text(input.turnId), promptReference: text(input.promptReference), promptFingerprint: input.promptFingerprint ? input.promptFingerprint.slice(0, 128) : null, provider: text(input.provider), model: text(input.model), stateLevel: isRecoveryStateLevel(input.stateLevel) ? input.stateLevel : "CODEX_TURN", taskStatus: isRecoveryStatus(input.taskStatus) ? input.taskStatus : "ACTIVE", checkpoint: checkpoint(input.checkpoint), lastCompletedAction: text(input.lastCompletedAction), completedToolCalls: boundedList(input.completedToolCalls), unfinishedOperations: boundedList(input.unfinishedOperations), modelRequestState: text(input.modelRequestState), upstreamOutcome: text(input.upstreamOutcome), deliveryState: text(input.deliveryState), errorCategory: text(input.errorCategory), createdAt, updatedAt: createdAt, recoveryAttempts: Math.max(0, Math.trunc(input.recoveryAttempts ?? 0)), idempotencyKey: key, recoveryKey: key, durabilityStatus: "PROCESS_LOCAL", claimId: null, fencingToken: null, claimExpiresAt: null, version: 1 };
    return this.write(record) ?? record;
  }

  createPromptReference(input: { promptReference?: string | null; prompt?: string | null }): { promptReference: string | null; promptFingerprint: string | null } {
    const reference = text(input.promptReference);
    const prompt = text(input.prompt, 200_000);
    return { promptReference: reference, promptFingerprint: prompt ? fingerprint(prompt) : null };
  }

  update(id: string, patch: Partial<RecoveryRecord>, expectedVersion?: number): RecoveryRecord | null {
    const current = this.get(id);
    if (!current || (expectedVersion !== undefined && expectedVersion !== current.version)) return null;
    if (patch.taskStatus !== undefined && !isRecoveryStatus(patch.taskStatus)) return null;
    if (patch.stateLevel !== undefined && patch.stateLevel !== current.stateLevel) return null;
    if (patch.idempotencyKey !== undefined && patch.idempotencyKey !== current.idempotencyKey) return null;
    const next: RecoveryRecord = {
      ...current,
      taskStatus: patch.taskStatus ?? current.taskStatus,
      checkpoint: patch.checkpoint === undefined ? current.checkpoint : checkpoint(patch.checkpoint),
      lastCompletedAction: patch.lastCompletedAction === undefined ? current.lastCompletedAction : text(patch.lastCompletedAction),
      completedToolCalls: boundedList(patch.completedToolCalls ?? current.completedToolCalls),
      unfinishedOperations: boundedList(patch.unfinishedOperations ?? current.unfinishedOperations),
      modelRequestState: patch.modelRequestState === undefined ? current.modelRequestState : text(patch.modelRequestState),
      upstreamOutcome: patch.upstreamOutcome === undefined ? current.upstreamOutcome : text(patch.upstreamOutcome),
      deliveryState: patch.deliveryState === undefined ? current.deliveryState : text(patch.deliveryState),
      errorCategory: patch.errorCategory === undefined ? current.errorCategory : text(patch.errorCategory),
      recoveryAttempts: patch.recoveryAttempts === undefined ? current.recoveryAttempts : Math.max(0, Math.min(3, Math.trunc(patch.recoveryAttempts))),
      version: current.version + 1,
      updatedAt: this.options.now?.() ?? nowIso(),
    };
    this.write(next);
    return next;
  }

  /** Acquire the existing durable-delivery lease for this recovery key. */
  acquireRecoveryClaim(record: RecoveryRecord, leaseMs = 30_000): { acquired: boolean; durable: boolean; fencingToken: string | null; claimId: string | null; expiresAt: string | null; reason: string } {
    const { db, identity } = this.options;
    if (!db || !identity) return { acquired: false, durable: false, fencingToken: null, claimId: null, expiresAt: null, reason: "Authoritative coordination storage is unavailable." };
    try {
      const delivery = prepareDelivery(db, {
        idempotencyKey: `recovery:${record.recoveryKey}`,
        project: identity.project_id,
        root: identity.canonical_root,
        session: `recovery:${record.recoveryKey}`,
        requestId: record.threadId,
        snapshotId: record.turnId ?? "none",
        memoryRevision: "recovery-v1",
        codeRevision: "recovery-v1",
        payloadDigest: createHash("sha256").update(record.recoveryKey).digest("hex"),
      });
      const claimed = claimDelivery(db, delivery.deliveryId, leaseMs);
      if (!claimed || !claimed.fencingToken) return { acquired: false, durable: true, fencingToken: null, claimId: delivery.deliveryId, expiresAt: claimed?.leaseExpiresAt ?? null, reason: "Another recovery owner holds the durable lease." };
      record.durabilityStatus = "DURABLE";
      record.claimId = claimed.deliveryId;
      record.fencingToken = claimed.fencingToken;
      record.claimExpiresAt = claimed.leaseExpiresAt;
      return { acquired: true, durable: true, fencingToken: claimed.fencingToken, claimId: claimed.deliveryId, expiresAt: claimed.leaseExpiresAt, reason: "Durable recovery lease acquired." };
    } catch (error) {
      record.durabilityStatus = "UNAVAILABLE";
      return { acquired: false, durable: false, fencingToken: null, claimId: null, expiresAt: null, reason: error instanceof Error ? error.message : "Durable recovery lease unavailable." };
    }
  }

  ownsRecoveryClaim(record: RecoveryRecord, fencingToken: string | null): boolean {
    const { db, identity } = this.options;
    if (!db || !identity || !record.claimId || !fencingToken) return false;
    try {
      const current = getDurableDelivery(db, record.claimId);
      return current !== null && current.project === identity.project_id && current.root === identity.canonical_root && current.fencingToken === fencingToken && current.leaseExpiresAt !== null && Date.parse(current.leaseExpiresAt) > Date.now();
    } catch { return false; }
  }

  releaseRecoveryClaim(record: RecoveryRecord, fencingToken: string | null): boolean {
    const { db } = this.options;
    if (!db || !record.claimId || !fencingToken) return false;
    try { transitionDelivery(db, { deliveryId: record.claimId, status: "UNKNOWN", fencingToken, reason: "recovery claim released" }); return true; } catch { return false; }
  }

  get(id: string): RecoveryRecord | null {
    const memory = this.records.get(id);
    if (memory) return memory;
    for (const record of this.list()) if (record.recoveryId === id) return record;
    return null;
  }

  list(): RecoveryRecord[] {
    const records = [...this.records.values()];
    const { db, identity, sessionId } = this.options;
    if (db && identity) {
      try {
        const events = listCoordinationEvents(db, identity, { session_id: sessionId, caller_session_id: sessionId, limit: 500 });
        for (const event of events) {
          let payload: Record<string, unknown> | undefined;
          if (event.payload && typeof event.payload === "object" && !Array.isArray(event.payload)) payload = event.payload as Record<string, unknown>;
          else if (typeof event.payload_json === "string") {
            try { const parsed = JSON.parse(event.payload_json) as unknown; if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>; } catch { payload = undefined; }
          }
          const candidate = fromPayload(payload?.recovery ?? (payload?.payload && typeof payload.payload === "object" && !Array.isArray(payload.payload) ? (payload.payload as Record<string, unknown>).recovery : undefined) ?? payload?.payload ?? payload);
          if (candidate) {
            const old = this.records.get(candidate.recoveryId);
            if (!old || old.version < candidate.version) this.records.set(candidate.recoveryId, candidate);
          }
        }
      } catch { /* observe-only journal must not break the request path */ }
    }
    return [...this.records.values()].sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  }

  private findByIdempotency(key: string): RecoveryRecord | null { return this.list().find((record) => record.idempotencyKey === key) ?? null; }
  private findPersistedByIdempotency(key: string): RecoveryRecord | null {
    const { db, identity, sessionId } = this.options;
    if (!db || !identity) return null;
    try {
      const session = sessionId ?? "";
      const dedup = `recovery:${key}:v1`;
      const row = db.prepare("SELECT payload_json FROM coordination_events WHERE workspace_id=? AND project_id=? AND root_key=? AND source_dedupe_key=? AND session_id=? AND visibility='SESSION_PRIVATE' ORDER BY cursor DESC LIMIT 1")
        .get(identity.workspace_id, identity.project_id, identity.root_key, dedup, session) as { payload_json?: string } | undefined;
      if (typeof row?.payload_json !== "string") return null;
      const parsed = JSON.parse(row.payload_json) as Record<string, unknown>;
      return fromPayload(parsed.recovery ?? parsed.payload ?? parsed);
    } catch { return null; }
  }
  private write(record: RecoveryRecord): RecoveryRecord | null {
    this.records.set(record.recoveryId, record);
    const { db, identity, sessionId } = this.options;
    if (!db || !identity) { record.durabilityStatus = "PROCESS_LOCAL"; return record; }
    try {
      record.durabilityStatus = "DURABLE";
      const published = publishCoordinationEvent(db, identity, { session_id: sessionId ?? record.sessionId, event_type: record.taskStatus === "MANUAL_INTERVENTION_REQUIRED" ? "BLOCKER" : "DISCOVERY", visibility: "SESSION_PRIVATE", source: "crash-recovery-journal", dedup_key: `recovery:${record.recoveryKey}:v${record.version}`, payload: { recovery: serializable(record) }, confidence: "UNMEASURED", status: "ACTIVE" });
      if (published.deduplicated === true) {
        // A concurrent creator may have won the stable dedup key while this
        // process was building its local record. Drop the losing local copy
        // and return the authoritative persisted payload when available.
        this.records.delete(record.recoveryId);
        let canonical: RecoveryRecord | null = null;
        try {
          const row = db.prepare("SELECT payload_json FROM coordination_events WHERE event_id=?").get(String(published.event_id ?? "")) as { payload_json?: string } | undefined;
          if (typeof row?.payload_json === "string") {
            const parsed = JSON.parse(row.payload_json) as Record<string, unknown>;
            canonical = fromPayload(parsed.recovery ?? parsed.payload ?? parsed);
          }
        } catch { canonical = null; }
        canonical ??= this.list().find((candidate) => candidate.recoveryKey === record.recoveryKey) ?? null;
        if (canonical !== null) return canonical;
        this.records.set(record.recoveryId, record);
      }
      return record;
    } catch {
      record.durabilityStatus = "UNAVAILABLE";
      return record;
    }
  }
}

export function createCrashRecoveryJournal(options: RecoveryJournalOptions = {}): CrashRecoveryJournal { return new CrashRecoveryJournal(options); }
