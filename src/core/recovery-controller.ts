import { createHash } from "node:crypto";
import { CrashRecoveryJournal, type RecoveryCheckpoint, type RecoveryRecord, type RecoveryStatus } from "./crash-recovery-journal.ts";

export type RecoveryMode = "DISABLED" | "OBSERVE_ONLY" | "ASSISTED_RECOVERY" | "AUTO_RECOVERY";
export type RecoveryAction = "WAIT_FOR_TURN" | "CLOSE_SUCCESS" | "RESUMABLE" | "MANUAL_INTERVENTION_REQUIRED" | "RETRY_AFTER" | "NO_ACTION";

export interface RecoveryAppServer {
  request(method: string, params: unknown): Promise<unknown>;
  resume?(threadId: string, instruction: string, idempotencyKey: string): Promise<unknown>;
}

export interface RecoveryInput {
  record: RecoveryRecord;
  error?: string | null;
  httpStatus?: number | null;
  retryAfterMs?: number | null;
  currentProvider?: string | null;
  resourceState?: "NORMAL" | "ELEVATED" | "HIGH" | "CRITICAL" | "RECOVERING";
}

export interface RecoveryDecision {
  action: RecoveryAction;
  status: RecoveryStatus;
  reason: string;
  retryAfterMs: number | null;
  instruction: string | null;
  attempts: number;
  reconciled: boolean;
  toolCallsConfirmed: string[];
}

export interface RecoveryControllerOptions {
  mode?: RecoveryMode;
  maxAttempts?: number;
  journal: CrashRecoveryJournal;
  appServer?: RecoveryAppServer;
}

const hash = (value: string): string => createHash("sha256").update(value).digest("hex");
const status = (value: unknown): string => typeof value === "string" ? value.replace(/([a-z])([A-Z])/gu, "$1_$2").toLowerCase().replace(/[- ]/gu, "_") : "";
const list = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").slice(0, 128) : [];

function turnFrom(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row.turn && typeof row.turn === "object" && !Array.isArray(row.turn)) return row.turn as Record<string, unknown>;
  if (row.thread && typeof row.thread === "object" && !Array.isArray(row.thread)) return row.thread as Record<string, unknown>;
  return row;
}

export class RecoveryController {
  private readonly mode: RecoveryMode;
  private readonly maxAttempts: number;
  private readonly journal: CrashRecoveryJournal;
  private readonly appServer?: RecoveryAppServer;
  private readonly inFlight = new Set<string>();

  constructor(options: RecoveryControllerOptions) {
    this.mode = options.mode ?? "OBSERVE_ONLY";
    this.maxAttempts = Math.max(0, Math.min(3, Math.trunc(options.maxAttempts ?? 2)));
    this.journal = options.journal;
    this.appServer = options.appServer;
  }

  async recover(input: RecoveryInput): Promise<RecoveryDecision> {
    const record = input.record;
    const key = `${record.threadId}:${record.turnId ?? "none"}`;
    if (this.inFlight.has(key)) return this.decision("MANUAL_INTERVENTION_REQUIRED", "OUTCOME_UNKNOWN", "A recovery for this thread/turn is already in progress.", null, null, record.recoveryAttempts, false, record.completedToolCalls);
    this.inFlight.add(key);
    let fencingToken: string | null = null;
    try {
      if (this.mode === "AUTO_RECOVERY") {
        const claim = this.journal.acquireRecoveryClaim(record);
        if (!claim.acquired || !claim.durable) {
          this.journal.update(record.recoveryId, { taskStatus: "MANUAL_INTERVENTION_REQUIRED", errorCategory: claim.reason }, record.version);
          return this.decision("MANUAL_INTERVENTION_REQUIRED", "MANUAL_INTERVENTION_REQUIRED", claim.reason, null, null, record.recoveryAttempts, false, record.completedToolCalls);
        }
        fencingToken = claim.fencingToken;
      }
      const category = this.classifyError(input);
      if (category === "REQUEST_PAYLOAD_TOO_LARGE" || category === "QUOTA_EXHAUSTED" || category === "RATE_LIMIT_UNKNOWN") {
        this.journal.update(record.recoveryId, { taskStatus: "MANUAL_INTERVENTION_REQUIRED", errorCategory: category }, record.version);
        return this.decision("MANUAL_INTERVENTION_REQUIRED", "MANUAL_INTERVENTION_REQUIRED", `${category} does not permit automatic retry.`, null, null, record.recoveryAttempts, false, record.completedToolCalls);
      }
      if (category === "RATE_LIMIT_RETRY_AFTER") {
        const delay = input.retryAfterMs === null || input.retryAfterMs === undefined ? null : Math.max(0, Math.trunc(input.retryAfterMs));
        const next = this.journal.update(record.recoveryId, { taskStatus: "RECONCILING", errorCategory: category }, record.version) ?? record;
        const reconciled = await this.reconcile(next, input, delay, fencingToken);
        if (reconciled) return reconciled;
        return this.decision("MANUAL_INTERVENTION_REQUIRED", "MANUAL_INTERVENTION_REQUIRED", "Rate-limit outcome could not be reconciled; no duplicate request is sent.", null, null, next.recoveryAttempts, false, next.completedToolCalls);
      }
      const next = this.journal.update(record.recoveryId, { taskStatus: "RECONCILING", errorCategory: category }, record.version) ?? record;
      const reconciled = await this.reconcile(next, input, null, fencingToken);
      if (reconciled) return reconciled;
      return this.decision("MANUAL_INTERVENTION_REQUIRED", "MANUAL_INTERVENTION_REQUIRED", "Thread history or side effects are not sufficient to prove a safe continuation.", null, null, next.recoveryAttempts, false, next.completedToolCalls);
    } finally { this.inFlight.delete(key); }
  }

