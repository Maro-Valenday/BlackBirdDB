import type { CodexAppServerNotification } from "./app-server-stdio-client.ts";

export const RECOVERY_APP_SERVER_METHODS = [
  "initialize", "thread/start", "thread/read", "thread/resume", "thread/turns/list", "thread/items/list",
  "turn/start", "turn/steer", "turn/interrupt",
] as const;
export const RECOVERY_APP_SERVER_EVENTS = ["thread/started", "turn/started", "turn/completed", "item/started", "item/completed", "rawResponse/completed"] as const;
export type RecoveryAppServerMethod = (typeof RECOVERY_APP_SERVER_METHODS)[number];
export type ReconciledTurnState = "IN_PROGRESS" | "COMPLETED" | "FAILED" | "UNKNOWN";
export type RecoveryAdapterStatus = "READY" | "OBSERVE_ONLY" | "PROVIDER_MISMATCH" | "TRANSPORT_ERROR" | "UNSUPPORTED";

export interface RecoveryProtocolEvidence {
  cliVersion: string;
  source: string;
  generated: boolean;
  methods: readonly string[];
  events: readonly string[];
}
export interface RecoveryTransport { request(method: string, params: unknown): Promise<unknown>; notifications?: () => readonly CodexAppServerNotification[]; }
export interface RecoveryAdapterOptions { transport?: RecoveryTransport; expectedProvider: string; protocol?: Partial<RecoveryProtocolEvidence>; }
export interface ThreadSnapshot { thread: Record<string, unknown> | null; provider: string | null; model: string | null; historyAvailable: boolean; raw: unknown; }
export interface ReconciliationResult {
  status: RecoveryAdapterStatus;
  turnState: ReconciledTurnState;
  threadId: string;
  turnId: string;
  provider: string | null;
  model: string | null;
  providerMismatch: boolean;
  historyAvailable: boolean;
  confirmedToolItemIds: readonly string[];
  turn: Record<string, unknown> | null;
  items: readonly Record<string, unknown>[];
  reason: string;
}
export interface ResumeResult { status: RecoveryAdapterStatus | "BLOCKED"; instruction: string; raw?: unknown; reason: string; }

const missingEvidence: RecoveryProtocolEvidence = {
  cliVersion: "", source: "", generated: false, methods: [], events: [],
};
const text = (value: unknown): string | null => typeof value === "string" && value.trim() ? value.trim() : null;
const record = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const list = (value: unknown): Record<string, unknown>[] => Array.isArray(value) ? value.map(record).filter((item): item is Record<string, unknown> => item !== null) : [];
const field = (row: Record<string, unknown> | null, ...names: string[]): unknown => { for (const name of names) if (row && Object.prototype.hasOwnProperty.call(row, name)) return row[name]; return undefined; };
const unwrapList = (value: unknown, names: string[]): Record<string, unknown>[] => { const row = record(value); for (const name of names) { const found = list(row?.[name]); if (found.length > 0) return found; } return list(value); };
const turnStatus = (value: unknown): ReconciledTurnState => {
  const status = text(value)?.toLowerCase();
  if (!status) return "UNKNOWN";
  if (["in_progress", "in-progress", "running", "started", "active"].includes(status)) return "IN_PROGRESS";
  if (["completed", "complete", "success", "succeeded"].includes(status)) return "COMPLETED";
  if (["failed", "error", "cancelled", "canceled", "interrupted"].includes(status)) return "FAILED";
  return "UNKNOWN";
};

