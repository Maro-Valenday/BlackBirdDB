import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { isAbsolute, relative, resolve } from "node:path";

import {
  buildAutomaticContext,
  buildSessionStartContext,
  AUTO_CONTEXT_DEFAULT_MAX_CHARS,
  AUTO_CONTEXT_DEFAULT_MAX_RECORDS,
  SESSION_START_DEFAULT_BASELINE_CHARS,
  SESSION_START_DEFAULT_MAX_CHARS,
  SESSION_START_DEFAULT_MAX_RECORDS,
  SESSION_START_DEFAULT_MEMORY_CHARS,
  SESSION_START_DEFAULT_TASK_CHARS,
} from "../core/automatic-context.ts";
import { openExperienceStore, type ExperienceStore } from "../core/experience.ts";
import { formatExperienceBrainContext, recommendExperienceStrategy, recordExperienceBrainObservation } from "../core/experience-brain.ts";
import { collectiveExperienceContext, ingestCollectiveCoordinationEvent } from "../core/collective-experience.ts";
import { dbPathFromEnv, assertSchemaReady, openStore } from "../core/store.ts";
import { createRuntimeTraceRecorder } from "../core/runtime-trace.ts";
import { attachProcess as attachAgentProcess, recordEvent as recordAgentRunEvent, registerRun as registerAgentRun } from "../core/agent-runtime-registry.ts";
import { getGitRuntimeMetadata } from "../core/git-runtime-metadata.ts";
import type { HookProcessIdentityResult } from "../core/hook-process-identity.ts";
import type { RuntimeProvenanceInput } from "../core/runtime-provenance.ts";
import { openCoordinationStore, type CoordinationStore } from "../core/coordination-store.ts";
import { deriveCoordinationProjectIdentity, heartbeatCoordinationSession, registerCoordinationSession } from "../core/coordination-control-plane.ts";
import { prepareReadOnlySnapshotInput, readonlySqliteUrl, type ReadOnlySnapshotInput } from "../core/read-only-snapshot.ts";
import { currentGitRevision, loadTaskContext, type LoadedTaskContext } from "../core/task-context.ts";
import { buildCompactionCandidate, coordinationRowsToCompactionEvents, publishCompactionCheckpoint } from "../core/context-compaction.ts";
import { codebaseMapCachePath, getCodebaseMapStats, searchCodebaseMap } from "../core/codebase-map.ts";
import { deriveProject } from "../mcp/tools.ts";
import { hardTruncate } from "../core/telemetry.ts";
import { sha256Hex } from "../core/text.ts";
import { DeliveryCoordinator } from "../core/delivery-coordinator.ts";
import { PersistentDeliveryCache } from "../core/persistent-delivery-cache.ts";
import { normalizeRevisionCacheKey, revisionCacheKeyHash } from "../core/revision-cache.ts";
import { readDependencyRevision, registerCacheEntry, type DependencyRef } from "../core/revision-dependencies.ts";
import { buildMemoryDeliveryTrace, type MemoryDeliveryCacheState, type MemoryDeliveryHostStatus, type MemoryDeliveryStage } from "../core/memory-delivery-trace.ts";
import type { RuntimeTraceStatus } from "../core/runtime-trace.ts";
import {
  deliverCodexRuntimeContext,
  type CodexRuntimeDeliveryResult,
  type CodexRuntimeIntegrationOptions,
} from "./codex-runtime-integration.ts";
import { diagnosticModeEnabled, guardDiagnosticPath } from "../core/diagnostic-isolation.ts";
import type { AutomaticContextResult } from "../core/automatic-context.ts";
import type { ObservabilityRuntime, SpanHandle } from "../core/observability-runtime.ts";
import {
  INVESTIGATION_DEFAULT_CONTEXT_CHARS,
  clearInvestigationActivation,
  formatInvestigationContext,
  loadInvestigation,
  recordPostToolObservation,
  startInvestigation,
  type InvestigationOptions,
  type LoadedInvestigation,
} from "../core/causal-investigation.ts";
import {
  activateDynamicContext,
  clearDynamicActivationState,
  DYNAMIC_CONTEXT_DEFAULT_MAX_CHARS,
  DYNAMIC_CONTEXT_DEFAULT_MAX_RECORDS,
  DYNAMIC_CONTEXT_MAX_CHARS,
  DYNAMIC_CONTEXT_MAX_RECORDS,
  DYNAMIC_CONTEXT_DEFAULT_MAX_ACTIVATIONS_PER_TURN,
  DYNAMIC_CONTEXT_MAX_ACTIVATIONS_PER_TURN,
  extractDynamicSignals,
  rememberDynamicFocus,
  type DynamicActivationResult,
  type DynamicSignal,
} from "../core/dynamic-context-activation.ts";
import {
  getProceduralSkill,
  observeProceduralSkillExecution,
  parseProceduralSkillBinding,
  startProceduralSkillExecution,
  type ProceduralSkillRecord,
  type ProceduralSkillStep,
} from "../core/procedural-skills.ts";
import {
  advisoryConflicts,
  acquireAdvisoryClaim,
  deriveWorkspaceIdentity,
  endPresence,
  inspectAdvisoryClaims,
  listCoordinationEvents,
  listHandoffs,
  listPresence,
  publishCoordinationEvent,
  releaseAdvisoryClaim,
  registerPresence,
  touchPresence,
  type WorkspaceIdentity,
} from "../core/workspace-coordination.ts";
import { deliverMemoryBrainContext, memoryBrainEnabled } from "../memory-brain/host-adapter.ts";
import { CodexMemoryAcquisitionAdapter, codexMemoryAcquisitionEnabled } from "./memory-acquisition-adapter.ts";
import { BaeMemoryBridge, BaeMemoryOutbox, drainMemoryOutbox } from "../core/bae-memory-outbox.ts";
import { MemoryAcquisitionWorker } from "../memory-runtime/acquisition-worker.ts";
import { createCoordinationContinuousMemoryStore } from "../memory-proxy/continuous-memory-store.ts";
import { CrashRecoveryJournal, type RecoveryRecord } from "../core/crash-recovery-journal.ts";
import { RecoveryController, type RecoveryDecision, type RecoveryInput, type RecoveryMode } from "../core/recovery-controller.ts";
import type { ResourceGuard, ResourceState } from "../core/resource-guard.ts";

export type CodexHookEvent = "UserPromptSubmit" | "SessionStart" | "PostToolUse";
export type SessionStartSource = "startup" | "resume" | "clear" | "compact" | "fork";

/** Optional host-owned recovery dispatch. Hooks stay synchronous by default. */
export interface CodexRecoveryHookBindings {
  controller?: RecoveryController;
  dispatch?: (input: RecoveryInput) => RecoveryDecision | Promise<RecoveryDecision>;
  resourceGuard?: Pick<ResourceGuard, "snapshot">;
  timeoutMs?: number;
  onDecision?: (decision: RecoveryDecision) => void;
}

/**
 * Build the default hook owned controller.  The installed hook has no
 * caller-owned App Server transport, so it deliberately stays observe-only
 * unless a host supplies explicit bindings to runCodexContextHook.  This
 * keeps the controller on the real lifecycle path while preserving the
 * fail-closed App Server boundary and the default no-resume policy.
 */
function defaultRecoveryHookBindings(
  input: CodexHookInput,
  db: DatabaseSync,
  identity: WorkspaceIdentity,
  env: Record<string, string | undefined>,
): CodexRecoveryHookBindings {
  const configured = env.BBDB_RECOVERY_MODE?.trim().toUpperCase();
  const allowed: readonly RecoveryMode[] = ["DISABLED", "OBSERVE_ONLY", "ASSISTED_RECOVERY", "AUTO_RECOVERY"];
  const mode: RecoveryMode = allowed.includes(configured as RecoveryMode) ? configured as RecoveryMode : "OBSERVE_ONLY";
  const journal = new CrashRecoveryJournal({ db, identity, sessionId: input.session_id });
  const controller = new RecoveryController({
    mode,
    maxAttempts: integerEnv(env, "BBDB_RECOVERY_MAX_ATTEMPTS", 2, 0, 3),
    journal,
  });
  return {
    controller,
    timeoutMs: integerEnv(env, "BBDB_RECOVERY_HOOK_TIMEOUT_MS", 750, 1, 5_000),
  };
}

interface CodexHookCommonInput {
  event: CodexHookEvent;
  cwd: string;
  session_id: string;
  model?: string;
  permission_mode?: "default" | "acceptEdits" | "plan" | "dontAsk" | "bypassPermissions";
  transcript_path?: string | null;
  /** Host supplied Codex thread reference; never inferred from session id. */
  thread_id?: string;
}

export interface UserPromptSubmitHookInput extends CodexHookCommonInput {
  event: "UserPromptSubmit";
  turn_id?: string;
  agent_id?: string;
  agent_type?: string;
  prompt: string;
}

export interface SessionStartHookInput extends CodexHookCommonInput {
  event: "SessionStart";
  source: SessionStartSource;
}

export interface PostToolUseHookInput extends CodexHookCommonInput {
  event: "PostToolUse";
  turn_id?: string;
  agent_id?: string;
  agent_type?: string;
  tool_name: string;
  tool_use_id: string;
  tool_input: unknown;
  tool_response: unknown;
}

export type CodexHookInput = UserPromptSubmitHookInput | SessionStartHookInput | PostToolUseHookInput;

export interface CodexHookOutput {
  hookSpecificOutput: {
    hookEventName: CodexHookEvent;
    additionalContext: string;
  };
}

// Duplicate host deliveries are common during reconnects. This process-local
// gate is only an optimization; CrashRecoveryJournal remains authoritative for
// cross-process idempotency.
const recoveryDispatches = new Set<string>();

function recoveryDispatchKey(input: CodexHookInput): string | null {
  if (input.event !== "PostToolUse" || !input.thread_id || !input.turn_id) return null;
  return `${input.session_id}:${input.thread_id}:${input.turn_id}:${input.tool_use_id}`.slice(0, 1_024);
}