  private async reconcile(record: RecoveryRecord, input: RecoveryInput, retryAfterMs: number | null = null, fencingToken: string | null = null): Promise<RecoveryDecision | null> {
    if (!this.appServer) return this.decision("MANUAL_INTERVENTION_REQUIRED", "OUTCOME_UNKNOWN", "App Server is unavailable; observe-only fallback cannot infer turn state.", null, null, record.recoveryAttempts, false, record.completedToolCalls);
    const expectedProvider = input.currentProvider?.trim() || record.provider?.trim() || null;
    if (input.currentProvider && record.provider && input.currentProvider !== record.provider) return this.decision("MANUAL_INTERVENTION_REQUIRED", "MANUAL_INTERVENTION_REQUIRED", "Provider mismatch; automatic resume is forbidden.", null, null, record.recoveryAttempts, false, record.completedToolCalls);
    let thread: unknown; let turns: unknown; let items: unknown;
    try {
      thread = await this.appServer.request("thread/read", { threadId: record.threadId });
      turns = await this.appServer.request("thread/turns/list", { threadId: record.threadId });
      items = await this.appServer.request("thread/items/list", { threadId: record.threadId, turnId: record.turnId });
    } catch {
      // App Server errors may contain provider bodies, URLs or credentials.
      // Persist and return only a stable category; raw details stay process local.
      this.journal.update(record.recoveryId, { taskStatus: "OUTCOME_UNKNOWN", errorCategory: "APP_SERVER_RECONCILIATION_FAILED" }, record.version);
      return this.decision("MANUAL_INTERVENTION_REQUIRED", "OUTCOME_UNKNOWN", "App Server reconciliation failed; turn outcome is unknown.", null, null, record.recoveryAttempts, false, record.completedToolCalls);
    }
    const threadRow = turnFrom(thread);
    const provider = threadRow?.modelProvider ?? threadRow?.model_provider ?? threadRow?.provider;
    if (expectedProvider === null) return this.decision("MANUAL_INTERVENTION_REQUIRED", "MANUAL_INTERVENTION_REQUIRED", "No expected provider is available; automatic resume is forbidden.", null, null, record.recoveryAttempts, true, record.completedToolCalls);
    if (input.currentProvider && typeof provider === "string" && provider !== input.currentProvider) return this.decision("MANUAL_INTERVENTION_REQUIRED", "MANUAL_INTERVENTION_REQUIRED", "Current and live providers differ; no resume or fork is attempted.", null, null, record.recoveryAttempts, true, record.completedToolCalls);
    if (record.provider && typeof provider === "string" && provider !== record.provider) return this.decision("MANUAL_INTERVENTION_REQUIRED", "MANUAL_INTERVENTION_REQUIRED", "Persisted and live providers differ; no resume or fork is attempted.", null, null, record.recoveryAttempts, true, record.completedToolCalls);
    if (typeof provider === "string" && provider !== expectedProvider) return this.decision("MANUAL_INTERVENTION_REQUIRED", "MANUAL_INTERVENTION_REQUIRED", "Expected and live providers differ; no resume or fork is attempted.", null, null, record.recoveryAttempts, true, record.completedToolCalls);
    if (typeof provider !== "string" || provider.trim() === "") return this.decision("MANUAL_INTERVENTION_REQUIRED", "MANUAL_INTERVENTION_REQUIRED", "Live provider is unavailable; automatic resume is forbidden.", null, null, record.recoveryAttempts, true, record.completedToolCalls);
    const turn = this.findTurn(turns, record.turnId);
    const turnStatus = status(turn?.status ?? turn?.state ?? threadRow?.turnStatus);
    const itemList = this.findItems(items);
    const toolIds = [...new Set([...record.completedToolCalls, ...itemList.filter((item) => /tool|command|function/u.test(status(item.type))).flatMap((item) => [item.id, item.callId].filter((id): id is string => typeof id === "string"))])];
    if (turnStatus === "in_progress" || turnStatus === "started" || turnStatus === "running") return this.decision("WAIT_FOR_TURN", "TURN_IN_PROGRESS", "The original turn is still running; no new turn is created.", null, null, record.recoveryAttempts, true, toolIds);
    if (turnStatus === "completed" || turnStatus === "success" || turnStatus === "succeeded") {
      this.journal.update(record.recoveryId, { taskStatus: "TURN_COMPLETED", completedToolCalls: toolIds, upstreamOutcome: "completed" });
      return this.decision("CLOSE_SUCCESS", "TURN_COMPLETED", "The original turn completed; recovery is closed without replay.", null, null, record.recoveryAttempts, true, toolIds);
    }
    const itemRows = items && typeof items === "object" && !Array.isArray(items) && Array.isArray((items as any).data) ? (items as any).data : items;
    const hasUnknownItems = itemRows === null || (Array.isArray(itemRows) && itemRows.length === 0 && record.completedToolCalls.length === 0);
    if (hasUnknownItems) return this.decision("MANUAL_INTERVENTION_REQUIRED", "OUTCOME_UNKNOWN", "Turn items are unavailable or empty, so tool side effects cannot be proven.", null, null, record.recoveryAttempts, true, toolIds);
    if (retryAfterMs !== null) {
      this.journal.update(record.recoveryId, { taskStatus: "WAITING_UPSTREAM", completedToolCalls: toolIds });
      return this.decision("RETRY_AFTER", "WAITING_UPSTREAM", "The original turn was reconciled before the bounded Retry-After delay; no duplicate request is sent before it expires.", retryAfterMs, null, record.recoveryAttempts, true, toolIds);
    }
    if (input.resourceState === "CRITICAL" || input.resourceState === "HIGH") {
      this.journal.update(record.recoveryId, { taskStatus: "WAITING_RESOURCE", completedToolCalls: toolIds });
      return this.decision("RETRY_AFTER", "WAITING_RESOURCE", "Resources are constrained; wait before a bounded continuation.", null, null, record.recoveryAttempts, true, toolIds);
    }
    const checkpoint = record.checkpoint;
    if (!checkpoint?.verified || checkpoint.unfinishedTasks.length === 0) return this.decision("MANUAL_INTERVENTION_REQUIRED", "MANUAL_INTERVENTION_REQUIRED", "A verified checkpoint with unfinished work is required for continuation.", null, null, record.recoveryAttempts, true, toolIds);
    if (record.recoveryAttempts >= this.maxAttempts) return this.decision("MANUAL_INTERVENTION_REQUIRED", "MANUAL_INTERVENTION_REQUIRED", "Recovery budget exhausted; circuit breaker is open.", null, null, record.recoveryAttempts, true, toolIds);
    const instruction = this.continuationInstruction(checkpoint, toolIds);
    const nextAttempts = record.recoveryAttempts + 1;
    if (this.mode === "OBSERVE_ONLY" || this.mode === "DISABLED") {
      this.journal.update(record.recoveryId, { taskStatus: "RESUMABLE", recoveryAttempts: nextAttempts, completedToolCalls: toolIds });
      return this.decision("RESUMABLE", "RESUMABLE", "A verified continuation is available, but automatic control is disabled.", null, instruction, nextAttempts, true, toolIds);
    }
    if (record.durabilityStatus !== "DURABLE") {
      this.journal.update(record.recoveryId, { taskStatus: "MANUAL_INTERVENTION_REQUIRED", errorCategory: "RECOVERY_JOURNAL_NOT_DURABLE" });
      return this.decision("MANUAL_INTERVENTION_REQUIRED", "MANUAL_INTERVENTION_REQUIRED", "Assisted or automatic continuation requires a DURABLE recovery journal; this record is process-local or unavailable.", null, instruction, record.recoveryAttempts, true, toolIds);
    }
    if (this.mode === "ASSISTED_RECOVERY" || !this.appServer.resume) {
      this.journal.update(record.recoveryId, { taskStatus: "RESUMABLE", recoveryAttempts: nextAttempts, completedToolCalls: toolIds });
      return this.decision("RESUMABLE", "RESUMABLE", "Continuation is prepared for an explicit user controlled resume.", null, instruction, nextAttempts, true, toolIds);
    }
    const idempotencyKey = `resume:${record.recoveryId}:v${record.version}:${hash(instruction).slice(0, 16)}`;
    this.journal.update(record.recoveryId, { taskStatus: "RESUMING", recoveryAttempts: nextAttempts, completedToolCalls: toolIds });
    try {
      if (this.mode === "AUTO_RECOVERY" && !this.journal.ownsRecoveryClaim(record, fencingToken)) {
        return this.decision("MANUAL_INTERVENTION_REQUIRED", "MANUAL_INTERVENTION_REQUIRED", "The durable recovery lease is missing, expired or fenced; no continuation is sent.", null, instruction, nextAttempts, true, toolIds);
      }
      await this.appServer.resume(record.threadId, instruction, idempotencyKey);
      this.journal.update(record.recoveryId, { taskStatus: "RECOVERED", recoveryAttempts: nextAttempts, completedToolCalls: toolIds });
      return this.decision("CLOSE_SUCCESS", "RECOVERED", "The existing thread was resumed with a checkpoint continuation instruction.", null, instruction, nextAttempts, true, toolIds);
    } catch {
      // Never put provider or transport exception text in the durable journal.
      this.journal.update(record.recoveryId, { taskStatus: "MANUAL_INTERVENTION_REQUIRED", recoveryAttempts: nextAttempts, errorCategory: "RESUME_FAILED" });
      return this.decision("MANUAL_INTERVENTION_REQUIRED", "MANUAL_INTERVENTION_REQUIRED", "Resume failed; no duplicate turn is attempted.", null, instruction, nextAttempts, true, toolIds);
    }
  }