export class CodexRecoveryAppServerAdapter {
  readonly evidence: RecoveryProtocolEvidence;
  private readonly transport?: RecoveryTransport;
  private readonly expectedProvider: string;
  constructor(options: RecoveryAdapterOptions) {
    this.transport = options.transport;
    this.expectedProvider = options.expectedProvider.trim();
    const protocol = options.protocol;
    this.evidence = protocol === undefined
      ? missingEvidence
      : { ...missingEvidence, ...protocol, methods: protocol.methods ?? [], events: protocol.events ?? [] };
  }
  capabilities(): { status: RecoveryAdapterStatus; methods: readonly string[]; events: readonly string[]; reason: string } {
    if (!this.transport) return { status: "OBSERVE_ONLY", methods: this.evidence.methods, events: this.evidence.events, reason: "No caller-owned App Server transport is available." };
    if (this.expectedProvider === "") return { status: "OBSERVE_ONLY", methods: this.evidence.methods, events: this.evidence.events, reason: "An expected provider is required before recovery control is enabled." };
    const supported = this.evidence.generated && this.evidence.cliVersion.trim() !== "" && this.evidence.source.trim() !== "" && RECOVERY_APP_SERVER_METHODS.every((method) => this.evidence.methods.includes(method));
    return supported ? { status: "READY", methods: this.evidence.methods, events: this.evidence.events, reason: "Generated local protocol evidence covers recovery inspection methods." } : { status: "OBSERVE_ONLY", methods: this.evidence.methods, events: this.evidence.events, reason: "Generated protocol evidence is missing or incomplete; recovery control is disabled." };
  }
  async readThread(threadId: string): Promise<ThreadSnapshot> {
    if (!threadId.trim() || !this.transport) return { thread: null, provider: null, model: null, historyAvailable: false, raw: null };
    try {
      const raw = await this.transport.request("thread/read", { threadId });
      const outer = record(raw); const thread = record(outer?.thread) ?? outer;
      return { thread, provider: text(field(thread, "modelProvider", "model_provider", "provider")), model: text(field(thread, "model", "modelId", "model_id")), historyAvailable: thread !== null, raw };
    } catch { return { thread: null, provider: null, model: null, historyAvailable: false, raw: null }; }
  }
  async reconcile(threadId: string, turnId: string): Promise<ReconciliationResult> {
    const base = { status: "OBSERVE_ONLY" as RecoveryAdapterStatus, turnState: "UNKNOWN" as ReconciledTurnState, threadId, turnId, provider: null, model: null, providerMismatch: false, historyAvailable: false, confirmedToolItemIds: [] as readonly string[], turn: null as Record<string, unknown> | null, items: [] as readonly Record<string, unknown>[], reason: "App Server transport unavailable." };
    if (!threadId.trim() || !turnId.trim() || !this.transport) return base;
    const capability = this.capabilities(); if (capability.status !== "READY") return { ...base, status: capability.status, reason: capability.reason };
    try {
      const snapshot = await this.readThread(threadId);
      if (!snapshot.historyAvailable) return { ...base, status: "OBSERVE_ONLY", reason: "Thread history is unavailable; turn outcome is unknown." };
      const turnsRaw = await this.transport.request("thread/turns/list", { threadId });
      const turns = unwrapList(turnsRaw, ["data", "turns", "items"]);
      const turn = turns.find((item) => text(field(item, "id", "turnId", "turn_id")) === turnId) ?? null;
      const itemsRaw = await this.transport.request("thread/items/list", { threadId, turnId });
      const items = unwrapList(itemsRaw, ["data", "items"]);
      const confirmed = items.filter((item) => turnStatus(field(item, "status", "state")) === "COMPLETED" && (text(field(item, "id", "itemId", "item_id")) !== null) && /tool|command|function/iu.test(text(field(item, "type", "kind")) ?? "")).map((item) => text(field(item, "id", "itemId", "item_id"))!).slice(0, 256);
      const provider = snapshot.provider; const mismatch = provider !== null && this.expectedProvider !== "" && provider !== this.expectedProvider;
      const state = turn === null ? "UNKNOWN" : turnStatus(field(turn, "status", "state"));
      return { status: mismatch ? "PROVIDER_MISMATCH" : "READY", turnState: state, threadId, turnId, provider, model: snapshot.model, providerMismatch: mismatch, historyAvailable: true, confirmedToolItemIds: confirmed, turn, items, reason: mismatch ? `Thread provider ${provider} does not match expected provider ${this.expectedProvider}.` : "Thread, turn and item history reconciled." };
    } catch (error) { return { ...base, status: "TRANSPORT_ERROR", reason: error instanceof Error ? error.message : "App Server reconciliation failed." }; }
  }
  buildContinuationInstruction(checkpoint: string): string {
    const bounded = Array.from(checkpoint.trim()).slice(0, 8_000).join("");
    return `Continue only the unfinished work from the verified checkpoint below. Reconcile the existing thread state first; do not repeat completed tool calls or changes.\n\nCHECKPOINT:\n${bounded}`;
  }
  async resume(input: { threadId: string; turnId: string; checkpoint: string; expectedProvider?: string; allow: boolean }): Promise<ResumeResult> {
    if (!input.allow) return { status: "BLOCKED", instruction: this.buildContinuationInstruction(input.checkpoint), reason: "Caller did not opt into assisted or automatic recovery." };
    const reconciliation = await this.reconcile(input.threadId, input.turnId);
    const instruction = this.buildContinuationInstruction(input.checkpoint);
    if (reconciliation.status === "PROVIDER_MISMATCH" || reconciliation.providerMismatch) return { status: "PROVIDER_MISMATCH", instruction, reason: reconciliation.reason };
    if (reconciliation.status !== "READY" || reconciliation.turnState !== "FAILED") return { status: "BLOCKED", instruction, reason: reconciliation.turnState === "IN_PROGRESS" ? "Turn is still running; no new turn was created." : reconciliation.turnState === "COMPLETED" ? "Turn already completed; no resume was created." : reconciliation.reason };
    if (input.expectedProvider && reconciliation.provider !== input.expectedProvider) return { status: "PROVIDER_MISMATCH", instruction, reason: "Expected provider does not match reconciled thread provider." };
    try { const raw = await this.transport!.request("thread/resume", { threadId: input.threadId }); return { status: "READY", instruction, raw, reason: "Existing thread was resumed after reconciliation; caller must submit the continuation instruction." }; }
    catch (error) { return { status: "TRANSPORT_ERROR", instruction, reason: error instanceof Error ? error.message : "thread/resume failed." }; }
  }
}