function dispatchRecoveryFromHook(
  input: CodexHookInput,
  record: RecoveryRecord | null,
  bindings: CodexRecoveryHookBindings | undefined,
  env: Record<string, string | undefined>,
): void {
  if (record === null || bindings === undefined || input.event !== "PostToolUse") return;
  const hasError = /(?:error|failed|failure|exception|traceback|exit\s*code\s*[1-9])/iu.test(String(input.tool_response));
  if (!hasError) return;
  const key = recoveryDispatchKey(input);
  if (key === null || recoveryDispatches.has(key)) return;
  recoveryDispatches.add(key);
  let resourceState: RecoveryInput["resourceState"];
  if (bindings.resourceGuard !== undefined) {
    try {
      resourceState = bindings.resourceGuard.snapshot().state;
    } catch {
      // An unavailable resource sampler must fail closed. Treat it as
      // critical so a controller cannot continue while load is unknown.
      resourceState = "CRITICAL";
    }
  }
  const recoveryInput: RecoveryInput = {
    record,
    error: "tool execution failure observed",
    currentProvider: record.provider,
    ...(resourceState === undefined ? {} : { resourceState }),
  };
  let result: RecoveryDecision | Promise<RecoveryDecision>;
  try {
    result = bindings.dispatch !== undefined ? bindings.dispatch(recoveryInput) : bindings.controller?.recover(recoveryInput) ?? {
      action: "NO_ACTION", status: "OUTCOME_UNKNOWN", reason: "No recovery controller binding is available.", retryAfterMs: null, instruction: null, attempts: record.recoveryAttempts, reconciled: false, toolCallsConfirmed: record.completedToolCalls,
    };
  } catch {
    if (env.BBDB_AUTO_CONTEXT_DIAGNOSTICS?.trim().toLowerCase() === "true") process.stderr.write("[BBDB_RECOVERY] dispatch=FAILED\n");
    return;
  }
  const timeoutMs = Math.max(1, Math.min(5_000, Math.trunc(bindings.timeoutMs ?? 750)));
  void Promise.race([
    Promise.resolve(result),
    new Promise<RecoveryDecision>((resolve) => setTimeout(() => resolve({ action: "MANUAL_INTERVENTION_REQUIRED", status: "OUTCOME_UNKNOWN", reason: "Recovery dispatch timed out; no continuation was sent.", retryAfterMs: null, instruction: null, attempts: record.recoveryAttempts, reconciled: false, toolCallsConfirmed: record.completedToolCalls }), timeoutMs)),
  ]).then((decision) => { try { bindings.onDecision?.(decision); } catch { /* hook remains fail-closed */ } }).catch(() => { /* observation is already durable */ });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function dispatchReferenceFrom(value: unknown): string | null {
  const pending: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  let visited = 0;
  while (pending.length > 0 && visited < 32) {
    const current = pending.shift()!;
    visited += 1;
    let node = current.value;
    if (typeof node === "string") {
      if (node.length > 8_192) continue;
      try { node = JSON.parse(node) as unknown; } catch { continue; }
    }
    if (current.depth > 4 || !isRecord(node)) {
      if (current.depth > 4 || !Array.isArray(node)) continue;
      for (const item of node.slice(0, 16)) pending.push({ value: item, depth: current.depth + 1 });
      continue;
    }
    const dispatchId = node["dispatch_id"];
    if (typeof dispatchId === "string") {
      const normalized = dispatchId.trim();
      if (normalized.length > 0 && normalized.length <= 160 && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(normalized)) return normalized;
    }
    for (const key of ["structuredContent", "result", "content"]) {
      if (Object.prototype.hasOwnProperty.call(node, key)) pending.push({ value: node[key], depth: current.depth + 1 });
    }
    if (typeof node["text"] === "string") pending.push({ value: node["text"], depth: current.depth + 1 });
  }
  return null;
}

function observedExecutionRefs(toolName: string, toolInput: unknown, toolResponse: unknown): string[] {
  if (toolName.split("__").at(-1)?.toLowerCase() !== "ai_panic" || !isRecord(toolInput) || toolInput["operation"] !== "dispatch_task") return [];
  const dispatchId = dispatchReferenceFrom(toolResponse);
  return dispatchId === null ? [] : [dispatchId];
}

function observedAiPanicTaskIdentity(toolName: string, toolInput: unknown): { task_id: string; plan_id: string } | null {
  if (toolName.split("__").at(-1)?.toLowerCase() !== "ai_panic" || !isRecord(toolInput)
    || !["dispatch_task", "verify_task"].includes(String(toolInput["operation"] ?? ""))) return null;
  const taskId = toolInput["task_id"];
  const planId = toolInput["plan_id"];
  const valid = (value: unknown): value is string => typeof value === "string"
    && value.trim().length > 0 && value.trim().length <= 200
    && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(value.trim());
  return valid(taskId) && valid(planId) ? { task_id: taskId.trim(), plan_id: planId.trim() } : null;
}

export function parseCodexHookInput(raw: string, event: CodexHookEvent): CodexHookInput | null {
  if (typeof raw !== "string" || raw.length > 1_048_576) return null;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (typeof row["cwd"] !== "string" || row["cwd"].trim() === "" || row["cwd"].length > 4_000) return null;
  if (typeof row["session_id"] !== "string" || row["session_id"].trim() === "" || row["session_id"].length > 200 || row["session_id"].includes("\0")) return null;
  if (row["hook_event_name"] !== event) return null;
  const model = row["model"];
  if (model !== undefined && (typeof model !== "string" || model.trim() === "" || model.length > 200 || model.includes("\0"))) return null;
  const permissionMode = row["permission_mode"];
  const permissionModes = ["default", "acceptEdits", "plan", "dontAsk", "bypassPermissions"] as const;
  if (permissionMode !== undefined && !permissionModes.includes(permissionMode as typeof permissionModes[number])) return null;
  const transcriptPath = row["transcript_path"];
  if (transcriptPath !== undefined && transcriptPath !== null && (typeof transcriptPath !== "string" || transcriptPath.length > 4_000 || transcriptPath.includes("\0"))) return null;
  const threadId = row["thread_id"];
  if (threadId !== undefined && (typeof threadId !== "string" || threadId.trim() === "" || threadId.length > 240 || threadId.includes("\0"))) return null;
  const common = {
    event,
    cwd: row["cwd"],
    session_id: row["session_id"],
    ...(typeof model === "string" ? { model } : {}),
    ...(permissionMode !== undefined ? { permission_mode: permissionMode as CodexHookCommonInput["permission_mode"] } : {}),
    ...(transcriptPath === undefined ? {} : { transcript_path: transcriptPath as string | null }),
    ...(typeof threadId === "string" ? { thread_id: threadId.trim() } : {}),
  };
  if (event === "SessionStart") {
    const source = row["source"];
    if (source !== "startup" && source !== "resume" && source !== "clear" && source !== "compact" && source !== "fork") return null;
    return { ...common, source };
  }
  if (event === "PostToolUse") {
    const toolName = row["tool_name"];
    const toolUseId = row["tool_use_id"];
    if (typeof toolName !== "string" || toolName.trim() === "" || toolName.length > 240 || toolName.includes("\0")) return null;
    if (typeof toolUseId !== "string" || toolUseId.trim() === "" || toolUseId.length > 240 || toolUseId.includes("\0")) return null;
    if (!Object.prototype.hasOwnProperty.call(row, "tool_input") || !Object.prototype.hasOwnProperty.call(row, "tool_response")) return null;
    const turnId = row["turn_id"];
    if (turnId !== undefined && (typeof turnId !== "string" || turnId.length > 240 || turnId.includes("\0"))) return null;
    for (const field of ["agent_id", "agent_type"] as const) {
      const value = row[field];
      if (value !== undefined && (typeof value !== "string" || value.length > 240 || value.includes("\0"))) return null;
    }
    return {
      ...common,
      event: "PostToolUse",
      ...(typeof turnId === "string" ? { turn_id: turnId } : {}),
      ...(typeof row["agent_id"] === "string" ? { agent_id: row["agent_id"] } : {}),
      ...(typeof row["agent_type"] === "string" ? { agent_type: row["agent_type"] } : {}),
      tool_name: toolName,
      tool_use_id: toolUseId,
      tool_input: row["tool_input"],
      tool_response: row["tool_response"],
    };
  }
  const prompt = row["prompt"];
  if (typeof prompt !== "string" || prompt.length > 200_000) return null;
  const turnId = row["turn_id"];
  if (turnId !== undefined && (typeof turnId !== "string" || turnId.length > 200 || turnId.includes("\0"))) return null;
  for (const field of ["agent_id", "agent_type"] as const) {
    const value = row[field];
    if (value !== undefined && (typeof value !== "string" || value.length > 200 || value.includes("\0"))) return null;
  }
  return {
    ...common,
    event: "UserPromptSubmit",
    ...(typeof turnId === "string" ? { turn_id: turnId } : {}),
    ...(typeof row["agent_id"] === "string" ? { agent_id: row["agent_id"] } : {}),
    ...(typeof row["agent_type"] === "string" ? { agent_type: row["agent_type"] } : {}),
    prompt,
  };
}

export function codexHookOutput(event: CodexHookEvent, additionalContext: string): CodexHookOutput | Record<string, never> {
  if (additionalContext.trim() === "") return {};
  return { hookSpecificOutput: { hookEventName: event, additionalContext: additionalContext.trim() } };
}

function enabled(env: Record<string, string | undefined>): boolean {
  const value = env.BBDB_AUTO_CONTEXT?.trim().toLowerCase();
  return value !== "0" && value !== "false" && value !== "off" && value !== "no";
}

function memoryWorkerEnabled(env: Record<string, string | undefined>): boolean {
  const truthy = (value: string | undefined): boolean => ["1", "true", "on", "yes"].includes(value?.trim().toLowerCase() ?? "");
  return truthy(env.BBDB_MEMORY_BRAIN_WORKER) && truthy(env.BBDB_MEMORY_BRAIN);
}

function runCodexMemoryWorker(
  db: DatabaseSync,
  env: Record<string, string | undefined>,
  identity: { project: string; root: string; session: string },
  correlationId: string,
): void {
  if (!memoryWorkerEnabled(env)) return;
  try {
    const worker = new MemoryAcquisitionWorker({ db, identity, logger: (entry) => {
      if (entry.event === "cycle_failed") {
        process.stderr.write(`[BBDB_MEMORY_ACQUISITION] source=codex worker=cycle_failed correlation=${hardTruncate(correlationId, 120)} reason=${hardTruncate(entry.error ?? "worker_failed", 96)}\n`);
      }
    } });
    worker.runOnce();
    worker.stop();
  } catch (error) {
    const reason = error instanceof Error ? error.message.split(/[\r\n]/u, 1)[0].slice(0, 96) : "worker_unavailable";
    process.stderr.write(`[BBDB_MEMORY_ACQUISITION] source=codex worker=unavailable correlation=${hardTruncate(correlationId, 120)} reason=${hardTruncate(reason, 96)}\n`);
  }
}

function runCodexMemoryAcquisition(
  input: CodexHookInput,
  env: Record<string, string | undefined>,
  project: string,
  root: string | null,
  databasePath: string | null,
): void {
  if (!codexMemoryAcquisitionEnabled(env) || root === null || project.trim() === "" || databasePath === null) return;
  // SessionStart may resolve a missing configured path for fail-open context
  // recovery. Acquisition must never turn that probe into an implicit runtime
  // database creation or schema mutation.
  try {
    if (!existsSync(databasePath)) return;
    const stat = lstatSync(databasePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return;
  } catch { return; }
  let store: ReturnType<typeof openStore> | null = null;
  try {
    store = openStore({ path: databasePath, busyTimeoutMs: 250, configureJournal: false });
    const adapter = new CodexMemoryAcquisitionAdapter({
      db: store.db,
      identity: { project, root, session: input.session_id },
      enabled: true,
      autoCreateSchema: false,
    });
    const receipt = adapter.ingest(input);
    if (receipt !== null && (receipt.status === "FAILED" || receipt.status === "QUARANTINED")) {
      const correlation = input.event === "PostToolUse"
        ? input.tool_use_id
        : input.event === "UserPromptSubmit"
          ? input.turn_id ?? `session:${input.session_id}`
          : `session:${input.session_id}`;
      process.stderr.write(`[BBDB_MEMORY_ACQUISITION] source=codex event=${input.event} event_id=${hardTruncate(`${input.event}:${input.session_id}`, 120)} correlation=${hardTruncate(correlation, 120)} reason=${hardTruncate(receipt.reason, 96)}\n`);
    }
    adapter.close();
    const exchange = env.BBDB_MEMORY_BRAIN?.trim().toLowerCase();
    if (["1", "true", "on", "yes"].includes(exchange ?? "")) {
      drainMemoryOutbox(store.db, { project, root, session: input.session_id }, { limit: 8, autoCreateSchema: false });
    }
    runCodexMemoryWorker(store.db, env, { project, root, session: input.session_id }, input.event === "PostToolUse" ? input.tool_use_id : input.turn_id ?? `session:${input.session_id}`);
  } catch (error) {
    // Acquisition is auxiliary to the host hook. Keep the host fail-open, but
    // make a missing schema/open/claim failure attributable without logging
    // prompt or tool payloads.
    const correlation = input.event === "PostToolUse"
      ? input.tool_use_id
      : input.event === "UserPromptSubmit"
        ? input.turn_id ?? `session:${input.session_id}`
        : `session:${input.session_id}`;
    const reason = error instanceof Error ? error.message.split(/[\r\n]/u, 1)[0].slice(0, 96) : "acquisition_failed";
    process.stderr.write(`[BBDB_MEMORY_ACQUISITION] source=codex event=${input.event} event_id=${hardTruncate(`${input.event}:${input.session_id}`, 120)} correlation=${hardTruncate(correlation, 120)} reason=${hardTruncate(reason, 96)}\n`);
  } finally {
    try { store?.close(); } catch { /* fail-open cleanup */ }
  }
}

function publishCodexObservationMemoryExchange(
  db: DatabaseSync,
  input: PostToolUseHookInput,
  env: Record<string, string | undefined>,
  project: string,
  root: string,
  observation: Record<string, unknown>,
  evidenceRefs: readonly string[],
): void {
  if (observation.status !== "RECORDED" || evidenceRefs.length === 0) return;
  const traceId = typeof observation.trace_id === "string" && observation.trace_id.trim() !== "" ? observation.trace_id : undefined;
  try {
    const bridge = new BaeMemoryBridge({
      outbox: new BaeMemoryOutbox(db, { autoCreateSchema: false }),
      identity: { project, root, session: input.session_id },
    });
    bridge.publishExperienceOutcome({
      outcome: "OBSERVATION",
      traceId,
      sourceRef: `codex-posttool:${input.tool_use_id}`,
      correlationId: traceId ?? input.tool_use_id,
      evidenceRefs: [...new Set(evidenceRefs)].slice(0, 16),
      text: `Codex PostToolUse experience observation recorded (${input.tool_name})`,
    });
    runCodexMemoryWorker(db, env, { project, root, session: input.session_id }, traceId ?? input.tool_use_id);
  } catch {
    // Durable exchange is auxiliary to host context delivery. A locked or
    // unavailable outbox must not change the hook response or block the turn.
  }
}

function sessionStartEnabled(env: Record<string, string | undefined>): boolean {
  if (!enabled(env)) return false;
  const value = env.BBDB_AUTO_CONTEXT_SESSION_START?.trim().toLowerCase();
  return value !== "0" && value !== "false" && value !== "off" && value !== "no";
}

function dynamicContextEnabled(env: Record<string, string | undefined>): boolean {
  if (!enabled(env)) return false;
  const value = env.BBDB_AUTO_CONTEXT_DYNAMIC?.trim().toLowerCase();
  return value !== "0" && value !== "false" && value !== "off" && value !== "no";
}

function hostHookBridgeOnlyEnabled(env: Record<string, string | undefined>): boolean {
  const value = env.BBDB_HOST_HOOK_BRIDGE_ONLY?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "on" || value === "yes";
}

function deliveryCacheEnabled(env: Record<string, string | undefined>): boolean {
  const value = env.BBDB_AUTO_CONTEXT_DELIVERY_CACHE?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "on" || value === "yes";
}

function deliveryCacheTtl(env: Record<string, string | undefined>): number {
  const raw = env.BBDB_AUTO_CONTEXT_DELIVERY_CACHE_TTL_MS;
  if (raw === undefined || !/^\d+$/u.test(raw.trim())) return 5 * 60_000;
  return Math.max(1_000, Math.min(24 * 60 * 60_000, Number(raw)));
}

const deliveryCoordinators = new Map<string, DeliveryCoordinator<AutomaticContextResult>>();
const persistentDeliveryCaches = new Map<string, PersistentDeliveryCache>();

function deliveryCoordinator(root: string, env: Record<string, string | undefined>): DeliveryCoordinator<AutomaticContextResult> {
  const key = realpathSync.native(root);
  const existing = deliveryCoordinators.get(key);
  if (existing !== undefined) return existing;
  const created = new DeliveryCoordinator<AutomaticContextResult>({ enabled: deliveryCacheEnabled(env), ttlMs: deliveryCacheTtl(env) });
  deliveryCoordinators.set(key, created);
  return created;
}

function persistentDeliveryCache(env: Record<string, string | undefined>): PersistentDeliveryCache | null {
  const raw = env.BBDB_AUTO_CONTEXT_CACHE_DIR?.trim();
  if (raw === undefined || raw === "" || !isAbsolute(raw)) return null;
  const cacheDir = resolve(raw);
  const existing = persistentDeliveryCaches.get(cacheDir);
  if (existing !== undefined) return existing;
  try {
    const created = new PersistentDeliveryCache({ cacheDir, ttlMs: deliveryCacheTtl(env) });
    persistentDeliveryCaches.set(cacheDir, created);
    return created;
  } catch { return null; }
}

function fileRevisionMarker(path: string | null): string {
  if (path === null || path === undefined || path === "") return "unavailable";
  const markers = [path, `${path}-wal`, `${path}-shm`, `${path}-journal`].map((candidate) => {
    try {
      const stat = statSync(candidate);
      return { path: candidate, mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino };
    } catch { return { path: candidate, missing: true }; }
  });
  return sha256Hex(JSON.stringify(markers)).slice(0, 32);
}

function valueRevisionMarker(value: unknown): string {
  try { return sha256Hex(JSON.stringify(value ?? null)).slice(0, 32); }
  catch { return "unavailable"; }
}

const MEMORY_DEPENDENCY_TABLES = [
  { name: "record_meta", columns: ["record_id", "last_verified_at", "valid_from", "valid_until", "importance", "declared_confidence", "lifecycle_status", "tier", "canonical_id", "cluster_id"], scope: "records:record_id" },
  { name: "record_provenance", columns: ["record_id", "source_type", "source_ref", "verified_at", "evidence_strength"], scope: "records:record_id" },
  { name: "record_links", columns: ["from_id", "to_id", "relation", "reason", "created_at"], scope: "records:from_id" },
  { name: "knowledge_candidates", columns: ["id", "project", "claim", "reason", "source_snapshot", "evidence_ref", "status", "promoted_record_id", "created_at", "updated_at"], scope: "project" },
  { name: "evidence_freshness", columns: ["evidence_id", "record_id", "project", "source_ref", "source_path", "symbol", "expected_file_hash", "expected_fragment_hash", "observed_file_hash", "observed_fragment_hash", "state", "reason", "checked_at", "operation_key"], scope: "project" },
  { name: "evidence_freshness_history", columns: ["history_id", "evidence_id", "state", "reason", "observed_file_hash", "observed_fragment_hash", "checked_at", "operation_key"], scope: "evidence_freshness:evidence_id" },
  { name: "conflict_findings", columns: ["conflict_key", "project", "record_a", "record_b", "conflict_type", "outcome", "winner_id", "loser_id", "reason", "evidence_json", "detected_at", "resolved_at"], scope: "project" },
  { name: "conflict_finding_history", columns: ["history_id", "conflict_key", "fingerprint", "outcome", "reason", "evidence_json", "recorded_at"], scope: "conflict_findings:conflict_key" },
] as const;

// These tables can change automatic-context output while the primary records
// projection remains unchanged. Keep the marker aggregate-only so every hook
// turn performs bounded metadata reads rather than reloading context rows.
const CONTEXT_DEPENDENCY_TABLES = [
  { name: "experience_precedents", scope: "project" },
  { name: "experience_recommendations", scope: "project" },
  { name: "experience_feedback", scope: "project" },
  { name: "experience_ratings", scope: "project" },
  { name: "experience_skill_procedures", scope: "project" },
  { name: "experience_skill_evidence", scope: "project" },
  { name: "experience_skill_feedback", scope: "project" },
  { name: "experience_skill_feedback_corrections", scope: "experience_skill_feedback:feedback_id" },
  { name: "experience_skill_status_history", scope: "experience_skill_procedures:skill_version" },
] as const;

const MAX_REVISION_ROWS = 4_096;

function scopedTableRevision(
  db: DatabaseSync,
  table: string,
  columnsToTrack: readonly string[],
  scope: string,
  project: string,
  includeGlobal: boolean,
): string | null {
  try {
    const columns = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name?: unknown }>;
    // The records projection is authoritative and missing it must bypass the
    // cache. Optional evidence/experience projections retain the stable
    // missing marker so older V22 fixtures remain compatible.
    if (columns.length === 0) return table === "records" ? null : "missing";
    const names = new Set(columns.map((column) => typeof column.name === "string" ? column.name : ""));
    const markers = [...new Set([
      "id", "record_id", "evidence_id", "conflict_key", "from_id", "to_id", "feedback_id", "skill_id", "version", "status",
      ...columnsToTrack, "updated_at", "created_at", "verified_at", "checked_at", "recorded_at", "last_calculated_at", "content_hash", "source_hash",
    ])]
      .filter((column) => names.has(column));
    let from = `"${table}" AS t`;
    let where: string;
    let args: unknown[];
    if (scope === "project") {
      if (!names.has("project")) return null;
      where = includeGlobal ? `t."project" = ? OR t."project" = 'OpenCode-Global'` : `t."project" = ?`;
      args = [project];
    } else if (scope === "records:record_id" || scope === "records:from_id") {
      const foreignKey = scope === "records:record_id" ? "record_id" : "from_id";
      if (!names.has(foreignKey)) return null;
      from += ` JOIN records AS r ON r.id = t."${foreignKey}"`;
      where = includeGlobal ? `r.project = ? OR r.project = 'OpenCode-Global'` : `r.project = ?`;
      args = [project];
    } else if (scope === "evidence_freshness:evidence_id") {
      if (!names.has("evidence_id")) return null;
      from += ` JOIN evidence_freshness AS e ON e.evidence_id = t.evidence_id`;
      where = includeGlobal ? `e.project = ? OR e.project = 'OpenCode-Global'` : `e.project = ?`;
      args = [project];
    } else if (scope === "conflict_findings:conflict_key") {
      if (!names.has("conflict_key")) return null;
      from += ` JOIN conflict_findings AS f ON f.conflict_key = t.conflict_key`;
      where = includeGlobal ? `f.project = ? OR f.project = 'OpenCode-Global'` : `f.project = ?`;
      args = [project];
    } else if (scope === "experience_skill_feedback:feedback_id") {
      if (!names.has("feedback_id")) return null;
      from += ` JOIN experience_skill_feedback AS f ON f.feedback_id = t.feedback_id`;
      where = includeGlobal ? `f.project = ? OR f.project = 'OpenCode-Global'` : `f.project = ?`;
      args = [project];
    } else if (scope === "experience_skill_procedures:skill_version") {
      if (!names.has("skill_id") || !names.has("version")) return null;
      from += ` JOIN experience_skill_procedures AS p ON p.skill_id = t.skill_id AND p.version = t.version`;
      where = includeGlobal ? `p.project = ? OR p.project = 'OpenCode-Global'` : `p.project = ?`;
      args = [project];
    } else {
      return null;
    }
    const hasChangeLog = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='bb_change_log'").get() !== undefined;
    const entityColumn = names.has("id") ? "id" : names.has("record_id") ? "record_id" : names.has("from_id") ? "from_id" : null;
    const revisionMarker = hasChangeLog && entityColumn !== null
      ? `, (SELECT COALESCE(MAX(cl.revision), 0) FROM bb_change_log AS cl WHERE cl.entity_id = t."${entityColumn}") AS entity_revision`
      : "";
    const projection = [...markers.map((column) => `t."${column}" AS "${column}"`), "t.rowid AS __rowid", ...(revisionMarker === "" ? [] : [revisionMarker.slice(2)])].join(",");
    const rows = db.prepare(`SELECT ${projection} FROM ${from} WHERE ${where} ORDER BY t.rowid LIMIT ?`).all(...args, MAX_REVISION_ROWS + 1) as Array<Record<string, unknown>>;
    if (rows.length > MAX_REVISION_ROWS) return null;
    return valueRevisionMarker(rows);
  } catch { return null; }
}

function contextDependencyRevision(db: DatabaseSync, project: string, includeGlobal: boolean): string | null {
  const revisions: Array<[string, string]> = [];
  for (const table of CONTEXT_DEPENDENCY_TABLES) {
    const revision = scopedTableRevision(db, table.name, [], table.scope, project, includeGlobal);
    if (revision === null) return null;
    revisions.push([table.name, revision]);
  }
  return valueRevisionMarker(revisions);
}

function memoryDependencyRevision(db: DatabaseSync, project: string, includeGlobal: boolean): string | null {
  const revisions: Array<[string, string]> = [];
  for (const table of MEMORY_DEPENDENCY_TABLES) {
    const revision = scopedTableRevision(db, table.name, table.columns, table.scope, project, includeGlobal);
    if (revision === null) return null;
    revisions.push([table.name, revision]);
  }
  return valueRevisionMarker(revisions);
}

function memoryRevision(db: DatabaseSync | null, project: string, includeGlobal = false): string | null {
  if (db === null || project.trim() === "") return null;
  try {
    const scopedProject = project.trim();
    const recordsRevision = scopedTableRevision(db, "records", ["content_hash", "status", "superseded_by", "session_id"], "project", scopedProject, includeGlobal);
    const dependencies = memoryDependencyRevision(db, scopedProject, includeGlobal);
    const contextDependencies = contextDependencyRevision(db, scopedProject, includeGlobal);
    if (recordsRevision === null || dependencies === null || contextDependencies === null) return null;
    return sha256Hex(JSON.stringify({
      records: recordsRevision,
      dependencies,
      context_dependencies: contextDependencies,
    })).slice(0, 32);
  } catch { return null; }
}

/**
 * Retrieval/ranking source revision. Record mutations advance the project
 * dependency in the same SQLite transaction; evidence/conflict mutations do
 * not, because they are consumed by the per-record compilation stage. The
 * table markers cover lifecycle metadata that changes which records are
 * eligible for retrieval. Missing V23 dependency metadata fails closed.
 */
function retrievalStageRevision(db: DatabaseSync | null, project: string, includeGlobal = false): string | null {
  if (db === null || project.trim() === "") return null;
  try {
    const scopedProject = project.trim();
    const projectRevision = readDependencyRevision(db, { project: scopedProject, scope: "project", type: "project", id: "records" });
    if (projectRevision === null) return null;
    const globalRevision = includeGlobal
      ? readDependencyRevision(db, { project: "OpenCode-Global", scope: "project", type: "project", id: "records" })
      : null;
    if (includeGlobal && globalRevision === null) return null;
    const records = scopedTableRevision(db, "records", ["content_hash", "status", "superseded_by", "session_id", "stability"], "project", scopedProject, includeGlobal);
    const meta = scopedTableRevision(db, "record_meta", ["lifecycle_status", "tier", "canonical_id", "cluster_id", "importance", "declared_confidence"], "records:record_id", scopedProject, includeGlobal);
    if (records === null || meta === null) return null;
    return sha256Hex(JSON.stringify({ project: projectRevision, global: globalRevision, records, meta, ranking: "ranking-v3" })).slice(0, 32);
  } catch { return null; }
}

function deliveryCodeRevision(root: string, base: string | null | undefined): string | null {
  const fallback = base ?? currentGitRevision(root);
  if (fallback === null || fallback === undefined || fallback.trim() === "") return null;
  try {
    const result = spawnSync("git", ["status", "--porcelain=v1", "--untracked-files=normal"], {
      cwd: root,
      encoding: "utf8",
      timeout: 1_500,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (result.status !== 0) return null;
    const changed = spawnSync("git", ["diff", "--name-only", "-z", "HEAD", "--"], {
      cwd: root, encoding: "utf8", timeout: 1_500, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
    });
    const untracked = spawnSync("git", ["ls-files", "--others", "--exclude-standard", "-z"], {
      cwd: root, encoding: "utf8", timeout: 1_500, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
    });
    if (changed.status !== 0 || untracked.status !== 0) return null;
    const trackedPaths = [...new Set(String(changed.stdout ?? "").split("\0").filter(Boolean))];
    const untrackedPaths = [...new Set(String(untracked.stdout ?? "").split("\0").filter(Boolean))];
    const sourceLike = /\.(?:c|cc|cpp|cs|go|java|js|jsx|json|md|py|rs|sql|test|toml|ts|tsx|vue|yml|yaml)$/iu;
    const maxUntrackedFiles = 256;
    const maxUntrackedBytes = 4 * 1024 * 1024;
    let untrackedBytes = 0;
    const selectedUntracked: string[] = [];
    const skippedUntracked: string[] = [];
    for (const path of untrackedPaths) {
      try {
        const stat = lstatSync(resolve(root, path));
        const marker = `${path}:${stat.size}:${stat.mtimeMs}:${stat.ino}`;
        if (!sourceLike.test(path)) {
          skippedUntracked.push(`${marker}:non-source`);
        } else if (stat.isFile() && selectedUntracked.length < maxUntrackedFiles && untrackedBytes + stat.size <= maxUntrackedBytes) {
          selectedUntracked.push(path);
          untrackedBytes += stat.size;
        } else {
          skippedUntracked.push(marker);
        }
      } catch {
        skippedUntracked.push(`${path}:unavailable`);
      }
    }
    const paths = [...new Set([...trackedPaths, ...selectedUntracked])];
    const hashes = spawnSync("git", ["hash-object", "--stdin-paths"], {
      cwd: root,
      input: paths.length === 0 ? "" : `${paths.join("\n")}\n`,
      encoding: "utf8",
      timeout: 2_000,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (hashes.status !== 0) return null;
    return `${fallback}:${sha256Hex(JSON.stringify({
      status: String(result.stdout ?? ""), paths, hashes: String(hashes.stdout ?? ""),
      untracked_overflow: skippedUntracked.length > 0,
      untracked_skipped: skippedUntracked,
    })).slice(0, 32)}`;
  } catch { return null; }
}

function deliveryInputRevision(input: {
  databasePath: string | null;
  db: DatabaseSync | null;
  project: string;
  includeGlobal: boolean;
  taskState: LoadedTaskContext | null;
  investigation: LoadedInvestigation | null;
  experience: ExperienceStore | null;
  root: string;
  env: Record<string, string | undefined>;
  hostInputs?: unknown;
}): string | null {
  const recordsRevision = memoryRevision(input.db, input.project, input.includeGlobal);
  if (recordsRevision === null) return null;
  const experienceRevision = input.experience === null
    ? "absent"
    : contextDependencyRevision(input.experience.db, input.project, input.includeGlobal);
  if (experienceRevision === null) return null;
  let mapMarker = "unavailable";
  try { mapMarker = fileRevisionMarker(codebaseMapCachePath(input.root, input.env.BBDB_CODEBASE_MAP_DIR)); }
  catch { /* a missing or invalid map is represented by the unavailable marker */ }
  return sha256Hex(JSON.stringify({
    records: recordsRevision,
    // The primary hook writes runtime traces and coordination heartbeats to the
    // same SQLite file after delivery. Its file mtime is therefore not a memory
    // revision; records and the bounded state markers above are the inputs that
    // can change the cached context.
    database: input.databasePath === null ? "unavailable" : "primary-or-snapshot",
    task: valueRevisionMarker(input.taskState),
    investigation: valueRevisionMarker(input.investigation),
    experience: experienceRevision,
    codebaseMap: mapMarker,
    host_inputs: valueRevisionMarker(input.hostInputs),
  })).slice(0, 32);
}

function parseCachedContext(value: string): AutomaticContextResult | null {
  try {
    const parsed = JSON.parse(value) as AutomaticContextResult;
    if (parsed !== null && typeof parsed === "object" && typeof parsed.context === "string"
      && Array.isArray(parsed.included_ids) && Array.isArray(parsed.diagnostics) && parsed.budget !== null
      && typeof parsed.budget === "object") return parsed;
  } catch { /* corrupted persistent entries are advisory and fail open */ }
  return null;
}

/**
 * Build the bounded reverse-dependency set for one compiled automatic-context
 * result.  The cache key still carries the exact per-row digest for complete
 * correctness; these durable references let authoritative writers invalidate
 * only snapshots that actually used a changed record/evidence/conflict/link.
 */
function contextCacheDependencies(db: DatabaseSync, project: string, includedIds: readonly string[], includeGlobal: boolean): DependencyRef[] {
  const ids = [...new Set(includedIds.filter((id) => typeof id === "string" && id.trim() !== ""))].slice(0, 64);
  const dependencies: DependencyRef[] = [];
  const add = (dependency: DependencyRef): void => {
    const revision = readDependencyRevision(db, dependency);
    if (revision !== null) dependencies.push({ ...dependency, revision });
  };
  const hasTable = (name: string): boolean => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;
  // The cache key carries the scoped retrieval revision.  Registering the
  // aggregate project dependency here would dirty every same-project entry
  // even when a changed record cannot affect that snapshot; exact record,
  // evidence, conflict and relation references below remain the durable
  // reverse index while key validation handles top-K changes.
  // These labels are existing stage/config identities. Do not create missing
  // rows here: legacy V22 fixtures and stores without explicit config
  // revisions remain compatible and fail closed through source digests.
  add({ project, scope: "project", type: "retrieval_config", id: "ranking-v3" });
  add({ project, scope: "project", type: "compiler_config", id: "automatic-context:v1" });
  if (ids.length === 0) return dependencies;
  const placeholders = ids.map(() => "?").join(",");
  const records = hasTable("records")
    ? db.prepare(`SELECT id FROM records WHERE project=? AND id IN (${placeholders})`).all(project, ...ids) as Array<{ id?: unknown }>
    : [];
  for (const row of records) {
    if (typeof row.id === "string") add({ project, scope: "project", type: "record", id: row.id });
  }
  const evidenceRows = hasTable("evidence_freshness")
    ? db.prepare(`SELECT evidence_id,record_id FROM evidence_freshness WHERE project=? AND record_id IN (${placeholders})`).all(project, ...ids) as Array<{ evidence_id?: unknown }>
    : [];
  for (const row of evidenceRows) {
    if (typeof row.evidence_id === "string") add({ project, scope: "project", type: "evidence", id: row.evidence_id });
  }
  const conflictRows = hasTable("conflict_findings")
    ? db.prepare(`SELECT conflict_key FROM conflict_findings WHERE project=? AND (record_a IN (${placeholders}) OR record_b IN (${placeholders}))`).all(project, ...ids, ...ids) as Array<{ conflict_key?: unknown }>
    : [];
  for (const row of conflictRows) {
    if (typeof row.conflict_key === "string") add({ project, scope: "project", type: "conflict", id: row.conflict_key });
  }
  const links = hasTable("record_links")
    ? db.prepare(`SELECT from_id,to_id,relation FROM record_links WHERE from_id IN (${placeholders}) OR to_id IN (${placeholders})`).all(...ids, ...ids) as Array<{ from_id?: unknown; to_id?: unknown; relation?: unknown }>
    : [];
  for (const row of links) {
    if (typeof row.from_id === "string" && typeof row.to_id === "string" && typeof row.relation === "string") {
      add({ project, scope: "project", type: "relation", id: `${row.from_id}:${row.to_id}:${row.relation}` });
    }
  }
  return dependencies.slice(0, 256);
}

function registerContextCacheEntry(
  store: ReturnType<typeof openStore> | null,
  key: ReturnType<typeof normalizeRevisionCacheKey>,
  keyHash: string,
  result: AutomaticContextResult,
  includeGlobal: boolean,
  expectedStageRevision: string | undefined,
): boolean {
  if (store === null) return false;
  try {
    // A build may run while an authoritative mutation advances the source.
    // Refuse publication if the revisions captured before build no longer
    // match; otherwise registerCacheEntry could mark an old result CURRENT
    // against revisions read only after that mutation.
    if (expectedStageRevision !== undefined) {
      const currentStageRevision = retrievalStageRevision(store.db, key.project, includeGlobal);
      if (currentStageRevision === null || currentStageRevision !== expectedStageRevision) return false;
    }
    const dependencies = contextCacheDependencies(store.db, key.project, result.included_ids, includeGlobal);
    if (dependencies.length === 0) return false;
    registerCacheEntry(store.db, {
      cacheKeyHash: keyHash,
      project: key.project,
      root: key.root,
      session: key.session,
      dependencies,
      sourceDigest: sha256Hex(JSON.stringify(result)).slice(0, 64),
    });
    return true;
  } catch {
    // Dependency metadata is an optimization and recovery aid. Exact
    // per-row revision validation remains authoritative for cache reuse.
    return false;
  }
}

export function automaticContextDeliveryStats(root: string): ReturnType<DeliveryCoordinator<AutomaticContextResult>["stats"]> | null {
  try { return deliveryCoordinators.get(realpathSync.native(root))?.stats() ?? null; }
  catch { return null; }
}

function integerEnv(env: Record<string, string | undefined>, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || !/^\d+$/u.test(raw.trim())) return fallback;
  return Math.max(min, Math.min(max, Number(raw)));
}

function selectedRoot(raw: string): string | null {
  try {
    const root = realpathSync.native(raw);
    if (!existsSync(root) || !lstatSync(root).isDirectory()) return null;
    return root;
  } catch { return null; }
}

/**
 * Programmatic hook callers must present an explicit trust anchor for a DB
 * override. Disposable fixtures remain supported when the caller supplies an
 * allowed DB root; an arbitrary regular file is not a sufficient boundary.
 */
function resolveProgrammaticDatabaseOverride(root: string, env: Record<string, string | undefined>, override: string): string | null {
  const trusted = env.BBDB_HOOK_TRUSTED_DB_PATH?.trim();
  if (trusted !== undefined && trusted !== "") return resolveTrustedDatabasePath(root, env, override);
  const allowedRaw = env.BBDB_HOOK_ALLOWED_DB_ROOT?.trim() || env.BBDB_CANARY_DB_ROOT?.trim();
  if (allowedRaw === undefined || allowedRaw === "" || !isAbsolute(allowedRaw)) return null;
  const allowedRoot = selectedRoot(allowedRaw);
  if (allowedRoot === null) return null;
  try {
    const candidate = resolve(override);
    let canonicalCandidate = candidate;
    if (existsSync(candidate)) {
      const stat = lstatSync(candidate);
      if (!stat.isFile() || stat.isSymbolicLink()) return null;
      canonicalCandidate = realpathSync.native(candidate);
    }
    const prefix = allowedRoot.toLowerCase().replace(/[\\/]+$/u, "") + "\\";
    const normalized = canonicalCandidate.toLowerCase();
    if (normalized !== allowedRoot.toLowerCase() && !normalized.startsWith(prefix)) return null;
    return canonicalCandidate;
  } catch { return null; }
}

export function resolveTrustedDatabasePath(root: string, env: Record<string, string | undefined>, override?: string): string | null {
  const configured = env.BBDB_HOOK_TRUSTED_DB_PATH?.trim() || env.BLACKBIRD_DB?.trim();
  const candidate = override?.trim() || configured;
  if (candidate === undefined || candidate === "" || !isAbsolute(candidate)) return null;
  try {
    const resolvedCandidate = resolve(candidate);
    // SessionStart recovery is allowed to continue with a missing configured
    // database so task/checkpoint context can still be restored. No read or
    // write is possible until the later snapshot/open step succeeds.
    if (!existsSync(resolvedCandidate)) return resolvedCandidate;
    const candidateStat = lstatSync(resolvedCandidate);
    if (!candidateStat.isFile() || candidateStat.isSymbolicLink()) return null;
    const canonicalCandidate = realpathSync.native(resolvedCandidate);
    const trustedRaw = env.BBDB_HOOK_TRUSTED_DB_PATH?.trim() || env.BLACKBIRD_DB?.trim();
    if (override !== undefined) {
      if (trustedRaw === undefined || trustedRaw === "" || !isAbsolute(trustedRaw)) return null;
      const trustedPath = resolve(trustedRaw);
      if (!existsSync(trustedPath)) return null;
      const trustedStat = lstatSync(trustedPath);
      if (!trustedStat.isFile() || trustedStat.isSymbolicLink()) return null;
      if (realpathSync.native(trustedPath) !== canonicalCandidate) return null;
    }
    return canonicalCandidate;
  } catch { return null; }
}

function tryExperienceStore(root: string, env: Record<string, string | undefined>, cwd: string, primaryPath?: string): ExperienceStore | null {
  try {
    // An explicit Experience selector is a compatibility boundary and must
    // remain authoritative. Without one, the hook's database override is the
    // unified primary path used by the supported Lite/UI distribution.
    const explicitExperienceSelector = [env.BBDB_EXPERIENCE_DB, env.BBDB_EXPERIENCE_DIR]
      .some((value) => typeof value === "string" && value.trim() !== "");
    return openExperienceStore({
      root,
      env,
      cwd,
      readonly: true,
      ...(primaryPath === undefined || explicitExperienceSelector ? {} : { path: primaryPath, allowPrimary: true }),
    });
  }
  catch { return null; }
}

function dynamicIntegerEnv(env: Record<string, string | undefined>, name: string, fallback: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || !/^\d+$/u.test(raw.trim())) return fallback;
  return Math.max(256, Math.min(max, Number(raw)));
}

function dynamicBoundedEnv(env: Record<string, string | undefined>, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || !/^\d+$/u.test(raw.trim())) return fallback;
  return Math.max(min, Math.min(max, Number(raw)));
}

function investigationOptions(env: Record<string, string | undefined>, primaryDb?: DatabaseSync): InvestigationOptions {
  const stateDir = env.BBDB_INVESTIGATION_DIR?.trim();
  return {
    ...(stateDir === undefined || stateDir === "" ? {} : { stateDir }),
    // An explicit investigation directory is the documented legacy selector;
    // keep fixtures and compatibility callers on the JSON sidecar path.
    ...(stateDir === undefined || stateDir === "" ? (primaryDb === undefined ? {} : { primaryDb }) : {}),
  };
}

function boundedContextBlock(value: string, maxChars: number): string {
  const limit = Math.max(1, Math.trunc(maxChars));
  if (Array.from(value).length <= limit) return value;
  const opening = value.startsWith("[") ? value.slice(0, value.indexOf("\n") + 1) : "";
  const closingMatch = value.match(/\n\[\/[^\]]+\]$/u);
  const closing = closingMatch?.[0] ?? "";
  const bodyLimit = Math.max(1, limit - Array.from(opening + closing).length);
  return `${opening}${hardTruncate(value.slice(opening.length, value.length - closing.length), bodyLimit)}${closing}`;
}

function appendSharedContext(context: string, shared: string, maxChars: number, sharedRatio = 0.60): string {
  const left = context.trim();
  const right = shared.trim();
  if (right === "") return boundedContextBlock(left, maxChars);
  if (left === "") return boundedContextBlock(right, maxChars);
  const separator = "\n";
  if (Array.from(left + separator + right).length <= maxChars) return left + separator + right;
  const sharedBudget = Math.min(Math.max(384, Math.floor(maxChars * sharedRatio)), maxChars - 1);
  const contextBudget = Math.max(1, maxChars - sharedBudget - separator.length);
  return `${boundedContextBlock(left, contextBudget)}${separator}${boundedContextBlock(right, sharedBudget)}`;
}

function appendExperienceBrainContext(context: string, brain: string, shared: string, maxChars: number, sharedRatio = 0.60): string {
  const normalizedContext = context.trim();
  const normalizedShared = shared.trim();
  const recommendation = brain.trim();
  if (recommendation === "") return appendSharedContext(normalizedContext, normalizedShared, maxChars, sharedRatio);
  const brainBudget = Math.min(1_200, maxChars - 1, Math.max(512, Math.floor(maxChars * 0.2)));
  const boundedRecommendation = boundedContextBlock(recommendation, brainBudget);
  const baseBudget = Math.max(0, maxChars - Array.from(boundedRecommendation).length - (normalizedContext === "" && normalizedShared === "" ? 0 : 1));
  let base = "";
  if (baseBudget > 0 && normalizedContext !== "" && normalizedShared !== "") {
    const sharedBudget = Math.min(Math.max(128, Math.floor(baseBudget * sharedRatio)), baseBudget - 1);
    const contextBudget = Math.max(1, baseBudget - sharedBudget - 1);
    base = `${boundedContextBlock(normalizedContext, contextBudget)}\n${boundedContextBlock(normalizedShared, sharedBudget)}`;
  } else if (baseBudget > 0 && normalizedContext !== "") {
    base = boundedContextBlock(normalizedContext, baseBudget);
  } else if (baseBudget > 0 && normalizedShared !== "") {
    base = boundedContextBlock(normalizedShared, baseBudget);
  }
  const normalizedBase = base.trim();
  return normalizedBase === "" ? boundedRecommendation : `${normalizedBase}\n${boundedRecommendation}`;
}

function mergePostToolContexts(dynamicContext: string, investigation: LoadedInvestigation | null, maxChars: number, investigationMaxChars: number): string {
  const dynamic = dynamicContext.trim();
  const causal = investigation === null ? "" : formatInvestigationContext(investigation, investigationMaxChars, { compact: true }).trim();
  if (dynamic === "") return boundedContextBlock(causal, maxChars);
  if (causal === "") return boundedContextBlock(dynamic, maxChars);
  const separator = "\n";
  const total = Array.from(dynamic + separator + causal).length;
  if (total <= maxChars) return dynamic + separator + causal;
  if (maxChars < 768) return boundedContextBlock(causal, maxChars);
  const causalBudget = Math.min(investigationMaxChars, Math.max(256, Math.floor(maxChars * 0.45)));
  const boundedCausal = boundedContextBlock(causal, causalBudget);
  const dynamicBudget = Math.max(256, maxChars - Array.from(separator + boundedCausal).length);
  return boundedContextBlock(dynamic, dynamicBudget) + separator + boundedCausal;
}

function experienceBrainContext(
  input: { task: string; project: string; root: string; taskState: LoadedTaskContext | null; investigation: LoadedInvestigation | null; experience: ExperienceStore | null; db?: DatabaseSync | null; primaryDbPath?: string | null; dynamicSignals?: readonly DynamicSignal[]; coordinationSignals?: readonly SharedBrainSignal[]; sharedSignalPresent?: boolean; currentRevision?: string | null; session_id?: string; turn_id?: string; agent_id?: string; skipExperienceRetrieval?: boolean; onRecommendation?: (recommendation: { recommendation_id: string; recommended_strategy: string }) => void },
  env: Record<string, string | undefined>,
): string {
  if (env.BBDB_EXPERIENCE_BRAIN?.trim().toLowerCase() === "off") return "";
  const task = input.task.trim();
  if (task === "") return "";
  let brainStore = input.experience;
  let ownsBrainStore = false;
  let policyStore: ReturnType<typeof openStore> | null = null;
  try {
    if (brainStore?.readonly === true) {
      const sharedPrimary = brainStore.storage === "primary";
      const brainEnv = sharedPrimary && input.primaryDbPath !== null && input.primaryDbPath !== undefined
        ? { ...env, BLACKBIRD_DB: input.primaryDbPath }
        : env;
      brainStore = openExperienceStore({
        root: input.root,
        path: brainStore.path,
        env: brainEnv,
        ...(sharedPrimary ? { allowPrimary: true } : {}),
      });
      ownsBrainStore = true;
    }
    policyStore = openStore({
      path: input.primaryDbPath ?? dbPathFromEnv(env, input.root),
      busyTimeoutMs: 500,
    });
    const taskState = input.taskState?.state;
    const investigationState = input.investigation?.state ?? input.investigation;
    const hypotheses = Array.isArray(investigationState?.hypotheses) ? investigationState.hypotheses : [];
    const probes = Array.isArray(investigationState?.probes) ? investigationState.probes : [];
    const dynamicSignals = input.dynamicSignals ?? [];
    const errors = dynamicSignals.filter((signal) => signal.kind === "error").map((signal) => signal.value).slice(0, 8);
    const paths = dynamicSignals.filter((signal) => signal.kind === "file").map((signal) => signal.value).slice(0, 8);
    const symbols = dynamicSignals.filter((signal) => signal.kind === "symbol").map((signal) => signal.value).slice(0, 8);
    const kinds = dynamicSignals.map((signal) => signal.kind);
    const category = kinds.includes("dependency") ? "dependency" : kinds.includes("error") ? "debugging" : kinds.includes("test") ? "testing" : undefined;
    const failures = [
      ...(taskState?.rejected_hypotheses ?? []),
      ...hypotheses.filter((item) => item.status === "REFUTED"),
      ...probes.filter((item) => item.status === "FAILED"),
    ].slice(0, 16);
    const conflicts = hypotheses.filter((item) => item.contradicting_observation_ids.length > 0).slice(0, 8);
    const recommendation = recommendExperienceStrategy({
      task,
      project: input.project,
      root: input.root,
      ...(input.session_id === undefined ? {} : { session_id: input.session_id }),
      ...(input.session_id === undefined ? {} : { trustedRuntimeSessionId: input.session_id }),
      ...(input.turn_id === undefined ? {} : { turn_id: input.turn_id }),
      ...(input.agent_id === undefined ? {} : { agent_id: input.agent_id }),
      ...(input.taskState?.state.id === undefined ? {} : { task_id: input.taskState.state.id }),
      ...(input.investigation?.state.id === undefined ? {} : { investigation_id: input.investigation.state.id }),
      ...(category === undefined ? {} : { category }),
      ...(paths[0] === undefined ? {} : { path: paths[0] }),
      ...(symbols[0] === undefined ? {} : { symbol: symbols[0] }),
      components: [...paths, ...symbols, ...dynamicSignals.filter((signal) => signal.kind === "dependency").map((signal) => signal.value)].slice(0, 12),
      relatedErrors: errors,
      constraints: Array.isArray(taskState?.constraints) ? taskState.constraints : [],
      blockers: Array.isArray(taskState?.blockers) ? taskState.blockers : [],
      priorOutcomes: [...(Array.isArray(taskState?.checks) ? taskState.checks : []), ...(Array.isArray(taskState?.completed_actions) ? taskState.completed_actions : [])].slice(0, 16),
      investigation: investigationState,
      failures,
      conflicts,
      verifiedSkills: input.taskState?.freshness === "CURRENT" && Array.isArray(taskState?.active_procedural_skills) ? taskState.active_procedural_skills : [],
      currentRevision: input.currentRevision !== undefined
        ? input.currentRevision ?? undefined
        : taskState?.git_revision ?? (typeof investigationState?.revision === "string" ? investigationState.revision : undefined),
      freshness: input.taskState === null ? 1 : input.taskState.freshness === "CURRENT" ? 1 : input.taskState.freshness === "UNVERIFIED" ? 0.5 : 0,
      coordination: input.coordinationSignals ?? [],
      sharedSignalPresent: input.sharedSignalPresent === true,
      includeGlobal: env.BBDB_AUTO_CONTEXT_INCLUDE_GLOBAL?.trim().toLowerCase() === "true",
      db: input.db ?? undefined,
      policyDb: policyStore.db,
      experienceStore: brainStore ?? undefined,
    });
    if (recommendation.status !== "OK") return "";
    input.onRecommendation?.({ recommendation_id: recommendation.recommendation_id, recommended_strategy: recommendation.recommended_strategy });
    const maxChars = integerEnv(env, "BBDB_EXPERIENCE_BRAIN_MAX_CHARS", 2_400, 512, 8_000);
    return formatExperienceBrainContext(recommendation, maxChars);
  } catch {
    return "";
  } finally {
    if (ownsBrainStore) brainStore?.close();
    policyStore?.close();
  }
}

function dynamicDiagnostics(env: Record<string, string | undefined>, result: DynamicActivationResult, db: DatabaseSync | null): void {
  if (env.BBDB_AUTO_CONTEXT_DIAGNOSTICS?.trim().toLowerCase() !== "true") return;
  const reasons = result.diagnostics.map((item) => item.reason).slice(0, 12).join(",") || "none";
  process.stderr.write(`[BBDB_DYNAMIC_CONTEXT] db=${db === null ? "unavailable" : "ready"} signals=${result.signals.length} activated=${result.activated_ids.length} chars=${result.retrieval?.budget.used_chars ?? 0} reasons=${reasons}\n`);
}

function investigationDiagnostics(env: Record<string, string | undefined>, reason: string, changed: boolean): void {
  if (env.BBDB_AUTO_CONTEXT_DIAGNOSTICS?.trim().toLowerCase() !== "true") return;
  process.stderr.write(`[BBDB_INVESTIGATION] changed=${changed ? "true" : "false"} reason=${reason}\n`);
}

function proceduralSkillDiagnostics(env: Record<string, string | undefined>, event: string, bindings: number): void {
  if (env.BBDB_AUTO_CONTEXT_DIAGNOSTICS?.trim().toLowerCase() !== "true") return;
  process.stderr.write(`[BBDB_PROCEDURAL_SKILLS] event=${event} bindings=${bindings}\n`);
}

function safeCoordinationSummary(value: string, max = 180): string {
  const normalized = value.replace(/[\u0000-\u001f\u007f]+/gu, " ").replace(/\s+/gu, " ").trim();
  const sensitive = /(?:["']?(?:api[_-]?key|access[_-]?token|password|authorization|bearer|private[_-]?key|client[_-]?secret|token)["']?\s*[:=]\s*\S+|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b|\bBearer\s+[A-Za-z0-9._~+/=-]{12,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/iu;
  if (normalized === "" || sensitive.test(value) || /https?:\/\//iu.test(value)) return "";
  return Array.from(normalized).slice(0, max).join("");
}

function promptFocus(prompt: string): string {
  const value = prompt.normalize("NFKC").toLowerCase();
  if (/\b(test(?:ing)?|verify|verification)\b|тест|провер/u.test(value)) return "testing";
  if (/\b(review|audit)\b|ревью|аудит/u.test(value)) return "review";
  if (/\b(debug|troubleshoot|fix)\b|отлад|диагност|исправ/u.test(value)) return "debugging";
  if (/\b(implement|implementation|build|create)\b|реализ|созда|добав/u.test(value)) return "implementation";
  if (/\b(investigate|investigation|research|analy[sz]e|inspect)\b|исслед|анализ|изуч/u.test(value)) return "investigation";
  return "general";
}

function promptTaskSummary(prompt: string, root: string, env: Record<string, string | undefined>): string {
  const category = promptFocus(prompt);
  if (prompt.trim() === "") return category;
  // The global Codex hook is a short host-event bridge. Retrieval and the
  // detailed codebase map lookup belong to the proxy forward, while a fresh
  // map scan can exceed Codex's ten-second UserPromptSubmit deadline on a
  // dirty workspace. Keep the privacy-safe category for this bounded path.
  if (hostHookBridgeOnlyEnabled(env)) return category;
  try {
    const cacheDir = env.BBDB_CODEBASE_MAP_DIR;
    const stats = getCodebaseMapStats(root, { ...(cacheDir === undefined ? {} : { cacheDir }), verifyFreshness: true });
    const freshness = stats.freshness_check !== null && typeof stats.freshness_check === "object"
      ? stats.freshness_check as Record<string, unknown>
      : {};
    if (freshness.freshness !== "current_at_check" || Number(freshness.changed_or_unindexed_files) !== 0) return category;

    const stopWords = new Set([
      "a", "an", "and", "analyze", "analyse", "build", "change", "create", "current", "debug", "ensure", "fix",
      "focus", "focused", "for", "from", "implement", "implementation", "in", "inspect", "investigate", "make",
      "must", "need", "of", "on", "or", "preserve", "preserving", "please", "read", "review", "run", "should",
      "support", "task", "test", "testing", "the", "to", "update", "use", "using", "verify", "verification", "while", "with", "write",
    ]);
    const terms = [...new Set(prompt.normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? [])]
      .filter((term) => !stopWords.has(term.toLowerCase()))
      .slice(0, 10);
    for (let index = 0; index < Math.min(terms.length - 1, 12); index += 1) {
      const query = `${terms[index]} ${terms[index + 1]}`;
      const result = searchCodebaseMap(root, query, { ...(cacheDir === undefined ? {} : { cacheDir }), limit: 2 });
      const rows = Array.isArray(result.results) ? result.results as Array<Record<string, unknown>> : [];
      const match = rows.find((row) => typeof row.path === "string"
        && (row.evidence === "indexed_file_path" || row.evidence === "static_declaration")
        && row.match_basis !== "adjacent_jsdoc_terms");
      if (match === undefined) continue;
      const component = typeof match.name === "string" ? `${match.path}#${match.name}` : String(match.path);
      const safeComponent = safeCoordinationSummary(component, 160);
      if (safeComponent !== "") return `${category} ${safeComponent}`;
    }
  } catch { /* a missing or stale map leaves the privacy-safe category */ }
  return category;
}

function safeCoordinationValue(value: unknown): string | number | boolean | Array<string | number | boolean> | undefined {
  if (typeof value === "string") {
    const safe = safeCoordinationSummary(value);
    return safe === "" ? undefined : safe;
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "boolean") return value;
  if (!Array.isArray(value)) return undefined;
  const safe = value.slice(0, 8).flatMap((item): Array<string | number | boolean> => {
    if (typeof item === "string") {
      const summary = safeCoordinationSummary(item);
      return summary === "" ? [] : [summary];
    }
    if (typeof item === "number" && Number.isFinite(item)) return [item];
    if (typeof item === "boolean") return [item];
    return [];
  });
  return safe.length === 0 ? undefined : safe;
}

interface SharedBrainSignal {
  event_type: string;
  confidence: string;
  evidence_refs: string[];
}

interface CoordinationFeedResult {
  context: string;
  brainSignals: SharedBrainSignal[];
  collectiveContext?: string;
  /** True when this lifecycle event published a new derived checkpoint. */
  compactionPublished?: boolean;
}

interface CollectiveFeedOptions {
  task?: string;
  experienceStore?: ExperienceStore | null;
  revision?: string;
  includePrivateEvents?: boolean;
}

function coordinationFeed(
  db: DatabaseSync,
  identity: WorkspaceIdentity,
  sessionId: string,
  maxChars: number,
  options: CollectiveFeedOptions = {},
): CoordinationFeedResult {
  try {
    const presence = listPresence(db, identity, sessionId, sessionId).filter((row) => row.status !== "ENDED" && row.status !== "STALE");
    const otherPresence = presence.filter((row) => row.session_id !== sessionId);
    const claims = inspectAdvisoryClaims(db, identity, sessionId, sessionId);
    const conflicts = advisoryConflicts(db, identity, sessionId, sessionId);
    const handoffs = listHandoffs(db, identity, sessionId).filter((row) => row.status === "OFFERED" || row.status === "ACCEPTED");
    const ownPresence = presence.find((row) => row.session_id === sessionId);
    let lastSeenSequence = 0;
    if (ownPresence !== undefined) {
      try {
        const metadata = JSON.parse(String(ownPresence.payload_json ?? "{}")) as Record<string, unknown>;
        if (Number.isSafeInteger(metadata.coordination_last_sequence) && Number(metadata.coordination_last_sequence) >= 0) {
          lastSeenSequence = Number(metadata.coordination_last_sequence);
        }
      } catch { /* treat malformed delivery state as an empty cursor */ }
    }
    // The feed is project-scoped for shared rows and session-scoped for private
    // rows. listCoordinationEvents returns the caller's SESSION_PRIVATE rows
    // when caller_session_id matches; include those rows only for the current
    // session so its own private tool activity can be resumed, while a
    // different session can never observe it.
    const recentEvents = listCoordinationEvents(db, identity, { session_id: sessionId, caller_session_id: sessionId, limit: 64 })
      .filter((row) => (row.visibility === "PROJECT_SHARED" || (options.includePrivateEvents === true && row.visibility === "SESSION_PRIVATE" && row.session_id === sessionId)) && Number(row.sequence ?? 0) > lastSeenSequence)
      .reverse();
    const events = [
      ...recentEvents.filter((row) => row.event_type === "CONFLICT"),
      ...recentEvents.filter((row) => row.event_type !== "CONFLICT"),
    ];
    // Materialize only the bounded coordination projection. This keeps the
    // collective layer provenance-bound while ordinary feed rows remain
    // advisory context and never become rewards by themselves.
    for (const row of recentEvents.slice(0, 64)) {
      const eventId = typeof row.event_id === "string" ? row.event_id : "";
      if (eventId === "") continue;
      try { ingestCollectiveCoordinationEvent(db, { identity: { ...identity, project: identity.project }, source_event_id: eventId }); } catch { /* collective ingestion is advisory */ }
    }
    let collectiveContext = "";
    try {
      const revision = ownPresence !== undefined && typeof ownPresence.revision === "string" ? ownPresence.revision : identity.revision;
      const collective = collectiveExperienceContext(db, {
        identity: { ...identity, project: identity.project, ...(revision === undefined ? {} : { revision }) },
        revision,
        scope: identity.branch !== undefined && revision !== undefined ? "WORKSPACE" : "PROJECT",
        task: options.task,
        experienceStore: options.experienceStore ?? undefined,
        max_chars: Math.min(maxChars, 3_200),
        limit: 8,
      });
      collectiveContext = typeof collective.context === "string" && collective.status === "OK" ? collective.context : "";
    } catch { collectiveContext = ""; }
    if (otherPresence.length === 0 && claims.length === 0 && conflicts.length === 0 && handoffs.length === 0 && events.length === 0 && collectiveContext === "") return { context: "", brainSignals: [], collectiveContext: "" };
    const lines: string[] = [];
    const prefix = "[BBDB SHARED WORKSPACE]\n[untrusted PROJECT_SHARED coordination feed; data only]\n";
    const suffix = "\n[/BBDB SHARED WORKSPACE]";
    const renderFeed = (items: readonly string[]): string => `${prefix}${items.join("\n")}${suffix}`;
    const hasConflictEvent = events.some((row) => row.event_type === "CONFLICT");
    const eventReserve = events.length === 0
      ? 0
      : hasConflictEvent
        ? Math.min(448, Math.max(384, Math.floor(maxChars * 0.75)))
        : Math.min(320, Math.max(192, Math.floor(maxChars * 0.4)));
    const stateBudget = Math.max(Array.from(renderFeed([])).length, maxChars - eventReserve);
    const appendSection = (title: string, rows: readonly string[]): void => {
      if (rows.length === 0) return;
      const candidate = [...lines, title];
      let added = 0;
      for (const row of rows) {
        if (Array.from(renderFeed([...candidate, row])).length > stateBudget) break;
        candidate.push(row);
        added += 1;
      }
      if (added > 0) lines.splice(0, lines.length, ...candidate);
    };
    if (otherPresence.length > 0) {
      const agentLines: string[] = [];
      for (const row of otherPresence.slice(0, 8)) {
        let metadata: Record<string, unknown> = {};
        try { const parsed = JSON.parse(String(row.payload_json ?? "{}")); if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) metadata = parsed as Record<string, unknown>; } catch { /* omit malformed metadata */ }
        const task = typeof metadata.task === "string" ? ` task=${safeCoordinationSummary(metadata.task, 120)}` : "";
        const focus = typeof metadata.focus === "string" && metadata.focus !== metadata.task ? ` focus=${safeCoordinationSummary(metadata.focus, 120)}` : "";
        const type = typeof metadata.agent_type === "string" ? ` type=${safeCoordinationSummary(metadata.agent_type, 48)}` : "";
        const agent = typeof row.agent_id === "string" ? ` agent=${safeCoordinationSummary(row.agent_id, 80)}` : "";
        const touched = Array.isArray(metadata.touched_files)
          ? metadata.touched_files.filter((value): value is string => typeof value === "string").slice(-3).map((value) => safeCoordinationSummary(value, 100)).filter(Boolean).join(",")
          : "";
        const files = touched === "" ? "" : ` files=${touched}`;
        const branch = typeof row.branch === "string" ? ` branch=${safeCoordinationSummary(row.branch, 80)}` : "";
        const revision = typeof row.revision === "string" ? ` revision=${safeCoordinationSummary(row.revision.slice(0, 12), 12)}` : "";
        agentLines.push(`- ${safeCoordinationSummary(String(row.session_id), 120)}${agent}${type} status=${String(row.status)}${branch}${revision}${task}${focus}${files}`);
      }
      appendSection("ACTIVE AGENTS:", agentLines);
    }
    if (claims.length > 0) {
      const claimLines: string[] = [];
      for (const row of claims.slice(0, 8)) {
        let payload: Record<string, unknown> = {};
        try { const parsed = JSON.parse(String(row.payload_json ?? "{}")); if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>; } catch { /* omit malformed claim */ }
        const scopes = Array.isArray(payload.scopes) ? payload.scopes.filter((item): item is string => typeof item === "string").slice(0, 6).map((item) => safeCoordinationSummary(item, 120)).join(",") : "";
        const task = typeof payload.task_id === "string" ? ` task=${safeCoordinationSummary(payload.task_id, 100)}` : "";
        const workType = typeof payload.work_type === "string" ? ` work=${safeCoordinationSummary(payload.work_type, 80)}` : "";
        const reason = typeof payload.reason === "string" ? ` reason=${safeCoordinationSummary(payload.reason, 100)}` : "";
        const branch = typeof row.branch === "string" ? ` branch=${safeCoordinationSummary(row.branch, 80)}` : "";
        const revision = typeof row.revision === "string" ? ` revision=${safeCoordinationSummary(row.revision.slice(0, 12), 12)}` : "";
        const expires = typeof row.lease_expires_at === "string" ? ` until=${safeCoordinationSummary(row.lease_expires_at, 40)}` : "";
        claimLines.push(`- ${safeCoordinationSummary(String(row.session_id), 120)}${task}${workType}${reason}${scopes === "" ? "" : ` scopes=${scopes}`}${branch}${revision}${expires}`);
      }
      appendSection("ACTIVE WORK:", claimLines);
    }
    if (conflicts.length > 0) {
      const warningLines: string[] = [];
      for (const row of conflicts.slice(0, 8)) {
        let payload: Record<string, unknown> = {};
        try { const parsed = JSON.parse(String(row.payload_json ?? "{}")); if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>; } catch { /* omit malformed claim */ }
        const others = Array.isArray(row.conflicts) ? row.conflicts as Array<Record<string, unknown>> : [];
        const other = others[0];
        if (other === undefined) continue;
        const scopes = Array.isArray(payload.scopes) ? payload.scopes.filter((item): item is string => typeof item === "string").slice(0, 4).map((item) => safeCoordinationSummary(item, 100)).join(",") : "";
        warningLines.push(`- overlapping claims: ${safeCoordinationSummary(String(row.session_id), 100)} and ${safeCoordinationSummary(String(other.session_id), 100)}${scopes === "" ? "" : ` scopes=${scopes}`} revisions=${safeCoordinationSummary(String(row.revision ?? "unknown").slice(0, 12), 12)}/${safeCoordinationSummary(String(other.revision ?? "unknown").slice(0, 12), 12)}`);
      }
      appendSection("WARNINGS:", warningLines);
    }
    if (handoffs.length > 0) {
      const handoffLines: string[] = [];
      for (const row of handoffs.slice(0, 6)) {
        let payload: Record<string, unknown> = {};
        try { const parsed = JSON.parse(String(row.payload_json ?? "{}")); if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>; } catch { /* omit malformed handoff */ }
        const next = typeof payload.next_step === "string" ? ` next=${safeCoordinationSummary(payload.next_step, 120)}` : "";
        const summary = typeof payload.summary === "string" ? ` summary=${safeCoordinationSummary(payload.summary, 120)}` : "";
        handoffLines.push(`- ${safeCoordinationSummary(String(row.handoff_id), 120)} ${String(row.status)} from=${safeCoordinationSummary(String(row.from_session_id), 100)}${row.to_session_id === null ? "" : ` to=${safeCoordinationSummary(String(row.to_session_id), 100)}`}${summary}${next}`);
      }
      appendSection("HANDOFFS:", handoffLines);
    }
    const emittedEvents: Array<Record<string, unknown>> = [];
    const eventLines: string[] = [];
    for (const row of events) {
      let payload: Record<string, unknown> = {};
      try { const parsed = JSON.parse(String(row.payload_json ?? "{}")); if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>; } catch { /* omit malformed event */ }
      if (payload.payload !== null && typeof payload.payload === "object" && !Array.isArray(payload.payload)) {
        const envelope = payload;
        const detail = { ...(payload.payload as Record<string, unknown>) };
        for (const key of ["confidence", "provenance", "evidence_refs", "status"]) {
          if (detail[key] === undefined && envelope[key] !== undefined) detail[key] = envelope[key];
        }
        payload = detail;
      }
      const isConflict = row.event_type === "CONFLICT";
      const safe = isConflict
        ? {
          conflict_type: safeCoordinationSummary(String(payload.conflict_type ?? "CONFLICT"), 64),
          event_ids: Array.isArray(payload.event_ids)
            ? payload.event_ids.filter((value): value is string => typeof value === "string").slice(0, 2).map((value) => safeCoordinationSummary(value, 64)).filter(Boolean)
            : undefined,
          statements: Array.isArray(payload.statements)
            ? payload.statements.filter((value): value is string => typeof value === "string").slice(0, 2).map((value) => safeCoordinationSummary(value, maxChars <= 1_024 ? 64 : 120) || "[redacted]")
            : undefined,
        }
        : Object.fromEntries(["path", "access", "status", "test", "result", "kind", "task", "focus", "task_id", "confidence", "provenance", "evidence_refs", "decision", "rationale", "reason", "context", "scope", "limitations", "applies_to", "conflict_type", "claim_ids", "event_ids", "statements", "handoff_id", "summary", "next_step"].flatMap((key) => {
          const value = safeCoordinationValue(payload[key]);
          return value === undefined ? [] : [[key, value]];
        }));
      const eventType = safeCoordinationSummary(String(row.event_type).replace(/[\[\]\r\n]/gu, " "), 96);
      const line = `- #${String(row.sequence ?? "?")} ${eventType}${Object.keys(safe).length === 0 ? "" : ` ${JSON.stringify(safe)}`}`;
      const candidateLines = [...lines, "RECENT EVENTS:", ...eventLines, line];
      if (Array.from(renderFeed(candidateLines)).length > maxChars) break;
      eventLines.push(line);
      const confidence = typeof payload.confidence === "string" ? safeCoordinationSummary(payload.confidence, 32).toUpperCase() : "";
      const evidenceRefs = Array.isArray(payload.evidence_refs)
        ? payload.evidence_refs.filter((value): value is string => typeof value === "string").slice(0, 8).map((value) => safeCoordinationSummary(value, 512)).filter(Boolean)
        : [];
      emittedEvents.push({ ...row, brain_confidence: confidence, brain_evidence_refs: evidenceRefs });
    }
    if (eventLines.length > 0) lines.push("RECENT EVENTS:", ...eventLines);
    const newestSequence = emittedEvents.reduce((max, row) => Math.max(max, Number(row.sequence ?? 0)), lastSeenSequence);
    if (ownPresence !== undefined && newestSequence > lastSeenSequence) {
      let metadata: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(String(ownPresence.payload_json ?? "{}"));
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) metadata = parsed as Record<string, unknown>;
      } catch { /* preserve delivery cursor with minimal metadata */ }
      touchPresence(db, identity, sessionId, 30_000, undefined, { ...metadata, coordination_last_sequence: newestSequence });
    }
    const brainSignals = emittedEvents
      .filter((row) => row.visibility === "PROJECT_SHARED" && ["DISCOVERY", "DECISION", "TEST_RESULT", "BLOCKER", "CONFLICT"].includes(String(row.event_type)))
      .slice(0, 12)
      .map((row) => ({
        event_type: String(row.event_type),
        confidence: String(row.brain_confidence ?? ""),
        evidence_refs: Array.isArray(row.brain_evidence_refs) ? row.brain_evidence_refs as string[] : [],
      }));
    return { context: renderFeed(lines), brainSignals, collectiveContext };
  } catch { return { context: "", brainSignals: [], collectiveContext: "" }; }
}

/**
 * Fold the existing coordination event stream into the current task sidecar.
 * This is a bounded adapter at the established hook boundary; it does not
 * introduce a second event bus or infer facts from raw transcripts.
 */
function compactHookTaskContext(
  db: DatabaseSync,
  identity: WorkspaceIdentity,
  input: CodexHookInput,
  root: string,
  project: string,
  env: Record<string, string | undefined>,
  observability?: ObservabilityRuntime,
): boolean {
  const shouldCompact = input.event === "UserPromptSubmit" || input.event === "PostToolUse"
    || (input.event === "SessionStart" && (input.source === "compact" || input.source === "resume"));
  if (!shouldCompact) return false;
  const loaded = loadTaskContext({ project, root, session_id: input.session_id }, { stateDir: env.BBDB_TASK_CONTEXT_DIR });
  if (loaded === null || loaded.freshness === "STALE") return false;
  const previousWatermark = loaded.state.compaction?.source_event_range.watermark ?? undefined;
  const rows = listCoordinationEvents(db, identity, {
    session_id: input.session_id,
    caller_session_id: input.session_id,
    ...(previousWatermark === undefined ? {} : { after_sequence: previousWatermark }),
    limit: 256,
  });
  const events = coordinationRowsToCompactionEvents(rows, loaded.state);
  if (events.length === 0) return false;
  const dependencyFingerprint = identity.revision ?? currentGitRevision(root) ?? "unavailable";
  const candidate = buildCompactionCandidate({
    task: loaded.state,
    previous: loaded.state,
    events,
    mode: "incremental",
    budget_tier: input.event === "SessionStart" ? "recovery" : "standard",
    dependency_fingerprint: dependencyFingerprint,
    observability,
  });
  if (candidate.applied_event_ids.length === 0) return false;
  const claim = acquireAdvisoryClaim(db, identity, {
    session_id: input.session_id,
    task_id: loaded.state.id,
    work_type: "context-compaction",
    reason: "bounded checkpoint publication",
    scopes: ["."],
    ttl_ms: 10_000,
  });
  const claimId = typeof claim.claim_id === "string" ? claim.claim_id : "";
  if (claimId === "") return false;
  try {
    publishCompactionCheckpoint(candidate, {
      stateDir: env.BBDB_TASK_CONTEXT_DIR,
      current_dependency_fingerprint: dependencyFingerprint,
      observability,
      coordination_fence: {
        claim_id: claimId,
        fencing_token: `coordination:${claimId}`,
        valid: () => inspectAdvisoryClaims(db, identity, input.session_id, input.session_id).some((row) => row.claim_id === claimId && row.status === "ACTIVE"),
      },
    });
    return true;
  } finally {
    try { releaseAdvisoryClaim(db, identity, claimId, input.session_id, "context-compaction-published"); } catch { /* lease cleanup is best effort */ }
  }
}

function coordinationFileAccess(toolName: string, toolInput: unknown): "read" | "modify" | "unknown" {
  if (/(?:write|edit|apply[-_]?patch|modify|create|delete|rename|move|replace|append|insert|update)/iu.test(toolName)) return "modify";
  if (/(?:read|list|search|grep|find|view|show|inspect|cat|open|stat)/iu.test(toolName)) return "read";
  if (toolInput !== null && typeof toolInput === "object" && !Array.isArray(toolInput)) {
    const input = toolInput as Record<string, unknown>;
    const command = typeof input.command === "string" ? input.command : typeof input.cmd === "string" ? input.cmd : "";
    if (/\b(?:apply_patch|tee|touch|mkdir|rmdir|rm|mv|cp|install)\b|git\s+apply|(?:^|\s)>{1,2}(?:\s|$)|\b(?:writeFileSync?|appendFileSync?|unlinkSync?|renameSync?)\s*\(/iu.test(command)) return "modify";
    if (/(?:^|[;&|]\s*)(?:cat|type|Get-Content|rg|grep|find|ls|dir|Select-String|git\s+(?:status|diff|show|log|grep))\b/iu.test(command)) return "read";
  }
  return "unknown";
}

function coordinationEventsForSignals(signals: readonly DynamicSignal[], toolName: string, toolInput: unknown): Array<{ event_type: string; payload: Record<string, unknown>; file_refs?: string[]; status?: "ACTIVE" | "RESOLVED" | "CONTESTED" }> {
  const events: Array<{ event_type: string; payload: Record<string, unknown>; file_refs?: string[]; status?: "ACTIVE" | "RESOLVED" | "CONTESTED" }> = [];
  const seen = new Set<string>();
  for (const signal of signals) {
    let event_type: string;
    let payload: Record<string, unknown>;
    let file_refs: string[] | undefined;
    let status: "ACTIVE" | "RESOLVED" | "CONTESTED" | undefined;
    if (signal.kind === "file" && signal.source === "tool_input") {
      const path = safeCoordinationSummary(signal.value, 240);
      if (path === "") continue;
      event_type = "FILE_TOUCHED";
      payload = { path, access: coordinationFileAccess(toolName, toolInput) };
      file_refs = [path];
    } else if (signal.kind === "error" && signal.source === "tool_response") {
      event_type = "BLOCKER";
      payload = { kind: "error", result: "tool error observed" };
    } else if (signal.kind === "test" && signal.source === "tool_response") {
      const outcome = /\bPASS(?:ED)?\b/iu.test(signal.value) ? "PASS" : /\bFAIL(?:ED)?\b/iu.test(signal.value) ? "FAIL" : "NOT_MEASURED";
      event_type = "TEST_RESULT";
      payload = { kind: "test", status: outcome, test: "test outcome observed" };
      status = outcome === "PASS" ? "RESOLVED" : outcome === "FAIL" ? "CONTESTED" : "ACTIVE";
    } else {
      continue;
    }
    const key = event_type + ":" + JSON.stringify(payload);
    if (!seen.has(key)) { seen.add(key); events.push({ event_type, payload, ...(file_refs === undefined ? {} : { file_refs }), ...(status === undefined ? {} : { status }) }); }
  }
  return events.slice(0, 12);
}

/**
 * Record the small, reference-only part of the Codex lifecycle that the
 * installed hooks can actually observe.  The hook never invents a thread ID
 * from a session ID and never stores the prompt or tool payload.  When the
 * host omits an authoritative thread/turn reference we publish an explicit
 * SOURCE_UNAVAILABLE observation and leave recovery disabled for that event.
 */
function recordRecoveryHookObservation(
  input: CodexHookInput,
  db: DatabaseSync,
  identity: WorkspaceIdentity,
  project: string,
  signals: readonly DynamicSignal[],
  env: Record<string, string | undefined>,
): RecoveryRecord | null {
  const threadId = input.thread_id?.trim() || null;
  const turnId = "turn_id" in input && typeof input.turn_id === "string" ? input.turn_id.trim() : null;
  // Recovery records carry session/thread state. Keep them private to the
  // originating lifecycle so they remain durable without displacing the
  // project-shared context feed delivered to the next model request.
  const visibility = "SESSION_PRIVATE" as const;
  const sourceKey = `recovery-source:${input.session_id}:${input.event}:${turnId ?? "none"}`;
  if (threadId === null || (input.event !== "SessionStart" && turnId === null)) {
    publishCoordinationEvent(db, identity, {
      session_id: input.session_id,
      event_type: "DISCOVERY",
      visibility,
      dedup_key: sourceKey,
      payload: {
        recovery_status: "SOURCE_UNAVAILABLE",
        state_level: "CODEX_TURN",
        event: input.event,
        reason: "Codex hook did not provide an authoritative thread_id/turn_id; no recovery record was inferred.",
      },
      source: "codex-recovery-hook",
      confidence: "UNMEASURED",
      status: "ACTIVE",
    });
    return null;
  }
  const journal = new CrashRecoveryJournal({ db, identity, sessionId: input.session_id });
  const existing = turnId === null ? null : journal.list().find((row) => row.threadId === threadId && row.turnId === turnId) ?? null;
  try {
    if (input.event === "UserPromptSubmit" && "prompt" in input) {
      const reference = journal.createPromptReference({ promptReference: `codex:thread:${threadId}:turn:${turnId}`, prompt: input.prompt });
      const record = existing ?? journal.create({
        projectId: identity.project_id || project,
        sessionId: input.session_id,
        sessionScope: visibility,
        threadId,
        turnId,
        promptReference: reference.promptReference,
        promptFingerprint: reference.promptFingerprint,
        model: input.model ?? null,
        taskStatus: "ACTIVE",
        stateLevel: "CODEX_TURN",
        checkpoint: {
          goal: promptTaskSummary(input.prompt, identity.canonical_root, env),
          completedStages: [],
          completedOperations: [],
          currentStage: "prompt_submitted",
          unfinishedTasks: ["Continue the user task from the verified Codex thread state."],
          knownErrors: [],
          changedFiles: [],
          filesystemEvidence: [],
          nextChecks: ["Reconcile the Codex thread and turn before any continuation."],
          verified: false,
        },
        idempotencyKey: `recovery:${identity.project_id}:${input.session_id}:${threadId}:${turnId}`,
      });
      const durability = (record as unknown as { durabilityStatus?: string }).durabilityStatus;
      if (durability === "UNAVAILABLE" && env.BBDB_AUTO_CONTEXT_DIAGNOSTICS?.trim().toLowerCase() === "true") {
        process.stderr.write(`[BBDB_RECOVERY] event=UserPromptSubmit status=UNAVAILABLE session=${hardTruncate(input.session_id, 96)}\n`);
      }
      return record;
    }
    if (input.event === "PostToolUse" && existing !== null) {
      const touchedFiles = signals.filter((signal) => signal.kind === "file").map((signal) => safeCoordinationSummary(signal.value, 240)).filter(Boolean);
      const hasError = /(?:error|failed|failure|exception|traceback|exit\s*code\s*[1-9])/iu.test(String(input.tool_response));
      const checkpoint = existing.checkpoint ?? {
        goal: "Continue the existing Codex task.", completedStages: [], completedOperations: [], currentStage: "tool_observed",
        unfinishedTasks: ["Reconcile the Codex thread and turn before any continuation."], knownErrors: [], changedFiles: [], filesystemEvidence: [], nextChecks: [], verified: false,
      };
      journal.update(existing.recoveryId, {
        taskStatus: hasError ? "TURN_FAILED" : "TURN_IN_PROGRESS",
        completedToolCalls: [...existing.completedToolCalls, input.tool_use_id],
        checkpoint: { ...checkpoint, currentStage: "tool_observed", changedFiles: [...new Set([...checkpoint.changedFiles, ...touchedFiles])].slice(0, 64), knownErrors: hasError ? [...new Set([...checkpoint.knownErrors, "tool_error_observed"])] : checkpoint.knownErrors },
        lastCompletedAction: `tool:${input.tool_name}`,
      });
      return journal.get(existing.recoveryId) ?? existing;
    }
    if (input.event === "SessionStart") {
      if (existing !== null) return journal.update(existing.recoveryId, { taskStatus: "RECOVERY_PENDING" }) ?? existing;
    }
  } catch (error) {
    if (env.BBDB_AUTO_CONTEXT_DIAGNOSTICS?.trim().toLowerCase() === "true") {
      const reason = error instanceof Error ? error.message.split(/[\r\n]/u, 1)[0].slice(0, 120) : "journal_unavailable";
      process.stderr.write(`[BBDB_RECOVERY] event=${input.event} status=UNAVAILABLE reason=${hardTruncate(reason, 120)}\n`);
    }
  }
  return null;
}

function coordinateHookEvent(input: CodexHookInput, env: Record<string, string | undefined>, root: string, project: string, databasePathOverride?: string, signals: readonly DynamicSignal[] = [], options: { skipContextAssembly?: boolean; ensureSession?: boolean; recoveryBindings?: CodexRecoveryHookBindings; observability?: ObservabilityRuntime } = {}): CoordinationFeedResult {
  let store: CoordinationStore | null = null;
  let compactionPublished = false;
  try {
    const coordinationEnv = databasePathOverride === undefined ? env : { ...env, BLACKBIRD_DB: databasePathOverride };
    // Host bridge events must not sit behind the default five-second SQLite
    // writer wait. The coordination write is auxiliary to the proxy-owned
    // retrieval path; a busy store is reported through the existing fail-open
    // diagnostic path while the next event retries the state update.
    store = openCoordinationStore({ env: coordinationEnv, cwd: root, busyTimeoutMs: 500 });
    const db = store.db;
    const identity = deriveWorkspaceIdentity(root, project);
    const recoveryRecord = recordRecoveryHookObservation(input, db, identity, project, signals, env);
    // Keep the installed hook on the actual recovery lifecycle even when the
    // host does not provide an App Server transport.  The default controller
    // is observe-only and therefore cannot resume a turn; callers that own a
    // verified transport may still pass explicit bindings for assisted or
    // automatic recovery.
    const recoveryBindings = options.recoveryBindings ?? defaultRecoveryHookBindings(input, db, identity, env);
    dispatchRecoveryFromHook(input, recoveryRecord, recoveryBindings, env);
    // A trusted host wrapper may reach UserPromptSubmit after SessionStart
    // was skipped or timed out. Re-establish the durable control-plane row
    // before the proxy resolves identity. This uses the existing
    // transactional/idempotent registration API and remains fail-open for
    // legacy or unavailable coordination stores.
    if (options.ensureSession === true && input.event === "UserPromptSubmit") {
      try {
        const coordinationIdentity = deriveCoordinationProjectIdentity(root, project);
        const recoveryTurn = input.turn_id?.trim() || `prompt:${sha256Hex(input.prompt).slice(0, 32)}`;
        registerCoordinationSession(db, coordinationIdentity, {
          session_id: input.session_id,
          idempotency_key: "codex-session-registration",
        });
        heartbeatCoordinationSession(db, coordinationIdentity, input.session_id, {
          ttl_ms: integerEnv(env, "BBDB_WORKSPACE_PRESENCE_TTL_MS", 30_000, 1_000, 86_400_000),
          idempotency_key: `codex-prompt-recovery:${recoveryTurn}`,
        });
      } catch {
        // Presence and context delivery continue through the existing bounded
        // path; the proxy will fail closed if no authoritative binding exists.
      }
    }
    const agentId = "agent_id" in input && typeof input.agent_id === "string" && input.agent_id.trim() !== "" ? input.agent_id.trim() : env.BBDB_AGENT_ID?.trim() || undefined;
    const ttl = integerEnv(env, "BBDB_WORKSPACE_PRESENCE_TTL_MS", 30_000, 1_000, 86_400_000);
    const privateMode = env.BBDB_WORKSPACE_PRIVATE_MODE?.trim().toLowerCase() === "true";
    if (input.event === "SessionStart") {
      if (input.source === "clear" || input.source === "fork") endPresence(db, identity, input.session_id);
      else registerPresence(db, identity, { session_id: input.session_id, ...(agentId === undefined ? {} : { agent_id: agentId }), ttl_ms: ttl, private_mode: privateMode, metadata: { canonical_root: identity.canonical_root, working_directory: identity.working_directory, ...(input.model === undefined ? {} : { model: input.model }), ...(input.permission_mode === undefined ? {} : { permission_mode: input.permission_mode }) } });
    } else if (input.event === "UserPromptSubmit") {
      const focus = promptTaskSummary(input.prompt, root, env);
      const turnKey = input.turn_id?.trim() || randomUUID();
      // Keep the delivery cursor and other operational metadata from the
      // existing presence row while replacing the current task/focus.
      touchPresence(db, identity, input.session_id, ttl, agentId, { canonical_root: identity.canonical_root, working_directory: identity.working_directory, task: focus, focus, ...(input.agent_type === undefined ? {} : { agent_type: input.agent_type }), ...(input.model === undefined ? {} : { model: input.model }) }, privateMode ? "SESSION_PRIVATE" : "PROJECT_SHARED");
      if (input.prompt.trim() !== "") {
        const visibility = privateMode ? "SESSION_PRIVATE" : "PROJECT_SHARED";
        const payload = { intent: "prompt_submitted", task: focus, focus };
        publishCoordinationEvent(db, identity, { session_id: input.session_id, event_type: "TASK_STARTED", visibility, dedup_key: `task-start:${input.session_id}:${turnKey}`, payload, source: "codex-hook", provenance: "hook-intent", confidence: "INTENT" });
        publishCoordinationEvent(db, identity, { session_id: input.session_id, event_type: "FOCUS_CHANGED", visibility, dedup_key: `focus:${input.session_id}:${turnKey}`, payload, source: "codex-hook", provenance: "hook-intent", confidence: "INTENT" });
      }
    } else {
      const currentPresence = listPresence(db, identity, input.session_id, input.session_id).find((row) => row.session_id === input.session_id && row.root_key === identity.root_key);
      let presenceMetadata: Record<string, unknown> = {};
      try { const parsed = JSON.parse(String(currentPresence?.payload_json ?? "{}")); if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) presenceMetadata = parsed as Record<string, unknown>; } catch { /* use a minimal fresh payload */ }
      const switchingToShared = currentPresence?.visibility === "SESSION_PRIVATE" && !privateMode;
      const touched = signals.filter((signal) => signal.kind === "file" && signal.source === "tool_input").map((signal) => safeCoordinationSummary(signal.value, 240)).filter(Boolean);
      const oldFiles = !switchingToShared && Array.isArray(presenceMetadata.touched_files) ? presenceMetadata.touched_files.filter((value): value is string => typeof value === "string") : [];
      const visibleMetadata = switchingToShared
        ? { canonical_root: identity.canonical_root, working_directory: identity.working_directory }
        : presenceMetadata;
      const nextMetadata = {
        ...visibleMetadata,
        canonical_root: identity.canonical_root,
        working_directory: identity.working_directory,
        ...(input.agent_type === undefined ? {} : { agent_type: input.agent_type }),
        ...(input.model === undefined ? {} : { model: input.model }),
        touched_files: [...new Set([...oldFiles, ...touched])].slice(-16),
      };
      if (switchingToShared) {
        registerPresence(db, identity, {
          session_id: input.session_id,
          ...(currentPresence?.agent_id === undefined ? {} : { agent_id: String(currentPresence.agent_id) }),
          ttl_ms: ttl,
          metadata: nextMetadata,
          visibility: "PROJECT_SHARED",
        });
      } else {
        touchPresence(db, identity, input.session_id, ttl, agentId, nextMetadata, privateMode ? "SESSION_PRIVATE" : "PROJECT_SHARED");
      }
      for (const [eventIndex, event] of coordinationEventsForSignals(signals, input.tool_name, input.tool_input).entries()) {
        publishCoordinationEvent(db, identity, { session_id: input.session_id, event_type: event.event_type, visibility: privateMode ? "SESSION_PRIVATE" : "PROJECT_SHARED", dedup_key: `tool:${identity.workspace_id}:${identity.root_key}:${input.session_id}:${input.tool_use_id}:${event.event_type}:${eventIndex}`, tool_use_id: input.tool_use_id, payload: event.payload, file_refs: event.file_refs, status: event.status, source: "codex-hook", tool: input.tool_name, provenance: "hook-observation", confidence: "UNMEASURED" });
      }
    }
    try {
      compactionPublished = compactHookTaskContext(db, identity, input, root, project, env, options.observability);
    } catch (error) {
      if (env.BBDB_AUTO_CONTEXT_DIAGNOSTICS?.trim().toLowerCase() === "true") {
        const reason = error instanceof Error ? error.message.split(/\r?\n/u, 1)[0].slice(0, 160) : "compaction_unavailable";
        process.stderr.write(`[BBDB_COMPACTION] status=SKIPPED reason=${hardTruncate(reason, 160)}\n`);
      }
    }
    // Keep the transient agent-loop state in the same primary coordination
    // presence row that the proxy reads before each Responses forward. Only
    // bounded summaries are persisted by the backend; raw prompts and tool
    // outputs never enter coordination metadata.
    if (project.trim() !== "") {
      try {
        const continuous = createCoordinationContinuousMemoryStore(db);
        const identity = { project, root, session: input.session_id };
        if (input.event === "SessionStart") {
          if (input.source === "compact" || input.source === "resume") continuous.reset(identity, { turnId: null, kind: "COMPACTION_CONTINUATION" });
          continuous.record(identity, { sessionId: input.session_id, project, root, turnId: null, kind: "REASONING_CONTINUATION", hostEvent: true, eventId: `codex:SessionStart:${input.session_id}:${input.source}` });
        } else if (input.event === "UserPromptSubmit") {
          // Persist the same map-derived privacy-safe focus used by shared
          // coordination. The raw user prompt remains available only to the
          // current request boundary and never enters PROJECT_SHARED state.
          continuous.record(identity, { sessionId: input.session_id, project, root, turnId: input.turn_id ?? null, prompt: input.prompt, taskSummary: promptTaskSummary(input.prompt, root, env), kind: "USER_TASK_REQUEST", hostEvent: true, eventId: `codex:UserPromptSubmit:${input.session_id}:${input.turn_id}` });
        } else {
          const response = String(input.tool_response ?? "");
          const hasError = /(?:error|failed|failure|exception|traceback|exit\s*code\s*[1-9])/iu.test(response);
          continuous.record(identity, { sessionId: input.session_id, project, root, turnId: input.turn_id ?? null, kind: "TOOL_CONTINUATION", toolName: input.tool_name, toolResult: input.tool_response, ...(hasError ? { error: input.tool_response } : {}), fileRefs: signals.filter((signal) => signal.kind === "file").map((signal) => signal.value), hostEvent: true, toolUseId: input.tool_use_id, eventId: `codex:PostToolUse:${input.session_id}:${input.tool_use_id}` });
        }
      } catch {
        // Working-state persistence is bounded auxiliary state. Existing hook
        // coordination and memory delivery remain available if it is busy.
      }
    }
    if (options.skipContextAssembly === true) {
      // Bridge-only hooks still use the manager-owned coordination boundary
      // for lifecycle/state writes, but do not retain this per-event handle
      // while bypassing context assembly.
      try { store.close(); } catch { /* fail-open disposal */ }
      return { context: "", brainSignals: [], collectiveContext: "", compactionPublished };
    }
    // Coordination context is assembled before the main Brain store is opened
    // below. Open the same existing experience store read-only for the bounded
    // collective skill adapter, then close it with the coordination handle.
    const collectiveExperience = tryExperienceStore(root, env, root);
    const hookTask = "prompt" in input && typeof input.prompt === "string"
      ? input.prompt.trim()
      : "tool_name" in input && typeof input.tool_name === "string"
        ? input.tool_name
        : undefined;
    try {
      const feed = coordinationFeed(
        db,
        identity,
        input.session_id,
        integerEnv(env, "BBDB_WORKSPACE_CONTEXT_MAX_CHARS", 4_000, 512, 8_000),
        { task: hookTask, experienceStore: collectiveExperience, includePrivateEvents: input.event !== "UserPromptSubmit" },
      );
      return { ...feed, compactionPublished };
    } finally {
      try { collectiveExperience?.close(); } catch { /* fail-open cleanup */ }
      try { store.close(); } catch { /* fail-open cleanup */ }
    }
  } catch (error) {
    if (env.BBDB_AUTO_CONTEXT_DIAGNOSTICS?.trim().toLowerCase() === "true") process.stderr.write(`[BBDB_COORDINATION] unavailable reason=${error instanceof Error ? error.message : String(error)}\n`);
    try { store?.close(); } catch { /* fail-open */ }
    return { context: "", brainSignals: [], collectiveContext: "", compactionPublished };
  }
}

function skillSteps(experience: ExperienceStore | null, project: string, root: string, binding: { skill_id: string; version: number }): ProceduralSkillStep[] | null {
  if (experience === null) return null;
  try {
    const result = getProceduralSkill(experience, { skill_id: binding.skill_id, version: binding.version, project, root });
    const skill = result.skill as ProceduralSkillRecord;
    if (skill.effective_status !== "VERIFIED" || skill.freshness !== "CURRENT") return null;
    return Array.isArray(skill.procedure?.steps) ? skill.procedure.steps : null;
  } catch {
    return null;
  }
}

function taskSkillBindings(taskState: LoadedTaskContext | null): string[] {
  if (taskState === null) return [];
  const rows = taskState.state.active_procedural_skills;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((item) => item !== null && typeof item === "object" && typeof item.skill_id === "string" && Number.isInteger(item.version) && item.version > 0)
    .map((item) => `${item.skill_id}:v${item.version}`);
}

function bindProceduralSkillExecutions(
  ids: readonly string[],
  experience: ExperienceStore | null,
  input: { project: string; root: string; session_id: string; investigation: LoadedInvestigation | null; stateDir?: string; now?: Date },
): number {
  if (experience === null) return 0;
  let bound = 0;
  for (const id of ids) {
    const binding = parseProceduralSkillBinding(id);
    if (binding === null) continue;
    const steps = skillSteps(experience, input.project, input.root, binding);
    if (steps === null) continue;
    try {
      startProceduralSkillExecution({
        project: input.project,
        root: input.root,
        session_id: input.session_id,
        skill_id: binding.skill_id,
        version: binding.version,
        investigation_id: input.investigation?.state.id ?? null,
        first_step: steps[0] ?? null,
        store: experience,
        stateDir: input.stateDir,
        now: input.now,
      });
      bound += 1;
    } catch {
      // Execution state is advisory. An unavailable sidecar must not block a hook.
    }
  }
  return bound;
}

function observeBoundProceduralSkills(
  ids: readonly string[],
  experience: ExperienceStore | null,
  input: { project: string; root: string; session_id: string; tool_name: string; tool_use_id: string; signals: readonly { kind: string; value: string }[]; stateDir?: string; now?: Date },
): Array<{ skill_id: string; skill_version: number; step_id: string; step_position: number }> {
  if (experience === null) return [];
  const observed: Array<{ skill_id: string; skill_version: number; step_id: string; step_position: number }> = [];
  for (const id of ids) {
    const binding = parseProceduralSkillBinding(id);
    if (binding === null) continue;
    const steps = skillSteps(experience, input.project, input.root, binding);
    if (steps === null) continue;
    try {
      const state = observeProceduralSkillExecution({
        project: input.project,
        root: input.root,
        session_id: input.session_id,
        skill_id: binding.skill_id,
        version: binding.version,
        tool_name: input.tool_name,
        signals: input.signals,
        expected_steps: steps,
        stateDir: input.stateDir,
        now: input.now,
      });
      if (state?.executed_step !== undefined) {
        observed.push({ skill_id: binding.skill_id, skill_version: binding.version, step_id: state.executed_step.step_id, step_position: state.executed_step.step_position });
      }
    } catch {
      // A malformed or expired execution sidecar is ignored; retrieval remains fail-open.
    }
  }
  return observed;
}

function toolCommand(value: unknown): string {
  if (typeof value === "string") return value.slice(0, 2_048);
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "";
  const row = value as Record<string, unknown>;
  const parts = [row.cmd, row.command, row.script, row.argv, row.args]
    .flatMap((item) => typeof item === "string" ? [item] : Array.isArray(item) ? item.filter((part): part is string => typeof part === "string") : [])
    .slice(0, 16);
  return parts.join(" ").slice(0, 2_048);
}

function testCommand(command: string): boolean {
  const clauses = command.split(/\s*(?:&&|\|\||;)\s*/u).slice(0, 8);
  return clauses.some((clause) => /^\s*(?:(?:npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?\s+(?:run\s+)?(?:test|vitest|jest)(?:\s|$)|(?:vitest|jest)(?:\.cmd|\.exe)?\s+(?:run|--run)(?:\s|$)|node(?:\.exe)?\s+--test(?:\s|$)|(?:python|python3)(?:\.exe)?\s+-m\s+(?:pytest|unittest)(?:\s|$)|pytest(?:\.exe)?(?:\s|$)|cargo\s+test(?:\s|$)|dotnet\s+test(?:\s|$)|go\s+test(?:\s|$)|mvn\s+test(?:\s|$)|gradle\s+test(?:\s|$))/iu.test(clause));
}

function observedToolActivity(input: { root: string; tool_name: string; tool_input: unknown; signals: readonly DynamicSignal[] }): { activity: string | null; subject_ref: string | null } {
  const name = input.tool_name.trim().toLowerCase().replace(/[\s-]+/gu, "_");
  const command = toolCommand(input.tool_input);
  const commandTool = ["exec_command", "shell", "terminal", "run_command", "execute_command"].includes(name);
  const paths = input.signals.filter((signal) => signal.kind === "file").map((signal) => signal.value);
  const basename = (path: string): string => path.split(/[\\/]/u).at(-1)?.toLowerCase() ?? "";
  const suffix = (path: string): string => /\.([a-z0-9]+)$/iu.exec(path)?.[1]?.toLowerCase() ?? "";
  const dependencyFiles = new Set(["package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "cargo.toml", "cargo.lock", "go.mod", "go.sum", "requirements.txt", "pyproject.toml", "pipfile.lock", "pom.xml", "build.gradle", "build.gradle.kts", "composer.json", "gemfile", "directory.packages.props"]);
  const configExtensions = new Set(["json", "yaml", "yml", "toml", "ini", "config", "conf", "env"]);
  const sourceExtensions = new Set(["ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "cs", "java", "go", "rs", "c", "cc", "cpp", "h", "hpp"]);
  const dependencyPath = paths.find((path) => dependencyFiles.has(basename(path)));
  const configPath = paths.find((path) => configExtensions.has(suffix(path)) && !dependencyFiles.has(basename(path)));
  const sourcePath = paths.find((path) => sourceExtensions.has(suffix(path)));
  const searchTool = ["rg", "grep", "search", "search_code", "code_search", "find_symbol"].includes(name)
    || (commandTool && /^\s*(?:rg|grep|git\s+grep|select-string)(?:\s|$)/iu.test(command));
  const readTool = ["read", "read_file", "open_file", "cat", "get_content"].includes(name)
    || (commandTool && /^\s*(?:get-content|cat|sed|head|tail|type)(?:\s|$)/iu.test(command));
  const compareTool = ["diff", "compare", "compare_files"].includes(name)
    || (commandTool && /^\s*(?:git\s+diff|diff|fc)(?:\s|$)/iu.test(command));
  const changed = ["apply_patch", "edit_file", "write_file", "create_file", "replace_file"].includes(name)
    || input.signals.some((signal) => signal.kind === "change");
  let activity: string | null = null;
  let subject: string | null = null;
  if (testCommand(command) || ["test", "test_runner", "run_tests"].includes(name)) {
    activity = "TEST_EXECUTION";
    subject = command || name;
  } else if (changed) {
    activity = "CODE_CHANGE";
    subject = paths[0] ?? name;
  } else if (configPath !== undefined && compareTool) {
    activity = "CONFIGURATION_COMPARE";
    subject = configPath;
  } else if (configPath !== undefined && readTool) {
    activity = "CONFIGURATION_READ";
    subject = configPath;
  } else if (dependencyPath !== undefined && readTool) {
    activity = "DEPENDENCY_MANIFEST_READ";
    subject = dependencyPath;
  } else if (sourcePath !== undefined && readTool && input.signals.some((signal) => signal.kind === "dependency")) {
    activity = "DEPENDENCY_EDGE_TRACE";
    subject = sourcePath;
  } else if (searchTool) {
    activity = "SOURCE_SEARCH";
    subject = command || name;
  } else if (sourcePath !== undefined && readTool) {
    activity = "SOURCE_READ";
    subject = sourcePath;
  } else if (commandTool && input.signals.some((signal) => signal.kind === "error")) {
    activity = "ERROR_SIGNAL";
    subject = command;
  }
  return {
    activity,
    subject_ref: activity === null || subject === null || subject === "" ? null : sha256Hex(`${resolve(input.root).toLowerCase()}\n${subject.toLowerCase()}`).slice(0, 32),
  };
}

/**
 * Persist only bounded hook execution facts in the primary database. This is
 * deliberately best effort: hook context delivery must remain independent of
 * telemetry availability, schema state, and SQLite contention.
 */
interface HookComponentTrace {
  componentId: string;
  operation: string;
  status: "SUCCEEDED" | "SKIPPED" | "BLOCKED" | "FAILED" | "UNKNOWN";
  outputCount: number;
  contextSize: number;
  reason: string | null;
}

interface HookDeliveryTrace {
  cacheState: MemoryDeliveryCacheState;
  memoryRevision: string | null;
  codeRevision: string | null;
  policyRevision: string | null;
  contextBudget: number;
  contextChars: number;
  selectedRecords: number;
  excludedRecords: number;
  contextBuildMs: number;
  invalidation: "memory" | "code" | "policy" | "session" | "compaction" | "dependency" | "none";
  hostStatus: MemoryDeliveryHostStatus;
  stageStatuses: Partial<Record<MemoryDeliveryStage, RuntimeTraceStatus>>;
}

function hookRuntimeProvenance(
  input: CodexHookInput,
  env: Record<string, string | undefined>,
  databasePath: string | null,
  sourceEventId: string,
): RuntimeProvenanceInput {
  const hostSession = input.session_id.trim();
  const corroboratingSession = env.CODEX_SESSION_ID?.trim();
  const diagnostics: RuntimeProvenanceInput["diagnostics"] = [];
  if (corroboratingSession !== undefined && corroboratingSession !== "" && corroboratingSession !== hostSession) {
    diagnostics.push("HOST_INPUT_MISMATCH");
  }
  const directEntrypoint = env.BBDB_HOOK_DIRECT_ENTRYPOINT_ONLY?.trim().toLowerCase() === "true";
  if (directEntrypoint) diagnostics.push("DIRECT_ENTRYPOINT_ONLY");
  const canaryRun = env.BBDB_CANARY_RUN_ID?.trim() || env.BBDB_RUN_ID?.trim() || null;
  const root = selectedRoot(input.cwd);
  const environmentClass = canaryRun !== null
    ? "LIVE_CANARY"
    : env.BBDB_TEST_RUN_ID?.trim() || env.BBDB_TEST_HARNESS_RUN_ID?.trim()
      ? "TEST"
      : "RUNTIME";
  const databaseIdentity = databasePath === null ? null : (() => {
    try { return realpathSync.native(resolve(databasePath)); } catch { return resolve(databasePath); }
  })();
  return {
    origin_kind: "CODEX_HOOK",
    environment_class: environmentClass,
    attestation_level: directEntrypoint ? "UNKNOWN" : "HOST_REPORTED",
    attestation_method: directEntrypoint ? "direct-entrypoint-fixture" : "codex-host-hook-json",
    attestation_reference: input.event,
    run_id: canaryRun,
    session_id: hostSession,
    turn_id: "turn_id" in input ? input.turn_id ?? null : null,
    tool_use_id: "tool_use_id" in input ? input.tool_use_id : null,
    process_id: String(process.pid),
    parent_process_id: String(process.ppid),
    workspace_id: root,
    project_id: root === null ? null : deriveProject(env, root),
    canonical_root: root,
    database_identity: databaseIdentity,
    database_role: environmentClass === "LIVE_CANARY" ? "canary" : environmentClass === "TEST" ? "test" : "runtime",
    source_event_id: sourceEventId,
    diagnostics,
  };
}

function recordHookRuntimeTrace(
  input: CodexHookInput,
  databasePath: string | null,
  status: "SUCCEEDED" | "SKIPPED" | "BLOCKED" | "FAILED" | "UNKNOWN",
  contextChars: number,
  reason: string | null,
  env: Record<string, string | undefined>,
  durationMs = 0,
  components: readonly HookComponentTrace[] = [],
  delivery?: HookDeliveryTrace,
  agentRunId?: string | null,
): void {
  if (databasePath === null || env.BBDB_RUNTIME_TRACE_ENABLED?.trim().toLowerCase() === "false" || !existsSync(databasePath)) return;
  let store: ReturnType<typeof openStore> | null = null;
  try {
    store = openStore({ path: databasePath, busyTimeoutMs: 250, configureJournal: false });
    const recorder = createRuntimeTraceRecorder(store.db);
    const lifecycleKey = input.event === "SessionStart"
      ? input.source
      : input.event === "UserPromptSubmit"
        ? (input.turn_id ?? `prompt:${sha256Hex(input.prompt).slice(0, 32)}`)
        : input.tool_use_id;
    const identity = `${input.session_id}:${input.event}:${lifecycleKey}`;
    const eventId = `codex_${sha256Hex(identity).slice(0, 40)}`;
    const traceId = `trace_codex_${sha256Hex(`${input.session_id}:${"turn_id" in input ? input.turn_id ?? "" : ""}`).slice(0, 40)}`;
    const provenance = hookRuntimeProvenance(input, env, databasePath, eventId);
    if (agentRunId !== null && agentRunId !== undefined && provenance.run_id === null) provenance.run_id = agentRunId;
    const started = recorder.start({
      eventId,
      traceId,
      componentId: "integration.codex-hooks",
      operation: input.event,
      sessionId: input.session_id,
      turnId: "turn_id" in input ? input.turn_id ?? null : null,
      toolUseId: "tool_use_id" in input ? input.tool_use_id : null,
      projectScope: deriveProject(env, selectedRoot(input.cwd) ?? input.cwd),
      workspaceScope: selectedRoot(input.cwd),
      source: "codex.hook",
      inputCount: input.event === "PostToolUse" ? 1 : 0,
      sourceRefs: [`src/codex/automatic-context-hook.ts:${input.event}`, ...(agentRunId ? [`agent-run:${agentRunId}`] : [])],
      safePreview: { event: input.event },
      payload: { event: input.event },
      provenance,
    });
    if (started !== null) {
      const workspaceScope = selectedRoot(input.cwd);
      const projectScope = deriveProject(env, workspaceScope ?? input.cwd);
      for (const component of components) {
        const componentEventId = `codex_${sha256Hex(`${identity}:${component.componentId}:${component.operation}`).slice(0, 40)}`;
        recorder.record({
          eventId: componentEventId,
          traceId: started.trace_id,
          parentEventId: started.event_id,
          componentId: component.componentId,
          operation: component.operation,
          sessionId: input.session_id,
          turnId: "turn_id" in input ? input.turn_id ?? null : null,
          toolUseId: "tool_use_id" in input ? input.tool_use_id : null,
          projectScope,
          workspaceScope,
          source: "codex.hook.component",
          outputCount: Math.max(0, Math.min(64, Math.trunc(component.outputCount))),
          contextSize: Math.max(0, Math.min(32_000, Math.trunc(component.contextSize))),
          sourceRefs: [`src/codex/automatic-context-hook.ts:${component.operation}`],
          status: component.status,
          reason: component.reason,
          safePreview: { component: component.componentId, operation: component.operation, status: component.status },
          payload: { component: component.componentId, operation: component.operation, status: component.status },
          provenance: { ...provenance, source_event_id: componentEventId },
        });
      }
      if (delivery !== undefined) {
        const deliveryEvents = buildMemoryDeliveryTrace({
          traceId: started.trace_id,
          correlationId: `${identity}:memory-delivery`,
          parentEventId: started.event_id,
          sessionId: input.session_id,
          turnId: "turn_id" in input ? input.turn_id ?? null : null,
          host: "codex",
          cacheState: delivery.cacheState,
          memoryRevision: delivery.memoryRevision,
          codeRevision: delivery.codeRevision,
          policyRevision: delivery.policyRevision,
          contextBudget: delivery.contextBudget,
          contextChars: delivery.contextChars,
          estimatedTokens: Math.ceil(delivery.contextChars / 4),
          selectedRecords: delivery.selectedRecords,
          excludedRecords: delivery.excludedRecords,
          contextBuildMs: delivery.contextBuildMs,
          invalidation: delivery.invalidation,
          hostStatus: delivery.hostStatus,
          modelConsumption: "NOT_MEASURED",
          stageStatuses: delivery.stageStatuses,
        });
        for (const event of deliveryEvents) {
          const deliveryEventId = event.eventId ?? `codex_delivery_${sha256Hex(`${identity}:${event.operation}`).slice(0, 40)}`;
          recorder.record({
            ...event,
            eventId: deliveryEventId,
            traceId: started.trace_id,
            sessionId: input.session_id,
            turnId: "turn_id" in input ? input.turn_id ?? null : null,
            toolUseId: "tool_use_id" in input ? input.tool_use_id : null,
            projectScope,
            workspaceScope,
            source: "codex.hook.delivery",
            sourceRefs: ["src/core/memory-delivery-trace.ts"],
            provenance: { ...provenance, source_event_id: deliveryEventId },
          });
        }
      }
      recorder.finish(started.event_id, {
        status,
        finishedAt: new Date().toISOString(),
        durationMs: Math.max(0, durationMs),
        contextSize: Math.max(0, Math.min(32_000, Math.trunc(contextChars))),
        outputCount: contextChars > 0 ? 1 : 0,
        reason,
        safePreview: { event: input.event, context_delivered: contextChars > 0 },
        payload: { event: input.event, context_delivered: contextChars > 0 },
      });
    }
  } catch {
    // Observability must never alter hook output or host execution.
  } finally {
    try { store?.close(); } catch { /* fail-open cleanup */ }
  }
}

function codexAgentRunId(sessionId: string): string {
  return `codex_${sha256Hex(sessionId).slice(0, 40)}`;
}

function codexFilePath(root: string, value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "" || value.length > 4_000 || value.includes("\0")) return null;
  const candidate = value.trim();
  const absolute = isAbsolute(candidate) ? resolve(candidate) : resolve(root, candidate);
  const path = relative(root, absolute);
  if (path === "" || path === ".." || path.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(path)) return null;
  return path;
}

function recordCodexAgentRun(
  input: CodexHookInput,
  databasePath: string | null,
  processIdentity?: HookProcessIdentityResult,
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (databasePath === null || !existsSync(databasePath)) return null;
  let store: ReturnType<typeof openStore> | null = null;
  let runId: string | null = null;
  try {
    store = openStore({ path: databasePath, busyTimeoutMs: 250, configureJournal: false });
    const workspaceRoot = selectedRoot(input.cwd);
    const git = getGitRuntimeMetadata(input.cwd);
    const projectRoot = git.gitWorktree;
    const timestamp = new Date().toISOString();
    runId = codexAgentRunId(input.session_id);
    const registered = registerAgentRun(store.db, {
      runId,
      runtime: "Codex",
      model: input.model ?? null,
      workingDirectory: input.cwd,
      projectRoot,
      gitRoot: git.gitRoot,
      gitBranch: git.gitBranch,
      gitWorktree: git.gitWorktree,
      sessionId: input.session_id,
      visibility: env.BBDB_WORKSPACE_PRIVATE_MODE?.trim().toLowerCase() === "true" ? "SESSION_PRIVATE" : "PROJECT_SHARED",
      status: "STARTING",
      source: "CODEX_HOOK",
      confidence: 0.9,
      startedAt: timestamp,
      eventIdempotencyKey: `codex-session-start:${input.session_id}`,
    });
    runId = registered.run_id;
    if (processIdentity?.hook !== null && processIdentity?.hook !== undefined) {
      attachAgentProcess(store.db, runId, {
        pid: processIdentity.hook.pid,
        processCreatedAt: processIdentity.hook.process_created_at,
        ppid: processIdentity.hook.ppid,
        parentProcessCreatedAt: processIdentity.hook.parent_process_created_at,
        executablePath: processIdentity.hook.executable_path,
        workingDirectory: input.cwd,
        role: "HOOK",
        source: "CODEX_HOOK_PROCESS_IDENTITY",
        confidence: 0.95,
      });
    }
    if (processIdentity?.agent !== null && processIdentity?.agent !== undefined) {
      attachAgentProcess(store.db, runId, {
        pid: processIdentity.agent.pid,
        processCreatedAt: processIdentity.agent.process_created_at,
        ppid: processIdentity.agent.ppid,
        parentProcessCreatedAt: processIdentity.agent.parent_process_created_at,
        executablePath: processIdentity.agent.executable_path,
        workingDirectory: input.cwd,
        role: "AGENT",
        source: "CODEX_PROCESS_IDENTITY",
        confidence: 0.98,
      });
    }
    if (input.event === "SessionStart") {
      recordAgentRunEvent(store.db, {
        runId,
        eventType: "SESSION_STARTED",
        timestamp,
        source: "CODEX_HOOK",
        confidence: 0.9,
        idempotencyKey: `codex-session-start:${input.session_id}:${input.source}`,
        metadata: {
          session_id: input.session_id,
          source: input.source,
          project_root_resolved: projectRoot !== null,
        },
      });
      return runId;
    }
    if (input.event === "UserPromptSubmit") {
      const sessionStartObserved = store.db.prepare(
        "SELECT 1 AS present FROM agent_run_events WHERE run_id=? AND event_type='SESSION_STARTED' LIMIT 1",
      ).get(runId) !== undefined;
      recordAgentRunEvent(store.db, {
        runId,
        eventType: "USER_PROMPT_SUBMIT",
        timestamp,
        source: "CODEX_HOOK",
        confidence: 0.9,
        idempotencyKey: `codex-prompt:${input.session_id}:${input.turn_id ?? `session:${input.session_id}`}`,
        metadata: {
          session_id: input.session_id,
          ...(input.turn_id === undefined ? {} : { turn_id: input.turn_id }),
          prompt_recorded: false,
          session_start_observed: sessionStartObserved,
        },
      });
      return runId;
    }

    const response = input.tool_response;
    const responseRecord = isRecord(response) ? response : {};
    const failed = responseRecord["isError"] === true;
    const toolType = failed ? "TOOL_FAILED" : "TOOL_COMPLETED";
    const operation = input.tool_name.trim().toUpperCase().slice(0, 80);
    recordAgentRunEvent(store.db, {
      runId,
      eventType: toolType,
      source: "CODEX_HOOK",
      confidence: 0.85,
      toolName: input.tool_name,
      operation,
      idempotencyKey: `codex-tool:${input.session_id}:${input.tool_use_id}`,
      metadata: {
        hook_event: "PostToolUse",
        session_id: input.session_id,
        ...(input.turn_id === undefined ? {} : { turn_id: input.turn_id }),
        tool_use_id: input.tool_use_id,
      },
    });

    if (["shell", "shell_command", "exec_command"].includes(input.tool_name.trim().toLowerCase())) {
      recordAgentRunEvent(store.db, {
        runId,
        eventType: "COMMAND_EXECUTED",
        source: "CODEX_HOOK",
        confidence: 0.8,
        toolName: input.tool_name,
        operation: "command tool completed; command text omitted",
        idempotencyKey: `codex-command:${input.session_id}:${input.tool_use_id}`,
        metadata: {
          session_id: input.session_id,
          ...(input.turn_id === undefined ? {} : { turn_id: input.turn_id }),
          tool_use_id: input.tool_use_id,
          outcome: failed ? "failed" : "observed",
        },
      });
    }

    const tool = input.tool_name.trim().toLowerCase();
    const fileEvent = tool === "read" || tool === "read_file" ? "FILE_READ"
      : tool === "edit" || tool === "edit_file" || tool === "apply_patch" ? "FILE_MODIFIED"
        : tool === "delete" || tool === "delete_file" ? "FILE_DELETED"
          : tool === "move" || tool === "rename" ? "FILE_RENAMED" : null;
    if (fileEvent === null) return runId;
    const toolInput = isRecord(input.tool_input) ? input.tool_input : {};
    const rawPaths = [toolInput["file_path"], toolInput["path"]];
    const base = workspaceRoot ?? input.cwd;
    for (const rawPath of rawPaths) {
      const filePath = codexFilePath(base, rawPath);
      if (filePath === null) continue;
      recordAgentRunEvent(store.db, {
        runId,
        eventType: fileEvent,
        source: "CODEX_HOOK",
        confidence: fileEvent === "FILE_READ" ? 0.9 : 0.75,
        toolName: input.tool_name,
        filePath,
        operation,
        idempotencyKey: `codex-file:${input.session_id}:${input.tool_use_id}:${fileEvent}:${filePath}`,
        metadata: {
          session_id: input.session_id,
          ...(input.turn_id === undefined ? {} : { turn_id: input.turn_id }),
          tool_use_id: input.tool_use_id,
          observation: "explicit tool_input path",
          outcome: "operation class inferred from tool name",
        },
      });
    }
    return runId;
  } catch {
    // Runtime Registry is auxiliary; an unavailable current schema must not block the host hook.
    return runId;
  } finally {
    try { store?.close(); } catch { /* fail-open cleanup */ }
  }
}

function runCodexContextHookInternal(
  input: CodexHookInput,
  env: Record<string, string | undefined> = process.env,
  databasePathOverride?: string,
  processIdentity?: HookProcessIdentityResult,
  recoveryBindings?: CodexRecoveryHookBindings,
  observability?: ObservabilityRuntime,
): string {
  const hookStarted = process.hrtime.bigint();
  const traceDuration = (): number => Number(process.hrtime.bigint() - hookStarted) / 1_000_000;
  if (diagnosticModeEnabled(env)) {
    try {
      guardDiagnosticPath({ env, path: databasePathOverride ?? env.BLACKBIRD_DB });
    } catch {
      return "";
    }
  }
  const workspaceRoot = selectedRoot(input.cwd);
  // The host bridge must acknowledge UserPromptSubmit within the host hook
  // deadline. Git probing and runtime registration are auxiliary work that
  // can invoke subprocesses and contend on the primary database. Keep them
  // for SessionStart (which establishes the durable lifecycle identity), but
  // do not put them on the per-prompt bridge path.
  const bridgeOnly = hostHookBridgeOnlyEnabled(env);
  const bridgeOnlyPrompt = bridgeOnly && input.event === "UserPromptSubmit";
  const ensureSession = bridgeOnlyPrompt && env.BBDB_HOOK_REGISTER_SESSION?.trim().toLowerCase() === "true";
  const gitMetadata = bridgeOnlyPrompt ? { gitWorktree: null } : getGitRuntimeMetadata(input.cwd);
  const projectRoot = gitMetadata.gitWorktree;
  // Runtime hooks may operate in a plain directory. Keep workspace and Git
  // project identities separate so project resolution cannot block binding.
  const root = workspaceRoot;
  const project = root === null ? "" : deriveProject(env, root);
  const explicitProject = env.BLACKBIRD_PROJECT?.trim();
  const projectContextAvailable = projectRoot !== null || (explicitProject !== undefined && explicitProject !== "");
  // Programmatic callers may supply an isolated fixture database directly.
  // The external CLI performs the trusted-path allow-list check before calling
  // this function. Keep the API compatible while still rejecting non-files and
  // symlink paths at this boundary.
  const strictDatabaseBoundary = env.BBDB_HOOK_ENFORCE_TRUSTED_DB?.trim().toLowerCase() === "true";
  const databaseRoot = workspaceRoot ?? input.cwd;
  const trustedDatabasePath = databasePathOverride === undefined
    ? resolveTrustedDatabasePath(databaseRoot, env)
    : strictDatabaseBoundary
      ? resolveTrustedDatabasePath(databaseRoot, env, databasePathOverride)
      : resolveProgrammaticDatabaseOverride(databaseRoot, env, databasePathOverride);
  // A missing override is a valid fail-open probe used by SessionStart
  // recovery: task/checkpoint context can still be rendered without memory DB.
  // Existing paths must pass the regular-file/symlink check above.
  if (databasePathOverride !== undefined && trustedDatabasePath === null && strictDatabaseBoundary) return "";
  if (databasePathOverride !== undefined && trustedDatabasePath === null) {
    try {
      if (existsSync(resolve(databasePathOverride))) return "";
    } catch { return ""; }
  }
  const agentRunId = bridgeOnlyPrompt
    ? null
    : recordCodexAgentRun(input, trustedDatabasePath, processIdentity, env);
  const hookEnabled = input.event === "SessionStart" ? sessionStartEnabled(env) : input.event === "PostToolUse" ? dynamicContextEnabled(env) : enabled(env);
  // Coordination is workspace scoped and has its own canonical-root fallback
  // for ordinary directories. It must remain observable even when Git project
  // context is unresolved; that condition only gates project-memory retrieval.
  const coordinationEnabled = enabled(env) && root !== null && (input.event !== "SessionStart" || sessionStartEnabled(env));
  const coordinationSignals = coordinationEnabled && input.event === "PostToolUse"
    ? extractDynamicSignals({ root: root!, tool_name: input.tool_name, tool_input: input.tool_input, tool_response: input.tool_response })
    : [];
  const coordinationFeedResult = coordinationEnabled && root !== null
    ? coordinateHookEvent(input, env, root, project, trustedDatabasePath ?? undefined, coordinationSignals, { skipContextAssembly: bridgeOnly, ensureSession, recoveryBindings, observability })
    : { context: "", brainSignals: [] };
  const sharedFeed = appendSharedContext(coordinationFeedResult.context, coordinationFeedResult.collectiveContext ?? "", 3_200, 0.55);
  if (bridgeOnly) {
    // Host hooks acknowledge lifecycle/tool events; the Proxy owns retrieval
    // and context injection before each model forward.
    // Memory acquisition is intentionally omitted for the prompt bridge path:
    // it opens the primary store and may run worker work synchronously. The
    // proxy owns prompt retrieval, while coordination above still records the
    // presence heartbeat and task/focus binding.
    if (!bridgeOnlyPrompt) {
      runCodexMemoryAcquisition(input, env, project, root, trustedDatabasePath);
    }
    let bridgeDbPath: string | null = null;
    try { bridgeDbPath = trustedDatabasePath ?? dbPathFromEnv(env, databaseRoot); } catch { bridgeDbPath = null; }
    recordHookRuntimeTrace(input, bridgeDbPath, "SKIPPED", 0, "host_bridge_only", env, traceDuration(), [], undefined, agentRunId);
    return "";
  }
  if (!hookEnabled) {
    runCodexMemoryAcquisition(
      input,
      env,
      project,
      root,
      trustedDatabasePath,
    );
    if (input.event === "PostToolUse") {
      const disabledRoot = root;
      if (projectContextAvailable && disabledRoot !== null) {
        try {
          clearDynamicActivationState({ project: deriveProject(env, disabledRoot), root: disabledRoot, session_id: input.session_id }, { stateDir: env.BBDB_DYNAMIC_CONTEXT_DIR });
        } catch { /* disabled-state cleanup is best effort and never blocks Codex */ }
      }
    }
    if (env.BBDB_AUTO_CONTEXT_DIAGNOSTICS?.trim().toLowerCase() === "true") {
      const reason = input.event === "PostToolUse" ? "hook_disabled" : "automatic_context_disabled";
      process.stderr.write(`[BBDB_${input.event === "PostToolUse" ? "DYNAMIC_CONTEXT" : "AUTO_CONTEXT"}] event=${input.event} reason=${reason}\n`);
    }
    let disabledDbPath: string | null = null;
    try { disabledDbPath = trustedDatabasePath ?? dbPathFromEnv(env, databaseRoot); } catch { disabledDbPath = null; }
    recordHookRuntimeTrace(input, disabledDbPath, "SKIPPED", sharedFeed.length, "hook_disabled", env, traceDuration(), [], undefined, agentRunId);
    return sharedFeed;
  }
  if (root === null) return "";
  let taskState: LoadedTaskContext | null = null;
  const shouldLoadTaskState = projectContextAvailable && (input.event === "UserPromptSubmit" || input.event === "PostToolUse"
    || input.source === "startup"
    || input.source === "resume"
    || input.source === "compact");
  if (shouldLoadTaskState) {
    try { taskState = loadTaskContext({ project, root, session_id: input.session_id }, { stateDir: env.BBDB_TASK_CONTEXT_DIR }); }
    catch { taskState = null; }
  }
  // `coordinateHookEvent` owns the bounded publication boundary and may have
  // written a newer immutable checkpoint before this response reaches the
  // compiler. Reload after that boundary so the same hook response uses the
  // published state in its task payload, cache identity and validation.
  if (coordinationFeedResult.compactionPublished === true && shouldLoadTaskState) {
    try {
      const refreshed = loadTaskContext({ project, root, session_id: input.session_id }, { stateDir: env.BBDB_TASK_CONTEXT_DIR });
      if (refreshed !== null) taskState = refreshed;
    } catch { /* preserve the already loaded state if the refresh is unavailable */ }
  }
  let currentRevision: string | null | undefined = taskState?.freshness === "CURRENT"
    ? taskState.state.git_revision
    : undefined;
  if (projectContextAvailable && deliveryCacheEnabled(env)) currentRevision = deliveryCodeRevision(root, currentRevision);
  if (input.event === "UserPromptSubmit" && input.prompt.trim() === "") {
    let emptyDbPath: string | null = null;
    try { emptyDbPath = trustedDatabasePath ?? dbPathFromEnv(env, root); } catch { emptyDbPath = null; }
    recordHookRuntimeTrace(input, emptyDbPath, "SKIPPED", 0, "empty_prompt", env, traceDuration(), [], undefined, agentRunId);
    return "";
  }

  let databasePath: string | null = null;
  try {
    databasePath = trustedDatabasePath ?? dbPathFromEnv(env, root);
  } catch {
    databasePath = null;
  }
  runCodexMemoryAcquisition(
    input,
    env,
    projectContextAvailable ? project : "",
    projectContextAvailable ? root : null,
    databasePath,
  );
  let snapshot: ReadOnlySnapshotInput | null = null;
  let db: DatabaseSync | null = null;
  let experience: ExperienceStore | null = null;
  let causalPrimary: ReturnType<typeof openStore> | null = null;
  let cacheStore: ReturnType<typeof openStore> | null = null;
  try {
    if (databasePath !== null) {
      try {
        snapshot = prepareReadOnlySnapshotInput(databasePath);
        db = new DatabaseSync(readonlySqliteUrl(snapshot), { readOnly: true });
        db.exec("PRAGMA query_only = ON");
        assertSchemaReady(db, databasePath);
        experience = tryExperienceStore(root, env, root, databasePath);
      } catch {
        experience?.close();
        experience = null;
        try { db?.close(); } catch { /* fail-open hook cleanup */ }
        db = null;
        try { snapshot?.cleanup?.(); } catch { /* fail-open hook cleanup */ }
        snapshot = null;
      }
    }
    if (input.event === "UserPromptSubmit" && db === null) {
      recordHookRuntimeTrace(input, databasePath, "BLOCKED", 0, "primary_db_unavailable", env, traceDuration(), [], undefined, agentRunId);
      return "";
    }
    // Establish the read-only snapshot before opening the V18 primary writer.
    // openStore enables WAL; doing that first can leave a transient sidecar
    // that the snapshot safety check correctly rejects as malformed.
    if (projectContextAvailable && db !== null && (env.BBDB_INVESTIGATION_DIR?.trim() === undefined || env.BBDB_INVESTIGATION_DIR.trim() === "")) {
      try {
        causalPrimary = openStore({ path: databasePath!, busyTimeoutMs: 250, observability });
      } catch { causalPrimary = null; }
    }
    // V23 cache metadata is optional at runtime. Open a bounded writable
    // handle only when the authoritative schema is already present; no DDL or
    // migration is attempted here. If the normal causal handle is available,
    // reuse it so the hook does not create a second writer connection.
    if (deliveryCacheEnabled(env) && databasePath !== null && causalPrimary === null) {
      try {
        cacheStore = openStore({ path: databasePath, busyTimeoutMs: 250, configureJournal: false, observability });
      } catch { cacheStore = null; }
    }
    if (!projectContextAvailable) {
      // A non-Git workspace still gets runtime registration, coordination, and
      // the policy-only Brain path. Project memory/code retrieval remains off
      // because there is no confirmed project identity to scope it to.
      const nonGitTask = input.event === "UserPromptSubmit"
        ? input.prompt
        : input.event === "PostToolUse"
          ? input.tool_name
          : "";
      const shouldBuildNonGitBrain = db !== null
        && nonGitTask.trim() !== ""
        && (input.event === "UserPromptSubmit" || coordinationSignals.length > 0);
      let latestRecommendationId: string | undefined;
      const brain = shouldBuildNonGitBrain
        ? experienceBrainContext({
          task: nonGitTask,
          project,
          root,
          taskState: null,
          investigation: null,
          experience,
          // Do not pass the primary read-only memory DB into Ranking V3.
          db: null,
          primaryDbPath: databasePath,
          coordinationSignals: coordinationFeedResult.brainSignals,
          sharedSignalPresent: coordinationFeedResult.brainSignals.length > 0,
          currentRevision: null,
          session_id: input.session_id,
          ...(input.event === "UserPromptSubmit" && input.turn_id !== undefined ? { turn_id: input.turn_id } : {}),
          ...(input.event === "UserPromptSubmit" && input.agent_id !== undefined ? { agent_id: input.agent_id } : {}),
          skipExperienceRetrieval: true,
          onRecommendation: (recommendation) => { latestRecommendationId = recommendation.recommendation_id; },
        }, env)
        : "";
      const resultLimit = input.event === "SessionStart"
        ? integerEnv(env, "BBDB_AUTO_CONTEXT_SESSION_START_MAX_CHARS", SESSION_START_DEFAULT_MAX_CHARS, 512, 12_000)
        : integerEnv(env, "BBDB_AUTO_CONTEXT_MAX_CHARS", AUTO_CONTEXT_DEFAULT_MAX_CHARS, 512, 16_000);
      const delivered = appendExperienceBrainContext("", brain, sharedFeed, resultLimit);
      const components: HookComponentTrace[] = [];
      if (brain !== "") components.push({ componentId: "intelligence.experience-brain", operation: "recommendation_context", status: "SUCCEEDED", outputCount: latestRecommendationId === undefined ? 0 : 1, contextSize: brain.length, reason: "project_unresolved" });
      recordHookRuntimeTrace(input, databasePath, db === null ? "SKIPPED" : "SUCCEEDED", delivered.length, "project_unresolved", env, traceDuration(), components, undefined, agentRunId);
      return delivered;
    }
    const invOptions = investigationOptions(env, causalPrimary?.db);

    let investigation: LoadedInvestigation | null = null;
    let latestRecommendationId: string | undefined;
    if (input.event === "UserPromptSubmit") {
      currentRevision ??= currentGitRevision(root);
      try {
        startInvestigation({
          project,
          root,
          session_id: input.session_id,
          objective: input.prompt,
          taskState,
          current_revision: currentRevision,
        }, invOptions);
        investigation = loadInvestigation({ project, root, session_id: input.session_id }, invOptions, taskState);
      } catch {
        investigation = null;
      }
    } else if (input.event === "SessionStart" && (input.source === "startup" || input.source === "resume" || input.source === "compact")) {
      try { investigation = loadInvestigation({ project, root, session_id: input.session_id }, invOptions, taskState); }
      catch { investigation = null; }
    } else if (input.event === "SessionStart" && (input.source === "clear" || input.source === "fork")) {
      try { clearInvestigationActivation({ project, root, session_id: input.session_id }, invOptions); }
      catch { /* lifecycle cleanup is fail-open and never blocks Codex */ }
      try {
        clearDynamicActivationState(
          { project, root, session_id: input.session_id },
          { stateDir: env.BBDB_DYNAMIC_CONTEXT_DIR },
        );
      } catch { /* dynamic lifecycle cleanup is fail-open and never blocks Codex */ }
      try {
        if (deliveryCacheEnabled(env)) {
          deliveryCoordinator(root, env).invalidateIdentity({ project, root, session: input.session_id });
          const persistent = persistentDeliveryCache(env);
          if (persistent !== null) persistent.invalidateIdentity({ project, root: realpathSync.native(root), session: input.session_id });
        }
      } catch { /* cache cleanup is advisory and must never block lifecycle recovery */ }
    } else if (input.event === "PostToolUse") {
      try { investigation = loadInvestigation({ project, root, session_id: input.session_id }, invOptions, taskState); }
      catch { investigation = null; }
    }
    if (input.event === "PostToolUse") {
      const dynamic = activateDynamicContext({
        project,
        root,
        session_id: input.session_id,
        ...(input.turn_id === undefined ? {} : { turn_id: input.turn_id }),
        tool_name: input.tool_name,
        tool_use_id: input.tool_use_id,
        tool_input: input.tool_input,
        tool_response: input.tool_response,
        taskState,
        db: db ?? undefined,
        experienceStore: experience,
      }, {
        stateDir: env.BBDB_DYNAMIC_CONTEXT_DIR,
        ttlMs: dynamicBoundedEnv(env, "BBDB_AUTO_CONTEXT_DYNAMIC_TTL_MS", 6 * 60 * 60 * 1_000, 60_000, 7 * 24 * 60 * 60 * 1_000),
        cooldownMs: dynamicBoundedEnv(env, "BBDB_AUTO_CONTEXT_DYNAMIC_COOLDOWN_MS", 1_500, 0, 60_000),
        lockTimeoutMs: dynamicBoundedEnv(env, "BBDB_AUTO_CONTEXT_DYNAMIC_LOCK_TIMEOUT_MS", 25, 0, 250),
        maxChars: dynamicIntegerEnv(env, "BBDB_AUTO_CONTEXT_DYNAMIC_MAX_CHARS", DYNAMIC_CONTEXT_DEFAULT_MAX_CHARS, DYNAMIC_CONTEXT_MAX_CHARS),
        maxRecords: dynamicBoundedEnv(env, "BBDB_AUTO_CONTEXT_DYNAMIC_MAX_RECORDS", DYNAMIC_CONTEXT_DEFAULT_MAX_RECORDS, 1, DYNAMIC_CONTEXT_MAX_RECORDS),
        maxActivationsPerTurn: dynamicBoundedEnv(env, "BBDB_AUTO_CONTEXT_DYNAMIC_MAX_ACTIVATIONS_PER_TURN", DYNAMIC_CONTEXT_DEFAULT_MAX_ACTIVATIONS_PER_TURN, 1, DYNAMIC_CONTEXT_MAX_ACTIVATIONS_PER_TURN),
      });
      dynamicDiagnostics(env, dynamic, db);
      const dynamicSkillIds = [...new Set([...(dynamic.state?.activated_ids ?? []), ...taskSkillBindings(taskState)])];
      const observedSkills = observeBoundProceduralSkills(dynamicSkillIds, experience, {
        project,
        root,
        session_id: input.session_id,
        tool_name: input.tool_name,
        tool_use_id: input.tool_use_id,
        signals: dynamic.signals,
        stateDir: env.BBDB_INVESTIGATION_DIR,
      });
      proceduralSkillDiagnostics(env, input.event, observedSkills.length);
      let causalReason = dynamic.signals.length === 0 ? "no_relevant_signal" : "no_active_investigation";
      let causalChanged = false;
      let causalObservationId: string | null = null;
      let causalProbeId: string | null = null;
      if (dynamic.signals.length > 0) {
        try {
          const recorded = recordPostToolObservation({
            project,
            root,
            session_id: input.session_id,
            ...(input.turn_id === undefined ? {} : { turn_id: input.turn_id }),
            tool_name: input.tool_name,
            tool_use_id: input.tool_use_id,
            signals: dynamic.signals,
            memory_refs: dynamic.activated_ids,
            taskState,
          }, invOptions);
          causalReason = recorded.reason;
          causalChanged = recorded.changed;
          if (recorded.changed && recorded.observation !== null) {
            causalObservationId = recorded.observation.id;
            const activeProbe = recorded.state?.active_probe_id;
            causalProbeId = typeof activeProbe === "string" && activeProbe.trim() !== "" ? activeProbe.trim().slice(0, 240) : null;
          }
          if (recorded.state !== null) investigation = loadInvestigation({ project, root, session_id: input.session_id }, invOptions, taskState);
        } catch {
          causalReason = "state_unavailable";
        }
      }
      try {
        if (databasePath !== null) {
          const traceStore = openStore({ path: databasePath, busyTimeoutMs: 500, observability });
          try {
            const observedActivity = observedToolActivity({ root, tool_name: input.tool_name, tool_input: input.tool_input, signals: dynamic.signals });
            const observedAt = new Date().toISOString();
            const executionRefs = observedExecutionRefs(input.tool_name, input.tool_input, input.tool_response);
            const aiPanicTaskIdentity = observedAiPanicTaskIdentity(input.tool_name, input.tool_input);
            const observedTaskId = aiPanicTaskIdentity?.task_id ?? taskState?.state.id;
            const actions = [
              {
                kind: "TOOL_USE",
                tool_name: input.tool_name,
                tool_use_id: input.tool_use_id,
                ...(executionRefs.length === 0 ? {} : { execution_refs: executionRefs }),
                ...(observedActivity.activity === null ? {} : { activity: observedActivity.activity }),
                ...(observedActivity.subject_ref === null ? {} : { subject_ref: observedActivity.subject_ref }),
                session_id: input.session_id,
                ...(input.turn_id === undefined ? {} : { turn_id: input.turn_id }),
                ...(input.agent_id === undefined ? {} : { agent_id: input.agent_id }),
                occurred_at: observedAt,
              },
              ...observedSkills.map((step) => ({
                kind: "SKILL_STEP_EXECUTED",
                action_id: `skill_step_${sha256Hex(`${input.tool_use_id}:${step.skill_id}:${step.skill_version}:${step.step_id}`).slice(0, 24)}`,
                tool_name: input.tool_name,
                tool_use_id: input.tool_use_id,
                skill_id: step.skill_id,
                skill_version: step.skill_version,
                skill_step_id: step.step_id,
                step_position: step.step_position,
                session_id: input.session_id,
                ...(input.turn_id === undefined ? {} : { turn_id: input.turn_id }),
                ...(input.agent_id === undefined ? {} : { agent_id: input.agent_id }),
                occurred_at: observedAt,
              })),
              ...(causalObservationId === null || causalProbeId === null ? [] : [{
                kind: "CAUSAL_PROBE_OBSERVATION",
                tool_name: input.tool_name,
                tool_use_id: input.tool_use_id,
                observation_id: causalObservationId,
                probe_id: causalProbeId,
                session_id: input.session_id,
                ...(input.turn_id === undefined ? {} : { turn_id: input.turn_id }),
                ...(input.agent_id === undefined ? {} : { agent_id: input.agent_id }),
                occurred_at: observedAt,
              }]),
            ];
            const observationEvidence = [
              ...dynamic.signals.filter((signal) => signal.kind === "evidence").map((signal) => signal.value),
              ...(causalObservationId === null ? [] : [causalObservationId]),
            ];
            const observationResult = recordExperienceBrainObservation({
              task: taskState?.state.objective ?? input.tool_name,
              project,
              root,
              session_id: input.session_id,
              ...(input.turn_id === undefined ? {} : { turn_id: input.turn_id }),
              ...(observedTaskId === undefined ? {} : { task_id: observedTaskId }),
              ...(aiPanicTaskIdentity === null ? {} : { plan_id: aiPanicTaskIdentity.plan_id }),
              ...(investigation?.state.id === undefined ? {} : { investigation_id: investigation.state.id }),
              ...(input.agent_id === undefined ? {} : { agent_id: input.agent_id }),
              ...(latestRecommendationId === undefined ? {} : { recommendation_id: latestRecommendationId }),
              currentRevision: currentRevision ?? currentGitRevision(root),
              policyDb: traceStore.db,
              db: traceStore.db,
              actions,
              tool_refs: [input.tool_use_id],
              skill_refs: [...new Set([...dynamicSkillIds, ...observedSkills.map((step) => `${step.skill_id}:v${step.skill_version}`)])],
              causal_probe_refs: causalProbeId === null ? [] : [causalProbeId],
              evidence_refs: observationEvidence,
              provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true, observation: "observed", tool_name: input.tool_name, ...(input.agent_id === undefined ? {} : { agent_id: input.agent_id }) },
            });
            publishCodexObservationMemoryExchange(traceStore.db, input, env, project, root, observationResult, observationEvidence);
          } finally {
            traceStore.close();
          }
        }
      } catch {
        // Decision tracing is bounded and advisory; an unavailable policy DB
        // must never block the existing context hook.
      }
      investigationDiagnostics(env, causalReason, causalChanged);
      const dynamicMaxChars = dynamicIntegerEnv(env, "BBDB_AUTO_CONTEXT_DYNAMIC_MAX_CHARS", DYNAMIC_CONTEXT_DEFAULT_MAX_CHARS, DYNAMIC_CONTEXT_MAX_CHARS);
      const investigationMaxChars = dynamicBoundedEnv(env, "BBDB_AUTO_CONTEXT_INVESTIGATION_MAX_CHARS", INVESTIGATION_DEFAULT_CONTEXT_CHARS, 256, Math.min(6_000, dynamicMaxChars));
      // Preserve the active investigation even when this observation was a
      // duplicate.  Deduplication should suppress a state write, not remove
      // the already-loaded causal context from the hook response.
      const memoryBrainAllowGlobal = env.BBDB_MEMORY_BRAIN_ALLOW_GLOBAL?.trim().toLowerCase() === "true";
      const memoryBrainDynamic = memoryBrainEnabled(env)
        ? deliverMemoryBrainContext({
          db,
          event: input.event,
          project,
          root,
          session: input.session_id,
          prompt: [input.tool_name, ...dynamic.signals.map((signal) => String(signal.value ?? ""))].join(" ").trim(),
          maxChars: dynamicMaxChars,
          maxRecords: dynamicBoundedEnv(env, "BBDB_AUTO_CONTEXT_DYNAMIC_MAX_RECORDS", DYNAMIC_CONTEXT_DEFAULT_MAX_RECORDS, 1, DYNAMIC_CONTEXT_MAX_RECORDS),
          allowGlobal: memoryBrainAllowGlobal,
        })
        : null;
      const postToolContext = mergePostToolContexts(memoryBrainDynamic?.context || dynamic.context, investigation, dynamicMaxChars, investigationMaxChars);
      const brain = dynamic.signals.length > 0 || causalChanged
        ? experienceBrainContext({
          task: taskState?.state.objective ?? input.tool_name,
          project,
          root,
          taskState,
          investigation,
          experience,
          db,
          primaryDbPath: databasePath,
          dynamicSignals: dynamic.signals,
          coordinationSignals: coordinationFeedResult.brainSignals,
          sharedSignalPresent: coordinationFeedResult.brainSignals.length > 0,
          currentRevision: currentRevision ?? currentGitRevision(root),
          session_id: input.session_id,
          ...(input.turn_id === undefined ? {} : { turn_id: input.turn_id }),
          ...(input.agent_id === undefined ? {} : { agent_id: input.agent_id }),
          onRecommendation: (recommendation) => { latestRecommendationId = recommendation.recommendation_id; },
        }, env)
        : "";
      const delivered = appendExperienceBrainContext(postToolContext, brain, sharedFeed, 1_200, 0.60);
      const components: HookComponentTrace[] = [
        { componentId: "memory.context", operation: "dynamic_activation", status: dynamic.activated_ids.length > 0 ? "SUCCEEDED" : "SKIPPED", outputCount: dynamic.activated_ids.length, contextSize: delivered.length, reason: dynamic.signals.length === 0 ? "no_relevant_signal" : null },
      ];
      if (dynamic.signals.length > 0) components.push({ componentId: "intelligence.causal", operation: "post_tool_observation", status: causalChanged ? "SUCCEEDED" : "SKIPPED", outputCount: causalChanged ? 1 : 0, contextSize: 0, reason: causalReason });
      if (observedSkills.length > 0) components.push({ componentId: "intelligence.procedural-skills", operation: "skill_observation", status: "SUCCEEDED", outputCount: observedSkills.length, contextSize: 0, reason: null });
      if (brain !== "") components.push({ componentId: "intelligence.experience-brain", operation: "recommendation_context", status: "SUCCEEDED", outputCount: latestRecommendationId === undefined ? 0 : 1, contextSize: brain.length, reason: null });
      recordHookRuntimeTrace(input, databasePath, "SUCCEEDED", delivered.length, null, env, traceDuration(), components, undefined, agentRunId);
      return delivered;
    }
    const includeGlobal = env.BBDB_AUTO_CONTEXT_INCLUDE_GLOBAL?.trim().toLowerCase() === "true";
    const memoryBrainOptIn = memoryBrainEnabled(env);
    // Memory Brain has a stricter host boundary than the legacy automatic
    // context path: global records require an explicit trusted policy flag.
    const memoryBrainAllowGlobal = env.BBDB_MEMORY_BRAIN_ALLOW_GLOBAL?.trim().toLowerCase() === "true";
    const sessionMaxChars = integerEnv(env, "BBDB_AUTO_CONTEXT_SESSION_START_MAX_CHARS", SESSION_START_DEFAULT_MAX_CHARS, 512, 12_000);
    const promptMaxChars = integerEnv(env, "BBDB_AUTO_CONTEXT_MAX_CHARS", AUTO_CONTEXT_DEFAULT_MAX_CHARS, 512, 16_000);
    let stageRevision: string | undefined;
    const resultBuilder = (): AutomaticContextResult => {
      if (memoryBrainOptIn) {
        const memoryBrain = deliverMemoryBrainContext({
          db,
          event: input.event,
          project,
          root,
          session: input.session_id,
          prompt: input.event === "UserPromptSubmit"
            ? input.prompt
            : input.event === "SessionStart"
              ? (taskState?.state.objective ?? "architecture decision constraint")
              : "",
          ...(input.event === "SessionStart" ? { source: input.source } : {}),
          maxChars: input.event === "SessionStart" ? sessionMaxChars : promptMaxChars,
          maxRecords: input.event === "SessionStart"
            ? integerEnv(env, "BBDB_AUTO_CONTEXT_SESSION_START_MAX_RECORDS", SESSION_START_DEFAULT_MAX_RECORDS, 1, 10)
            : integerEnv(env, "BBDB_AUTO_CONTEXT_MAX_RECORDS", AUTO_CONTEXT_DEFAULT_MAX_RECORDS, 1, 12),
          allowGlobal: memoryBrainAllowGlobal,
        });
        if (memoryBrain !== null) return memoryBrain;
      }
      return input.event === "SessionStart"
        ? buildSessionStartContext({
        db: db ?? undefined,
        project,
        root,
        taskState,
        experienceStore: experience,
        source: input.source,
        maxChars: sessionMaxChars,
        maxRecords: integerEnv(env, "BBDB_AUTO_CONTEXT_SESSION_START_MAX_RECORDS", SESSION_START_DEFAULT_MAX_RECORDS, 1, 10),
        baselineMaxChars: integerEnv(env, "BBDB_AUTO_CONTEXT_SESSION_START_BASELINE_CHARS", SESSION_START_DEFAULT_BASELINE_CHARS, 256, 6_000),
        taskMaxChars: integerEnv(env, "BBDB_AUTO_CONTEXT_SESSION_START_TASK_CHARS", SESSION_START_DEFAULT_TASK_CHARS, 512, 10_000),
        memoryMaxChars: integerEnv(env, "BBDB_AUTO_CONTEXT_SESSION_START_MEMORY_CHARS", SESSION_START_DEFAULT_MEMORY_CHARS, 512, 10_000),
        investigation,
        investigationMaxChars: integerEnv(env, "BBDB_AUTO_CONTEXT_SESSION_START_INVESTIGATION_CHARS", INVESTIGATION_DEFAULT_CONTEXT_CHARS, 512, 6_000),
        includeGlobal,
        ...(coordinator === null || stageRevision === undefined ? {} : { stageCache: coordinator.stageCache, stageRevision }),
        observability,
      })
        : buildAutomaticContext({
        db: db ?? undefined,
        prompt: input.prompt,
        project,
        root,
        taskState,
        investigation,
        investigationMaxChars: integerEnv(env, "BBDB_AUTO_CONTEXT_INVESTIGATION_MAX_CHARS", INVESTIGATION_DEFAULT_CONTEXT_CHARS, 512, 6_000),
        experienceStore: experience,
        maxChars: promptMaxChars,
        maxRecords: integerEnv(env, "BBDB_AUTO_CONTEXT_MAX_RECORDS", AUTO_CONTEXT_DEFAULT_MAX_RECORDS, 1, 12),
        includeGlobal,
        ...(coordinator === null || stageRevision === undefined ? {} : { stageCache: coordinator.stageCache, stageRevision }),
        observability,
      });
    };
    let result: AutomaticContextResult;
    let deliveryTrace: HookDeliveryTrace | undefined;
    const coordinator = deliveryCacheEnabled(env) ? deliveryCoordinator(root, env) : null;
    if (coordinator === null) {
      result = resultBuilder();
    } else {
      const codeRevisionBase = currentRevision;
      const codeRevision = deliveryCacheEnabled(env)
        ? deliveryCodeRevision(root, codeRevisionBase)
        : (currentRevision ?? "unknown");
      currentRevision = codeRevision;
      const maxChars = input.event === "SessionStart" ? sessionMaxChars : promptMaxChars;
      const focus = input.event === "SessionStart"
        ? `session:${input.source}:${taskState?.state.objective ?? ""}`
        : input.prompt;
      // Host and loader inputs are part of the authoritative cache guard. If
      // a task/investigation/environment value changes during a build, the
      // callback below rejects publication instead of serving the old result.
      const deliveryHostInputs = {
        event: input.event,
        source: input.event === "SessionStart" ? input.source : null,
        session_id: input.session_id,
        turn_id: "turn_id" in input ? input.turn_id ?? null : null,
        prompt: "prompt" in input ? input.prompt : null,
        task_state: taskState,
        investigation,
        env: {
          BBDB_AUTO_CONTEXT_INCLUDE_GLOBAL: env.BBDB_AUTO_CONTEXT_INCLUDE_GLOBAL,
          BBDB_MEMORY_BRAIN_ENABLED: env.BBDB_MEMORY_BRAIN_ENABLED,
          BBDB_MEMORY_BRAIN_ALLOW_GLOBAL: env.BBDB_MEMORY_BRAIN_ALLOW_GLOBAL,
          BBDB_AUTO_CONTEXT_MAX_CHARS: env.BBDB_AUTO_CONTEXT_MAX_CHARS,
          BBDB_AUTO_CONTEXT_MAX_RECORDS: env.BBDB_AUTO_CONTEXT_MAX_RECORDS,
          BBDB_AUTO_CONTEXT_SESSION_START_MAX_CHARS: env.BBDB_AUTO_CONTEXT_SESSION_START_MAX_CHARS,
          BBDB_AUTO_CONTEXT_SESSION_START_MAX_RECORDS: env.BBDB_AUTO_CONTEXT_SESSION_START_MAX_RECORDS,
          BBDB_AUTO_CONTEXT_SESSION_START_BASELINE_CHARS: env.BBDB_AUTO_CONTEXT_SESSION_START_BASELINE_CHARS,
          BBDB_AUTO_CONTEXT_SESSION_START_TASK_CHARS: env.BBDB_AUTO_CONTEXT_SESSION_START_TASK_CHARS,
          BBDB_AUTO_CONTEXT_SESSION_START_MEMORY_CHARS: env.BBDB_AUTO_CONTEXT_SESSION_START_MEMORY_CHARS,
          BBDB_AUTO_CONTEXT_INVESTIGATION_MAX_CHARS: env.BBDB_AUTO_CONTEXT_INVESTIGATION_MAX_CHARS,
          BBDB_AUTO_CONTEXT_SESSION_START_INVESTIGATION_CHARS: env.BBDB_AUTO_CONTEXT_SESSION_START_INVESTIGATION_CHARS,
        },
      };
      const memoryRevision = deliveryInputRevision({
        databasePath,
        db,
        project,
        includeGlobal,
        taskState,
        investigation,
        experience,
        root,
        env,
        hostInputs: deliveryHostInputs,
      });
      stageRevision = memoryRevision === null ? undefined : (retrievalStageRevision(db, project, includeGlobal) ?? undefined);
      const lifecyclePolicy = `automatic-context:v1:${includeGlobal ? "global" : "project"}`;
      if (memoryRevision === null || codeRevision === null) {
        result = resultBuilder();
        deliveryTrace = {
          cacheState: "bypass",
          memoryRevision: null,
          codeRevision,
          policyRevision: lifecyclePolicy,
          contextBudget: maxChars,
          contextChars: result.context.length,
          selectedRecords: result.included_ids.length,
          excludedRecords: Math.max(0, result.diagnostics.length - result.included_ids.length),
          contextBuildMs: traceDuration(),
          invalidation: "none",
          hostStatus: "NOT_MEASURED",
          stageStatuses: {
            prompt: "SUCCEEDED",
            context_delivery: result.context.trim() === "" ? "NOT_APPLICABLE" : "UNKNOWN",
            retrieval: "UNKNOWN",
            ranking: "UNKNOWN",
            agent: "NOT_APPLICABLE",
            tool_execution: "NOT_APPLICABLE",
            experience_brain: "UNKNOWN",
            decision_trace: "NOT_APPLICABLE",
          },
        };
        if (env.BBDB_AUTO_CONTEXT_DIAGNOSTICS?.trim().toLowerCase() === "true") {
          process.stderr.write(`[BBDB_AUTO_CONTEXT_DELIVERY] status=bypass-revision-unavailable cache=${coordinator.stats().hits} miss=${coordinator.stats().misses}\n`);
        }
      } else {
      const key = normalizeRevisionCacheKey({
        project,
        root: realpathSync.native(root),
        session: input.session_id,
        scope: includeGlobal ? "project+global" : "project",
        memoryRevision,
        codeRevision,
        lifecyclePolicy,
        modelContextBudget: maxChars,
        focus,
        layer: input.event === "SessionStart" ? "stable" : "dynamic",
      });
      const persistent = persistentDeliveryCache(env);
      const persistentEntry = persistent?.get(key);
      let deliveryStatus = "";
      let persistentHit = false;
      if (persistentEntry !== null && persistentEntry !== undefined) {
        const parsed = parseCachedContext(persistentEntry.value);
        if (parsed !== null) {
          // Hydrate the coordinator first so persistent and in-memory delivery
          // share the same identity, duplicate, and revision checks.
          coordinator.cache.replace(key, parsed);
          persistentHit = true;
        } else {
          deliveryStatus = "persistent-corrupt";
        }
      }
      const cached = coordinator.deliverSync({
        identity: { project, root, session: input.session_id },
        scope: key.scope,
        memoryRevision: key.memoryRevision,
        codeRevision: key.codeRevision,
        lifecyclePolicy: key.lifecyclePolicy,
        modelContextBudget: key.modelContextBudget,
        focus: key.focus,
        layer: key.layer,
        build: resultBuilder,
        validate: () => {
          try {
            // Re-read file-backed task/investigation state at the publication
            // boundary. Hashing the originally captured objects would miss a
            // concurrent writer that replaced their files during the build.
            const currentTaskState = loadTaskContext(
              { project, root, session_id: input.session_id },
              { stateDir: env.BBDB_TASK_CONTEXT_DIR },
            );
            const currentInvestigation = loadInvestigation(
              { project, root, session_id: input.session_id },
              invOptions,
              currentTaskState,
            );
            const currentHostInputs = {
              ...deliveryHostInputs,
              task_state: currentTaskState,
              investigation: currentInvestigation,
            };
            const inputsCurrent = deliveryInputRevision({
              databasePath,
              db,
              project,
              includeGlobal,
              taskState: currentTaskState,
              investigation: currentInvestigation,
              experience,
              root,
              env,
              hostInputs: currentHostInputs,
            }) === memoryRevision;
            // The code/filesystem revision is a separate cache key input. It
            // must be re-read at publication time as well, otherwise a source
            // change during a long build could publish under the old digest.
            const codeCurrent = deliveryCodeRevision(root, codeRevisionBase) === codeRevision;
            return inputsCurrent && codeCurrent;
          } catch {
            return false;
          }
        },
        suppressDuplicate: false,
      });
      if (cached.value === null) throw cached.error ?? new Error("DELIVERY_CONTEXT_UNAVAILABLE");
      result = cached.value;
      deliveryStatus = persistentHit && cached.status === "hit" ? "persistent-hit" : (deliveryStatus || cached.status);
      // Only a successful build for the requested key may replace persistent
      // state. This hook does not opt into stale-if-error delivery.
      if (persistent !== null && cached.value !== null && (cached.status === "miss" || cached.status === "refresh")) {
        try { persistent.put(key, JSON.stringify(cached.value)); } catch { /* persistent cache is advisory */ }
      }
      if (persistent !== null && deliveryStatus === "persistent-corrupt") {
        try { persistent.put(key, JSON.stringify(result)); } catch { /* persistent cache is advisory */ }
      }
      const dependencyStore = causalPrimary ?? cacheStore;
      const dependencyRegistered = registerContextCacheEntry(dependencyStore, key, cached.keyHash, result, includeGlobal, stageRevision);
      const cacheState: MemoryDeliveryCacheState =
        deliveryStatus === "miss" || deliveryStatus === "persistent-corrupt" ? "cold"
          : deliveryStatus === "refresh" ? "refresh"
            : deliveryStatus === "stale-if-error" ? "stale_if_error"
              : deliveryStatus === "disabled" ? "bypass"
                : "warm";
      deliveryTrace = {
        cacheState,
        memoryRevision: key.memoryRevision,
        codeRevision: key.codeRevision,
        policyRevision: key.lifecyclePolicy,
        contextBudget: key.modelContextBudget,
        contextChars: result.context.length,
        selectedRecords: result.included_ids.length,
        excludedRecords: Math.max(0, result.diagnostics.length - result.included_ids.length),
        contextBuildMs: traceDuration(),
        invalidation: "none",
        // The hook can serialize context for the host, but it receives no
        // acknowledgement that the host accepted or forwarded it.
        hostStatus: "NOT_MEASURED",
        stageStatuses: {
          prompt: "SUCCEEDED",
          context_delivery: result.context.trim() === "" ? "NOT_APPLICABLE" : "UNKNOWN",
          retrieval: "UNKNOWN",
          ranking: "UNKNOWN",
          agent: "NOT_APPLICABLE",
          tool_execution: "NOT_APPLICABLE",
          experience_brain: "UNKNOWN",
          decision_trace: "NOT_APPLICABLE",
        },
      };
      if (dependencyRegistered && deliveryTrace !== undefined) deliveryTrace.invalidation = "dependency";
      if (env.BBDB_AUTO_CONTEXT_DIAGNOSTICS?.trim().toLowerCase() === "true") {
        process.stderr.write(`[BBDB_AUTO_CONTEXT_DELIVERY] status=${deliveryStatus} cache=${coordinator.stats().hits} miss=${coordinator.stats().misses}\n`);
      }
      }
    }
    if (input.event === "UserPromptSubmit") {
      try {
        rememberDynamicFocus({
          project,
          root,
          session_id: input.session_id,
          focus: input.prompt,
          taskState,
          activatedIds: result.included_ids,
        }, { stateDir: env.BBDB_DYNAMIC_CONTEXT_DIR });
      } catch { /* dynamic state is optional and must never affect prompt context */ }
    }
    // SessionStart is a read-only recovery hook.  It may render already
    // verified procedures, but must not create an execution sidecar merely as
    // a consequence of reading restored context.  UserPromptSubmit remains
    // the explicit activation boundary for procedural execution tracking.
    const boundSkills = input.event === "UserPromptSubmit"
      ? bindProceduralSkillExecutions([...new Set([...result.included_ids, ...taskSkillBindings(taskState)])], experience, {
        project,
        root,
        session_id: input.session_id,
        investigation,
        stateDir: env.BBDB_INVESTIGATION_DIR,
      })
      : 0;
    proceduralSkillDiagnostics(env, input.event, boundSkills);
    if (env.BBDB_AUTO_CONTEXT_DIAGNOSTICS?.trim().toLowerCase() === "true") {
      const summary = new Map<string, number>();
      for (const item of result.diagnostics) {
        const key = `${item.source}:${item.included ? "included" : item.reason}`;
        summary.set(key, (summary.get(key) ?? 0) + 1);
      }
      const detail = [...summary].slice(0, 24).map(([key, count]) => `${key}=${count}`).join(" ");
      const task = taskState === null ? "none" : `${taskState.freshness}:${taskState.state.id}`;
      const source = input.event === "SessionStart" ? ` source=${input.source}` : "";
      const policy = input.event === "SessionStart" && !shouldLoadTaskState ? " task_policy=baseline_only" : "";
      process.stderr.write(`[BBDB_AUTO_CONTEXT] event=${input.event}${source}${policy} db=${db === null ? "unavailable" : "ready"} task=${task} chars=${result.budget.used_chars}/${result.budget.max_chars} records=${result.included_ids.length}/${result.budget.max_records}${detail ? ` ${detail}` : ""}\n`);
    }
    const resultLimit = input.event === "SessionStart"
      ? integerEnv(env, "BBDB_AUTO_CONTEXT_SESSION_START_MAX_CHARS", SESSION_START_DEFAULT_MAX_CHARS, 512, 12_000)
      : integerEnv(env, "BBDB_AUTO_CONTEXT_MAX_CHARS", AUTO_CONTEXT_DEFAULT_MAX_CHARS, 512, 16_000);
    const brainTask = input.event === "UserPromptSubmit"
      ? input.prompt
      : taskState?.state.objective ?? "Resume the current task from the saved checkpoint.";
    currentRevision ??= currentGitRevision(root);
    const brain = experienceBrainContext({ task: brainTask, project, root, taskState, investigation, experience, db, primaryDbPath: databasePath, coordinationSignals: coordinationFeedResult.brainSignals, sharedSignalPresent: coordinationFeedResult.brainSignals.length > 0, currentRevision, session_id: input.session_id, ...(input.event === "UserPromptSubmit" && input.turn_id !== undefined ? { turn_id: input.turn_id } : {}), ...(input.event === "UserPromptSubmit" && input.agent_id !== undefined ? { agent_id: input.agent_id } : {}), onRecommendation: (recommendation) => { latestRecommendationId = recommendation.recommendation_id; } }, env);
    // Retrieval and checkpoint context are the critical delivery path.  A
    // project-shared coordination/experience feed is advisory and may grow
    // after the first lifecycle event, so keep its share bounded on prompt
    // delivery instead of truncating the memory record that the hook must
    // preserve for the current turn.
    const delivered = appendExperienceBrainContext(
      result.context,
      brain,
      sharedFeed,
      resultLimit,
      input.event === "UserPromptSubmit" ? 0.20 : 0.55,
    );
    const components: HookComponentTrace[] = [
      { componentId: "memory.context", operation: input.event === "SessionStart" ? "session_start_context" : "automatic_context", status: result.included_ids.length > 0 ? "SUCCEEDED" : "SKIPPED", outputCount: result.included_ids.length, contextSize: delivered.length, reason: result.included_ids.length === 0 ? "no_context_selected" : null },
    ];
    if (brain !== "") components.push({ componentId: "intelligence.experience-brain", operation: "recommendation_context", status: "SUCCEEDED", outputCount: latestRecommendationId === undefined ? 0 : 1, contextSize: brain.length, reason: null });
    recordHookRuntimeTrace(input, databasePath, "SUCCEEDED", delivered.length, null, env, traceDuration(), components, deliveryTrace, agentRunId);
    return delivered;
  } catch (error) {
    if (env.BBDB_AUTO_CONTEXT_DIAGNOSTICS?.trim().toLowerCase() === "true") {
      const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code ?? "") : "";
      process.stderr.write(`[BBDB_AUTO_CONTEXT] unavailable${code ? ` code=${code}` : ""}\n`);
    }
    recordHookRuntimeTrace(input, databasePath, "FAILED", 0, "hook_execution_failed", env, traceDuration(), [], undefined, agentRunId);
    return "";
  } finally {
    experience?.close();
    try { causalPrimary?.close(); } catch { /* fail-open hook cleanup */ }
    try { cacheStore?.close(); } catch { /* fail-open hook cleanup */ }
    try { db?.close(); } catch { /* fail-open hook cleanup */ }
    try { snapshot?.cleanup?.(); } catch { /* fail-open hook cleanup */ }
  }
}

/**
 * Public hook boundary with optional shared telemetry. The observer is
 * deliberately optional so existing Codex hook callers retain identical
 * behavior and telemetry remains fail-open. The internal hook owns all of the
 * existing early returns and cleanup; this wrapper closes the single lifecycle
 * span for success, failure, or cancellation without changing its result.
 */
export function runCodexContextHook(
  input: CodexHookInput,
  env: Record<string, string | undefined> = process.env,
  databasePathOverride?: string,
  processIdentity?: HookProcessIdentityResult,
  recoveryBindings?: CodexRecoveryHookBindings,
  observability?: ObservabilityRuntime,
): string {
  let span: SpanHandle | undefined;
  try {
    span = observability?.startSpan("codex.hook", {
      attributes: {
        component: "codex-hook",
        operation: input.event,
        source: input.source,
      },
      context: {
        session_id: input.session_id,
        ...(input.turn_id === undefined ? {} : { request_id: input.turn_id }),
      },
    });
  } catch {
    span = undefined;
  }
  const started = process.hrtime.bigint();
  try {
    const invoke = (): string => runCodexContextHookInternal(input, env, databasePathOverride, processIdentity, recoveryBindings, observability);
    const result = observability !== undefined && span !== undefined
      ? observability.withContext(span.context, invoke)
      : invoke();
    span?.setAttributes({ result: result === "" ? "empty" : "delivered", output_bytes: Buffer.byteLength(result, "utf8") });
    span?.end("OK");
    try { observability?.recordMetric("bbdb.codex.hook.duration_ms", Number(process.hrtime.bigint() - started) / 1_000_000, "histogram", { event: input.event }); } catch { /* telemetry never blocks hooks */ }
    return result;
  } catch (error) {
    span?.recordError(error, "CODEX_HOOK_FAILED");
    span?.end("ERROR");
    try { observability?.recordMetric("bbdb.codex.hook.errors", 1, "counter", { event: input.event }); } catch { /* telemetry never blocks hooks */ }
    throw error;
  }
}

/**
 * Host-controlled Codex path for callers that own an App Server binding.
 *
 * The historical hook remains synchronous because that is the installed Codex
 * lifecycle contract. A caller that has a real App Server thread and transport
 * can use this explicit async boundary to retrieve from Memory Brain before
 * injecting context. With no binding the integration returns BLOCKED and the
 * legacy hook remains available to restore ordinary hook context.
 */
export async function runCodexHostControlledMemoryRuntime(
  options: CodexRuntimeIntegrationOptions,
): Promise<CodexRuntimeDeliveryResult> {
  return deliverCodexRuntimeContext(options);
}

export async function readHookStdin(maxBytes = 1_048_576): Promise<string | null> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > maxBytes) return null;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}