  private classifyError(input: RecoveryInput): string {
    const text = `${input.error ?? ""}`.toLowerCase();
    if (input.httpStatus === 413 || /payload|too large/u.test(text)) return "REQUEST_PAYLOAD_TOO_LARGE";
    if (input.httpStatus === 429 && /quota|balance|billing|credit/u.test(text)) return "QUOTA_EXHAUSTED";
    if (input.httpStatus === 429) return input.retryAfterMs !== undefined && input.retryAfterMs !== null ? "RATE_LIMIT_RETRY_AFTER" : "RATE_LIMIT_UNKNOWN";
    if (input.httpStatus === 502 || /sse|incomplete/u.test(text)) return "SSE_INCOMPLETE";
    if (/database[_ -]?(busy|locked)/u.test(text)) return "DATABASE_BUSY";
    if (/network|timeout|unavailable/u.test(text)) return "UPSTREAM_UNAVAILABLE";
    return "UNKNOWN";
  }

  private findTurn(value: unknown, id: string | null): Record<string, unknown> | null {
    const rows = value && typeof value === "object" && !Array.isArray(value) && Array.isArray((value as any).data) ? (value as any).data : Array.isArray(value) ? value : [];
    return (rows as unknown[]).map(turnFrom).find((row) => row && (id === null || row.id === id || row.turnId === id)) ?? null;
  }
  private findItems(value: unknown): Array<Record<string, unknown>> {
    const rows = value && typeof value === "object" && !Array.isArray(value) && Array.isArray((value as any).data) ? (value as any).data : Array.isArray(value) ? value : [];
    return rows.filter((row): row is Record<string, unknown> => row !== null && typeof row === "object" && !Array.isArray(row));
  }
  private continuationInstruction(checkpoint: RecoveryCheckpoint, toolIds: string[]): string {
    return `Continue the existing task from the verified checkpoint. Completed operations: ${checkpoint.completedOperations.slice(0, 16).join("; ") || "none"}. Confirmed tool call IDs: ${toolIds.slice(0, 32).join(", ") || "none"}. Changed files already observed: ${checkpoint.changedFiles.slice(0, 32).join(", ") || "none"}. Current stage: ${checkpoint.currentStage || "unknown"}. Complete only these unfinished tasks: ${checkpoint.unfinishedTasks.slice(0, 16).join("; ")}. Do not repeat completed commands or changes; verify before acting.`.slice(0, 4_000);
  }
  private decision(action: RecoveryAction, nextStatus: RecoveryStatus, reason: string, retryAfterMs: number | null, instruction: string | null, attempts: number, reconciled: boolean, toolCallsConfirmed: string[]): RecoveryDecision {
    return { action, status: nextStatus, reason, retryAfterMs, instruction, attempts, reconciled, toolCallsConfirmed };
  }
}

export function createRecoveryController(options: RecoveryControllerOptions): RecoveryController { return new RecoveryController(options); }
