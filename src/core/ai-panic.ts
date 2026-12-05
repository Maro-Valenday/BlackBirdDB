/**
 * AI Panic is BBDB's provider-neutral work coordination layer.
 *
 * The module deliberately owns a separate SQLite file.  The memory database
 * remains the durable knowledge plane; plans, leases, task results and
 * acceptance state are mutable control state and must not be mixed with it.
 * The core does not invent an agent runtime.  A host may inject the typed
 * dispatch adapter below; without one, dispatch is recorded as BLOCKED and no
 * task is claimed.  Plans, leases and caller messages never prove execution.
 */
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { existsSync, lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { assertTestDatabasePathAllowed, BlackBirdError, dbPathFromEnv } from "./store.ts";
import { guardDiagnosticPath } from "./diagnostic-isolation.ts";
import { canonicalJson, isPlainObject, sha256Hex } from "./text.ts";
import {
  CONTEXT_COMPILER_SCHEMA_VERSION,
  compileContext,
  contextStats,
  ensureContextSchema,
  getContext,
  type ContextCompilerInput,
} from "./context-compiler.ts";
import { hasTemporalKnowledgeSchema } from "./temporal-knowledge.ts";
import type { ObservabilityRuntime } from "./observability-runtime.ts";
import {
  EVIDENCE_LEDGER_SCHEMA_VERSION,
  EXECUTION_EVENT_TYPES,
  appendEvidence,
  appendExecutionEvent,
  ensureEvidenceSchema,
  evidenceStats,
  getEvidence,
  invalidateEvidence,
  invalidatePlanEvidence,
  listEvidence,
  listExecutionEvents,
  verifyEvidenceStatus,
  type EvidenceAppendInput,
  type ExecutionEventInput,
  type ExecutionEventType,
  type EvidenceStatus,
} from "./evidence-ledger.ts";
import { ADAPTIVE_ORCHESTRATION_SCHEMA_VERSION, ORCHESTRATION_STRATEGIES, recommendOrchestration } from "./adaptive-orchestration.ts";
import { OUTCOME_ANALYTICS_SCHEMA_VERSION, outcomeStats } from "./outcome-analytics.ts";
import { AI_PANIC_PROTOCOL_SCHEMA_VERSION, protocolDescriptor, protocolStats, validateProtocolContract } from "./universal-protocol.ts";
import {
  runAiPanicPreflight,
  unavailableAiPanicPreflight,
  type AiPanicPreflightResult,
} from "./ai-panic-preflight.ts";

export const AI_PANIC_DB_ENV = "BLACKBIRD_AI_PANIC_DB";
export const AI_PANIC_PROJECT_ENV = "BLACKBIRD_PROJECT";
export const DEFAULT_AI_PANIC_DB = "ai-panic.sqlite";
export const AI_PANIC_SCHEMA_VERSION = 3;
export const AI_PANIC_CONTEXT_SOURCES_MAX_BYTES = 20_000;

export const AI_PANIC_OPERATIONS = [
  "analyze_prompt", "create_plan", "revise_plan", "get_plan", "get_agent_profile", "claim_task",
  "report_progress", "submit_result", "get_gate", "record_verdict", "finalize_task", "stats",
  "compile_context", "get_context", "context_stats", "append_evidence", "get_evidence", "list_evidence",
  "list_execution_events", "verify_evidence_status", "invalidate_evidence", "evidence_stats", "protocol", "validate_protocol",
  "outcome_stats", "orchestrate", "dispatch_task", "verify_task", "integrate_task",
  "cancel_task", "reconcile_task", "recover_tasks",
  "presence_register", "presence_touch", "presence_list", "presence_end",
  "event_publish", "event_feed",
  "claim_acquire", "claim_renew", "claim_release", "claim_inspect", "claim_conflicts",
  "handoff_offer", "handoff_list", "handoff_accept", "handoff_decline", "handoff_complete", "handoff_return",
] as const;

export const TASK_STATUSES = ["PENDING", "READY", "RUNNING", "BLOCKED", "FAILED", "COMPLETED"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const PLAN_STATUSES = ["ACTIVE", "ACCEPTED", "CANCELLED"] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];
export const GATE_STATUSES = ["PASS", "NO_PASS", "BLOCKED", "INCONCLUSIVE"] as const;
export type GateStatus = (typeof GATE_STATUSES)[number];

export const TASK_EXECUTION_STATES = [
  "PLANNED", "DISPATCH_REQUESTED", "DISPATCH_BLOCKED", "ASSIGNED", "ACCEPTED", "EXECUTING",
  "RESULT_CLAIMED", "VERIFIED", "INTEGRATED", "FAILED", "UNKNOWN", "CANCEL_REQUESTED", "CANCELLED",
] as const;
export type TaskExecutionState = (typeof TASK_EXECUTION_STATES)[number];

export interface AgentDispatchRequest {
  dispatch_id: string;
  project: string;
  plan_id: string;
  task_id: string;
  agent_id: string;
  attempt: number;
  brief: Record<string, unknown>;
}

export interface AgentDispatchReceipt {
  accepted: boolean;
  executor_id?: string;
  started?: boolean;
  reason?: string;
  receipt_id?: string;
  /** Host identity and execution observations are optional for old adapters. */
  host?: string;
  session_id?: string;
  correlation_id?: string;
  preflight_id?: string;
  permissions_verified?: boolean;
  execution_state?: TaskExecutionState | "SUCCEEDED" | "INTERRUPTED";
  execution_outcome?: "succeeded" | "failed" | "interrupted" | "unknown";
  result_ref?: string;
  result_available?: boolean;
  completeness?: "complete" | "partial" | "unknown";
  timed_out?: boolean;
  changed_file_count?: number;
  /** Bounded paths observed in the host diff; never includes model text. */
  changed_files?: string[];
  observed_at?: string;
  started_at?: string;
  completed_at?: string;
}

export interface AgentCancellationRequest {
  dispatch_id: string;
  project: string;
  plan_id: string;
  task_id: string;
  agent_id: string;
  attempt: number;
  revision?: number;
  executor_id?: string | null;
  receipt_id?: string | null;
  host?: string | null;
  session_id?: string | null;
  correlation_id?: string | null;
  cancel_request_id: string;
  brief?: Record<string, unknown>;
}

export interface AgentCancellationReceipt {
  /** The host accepted the cancellation request, not proof that execution stopped. */
  requested: boolean;
  /** True only when the host response proves the session is no longer executing. */
  confirmed?: boolean;
  cancellation_id?: string;
  reason?: string;
  host?: string;
  session_id?: string;
  correlation_id?: string;
  execution_state?: TaskExecutionState | "SUCCEEDED" | "INTERRUPTED";
  execution_outcome?: "succeeded" | "failed" | "interrupted" | "cancelled" | "unknown";
  result_ref?: string;
  changed_file_count?: number;
  changed_files?: string[];
  observed_at?: string;
}

export interface AgentReconciliationRequest {
  dispatch_id: string;
  project: string;
  plan_id: string;
  task_id: string;
  agent_id: string;
  attempt: number;
  revision?: number;
  executor_id?: string | null;
  receipt_id?: string | null;
  host?: string | null;
  session_id?: string | null;
  correlation_id?: string | null;
  cancellation_requested?: boolean;
  brief?: Record<string, unknown>;
}

export interface AgentReconciliationReceipt {
  state: "running" | "completed" | "failed" | "cancelled" | "not_found" | "unknown";
  execution_state: TaskExecutionState;
  execution_outcome: "succeeded" | "failed" | "interrupted" | "cancelled" | "unknown";
  reason?: string;
  host?: string;
  session_id?: string;
  correlation_id?: string;
  result_ref?: string;
  result_available?: boolean;
  completeness?: "complete" | "partial" | "unknown";
  changed_file_count?: number;
  changed_files?: string[];
  messages_available?: boolean;
  diff_available?: boolean;
  observed_at?: string;
  started_at?: string;
  completed_at?: string;
}

export interface AgentVerificationRequest {
  dispatch_id: string;
  project: string;
  plan_id: string;
  task_id: string;
  agent_id: string;
  result_hash: string;
  executor_id?: string | null;
  receipt_id?: string | null;
  host?: string | null;
  session_id?: string | null;
  revision?: number;
  brief?: Record<string, unknown>;
}

export interface AgentVerificationReceipt {
  verified: boolean;
  verification_id?: string;
  /** Canonical hash of the execution root, emitted only by the registered local BAE adapter. */
  execution_root_key?: string;
  reason?: string;
  command?: string;
  exit_code?: number;
  duration_ms?: number;
  environment_id?: string;
  artifact_ref?: string;
  observed_at?: string;
  /** Counts of recommendations carried by the preflight; these are not executed-test claims. */
  planned_check_count?: number;
  planned_test_count?: number;
}

export interface AgentIntegrationReceipt {
  integrated: boolean;
  integration_id?: string;
  reason?: string;
  artifact_ref?: string;
  changed_file_count?: number;
  out_of_scope_count?: number;
  observed_at?: string;
  preflight_id?: string;
  impact_candidate_count?: number;
  impact_match_count?: number;
}

/**
 * Optional host boundary.  It is intentionally synchronous because the MCP
 * server is synchronous; an async host must expose a small synchronous receipt
 * bridge and then call the normal claim/result operations when work arrives.
 */
export interface AgentDispatchAdapter {
  dispatch(request: AgentDispatchRequest): AgentDispatchReceipt;
  cancel?(request: AgentCancellationRequest): AgentCancellationReceipt;
  reconcile?(request: AgentReconciliationRequest): AgentReconciliationReceipt;
  verify?(request: AgentVerificationRequest): AgentVerificationReceipt;
  integrate?(request: AgentVerificationRequest): AgentIntegrationReceipt;
}

const MAX_PROMPT_CHARS = 20_000;
const MAX_FIELD_CHARS = 4_000;
const MAX_RESULT_CHARS = 30_000;
const MAX_ARRAY_ITEMS = 32;
const MAX_TASKS = 32;
const MAX_LEASE_SECONDS = 86_400;
const MAX_ATTEMPTS = 3;

export interface AiPanicStore {
  db: DatabaseSyncType;
  path: string;
  storage?: "primary" | "separate_sqlite";
  dispatcher?: AgentDispatchAdapter;
  close(): void;
  isOpen(): boolean;
}

export interface PromptRequirement {
  id: string;
  kind: "deliverable" | "acceptance" | "constraint";
  text: string;
  source: "prompt" | "caller";
  task_ids: string[];
  acceptance_ids: string[];
}

export interface PromptTaskNode {
  id: string;
  title: string;
  description: string;
  depends_on: string[];
  owner_role: string;
  file_scope: string[];
  acceptance_ids: string[];
}

export interface PromptAnalysis {
  schema_version: 1;
  analysis_id: string;
  prompt_hash: string;
  source_prompt: string;
  project: string;
  intent: string;
  deliverables: string[];
  acceptance_criteria: string[];
  constraints: string[];
  current_state: string;
  dependencies: string[];
  risks: string[];
  task_graph: PromptTaskNode[];
  required_specializations: string[];
  verification_plan: string[];
  resource_plan: {
    estimated_tasks: number;
    parallelizable_groups: string[][];
    estimated_cost: "low" | "medium" | "high";
    host_execution: "external_orchestrator" | "sequential_client";
  };
  uncertainties: string[];
  requirements: PromptRequirement[];
  context_sources: Record<string, unknown>;
  /** Deterministic routing mode used to balance delegation cost and risk. */
  complexity?: "trivial" | "small" | "medium" | "large";
  delegation_policy?: {
    mode: "DIRECT_ALLOWED" | "SPECIALIST_REQUIRED";
    rationale: string;
    candidate_roles: string[];
    independent_review_required: boolean;
  };
}

export interface AnalyzePromptInput {
  prompt: string;
  project: string;
  current_state?: string;
  deliverables?: string[];
  acceptance_criteria?: string[];
  constraints?: string[];
  /** Optional caller-declared implementation scope; defaults remain compatible. */
  file_scope?: string[];
  context_sources?: Record<string, unknown>;
}

export interface RoleProfile {
  agent_id: string;
  name: string;
  description: string;
  specialization: string;
  system_instruction: string;
  prompt_version: string;
  prompt_hash: string;
  input_contract: Record<string, unknown>;
  result_contract: Record<string, unknown>;
  allowed_tools: string[];
  access_scope: string[];
  forbidden_actions: string[];
  readiness_checks: string[];
}

export interface CreatePlanInput {
  analysis_id: string;
  project: string;
  idempotency_key?: string;
}

export interface RevisePlanInput {
  plan_id: string;
  analysis_id: string;
  project: string;
  reason: string;
  idempotency_key?: string;
}

export interface TaskClaimInput {
  plan_id: string;
  agent_id: string;
  task_id?: string;
  prompt_hash?: string;
  lease_seconds?: number;
  idempotency_key?: string;
}

export interface DispatchTaskInput {
  plan_id: string;
  task_id: string;
  agent_id?: string;
  prompt_hash?: string;
  idempotency_key?: string;
  /** Explicit project root enables the read-only Codebase Map preflight. */
  root?: string;
  /** Optional exact symbols supplied by the caller; never inferred by an LLM. */
  target_symbols?: string[];
  /** Optional concrete relative paths supplied by the caller. */
  target_paths?: string[];
  /** Optional derived-cache location for isolated callers and fixtures. */
  cache_dir?: string;
}

export interface VerifyTaskInput {
  plan_id: string;
  task_id: string;
  agent_id?: string;
  idempotency_key?: string;
}

export interface CancelTaskInput {
  plan_id: string;
  task_id: string;
  revision?: number;
  root?: string;
  idempotency_key?: string;
}

export interface ReconcileTaskInput {
  plan_id: string;
  task_id: string;
  revision?: number;
  root?: string;
  idempotency_key?: string;
}

export interface RecoverTasksInput {
  plan_id?: string;
  task_id?: string;
  limit?: number;
}

export interface ProgressInput {
  plan_id: string;
  task_id: string;
  agent_id: string;
  status: TaskStatus;
  message?: string;
  blocked_reason?: string;
  expected_revision?: number;
  /** Fencing token returned by claim_task. Prevents a stale same-agent lease from mutating a re-claimed task. */
  expected_task_revision?: number;
  idempotency_key?: string;
}

export interface ResultInput {
  plan_id: string;
  task_id: string;
  agent_id: string;
  result: Record<string, unknown>;
  checks?: string[];
  changed_files?: string[];
  expected_revision?: number;
  /** Fencing token returned by claim_task. Prevents a stale same-agent lease from submitting a result. */
  expected_task_revision?: number;
  idempotency_key?: string;
}

export interface VerdictInput {
  plan_id: string;
  analyzer_id: string;
  analyzer_version: string;
  verdict: GateStatus;
  criteria: string[];
  tests: string[];
  result_id: string;
  result_version: string;
  evidence: string;
  /** Dispatch receipt that proves the independent acceptance task was integrated. */
  dispatch_id?: string;
  remarks?: string[];
  idempotency_key?: string;
}

interface StoredTask {
  id: string;
  plan_id: string;
  node_id: string;
  title: string;
  description: string;
  owner_role: string;
  status: TaskStatus;
  dependencies: string[];
  file_scope: string[];
  acceptance: string[];
  attempt: number;
  claimed_by: string | null;
  lease_until: string | null;
  revision: number;
  result: Record<string, unknown> | null;
  checks: string[];
  changed_files: string[];
  error: Record<string, unknown> | null;
  updated_at: string;
}

interface StoredPlan {
  id: string;
  project: string;
  analysis_id: string;
  status: PlanStatus;
  revision: number;
  created_at: string;
  updated_at: string;
}

interface StoredDispatch {
  dispatch_id: string;
  project: string;
  plan_id: string;
  task_id: string;
  agent_id: string;
  attempt: number;
  state: TaskExecutionState;
  brief: Record<string, unknown>;
  brief_hash: string;
  plan_revision: number;
  executor_id: string | null;
  receipt_id: string | null;
  host: string | null;
  session_id: string | null;
  correlation_id: string | null;
  cancel_request_id: string | null;
  cancel_requested_at: string | null;
  result_hash: string | null;
  verification_id: string | null;
  integration_id: string | null;
  reason: string | null;
  created_at: string;
  updated_at: string;
}

function panicError(code: string, message: string, details: Record<string, unknown> = {}): never {
  throw new BlackBirdError(code, message, details);
}

function text(value: unknown, field: string, max = MAX_FIELD_CHARS, required = false): string | undefined {
  if (value === undefined || value === null) {
    if (required) panicError("AI_PANIC_ARGUMENT_INVALID", field + " is required", { field });
    return undefined;
  }
  if (typeof value !== "string" || value.trim() === "") panicError("AI_PANIC_ARGUMENT_INVALID", field + " must be a non-empty string", { field });
  const result = value.trim();
  if (Array.from(result).length > max) panicError("AI_PANIC_ARGUMENT_INVALID", field + " exceeds " + max + " characters", { field, max });
  return result;
}

function stringList(value: unknown, field: string, maxItems = MAX_ARRAY_ITEMS, maxChars = MAX_FIELD_CHARS): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > maxItems) panicError("AI_PANIC_ARGUMENT_INVALID", field + " must be an array of at most " + maxItems + " strings", { field, maxItems });
  const result = value.map((item, index) => text(item, field + "[" + index + "]", maxChars, true) as string);
  return [...new Set(result)];
}

function jsonSize(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function boundedContextSources(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) panicError("AI_PANIC_ARGUMENT_INVALID", "context_sources must be a JSON object", { field: "context_sources" });
  let size: number;
  try {
    size = jsonSize(value);
  } catch {
    panicError("AI_PANIC_ARGUMENT_INVALID", "context_sources must be JSON serializable", { field: "context_sources" });
  }
  if (size > AI_PANIC_CONTEXT_SOURCES_MAX_BYTES) panicError("AI_PANIC_ARGUMENT_INVALID", `context_sources must be no larger than ${AI_PANIC_CONTEXT_SOURCES_MAX_BYTES} bytes`, { field: "context_sources", max_bytes: AI_PANIC_CONTEXT_SOURCES_MAX_BYTES, actual_bytes: size });
  return structuredClone(value) as Record<string, unknown>;
}

function nowIso(): string {
  return new Date().toISOString();
}

function uuid(prefix: string): string {
  return prefix + "_" + randomUUID().replace(/-/g, "").slice(0, 20);
}

function canonicalPath(path: string): string {
  try { return realpathSync.native(path); } catch { return resolve(path); }
}

function samePath(left: string, right: string): boolean {
  const a = canonicalPath(left);
  const b = canonicalPath(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function fileIdentity(path: string): string | null {
  try {
    const stat = statSync(path);
    const dev = Number(stat.dev), ino = Number(stat.ino);
    return Number.isFinite(dev) && Number.isFinite(ino) && (dev !== 0 || ino !== 0) ? `${dev}:${ino}` : null;
  } catch { return null; }
}

function isExactPrimaryPath(path: string, primary: string): boolean {
  if (!samePath(path, primary)) return false;
  const pathIdentity = fileIdentity(path), primaryIdentity = fileIdentity(primary);
  return pathIdentity === null || primaryIdentity === null || pathIdentity === primaryIdentity;
}

function resolveAiPanicPath(options: { path?: string; env?: Record<string, string | undefined>; cwd?: string; allowPrimary?: boolean } = {}): string {
  const env = options.env ?? process.env;
  const raw = options.path ?? env[AI_PANIC_DB_ENV] ?? join(env.LOCALAPPDATA ?? env.XDG_DATA_HOME ?? env.XDG_CACHE_HOME ?? resolve("."), "blackbird-db-cluster", DEFAULT_AI_PANIC_DB);
  const path = isAbsolute(raw) ? resolve(raw) : resolve(options.cwd ?? process.cwd(), raw);
  const primary = dbPathFromEnv(env, options.cwd ?? process.cwd());
  const primaryAlias = samePath(path, primary) || (fileIdentity(path) !== null && fileIdentity(path) === fileIdentity(primary));
  if (primaryAlias && !(options.allowPrimary === true && isExactPrimaryPath(path, primary))) panicError("AI_PANIC_DB_PRIMARY_FORBIDDEN", "AI Panic state must use a database separate from BLACKBIRD_DB", { path, primary });
  if (existsSync(path)) {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile()) panicError("AI_PANIC_DB_INVALID", "AI Panic database must be a regular local file", { path });
  }
  guardDiagnosticPath({ env, path });
  return path;
}

function createSchema(db: DatabaseSyncType): void { assertSupportedAiPanicSchema(db);
  db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  db.exec([
    "CREATE TABLE IF NOT EXISTS ai_panic_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
    "CREATE TABLE IF NOT EXISTS ai_panic_analyses (analysis_id TEXT PRIMARY KEY, project TEXT NOT NULL, prompt_hash TEXT NOT NULL, analysis_json TEXT NOT NULL, created_at TEXT NOT NULL);",
    "CREATE INDEX IF NOT EXISTS ai_panic_analyses_project ON ai_panic_analyses(project, created_at);",
    "CREATE TABLE IF NOT EXISTS ai_panic_plans (plan_id TEXT PRIMARY KEY, project TEXT NOT NULL, analysis_id TEXT NOT NULL REFERENCES ai_panic_analyses(analysis_id), status TEXT NOT NULL, revision INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);",
    "CREATE INDEX IF NOT EXISTS ai_panic_plans_project ON ai_panic_plans(project, updated_at);",
    "CREATE TABLE IF NOT EXISTS ai_panic_tasks (task_id TEXT PRIMARY KEY, plan_id TEXT NOT NULL REFERENCES ai_panic_plans(plan_id) ON DELETE CASCADE, node_id TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL, owner_role TEXT NOT NULL, status TEXT NOT NULL, dependencies_json TEXT NOT NULL, file_scope_json TEXT NOT NULL, acceptance_json TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 0, claimed_by TEXT, lease_until TEXT, revision INTEGER NOT NULL DEFAULT 0, result_json TEXT, checks_json TEXT NOT NULL DEFAULT '[]', changed_files_json TEXT NOT NULL DEFAULT '[]', error_json TEXT, updated_at TEXT NOT NULL, UNIQUE(plan_id, node_id));",
    "CREATE INDEX IF NOT EXISTS ai_panic_tasks_plan_status ON ai_panic_tasks(plan_id, status);",
    "CREATE TABLE IF NOT EXISTS ai_panic_dispatches (dispatch_id TEXT PRIMARY KEY, project TEXT NOT NULL, plan_id TEXT NOT NULL REFERENCES ai_panic_plans(plan_id) ON DELETE CASCADE, task_id TEXT NOT NULL REFERENCES ai_panic_tasks(task_id) ON DELETE CASCADE, agent_id TEXT NOT NULL, attempt INTEGER NOT NULL, state TEXT NOT NULL, brief_json TEXT NOT NULL, brief_hash TEXT NOT NULL, plan_revision INTEGER NOT NULL DEFAULT 0, executor_id TEXT, receipt_id TEXT, host TEXT, session_id TEXT, correlation_id TEXT, cancel_request_id TEXT, cancel_requested_at TEXT, result_hash TEXT, verification_id TEXT, integration_id TEXT, reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(plan_id, task_id, attempt));",
    "CREATE INDEX IF NOT EXISTS ai_panic_dispatches_task ON ai_panic_dispatches(project, plan_id, task_id, attempt);",
    "CREATE TABLE IF NOT EXISTS ai_panic_locks (resource_key TEXT PRIMARY KEY, plan_id TEXT NOT NULL REFERENCES ai_panic_plans(plan_id) ON DELETE CASCADE, task_id TEXT NOT NULL REFERENCES ai_panic_tasks(task_id) ON DELETE CASCADE, owner TEXT NOT NULL, claimed_at TEXT NOT NULL);",
    "CREATE TABLE IF NOT EXISTS ai_panic_events (event_key TEXT PRIMARY KEY, plan_id TEXT, operation TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL);",
    "CREATE TABLE IF NOT EXISTS ai_panic_gates (plan_id TEXT PRIMARY KEY REFERENCES ai_panic_plans(plan_id) ON DELETE CASCADE, status TEXT NOT NULL, plan_revision INTEGER NOT NULL, analyzer_id TEXT, analyzer_version TEXT, criteria_json TEXT NOT NULL, tests_json TEXT NOT NULL, result_id TEXT, result_version TEXT, evidence TEXT, remarks_json TEXT NOT NULL DEFAULT '[]', verdict_hash TEXT, updated_at TEXT NOT NULL);",
    "CREATE TABLE IF NOT EXISTS ai_panic_plan_links (plan_id TEXT PRIMARY KEY REFERENCES ai_panic_plans(plan_id) ON DELETE CASCADE, supersedes_plan_id TEXT NOT NULL REFERENCES ai_panic_plans(plan_id), reason TEXT NOT NULL, created_at TEXT NOT NULL);",
    "CREATE TABLE IF NOT EXISTS ai_panic_orchestration (plan_id TEXT PRIMARY KEY REFERENCES ai_panic_plans(plan_id) ON DELETE CASCADE, strategy TEXT NOT NULL, recommendation_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);",
    "CREATE TABLE IF NOT EXISTS ai_panic_preflights (preflight_id TEXT PRIMARY KEY, project TEXT NOT NULL, plan_id TEXT NOT NULL REFERENCES ai_panic_plans(plan_id) ON DELETE CASCADE, task_id TEXT NOT NULL REFERENCES ai_panic_tasks(task_id) ON DELETE CASCADE, revision INTEGER NOT NULL, root TEXT NOT NULL, input_hash TEXT NOT NULL, preflight_json TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(project, plan_id, task_id, revision, input_hash));",
    "CREATE INDEX IF NOT EXISTS ai_panic_preflights_task ON ai_panic_preflights(project, plan_id, task_id, revision, created_at);",
  ].join("\n"));
  const dispatchColumns = new Set((db.prepare("PRAGMA table_info(ai_panic_dispatches)").all() as Array<{ name?: unknown }>).map((row) => String(row.name)));
  const migrations: Array<[string, string]> = [
    ["plan_revision", "ALTER TABLE ai_panic_dispatches ADD COLUMN plan_revision INTEGER NOT NULL DEFAULT 0"],
    ["host", "ALTER TABLE ai_panic_dispatches ADD COLUMN host TEXT"],
    ["session_id", "ALTER TABLE ai_panic_dispatches ADD COLUMN session_id TEXT"],
    ["correlation_id", "ALTER TABLE ai_panic_dispatches ADD COLUMN correlation_id TEXT"],
    ["cancel_request_id", "ALTER TABLE ai_panic_dispatches ADD COLUMN cancel_request_id TEXT"],
    ["cancel_requested_at", "ALTER TABLE ai_panic_dispatches ADD COLUMN cancel_requested_at TEXT"],
  ];
  for (const [column, sql] of migrations) if (!dispatchColumns.has(column)) db.exec(sql);
  db.exec("UPDATE ai_panic_dispatches SET plan_revision=COALESCE(NULLIF(plan_revision,0),(SELECT revision FROM ai_panic_plans WHERE plan_id=ai_panic_dispatches.plan_id),0) WHERE plan_revision=0");
  db.exec("INSERT OR REPLACE INTO ai_panic_meta(key, value) VALUES ('schema_version', '" + AI_PANIC_SCHEMA_VERSION + "');");
  ensureContextSchema(db);
  ensureEvidenceSchema(db);
}

export function openAiPanicStore(options: { path?: string; env?: Record<string, string | undefined>; cwd?: string; dispatcher?: AgentDispatchAdapter; allowPrimary?: boolean } = {}): AiPanicStore {
  const path = resolveAiPanicPath(options);
  assertTestDatabasePathAllowed(path, options.env ?? process.env);
  const sharedPrimary = options.allowPrimary === true && isExactPrimaryPath(path, dbPathFromEnv(options.env ?? process.env, options.cwd ?? process.cwd()));
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    if (sharedPrimary) {
      const version = db.prepare("SELECT 1 FROM schema_migrations WHERE version=17").get();
      const required = ["ai_panic_meta", "ai_panic_plans", "ai_panic_tasks", "ai_panic_dispatches", "ai_panic_context_packages", "ai_panic_evidence", "ai_panic_evidence_history"];
      const missing = required.filter((table) => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) === undefined);
      if (version === undefined || missing.length > 0) panicError("AI_PANIC_PRIMARY_SCHEMA_REQUIRED", "the primary database is missing migration V17 unified AI Panic tables", { missing });
      db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    } else createSchema(db);
  } catch (error) {
    try { db.close(); } catch { /* preserve schema failure */ }
    throw error;
  }
  let open = true;
  return {
    db,
    path,
    storage: sharedPrimary ? "primary" : "separate_sqlite",
    dispatcher: options.dispatcher,
    isOpen: () => open,
    close(): void { if (open) { open = false; db.close(); } },
  };
}

function withTransaction<T>(db: DatabaseSyncType, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* preserve original error */ }
    throw error;
  }
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string") return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

function rowPlan(row: Record<string, unknown>): StoredPlan {
  return {
    id: String(row.plan_id), project: String(row.project), analysis_id: String(row.analysis_id),
    status: String(row.status) as PlanStatus, revision: Number(row.revision), created_at: String(row.created_at), updated_at: String(row.updated_at),
  };
}

function rowTask(row: Record<string, unknown>): StoredTask {
  return {
    id: String(row.task_id), plan_id: String(row.plan_id), node_id: String(row.node_id), title: String(row.title), description: String(row.description), owner_role: String(row.owner_role),
    status: String(row.status) as TaskStatus, dependencies: parseJson<string[]>(row.dependencies_json, []), file_scope: parseJson<string[]>(row.file_scope_json, []), acceptance: parseJson<string[]>(row.acceptance_json, []),
    attempt: Number(row.attempt), claimed_by: row.claimed_by === null ? null : String(row.claimed_by), lease_until: row.lease_until === null ? null : String(row.lease_until), revision: Number(row.revision),
    result: row.result_json === null ? null : parseJson<Record<string, unknown>>(row.result_json, {}), checks: parseJson<string[]>(row.checks_json, []), changed_files: parseJson<string[]>(row.changed_files_json, []), error: row.error_json === null ? null : parseJson<Record<string, unknown>>(row.error_json, {}), updated_at: String(row.updated_at),
  };
}

function rowDispatch(row: Record<string, unknown>): StoredDispatch {
  return {
    dispatch_id: String(row.dispatch_id), project: String(row.project), plan_id: String(row.plan_id), task_id: String(row.task_id),
    agent_id: String(row.agent_id), attempt: Number(row.attempt), state: String(row.state) as TaskExecutionState,
    brief: parseJson<Record<string, unknown>>(row.brief_json, {}), brief_hash: String(row.brief_hash), plan_revision: Number(row.plan_revision ?? 0),
    executor_id: row.executor_id === null ? null : String(row.executor_id), receipt_id: row.receipt_id === null ? null : String(row.receipt_id),
    host: row.host === null || row.host === undefined ? null : String(row.host),
    session_id: row.session_id === null || row.session_id === undefined ? null : String(row.session_id),
    correlation_id: row.correlation_id === null || row.correlation_id === undefined ? null : String(row.correlation_id),
    cancel_request_id: row.cancel_request_id === null || row.cancel_request_id === undefined ? null : String(row.cancel_request_id),
    cancel_requested_at: row.cancel_requested_at === null || row.cancel_requested_at === undefined ? null : String(row.cancel_requested_at),
    result_hash: row.result_hash === null ? null : String(row.result_hash), verification_id: row.verification_id === null ? null : String(row.verification_id),
    integration_id: row.integration_id === null ? null : String(row.integration_id), reason: row.reason === null ? null : String(row.reason),
    created_at: String(row.created_at), updated_at: String(row.updated_at),
  };
}

function publicTask(task: StoredTask): Record<string, unknown> {
  return {
    task_id: task.id, plan_id: task.plan_id, node_id: task.node_id, title: task.title, description: task.description, owner_role: task.owner_role,
    status: task.status, dependencies: task.dependencies, file_scope: task.file_scope, acceptance: task.acceptance, attempt: task.attempt,
    claimed_by: task.claimed_by, lease_until: task.lease_until, revision: task.revision, result: task.result, checks: task.checks, changed_files: task.changed_files, error: task.error, updated_at: task.updated_at,
  };
}

function publicTaskWithExecution(db: DatabaseSyncType, task: StoredTask): Record<string, unknown> {
  return { ...publicTask(task), execution: executionProjection(db, task.id) };
}

function planRow(db: DatabaseSyncType, planId: string): StoredPlan {
  const row = db.prepare("SELECT * FROM ai_panic_plans WHERE plan_id=?").get(planId) as Record<string, unknown> | undefined;
  if (row === undefined) panicError("AI_PANIC_PLAN_NOT_FOUND", "no AI Panic plan " + planId + " exists", { plan_id: planId });
  return rowPlan(row);
}

function analysisRow(db: DatabaseSyncType, analysisId: string): PromptAnalysis {
  const row = db.prepare("SELECT analysis_json FROM ai_panic_analyses WHERE analysis_id=?").get(analysisId) as { analysis_json?: unknown } | undefined;
  if (row === undefined) panicError("AI_PANIC_ANALYSIS_NOT_FOUND", "no AI Panic analysis " + analysisId + " exists", { analysis_id: analysisId });
  const analysis = parseJson<PromptAnalysis>(row.analysis_json, {} as PromptAnalysis);
  validateAnalysis(analysis);
  return analysis;
}

function taskRows(db: DatabaseSyncType, planId: string): StoredTask[] {
  return (db.prepare("SELECT * FROM ai_panic_tasks WHERE plan_id=? ORDER BY rowid").all(planId) as Array<Record<string, unknown>>).map(rowTask);
}

function latestDispatch(db: DatabaseSyncType, taskId: string): StoredDispatch | null {
  const row = db.prepare("SELECT * FROM ai_panic_dispatches WHERE task_id=? ORDER BY attempt DESC,created_at DESC LIMIT 1").get(taskId) as Record<string, unknown> | undefined;
  return row === undefined ? null : rowDispatch(row);
}

function executionProjection(db: DatabaseSyncType, taskId: string): Record<string, unknown> {
  const dispatch = latestDispatch(db, taskId);
  if (dispatch === null) return { state: "PLANNED", dispatch_id: null, attempt: 0, proof: "NOT_MEASURED" };
  return {
    state: dispatch.state, dispatch_id: dispatch.dispatch_id, attempt: dispatch.attempt, agent_id: dispatch.agent_id,
    brief_hash: dispatch.brief_hash, plan_revision: dispatch.plan_revision, executor_id: dispatch.executor_id, receipt_id: dispatch.receipt_id,
    host: dispatch.host, session_id: dispatch.session_id, correlation_id: dispatch.correlation_id,
    cancel_request_id: dispatch.cancel_request_id, cancel_requested_at: dispatch.cancel_requested_at,
    result_hash: dispatch.result_hash, verification_id: dispatch.verification_id, integration_id: dispatch.integration_id,
    reason: dispatch.reason, proof: ["VERIFIED", "INTEGRATED"].includes(dispatch.state) ? "REGISTERED_MECHANISM" : "CLAIMED",
    updated_at: dispatch.updated_at,
  };
}

const AI_PANIC_CONTEXT_SUMMARY = "AI Panic coordinates requirements, task DAGs, specialist execution, evidence and independent acceptance. Planning, leases and caller messages do not prove execution.";

function preflightBrief(preflight: AiPanicPreflightResult): Record<string, unknown> {
  return {
    schema_version: preflight.schema_version,
    preflight_id: preflight.preflight_id,
    status: preflight.status,
    project: preflight.project,
    root: preflight.root,
    revision: preflight.revision,
    targets: preflight.targets,
    map: preflight.map,
    confirmed_impact: preflight.confirmed_impact,
    related_modules: preflight.related_modules,
    impact_candidates: preflight.impact_candidates,
    verification_candidates: preflight.verification_candidates,
    unresolved: preflight.unresolved,
    authorized_scope: preflight.authorized_scope,
    limits: preflight.limits,
    warnings: preflight.warnings,
    limitations: preflight.limitations,
    evidence: preflight.evidence,
  };
}

function persistCodebasePreflight(store: AiPanicStore, plan: StoredPlan, task: StoredTask, preflight: AiPanicPreflightResult): AiPanicPreflightResult {
  // A retry at the same revision rechecks the source fingerprint through the
  // existing Codebase Map freshness check.  Replace the derived snapshot so a
  // stale result cannot be presented as current merely because its input text
  // was identical.
  store.db.prepare("INSERT OR REPLACE INTO ai_panic_preflights(preflight_id,project,plan_id,task_id,revision,root,input_hash,preflight_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)")
    .run(preflight.preflight_id, plan.project, plan.id, task.id, preflight.revision, preflight.root, preflight.input_hash, JSON.stringify(preflight), nowIso());
  return preflight;
}

function taskBrief(plan: StoredPlan, task: StoredTask, analysis: PromptAnalysis, profile: RoleProfile, attempt = task.attempt + 1, preflight?: AiPanicPreflightResult): Record<string, unknown> {
  const requirements = analysis.requirements
    .filter((requirement) => requirement.task_ids.includes(task.node_id) || requirement.task_ids.includes(task.id))
    .map((requirement) => ({ id: requirement.id, kind: requirement.kind, text: requirement.text, source: requirement.source, acceptance_ids: requirement.acceptance_ids }));
  const role = profile.specialization === "overseer" ? "overseer" : profile.specialization === "independent-acceptance" ? "final_analyzer" : "specialist";
  const responsibilityBoundary = role === "overseer"
    ? "Coordinate requirements, dependencies and integration for this assigned coordination task; delegate substantive implementation and do not claim independent acceptance."
    : role === "final_analyzer"
      ? "Inspect the integrated result independently against the original requirements and return a verdict; do not modify source or accept your own work."
      : "Execute only this assigned specialist task, report evidence and blockers, and do not claim independent acceptance.";
  const base = {
    schema_version: 1,
    brief_id: `brief_${sha256Hex(canonicalJson({ plan_id: plan.id, task_id: task.id, revision: plan.revision, role: profile.agent_id })).slice(0, 24)}`,
    ai_panic_context: {
      definition: AI_PANIC_CONTEXT_SUMMARY,
      operating_model: "docs/AI-PANIC-OPERATING-MODEL.md",
      run_id: plan.id,
      role,
      assigned_role: profile.agent_id,
      responsibility_boundary: responsibilityBoundary,
      mandatory_rules: ["Preserve all listed requirements.", "Stay inside file_scope.", "Caller reports remain CLAIMED until a registered mechanism verifies them.", "Return a structured handoff even when blocked."],
    },
    task: {
      task_id: task.id, node_id: task.node_id, goal: task.description, title: task.title, project: plan.project,
      plan_id: plan.id, plan_revision: plan.revision, dependencies: task.dependencies, input_requirements: requirements,
      file_scope: task.file_scope, owner_role: task.owner_role, attempt,
    },
    acceptance: { criteria: task.acceptance, required_checks: profile.readiness_checks, evidence_required: ["summary", "evidence", "checks", "changed_files", "blockers"] },
    constraints: { allowed_tools: profile.allowed_tools, access_scope: profile.access_scope, forbidden_actions: profile.forbidden_actions, prompt_hash: profile.prompt_hash, delegation_policy: analysis.delegation_policy ?? { mode: "SPECIALIST_REQUIRED", rationale: "Legacy analysis predates the explicit routing policy; use the persisted task owner and dispatch boundary.", candidate_roles: [profile.agent_id], independent_review_required: true } },
    handoff: { format: "submit_result", include: ["changed_files", "checks actually run", "evidence sources", "errors", "blockers", "risks", "uncompleted follow-up proposals"], independent_acceptance: "performed by a separate final_analyzer" },
    codebase_preflight: preflight === undefined
      ? { status: "NOT_RUN", reason: "a project root and explicit target were not supplied; no impact claim is made" }
      : preflightBrief(preflight),
  };
  return { ...base, brief_hash: sha256Hex(canonicalJson(base)) };
}

function eventKey(operation: string, project: string, key: string): string {
  return operation + ":" + project + ":" + key;
}

function priorEvent(db: DatabaseSyncType, operation: string, project: string, key: string): Record<string, unknown> | null {
  const row = db.prepare("SELECT payload_json FROM ai_panic_events WHERE event_key=?").get(eventKey(operation, project, key)) as { payload_json?: unknown } | undefined;
  return row === undefined ? null : parseJson<Record<string, unknown>>(row.payload_json, {});
}

function saveEvent(db: DatabaseSyncType, planId: string | null, project: string, operation: string, key: string, payload: Record<string, unknown>): void {
  db.prepare("INSERT INTO ai_panic_events(event_key,plan_id,operation,payload_json,created_at) VALUES(?,?,?,?,?)").run(eventKey(operation, project, key), planId, operation, JSON.stringify(payload), nowIso());
}

function recordExecutionEvent(store: AiPanicStore, input: Omit<ExecutionEventInput, "correlation_id"> & { correlation_id?: string }): Record<string, unknown> {
  return appendExecutionEvent(store.db, {
    ...input,
    correlation_id: input.correlation_id ?? (input.task_id !== undefined ? `task:${input.task_id}` : `plan:${input.plan_id ?? "unscoped"}`),
  }, true);
}

function recordRevisionInvalidation(store: AiPanicStore, project: string, plan: StoredPlan, nextRevision: number, reason: string): void {
  recordExecutionEvent(store, {
    project,
    plan_id: plan.id,
    revision: nextRevision,
    event_type: "REVISION_INVALIDATED",
    category: "OBSERVED",
    origin: "INTERNAL_TRANSITION",
    source: "ai_panic.revision",
    source_revision: String(nextRevision),
    result: { previous_status: "CURRENT", next_status: "STALE", plan_revision: nextRevision, reason },
    dedupe_key: `revision:${plan.id}:${nextRevision}`,
  });
}

function executionEventExists(store: AiPanicStore, project: string, planId: string, taskId: string, eventType: string, attempt: number): boolean {
  const row = store.db.prepare("SELECT COUNT(*) AS n FROM ai_panic_evidence WHERE project=? AND plan_id=? AND task_id=? AND event_schema_version=1 AND event_type=? AND attempt=?").get(project, planId, taskId, eventType, attempt) as { n: number };
  return Number(row.n) > 0;
}

function validatePlanProject(plan: StoredPlan, project: string): void {
  if (plan.project !== project) panicError("AI_PANIC_PROJECT_MISMATCH", "the plan belongs to a different project", { plan_project: plan.project, project });
}

function keywordLines(prompt: string, patterns: RegExp[]): string[] {
  return prompt.split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== "" && patterns.some((pattern) => pattern.test(line)))
    .map((line) => line.replace(/^[-*\d.)\s]+/u, "").trim())
    .filter(Boolean);
}

function mandatoryLine(line: string): boolean {
  const value = line.toLocaleLowerCase();
  const markers = [
    "must", "shall", "required", "only", "never", "do not", "without", "forbidden", "prohibited", "exclusively", "solely", "strictly", "mandatory", "cannot", "should not",
  ];
  const russianMandatory = /(?:\u0434\u043e\u043b\u0436\u043d|\u043e\u0431\u044f\u0437\u0430\u0442|\u0442\u0440\u0435\u0431\u043e\u0432\u0430\u043d|\u0437\u0430\u043f\u0440\u0435\u0449|\u0442\u043e\u043b\u044c\u043a|\u043d\u0435\u043b\u044c\u0437\u044f|\u0440\u0430\u0437\u0440\u0435\u0448|\u043d\u0435\u043e\u0431\u0445\u043e\u0434|\u0441\u043b\u0435\u0434\u0443\u0435\u0442|\u0438\u0441\u043a\u043b\u044e\u0447\u0438\u0442|\u044d\u043a\u0441\u043a\u043b\u044e\u0437\u0438\u0432|\u0441\u0442\u0440\u043e\u0433|\u043d\u0435\u0434\u043e\u043f\u0443\u0441\u0442\u0438\u043c)/u;
  // A bare Russian imperative negation ("Не ...") is a mandatory prohibition.
  return markers.some((marker) => value.includes(marker)) || russianMandatory.test(value) || /(?:^|\s)\u043d\u0435\s+/u.test(value);
}

function constraintLines(prompt: string): string[] {
  const lines = prompt.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  return lines
    .filter((line) => mandatoryLine(line))
    .map((line) => line.replace(/^[-*\d.)\s]+/u, "").trim())
    .filter(Boolean);
}

function uniqueText(values: string[], fallback: string): string[] {
  const cleaned = [...new Set(values.map((value) => value.trim()).filter(Boolean))];
  return cleaned.length > 0 ? cleaned : [fallback];
}

function specializationFor(textValue: string): string[] {
  const value = textValue.toLowerCase();
  const matches: string[] = ["prompt-analysis", "testing-regression", "codebase-research"];
  const table: Array<[RegExp, string]> = [
    [/\b(ts|typescript|javascript|node)\b|(?:^|[^\p{L}\p{N}_])(?:\u0442\u0438\u043f\u0441\u043a\u0440\u0438\u043f\u0442|\u0434\u0436\u0430\u0432\u0430\u0441\u043a\u0440\u0438\u043f\u0442)(?=$|[^\p{L}\p{N}_])/iu, "typescript-javascript"],
    [/\b(mcp|integration|protocol|tool)\b|(?:^|[^\p{L}\p{N}_])(?:\u0438\u043d\u0442\u0435\u0433\u0440\u0430\u0446|\u043f\u0440\u043e\u0442\u043e\u043a\u043e\u043b|\u0438\u043d\u0441\u0442\u0440\u0443\u043c\u0435\u043d\u0442)\p{L}*/iu, "mcp-integrations"],
    [/\b(sqlite|database|storage|schema|migration)\b|(?:^|[^\p{L}\p{N}_])(?:\u0431\u0434|\u0431\u0430\u0437|\u0445\u0440\u0430\u043d\u0438\u043b\u0438\u0449|\u0441\u0445\u0435\u043c|\u043c\u0438\u0433\u0440\u0430\u0446)\p{L}*/iu, "databases-storage"],
    [/\b(frontend|ui|browser|web)\b|(?:^|[^\p{L}\p{N}_])(?:\u0444\u0440\u043e\u043d\u0442\u0435\u043d\u0434|\u0438\u043d\u0442\u0435\u0440\u0444\u0435\u0439\u0441|\u0431\u0440\u0430\u0443\u0437\u0435\u0440)\p{L}*/iu, "frontend"],
    [/\b(security|secret|isolation|permission|license)\b|(?:^|[^\p{L}\p{N}_])(?:\u0431\u0435\u0437\u043e\u043f\u0430\u0441|\u0441\u0435\u043a\u0440\u0435\u0442|\u0438\u0437\u043e\u043b\u044f\u0446|\u0440\u0430\u0437\u0440\u0435\u0448\u0435\u043d|\u043b\u0438\u0446\u0435\u043d\u0437)\p{L}*/iu, "security-licensing"],
    [/\b(performance|latency|cache|ranking|search)\b|(?:^|[^\p{L}\p{N}_])(?:\u043f\u0440\u043e\u0438\u0437\u0432\u043e\u0434|\u0437\u0430\u0434\u0435\u0440\u0436|\u043a\u044d\u0448|\u0440\u0430\u043d\u0436\u0438\u0440|\u043f\u043e\u0438\u0441\u043a)\p{L}*/iu, "search-performance"],
    [/\b(document|docs|report)\b|(?:^|[^\p{L}\p{N}_])(?:\u0434\u043e\u043a\u0443\u043c\u0435\u043d\u0442|\u043e\u0442\u0447\u0451\u0442|\u043e\u0442\u0447\u0435\u0442)\p{L}*/iu, "documentation"],
    [/\b(research|investigat|audit|source)\b|(?:^|[^\p{L}\p{N}_])(?:\u0438\u0441\u0441\u043b\u0435\u0434|\u0438\u0437\u0443\u0447|\u0430\u0443\u0434\u0438\u0442|\u0438\u0441\u0442\u043e\u0447\u043d)\p{L}*/iu, "codebase-research"],
    [/\b(architect|design|system)\b|(?:^|[^\p{L}\p{N}_])(?:\u0430\u0440\u0445\u0438\u0442\u0435\u043a\u0442|\u043f\u0440\u043e\u0435\u043a\u0442\u0438\u0440|\u0441\u0438\u0441\u0442\u0435\u043c)\p{L}*/iu, "system-architecture"],
  ];
  for (const [pattern, role] of table) if (pattern.test(value)) matches.push(role);
  matches.push("overseer", "independent-acceptance");
  return [...new Set(matches)];
}

function roleId(specialization: string): string {
  return `bbdb.${specialization}.v1`;
}

function classifyPromptComplexity(prompt: string, deliverables: string[], constraints: string[], acceptance: string[], hasResearch: boolean, specializations: string[]): "trivial" | "small" | "medium" | "large" {
  const words = prompt.trim().split(/\s+/u).filter(Boolean).length;
  const nonBaselineRoles = specializations.filter((role) => !["prompt-analysis", "testing-regression", "codebase-research", "overseer", "independent-acceptance"].includes(role));
  if (!hasResearch && words <= 40 && deliverables.length <= 1 && constraints.length <= 2 && acceptance.length <= 2 && nonBaselineRoles.length <= 1) return "trivial";
  if (hasResearch || words > 180 || deliverables.length > 2 || constraints.length > 5 || nonBaselineRoles.length > 2) return words > 360 || deliverables.length > 4 || constraints.length > 8 ? "large" : "medium";
  return "small";
}

function makeRole(specialization: string, name: string, description: string, allowedTools: string[], accessScope: string[], forbidden: string[], checks: string[]): RoleProfile {
  const systemInstruction = `You are the ${name} specialist in AI Panic. Follow the task contract exactly, preserve project boundaries, report evidence and blockers, and never claim an external action you did not perform.`;
  const promptVersion = "1.0.0";
  return {
    agent_id: roleId(specialization), name, description, specialization, system_instruction: systemInstruction, prompt_version: promptVersion,
    prompt_hash: sha256Hex(canonicalJson({ systemInstruction, promptVersion })),
    input_contract: { required: ["task_id", "plan_id", "task_contract"], context_separate_from_system_prompt: true },
    result_contract: { required: ["summary", "evidence", "checks", "changed_files", "blockers"], status_values: [...TASK_STATUSES] },
    allowed_tools: allowedTools, access_scope: accessScope, forbidden_actions: forbidden, readiness_checks: checks,
  };
}

const ROLE_REGISTRY: readonly RoleProfile[] = Object.freeze([
  makeRole("overseer", "Overseer", "Builds plans, owns dependencies and submits work to independent acceptance.", ["ai_panic", "codebase_map", "engineering_invariants", "memory_search", "codebase_experience"], ["plan", "task-graph", "results"], ["claiming every specialist task without delegation evidence", "finalizing without PASS"], ["all required requirements are covered", "no resource conflict is unresolved"]),
  makeRole("prompt-analysis", "Prompt Analyst", "Extracts intent, constraints, deliverables and uncertainty without dropping requirements.", ["ai_panic", "memory_search", "engineering_invariants"], ["prompt", "analysis"], ["rewriting user constraints silently", "executing code changes"], ["every mandatory statement has coverage"]),
  makeRole("codebase-research", "Codebase Researcher", "Maps existing files, tests, dependencies and reusable precedents.", ["codebase_map", "codebase_experience", "error_memory"], ["selected-root", "read-only"], ["writing source files", "opening the primary DB for experiments"], ["root and freshness are recorded"]),
  makeRole("system-architecture", "System Architect", "Designs interfaces and dependency-safe boundaries.", ["codebase_map", "engineering_invariants", "ai_panic"], ["architecture", "interfaces"], ["provider-specific runtime assumptions"], ["interfaces are provider-neutral"]),
  makeRole("typescript-javascript", "TypeScript Engineer", "Implements bounded TypeScript changes under the task file scope.", ["codebase_map", "codebase_experience", "ai_panic"], ["owned-files", "tests"], ["touching another task owner files", "credential handling"], ["typecheck and focused tests pass"]),
  makeRole("backend-api", "Backend and API Engineer", "Implements service and protocol contracts.", ["codebase_map", "ai_panic", "engineering_invariants"], ["backend", "mcp"], ["changing external hosts"], ["contract and error paths are covered"]),
  makeRole("frontend", "Frontend Engineer", "Implements user-facing surfaces where requested.", ["codebase_map", "ai_panic"], ["frontend"], ["inventing provider-specific controls"], ["responsive and interaction checks pass"]),
  makeRole("databases-storage", "Database Engineer", "Designs isolated schemas, transactions and migrations.", ["codebase_map", "ai_panic", "engineering_invariants"], ["storage"], ["writing the live user DB in labs"], ["temporary DB isolation is proved"]),
  makeRole("mcp-integrations", "MCP and Integration Engineer", "Keeps the universal MCP contract compatible across clients.", ["ai_panic", "engineering_invariants"], ["mcp-contract"], ["calling a single vendor API from core"], ["generated contract is current"]),
  makeRole("diagnostics-root-cause", "Root Cause Diagnostician", "Connects failures to evidence-backed fixes.", ["error_memory", "codebase_map", "ai_panic"], ["diagnostics"], ["promoting caller claims to proof"], ["cause and evidence are separated"]),
  makeRole("testing-regression", "Testing and Regression Engineer", "Builds focused tests and reproducible labs.", ["ai_panic", "engineering_invariants", "codebase_map"], ["tests", "temporary-data"], ["using a production DB", "claiming independent acceptance"], ["negative and concurrency paths are exercised"]),
  makeRole("security-licensing", "Security and Licensing Engineer", "Checks isolation, provenance, credentials and license obligations.", ["ai_panic", "engineering_invariants"], ["security", "licenses"], ["printing credentials", "copying restricted code"], ["license and scope findings are documented"]),
  makeRole("search-performance", "Search and Performance Engineer", "Measures ranking, caching and bounded context behaviour.", ["codebase_map", "codebase_experience", "ai_panic"], ["benchmarks", "read-only"], ["claiming provider billing savings from estimates"], ["measurements include scope and limitations"]),
  makeRole("documentation", "Documentation Engineer", "Documents contracts, provenance, limits and reproducible commands.", ["ai_panic"], ["docs"], ["describing unimplemented behaviour as complete"], ["docs match generated contract"]),
  makeRole("independent-acceptance", "Independent Acceptance Analyzer", "Reads the result independently and returns PASS or a concrete non-PASS verdict.", ["ai_panic", "codebase_map", "engineering_invariants"], ["read-only", "acceptance"], ["modifying source", "accepting without evidence"], ["all criteria checked", "verdict is tied to result version"]),
]);

export function listAgentProfiles(): RoleProfile[] {
  return ROLE_REGISTRY.map((profile) => structuredClone(profile));
}

export function getAgentProfile(agentId: string, expectedHash?: string): RoleProfile {
  const profile = ROLE_REGISTRY.find((candidate) => candidate.agent_id === agentId);
  if (profile === undefined) panicError("AI_PANIC_ROLE_NOT_FOUND", `unknown agent profile ${agentId}`, { agent_id: agentId });
  if (expectedHash !== undefined && profile.prompt_hash !== expectedHash) panicError("AI_PANIC_ROLE_HASH_MISMATCH", "agent profile prompt hash is stale", { agent_id: agentId, expected: expectedHash, actual: profile.prompt_hash });
  return structuredClone(profile);
}

function taskRoleFor(id: string): RoleProfile {
  const profile = ROLE_REGISTRY.find((candidate) => candidate.specialization === id || candidate.agent_id === id);
  if (profile === undefined) panicError("AI_PANIC_ROLE_NOT_FOUND", `task role ${id} is not registered`, { role: id });
  return profile;
}

export function validateAnalysis(analysis: PromptAnalysis): void {
  if (!isPlainObject(analysis) || analysis.schema_version !== 1) panicError("AI_PANIC_ANALYSIS_INVALID", "analysis schema_version must be 1");
  if (typeof analysis.analysis_id !== "string" || typeof analysis.prompt_hash !== "string" || typeof analysis.source_prompt !== "string" || typeof analysis.project !== "string") panicError("AI_PANIC_ANALYSIS_INVALID", "analysis identity fields are required");
  if (analysis.complexity !== undefined && !["trivial", "small", "medium", "large"].includes(analysis.complexity)) panicError("AI_PANIC_ANALYSIS_INVALID", "analysis.complexity is invalid", { field: "complexity" });
  if (analysis.delegation_policy !== undefined) {
    const policy = analysis.delegation_policy;
    if (!isPlainObject(policy) || !["DIRECT_ALLOWED", "SPECIALIST_REQUIRED"].includes(policy.mode)) panicError("AI_PANIC_ANALYSIS_INVALID", "analysis.delegation_policy.mode is invalid", { field: "delegation_policy.mode" });
    if (typeof policy.rationale !== "string" || policy.rationale.trim() === "") panicError("AI_PANIC_ANALYSIS_INVALID", "analysis.delegation_policy.rationale is required", { field: "delegation_policy.rationale" });
    if (!Array.isArray(policy.candidate_roles) || policy.candidate_roles.some((role) => typeof role !== "string" || role.trim() === "")) panicError("AI_PANIC_ANALYSIS_INVALID", "analysis.delegation_policy.candidate_roles must be a string array", { field: "delegation_policy.candidate_roles" });
    if (policy.independent_review_required !== true) panicError("AI_PANIC_ANALYSIS_INVALID", "independent review cannot be disabled", { field: "delegation_policy.independent_review_required" });
  }
  if (!Array.isArray(analysis.task_graph) || analysis.task_graph.length === 0 || analysis.task_graph.length > MAX_TASKS) panicError("AI_PANIC_ANALYSIS_INVALID", "task_graph must contain 1 through 32 nodes");
  if (!Array.isArray(analysis.acceptance_criteria) || analysis.acceptance_criteria.length === 0) panicError("AI_PANIC_ANALYSIS_INVALID", "acceptance_criteria must not be empty");
  const ids = new Set<string>();
  const acceptanceIds = new Set(analysis.acceptance_criteria.map((criterion) => criterion.split(":", 1)[0]?.trim()).filter((criterion): criterion is string => Boolean(criterion)));
  for (const node of analysis.task_graph) {
    if (!node.id || ids.has(node.id)) panicError("AI_PANIC_ANALYSIS_INVALID", "task_graph node ids must be unique");
    ids.add(node.id);
    taskRoleFor(node.owner_role);
    for (const dependency of node.depends_on) if (!analysis.task_graph.some((candidate) => candidate.id === dependency)) panicError("AI_PANIC_ANALYSIS_INVALID", `task ${node.id} depends on missing node ${dependency}`);
    if (node.depends_on.includes(node.id)) panicError("AI_PANIC_ANALYSIS_INVALID", `task ${node.id} depends on itself`);
    for (const acceptanceId of node.acceptance_ids) if (!acceptanceIds.has(acceptanceId)) panicError("AI_PANIC_COVERAGE_INCOMPLETE", `task ${node.id} points to an unknown acceptance criterion ${acceptanceId}`, { task_id: node.id, acceptance_id: acceptanceId });
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const nodes = new Map(analysis.task_graph.map((node) => [node.id, node]));
  const visit = (id: string): void => {
    if (visiting.has(id)) panicError("AI_PANIC_GRAPH_CYCLE", `task graph contains a dependency cycle at ${id}`, { task_id: id });
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of nodes.get(id)?.depends_on ?? []) visit(dependency);
    visiting.delete(id);
    visited.add(id);
  };
  for (const node of analysis.task_graph) visit(node.id);
  for (const requirement of analysis.requirements) {
    if (requirement.task_ids.length === 0 || requirement.acceptance_ids.length === 0) panicError("AI_PANIC_COVERAGE_INCOMPLETE", `requirement ${requirement.id} is not linked to a task and acceptance criterion`, { requirement_id: requirement.id });
    if (requirement.task_ids.some((id) => !ids.has(id))) panicError("AI_PANIC_COVERAGE_INCOMPLETE", `requirement ${requirement.id} points to an unknown task`, { requirement_id: requirement.id });
    if (requirement.acceptance_ids.some((acceptanceId) => !acceptanceIds.has(acceptanceId))) panicError("AI_PANIC_COVERAGE_INCOMPLETE", `requirement ${requirement.id} points to an unknown acceptance criterion`, { requirement_id: requirement.id });
  }
}

export function analyzePrompt(input: AnalyzePromptInput): PromptAnalysis {
  const prompt = text(input.prompt, "prompt", MAX_PROMPT_CHARS, true) as string;
  const project = text(input.project, "project", 200, true) as string;
  const suppliedConstraints = stringList(input.constraints, "constraints");
  const suppliedDeliverables = stringList(input.deliverables, "deliverables");
  const suppliedAcceptance = stringList(input.acceptance_criteria, "acceptance_criteria");
  const suppliedFileScope = stringList(input.file_scope, "file_scope").map((value) => normalizedRelativePath(value, "file_scope"));
  const constraints = uniqueText([...suppliedConstraints, ...constraintLines(prompt), ...keywordLines(prompt, [/\b(must|shall|required|only|never|do not|without)\b/iu, /\b(запрещ|только|обязатель|нельзя|должн|разреш)\w*/iu])], "Preserve all user constraints and report unresolved blockers.");
  const deliverables = uniqueText([...suppliedDeliverables, ...keywordLines(prompt, [
    /\b(implement|add|create|build|develop|integrate|deliver)\w*/iu,
    /(?:^|[^\p{L}\p{N}_])(?:\u043f\u0435\u0440\u0435\u043d\u0435\u0441|\u043f\u0435\u0440\u0435\u043d\u043e\u0441|\u0434\u043e\u0431\u0430\u0432|\u0441\u043e\u0437\u0434\u0430|\u0440\u0430\u0437\u0440\u0430\u0431|\u0440\u0435\u0430\u043b\u0438\u0437|\u0438\u043d\u0442\u0435\u0433\u0440|\u0438\u0441\u0441\u043b\u0435\u0434|\u0438\u0437\u0443\u0447)\p{L}*/iu,
  ])], prompt.split(/[.!?\n]/u)[0]?.trim() || "Complete the requested work.");
  const acceptance = uniqueText([...suppliedAcceptance, ...keywordLines(prompt, [
    /\b(test|verify|accept|pass|proof|check)\w*/iu,
    /(?:^|[^\p{L}\p{N}_])(?:\u0442\u0435\u0441\u0442|\u043f\u0440\u043e\u0432\u0435\u0440|\u0433\u043e\u0442\u043e\u0432|\u043f\u0440\u0438\u0435\u043c|\u0434\u043e\u043a\u0443\u043c|\u0432\u0435\u0440\u0434\u0438\u043a\u0442)\p{L}*/iu,
  ])], "All deliverables and constraints are covered by focused tests and an independent PASS gate.");
  const intent = prompt.split(/[.!?\n]/u)[0]?.trim() || prompt;
  const combined = [prompt, ...deliverables, ...constraints].join(" ");
  const routingText = [prompt, ...suppliedDeliverables, ...suppliedConstraints, ...suppliedAcceptance].join(" ");
  const specializations = specializationFor(routingText);
  const hasResearch = /(?:^|[^\p{L}\p{N}_])(?:research|audit|study|source|исслед\p{L}*|изуч\p{L}*)(?=$|[^\p{L}\p{N}_])/iu.test(combined);
  const complexity = classifyPromptComplexity(prompt, deliverables, constraints, acceptance, hasResearch, specializations);
  const implementationRole = specializations.includes("mcp-integrations") ? "mcp-integrations"
    : specializations.includes("frontend") ? "frontend"
      : specializations.includes("backend-api") ? "backend-api"
        : specializations.includes("databases-storage") ? "databases-storage" : "typescript-javascript";
  const delegationPolicy = {
    mode: complexity === "trivial" ? "DIRECT_ALLOWED" as const : "SPECIALIST_REQUIRED" as const,
    rationale: complexity === "trivial"
      ? "The request has one bounded deliverable, no research branch and low coordination cost; direct execution is allowed, with independent acceptance still required."
      : "The request has enough scope, risk or specialization to require a registered specialist dispatch before substantive execution.",
    candidate_roles: [roleId(implementationRole), roleId("testing-regression"), roleId("independent-acceptance")],
    independent_review_required: true,
  };
  const nodes: PromptTaskNode[] = [
    { id: "preflight", title: "Preflight and coverage", description: "Inspect current state, constraints, invariants and dependencies before execution.", depends_on: [], owner_role: "prompt-analysis", file_scope: [], acceptance_ids: ["acceptance-coverage"] },
  ];
  if (hasResearch && complexity !== "trivial") nodes.push({ id: "research", title: "Research and map", description: "Inspect the selected codebase and evidence sources; record reusable components and limits.", depends_on: ["preflight"], owner_role: "codebase-research", file_scope: [], acceptance_ids: ["acceptance-research"] });
  if (complexity !== "trivial") nodes.push({ id: "context-enrichment", title: "Context and invariant checks", description: "Use Codebase Map, Error Memory, Engineering Invariants and Experience precedents to constrain the implementation.", depends_on: ["preflight"], owner_role: "codebase-research", file_scope: [], acceptance_ids: ["acceptance-coverage"] });
  const implementationDependency = complexity === "trivial"
    ? ["preflight"]
    : [...(hasResearch ? ["research"] : ["preflight"]), "context-enrichment"];
  nodes.push({ id: "implementation", title: "Implement deliverables", description: deliverables.join("; "), depends_on: implementationDependency, owner_role: implementationRole, file_scope: suppliedFileScope.length > 0 ? suppliedFileScope : ["src/**", "tests/**"], acceptance_ids: ["acceptance-implementation"] });
  const baselineRoles = new Set(["prompt-analysis", "codebase-research", "overseer", implementationRole, "testing-regression", "independent-acceptance"]);
  const specialistRoles = specializations.filter((specialization) => !baselineRoles.has(specialization));
  const specialistNodes: PromptTaskNode[] = specialistRoles.map((specialization) => ({
    id: `specialist-${specialization}`,
    title: `${taskRoleFor(specialization).name} review`,
    description: `Apply the ${specialization} specialization to the implementation and record evidence against its readiness checks.`,
    depends_on: ["implementation"],
    owner_role: specialization,
    file_scope: [],
    acceptance_ids: [`acceptance-specialist-${specialization}`],
  }));
  nodes.push(...specialistNodes);
  nodes.push({ id: "verification", title: "Verify and measure", description: "Run focused regression tests, isolation checks and the requested laboratory measurements.", depends_on: ["implementation", ...specialistNodes.map((node) => node.id)], owner_role: "testing-regression", file_scope: ["tests/**", "scripts/**", "docs/**"], acceptance_ids: ["acceptance-verification"] });
  nodes.push({ id: "independent-acceptance", title: "Independent acceptance", description: "Review the result against every criterion and register a factual PASS or non-PASS verdict.", depends_on: ["verification"], owner_role: "independent-acceptance", file_scope: [], acceptance_ids: ["acceptance-gate"] });
  const acceptanceIds = ["acceptance-coverage", ...(hasResearch ? ["acceptance-research"] : []), "acceptance-implementation", ...specialistNodes.map((node) => node.acceptance_ids[0]), "acceptance-verification", "acceptance-gate"];
  const acceptanceCriteria = acceptanceIds.map((id, index) => `${id}: ${acceptance[index] ?? acceptance[0]}`);
  const requirements: PromptRequirement[] = [
    ...(hasResearch ? [{ id: "research-1", kind: "deliverable" as const, text: "Research and map the requested evidence sources.", source: "prompt" as const, task_ids: ["research"], acceptance_ids: ["acceptance-research"] }] : []),
    ...deliverables.map((value, index) => ({ id: `deliverable-${index + 1}`, kind: "deliverable" as const, text: value, source: suppliedDeliverables.includes(value) ? "caller" as const : "prompt" as const, task_ids: ["implementation"], acceptance_ids: ["acceptance-implementation"] })),
    ...constraints.map((value, index) => ({ id: `constraint-${index + 1}`, kind: "constraint" as const, text: value, source: suppliedConstraints.includes(value) ? "caller" as const : "prompt" as const, task_ids: ["preflight", "implementation"], acceptance_ids: ["acceptance-coverage", "acceptance-verification"] })),
    ...acceptance.map((value, index) => ({ id: `acceptance-${index + 1}`, kind: "acceptance" as const, text: value, source: suppliedAcceptance.includes(value) ? "caller" as const : "prompt" as const, task_ids: ["verification", "independent-acceptance"], acceptance_ids: ["acceptance-verification", "acceptance-gate"] })),
  ];
  const analysis: PromptAnalysis = {
    schema_version: 1, analysis_id: uuid("analysis"), prompt_hash: sha256Hex(prompt), source_prompt: prompt, project, intent, deliverables, acceptance_criteria: acceptanceCriteria, constraints,
    current_state: text(input.current_state, "current_state", MAX_FIELD_CHARS) ?? "Current state must be confirmed during preflight.",
    dependencies: nodes.map((node) => `${node.id} depends on ${node.depends_on.length === 0 ? "none" : node.depends_on.join(", ")}`),
    risks: ["host may not support external subagents", "independent analyzer availability is external", "source or dependency state may be stale", "parallel file ownership conflicts must be resolved before claim"],
    task_graph: nodes, required_specializations: [...new Set([...specializations, "codebase-research"])], verification_plan: ["validate requirement coverage", "run focused and negative tests", "check temporary storage isolation", "register independent gate verdict"],
    resource_plan: { estimated_tasks: nodes.length, parallelizable_groups: [["preflight"], ...(complexity === "trivial" ? [] : [hasResearch ? ["research", "context-enrichment"] : ["context-enrichment"]]), ["implementation"], specialistNodes.length > 0 ? specialistNodes.map((node) => node.id) : [], ["verification"], ["independent-acceptance"]].filter((group) => group.length > 0), estimated_cost: complexity === "large" || complexity === "medium" ? "medium" : "low", host_execution: complexity === "trivial" ? "sequential_client" : "external_orchestrator" },
    uncertainties: ["The host that consumes this contract may not support subagents or a guaranteed system prompt.", ...(acceptance.length === 1 && acceptance[0].startsWith("All deliverables") ? ["No explicit acceptance criterion was found in the prompt; the default gate criterion must be reviewed."] : [])],
    requirements, context_sources: boundedContextSources(input.context_sources), complexity, delegation_policy: delegationPolicy,
  };
  validateAnalysis(analysis);
  return analysis;
}

export function saveAnalysis(store: AiPanicStore, analysis: PromptAnalysis): Record<string, unknown> {
  validateAnalysis(analysis);
  const existing = store.db.prepare("SELECT analysis_json FROM ai_panic_analyses WHERE analysis_id=?").get(analysis.analysis_id) as { analysis_json?: unknown } | undefined;
  if (existing !== undefined) return { analysis_id: analysis.analysis_id, created: false, analysis: parseJson(existing.analysis_json, analysis) };
  store.db.prepare("INSERT INTO ai_panic_analyses(analysis_id,project,prompt_hash,analysis_json,created_at) VALUES(?,?,?,?,?)").run(analysis.analysis_id, analysis.project, analysis.prompt_hash, JSON.stringify(analysis), nowIso());
  appendEvidence(store.db, {
    project: analysis.project,
    revision: 1,
    event_type: "requirements_recorded",
    category: "CLAIMED",
    source: "ai_panic.analyze_prompt",
    source_revision: analysis.prompt_hash,
    criteria: analysis.acceptance_criteria,
    result: { analysis_id: analysis.analysis_id, requirement_count: analysis.requirements.length, task_count: analysis.task_graph.length },
    dedupe_key: `analysis:${analysis.analysis_id}:requirements`,
  });
  return { analysis_id: analysis.analysis_id, created: true, analysis };
}

function materializePlan(store: AiPanicStore, analysis: PromptAnalysis, project: string, planId: string, created: string): void {
  store.db.prepare("INSERT INTO ai_panic_plans(plan_id,project,analysis_id,status,revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?)").run(planId, project, analysis.analysis_id, "ACTIVE", 1, created, created);
  const insert = store.db.prepare("INSERT INTO ai_panic_tasks(task_id,plan_id,node_id,title,description,owner_role,status,dependencies_json,file_scope_json,acceptance_json,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)");
  const taskIds = new Map(analysis.task_graph.map((node) => [node.id, `${planId}:${node.id}`]));
  for (const node of analysis.task_graph) {
    taskRoleFor(node.owner_role);
    insert.run(taskIds.get(node.id), planId, node.id, node.title, node.description, roleId(node.owner_role), node.depends_on.length === 0 ? "READY" : "PENDING", JSON.stringify(node.depends_on.map((id) => taskIds.get(id))), JSON.stringify(node.file_scope), JSON.stringify(node.acceptance_ids), created);
  }
  for (const node of analysis.task_graph.filter((candidate) => candidate.depends_on.length === 0)) {
    recordExecutionEvent(store, {
      project,
      plan_id: planId,
      task_id: taskIds.get(node.id),
      revision: 1,
      event_type: "TASK_READY",
      category: "OBSERVED",
      origin: "INTERNAL_TRANSITION",
      source: "ai_panic.materialize_plan",
      attempt: 0,
      result: { status: "READY", dependency_count: 0 },
      dedupe_key: `task:${taskIds.get(node.id)}:ready:1`,
    });
  }
  store.db.prepare("INSERT INTO ai_panic_gates(plan_id,status,plan_revision,criteria_json,tests_json,remarks_json,updated_at) VALUES(?,?,?,?,?,?,?)").run(planId, "BLOCKED", 1, JSON.stringify(analysis.acceptance_criteria), "[]", "[]", created);
  const orchestration = recommendOrchestration({ project, plan_id: planId, tasks: analysis.task_graph.map((node) => ({ task_id: node.id, dependencies: node.depends_on, file_scope: node.file_scope, owner_role: node.owner_role })), analysis, available_parallelism: 1 });
  store.db.prepare("INSERT INTO ai_panic_orchestration(plan_id,strategy,recommendation_json,created_at,updated_at) VALUES(?,?,?,?,?)").run(planId, String(orchestration.strategy), JSON.stringify(orchestration), created, created);
}

function planPayload(store: AiPanicStore, planId: string, project: string, analysisId: string, revision = 1): Record<string, unknown> {
  const orchestrationRow = store.db.prepare("SELECT recommendation_json FROM ai_panic_orchestration WHERE plan_id=?").get(planId) as { recommendation_json?: unknown } | undefined;
  return { plan_id: planId, project, analysis_id: analysisId, status: "ACTIVE", revision, tasks: taskRows(store.db, planId).map((task) => publicTaskWithExecution(store.db, task)), gate: getGate(store, planId), orchestration: parseJson(orchestrationRow?.recommendation_json, null) };
}

export function createPlan(store: AiPanicStore, input: CreatePlanInput): Record<string, unknown> {
  const analysisId = text(input.analysis_id, "analysis_id", 120, true) as string;
  const project = text(input.project, "project", 200, true) as string;
  const analysis = analysisRow(store.db, analysisId);
  if (analysis.project !== project) panicError("AI_PANIC_PROJECT_MISMATCH", "analysis belongs to a different project", { analysis_project: analysis.project, project });
  const operation = "create_plan";
  const idempotencyKey = input.idempotency_key === undefined ? undefined : text(input.idempotency_key, "idempotency_key", 200, true) as string;
  if (idempotencyKey !== undefined) {
    const prior = priorEvent(store.db, operation, project, idempotencyKey);
    if (prior !== null) return prior;
  }
  const planId = uuid("plan");
  const created = nowIso();
  const result = withTransaction(store.db, () => {
    // The fast-path check above avoids unnecessary transactions, but a second
    // caller may have committed the same idempotency key while this request was
    // waiting for BEGIN IMMEDIATE. Re-read under the write lock before creating
    // any rows so concurrent retries return the original payload.
    if (idempotencyKey !== undefined) {
      const prior = priorEvent(store.db, operation, project, idempotencyKey);
      if (prior !== null) return prior;
    }
    materializePlan(store, analysis, project, planId, created);
    const payload = planPayload(store, planId, project, analysisId, 1);
    recordExecutionEvent(store, {
      project,
      plan_id: planId,
      revision: 1,
      event_type: "PLAN_CREATED",
      category: "OBSERVED",
      origin: "INTERNAL_TRANSITION",
      source: "ai_panic.create_plan",
      source_revision: analysis.prompt_hash,
      result: { strategy: (payload.orchestration as Record<string, unknown> | null)?.strategy ?? null, task_count: Array.isArray(payload.tasks) ? payload.tasks.length : null },
      dedupe_key: `plan:${planId}:created`,
    });
    if (idempotencyKey !== undefined) saveEvent(store.db, planId, project, operation, idempotencyKey, payload);
    return payload;
  });
  return result;
}

export function revisePlan(store: AiPanicStore, input: RevisePlanInput): Record<string, unknown> {
  const planId = text(input.plan_id, "plan_id", 120, true) as string;
  const analysisId = text(input.analysis_id, "analysis_id", 120, true) as string;
  const project = text(input.project, "project", 200, true) as string;
  const reason = text(input.reason, "reason", MAX_FIELD_CHARS, true) as string;
  const analysis = analysisRow(store.db, analysisId);
  if (analysis.project !== project) panicError("AI_PANIC_PROJECT_MISMATCH", "analysis belongs to a different project", { analysis_project: analysis.project, project });
  const operation = "revise_plan";
  const idempotencyKey = input.idempotency_key === undefined ? undefined : text(input.idempotency_key, "idempotency_key", 200, true) as string;
  if (idempotencyKey !== undefined) {
    const prior = priorEvent(store.db, operation, project, idempotencyKey);
    if (prior !== null) return prior;
  }
  const newPlanId = uuid("plan");
  const created = nowIso();
  const result = withTransaction(store.db, () => {
    if (idempotencyKey !== undefined) {
      const prior = priorEvent(store.db, operation, project, idempotencyKey);
      if (prior !== null) return prior;
    }
    const previous = planRow(store.db, planId);
    validatePlanProject(previous, project);
    if (previous.status !== "ACTIVE") panicError("AI_PANIC_PLAN_NOT_ACTIVE", "only ACTIVE plans can be revised", { status: previous.status });
    const running = taskRows(store.db, previous.id).filter((task) => task.status === "RUNNING");
    if (running.length > 0) panicError("AI_PANIC_PLAN_BUSY", "stop running tasks before revising the plan", { plan_id: previous.id, running_tasks: running.map((task) => task.id) });
    store.db.prepare("UPDATE ai_panic_plans SET status='CANCELLED',updated_at=? WHERE plan_id=?").run(created, previous.id);
    invalidatePlanEvidence(store.db, { project, plan_id: previous.id, revision: previous.revision + 1, reason: "previous plan was superseded by a revised plan" });
    materializePlan(store, analysis, project, newPlanId, created);
    store.db.prepare("INSERT INTO ai_panic_plan_links(plan_id,supersedes_plan_id,reason,created_at) VALUES(?,?,?,?)").run(newPlanId, previous.id, reason, created);
    const payload = { ...planPayload(store, newPlanId, project, analysisId, 1), supersedes_plan_id: previous.id, revision_reason: reason };
    recordExecutionEvent(store, {
      project,
      plan_id: previous.id,
      revision: previous.revision + 1,
      event_type: "REVISION_INVALIDATED",
      category: "OBSERVED",
      origin: "INTERNAL_TRANSITION",
      source: "ai_panic.revise_plan",
      source_revision: analysis.prompt_hash,
      result: { supersedes_plan_id: newPlanId, previous_status: "ACTIVE", next_status: "CANCELLED", reason },
      dedupe_key: `plan:${previous.id}:revised:${newPlanId}`,
    });
    recordExecutionEvent(store, {
      project,
      plan_id: newPlanId,
      revision: 1,
      event_type: "PLAN_CREATED",
      category: "OBSERVED",
      origin: "INTERNAL_TRANSITION",
      source: "ai_panic.revise_plan",
      source_revision: analysis.prompt_hash,
      result: { supersedes_plan_id: previous.id, task_count: taskRows(store.db, newPlanId).length },
      dedupe_key: `plan:${newPlanId}:created`,
    });
    if (idempotencyKey !== undefined) saveEvent(store.db, newPlanId, project, operation, idempotencyKey, payload);
    return payload;
  });
  return result;
}

function refreshReady(store: AiPanicStore, planId: string, project: string, revision: number): void {
  const tasks = taskRows(store.db, planId);
  const done = new Set(tasks.filter((task) => task.status === "COMPLETED").map((task) => task.id));
  const update = store.db.prepare("UPDATE ai_panic_tasks SET status=?, updated_at=? WHERE task_id=? AND status='PENDING'");
  for (const task of tasks) {
    if (task.status === "PENDING" && task.dependencies.every((dependency) => done.has(dependency))) {
      update.run("READY", nowIso(), task.id);
      recordExecutionEvent(store, {
        project,
        plan_id: planId,
        task_id: task.id,
        revision,
        event_type: "TASK_READY",
        category: "OBSERVED",
        origin: "INTERNAL_TRANSITION",
        source: "ai_panic.refresh_ready",
        attempt: task.attempt,
        result: { status: "READY", dependency_count: task.dependencies.length },
        dedupe_key: `task:${task.id}:ready:${revision}`,
      });
    }
  }
}

function reapExpiredLeases(store: AiPanicStore, planId: string, project: string, revision: number): void {
  const now = nowIso();
  const expired = store.db.prepare("SELECT task_id,claimed_by,attempt,lease_until FROM ai_panic_tasks WHERE plan_id=? AND status='RUNNING' AND lease_until IS NOT NULL AND lease_until < ?").all(planId, now) as Array<{ task_id: string; claimed_by?: string | null; attempt: number; lease_until?: string | null }>;
  for (const row of expired) {
    store.db.prepare("UPDATE ai_panic_tasks SET status='FAILED',error_json=?,updated_at=? WHERE task_id=?").run(JSON.stringify({ reason: "EXECUTOR_LEASE_EXPIRED", message: "task lease expired before a result was submitted" }), now, row.task_id);
    releaseLocks(store.db, row.task_id);
    recordExecutionEvent(store, {
      project,
      plan_id: planId,
      task_id: row.task_id,
      revision,
      event_type: "TASK_FAILED",
      category: "OBSERVED",
      origin: "INTERNAL_TRANSITION",
      source: "ai_panic.lease_reaper",
      actor_id: row.claimed_by ?? undefined,
      attempt: Number(row.attempt),
      result: { status: "FAILED", reason: "EXECUTOR_LEASE_EXPIRED", lease_until: row.lease_until ?? null },
      dedupe_key: `task:${row.task_id}:lease-expired:${row.attempt}`,
    });
  }
}

function scopesConflict(left: string[], right: string[]): boolean {
  for (const a of left) for (const b of right) {
    if (a === b || a === "**" || b === "**") return true;
    const normalize = (value: string) => value.replace(/\\/g, "/").replace(/\*\*/g, "*");
    const na = normalize(a).replace(/\*$/u, "");
    const nb = normalize(b).replace(/\*$/u, "");
    if (na.startsWith(nb) || nb.startsWith(na)) return true;
  }
  return false;
}

function normalizedRelativePath(value: string, field: string): string {
  const normalized = value.replace(/\\/g, "/").trim();
  if (normalized === "" || normalized.startsWith("/") || /^[A-Za-z]:\//u.test(normalized) || normalized.split("/").some((part) => part === "..")) {
    panicError("AI_PANIC_FILE_SCOPE_VIOLATION", `${field} must be a relative path inside the task scope`, { field, value });
  }
  return normalized.replace(/^\.\//u, "");
}

function pathMatchesScope(file: string, scope: string): boolean {
  const normalizedFile = normalizedRelativePath(file, "changed_files");
  const normalizedScope = normalizedRelativePath(scope, "file_scope");
  if (normalizedScope === "**" || normalizedScope === normalizedFile) return true;
  if (normalizedScope.endsWith("/**")) {
    const prefix = normalizedScope.slice(0, -3).replace(/\/$/u, "");
    return normalizedFile === prefix || normalizedFile.startsWith(`${prefix}/`);
  }
  if (normalizedScope.endsWith("/*")) {
    const prefix = normalizedScope.slice(0, -2).replace(/\/$/u, "");
    return normalizedFile.startsWith(`${prefix}/`) && !normalizedFile.slice(prefix.length + 1).includes("/");
  }
  return false;
}

function validateResultContract(result: Record<string, unknown>, checks: string[], changedFiles: string[]): string[] {
  if (typeof result.summary !== "string" || result.summary.trim() === "") panicError("AI_PANIC_RESULT_INVALID", "result.summary is required");
  if (!Object.prototype.hasOwnProperty.call(result, "evidence")) panicError("AI_PANIC_RESULT_INVALID", "result.evidence is required");
  if (!Object.prototype.hasOwnProperty.call(result, "checks")) panicError("AI_PANIC_RESULT_INVALID", "result.checks is required");
  if (!Object.prototype.hasOwnProperty.call(result, "changed_files")) panicError("AI_PANIC_RESULT_INVALID", "result.changed_files is required");
  if (!Object.prototype.hasOwnProperty.call(result, "blockers")) panicError("AI_PANIC_RESULT_INVALID", "result.blockers is required");
  if (!Array.isArray(result.checks) || !Array.isArray(result.changed_files) || !Array.isArray(result.blockers)) panicError("AI_PANIC_RESULT_INVALID", "result.checks, result.changed_files and result.blockers must be arrays");
  const resultEvidence = result.evidence;
  if (!((typeof resultEvidence === "string" && resultEvidence.trim() !== "") || (Array.isArray(resultEvidence) && resultEvidence.length > 0))) panicError("AI_PANIC_RESULT_INVALID", "result.evidence must contain evidence");
  const resultChecks = stringList(result.checks, "result.checks", MAX_ARRAY_ITEMS, 1000);
  const resultChangedFiles = stringList(result.changed_files, "result.changed_files", MAX_ARRAY_ITEMS, 500);
  const blockers = stringList(result.blockers, "result.blockers", MAX_ARRAY_ITEMS, 1000);
  if (JSON.stringify(resultChecks) !== JSON.stringify(checks) || JSON.stringify(resultChangedFiles) !== JSON.stringify(changedFiles)) panicError("AI_PANIC_RESULT_INVALID", "result checks and changed_files must match the transport fields");
  return blockers;
}

function assertRevision(plan: StoredPlan, expected: number | undefined): void {
  if (expected !== undefined && (!Number.isInteger(expected) || expected !== plan.revision)) panicError("AI_PANIC_REVISION_CONFLICT", "plan revision changed; reload before updating", { expected, actual: plan.revision });
}

function releaseLocks(db: DatabaseSyncType, taskId: string): void {
  db.prepare("DELETE FROM ai_panic_locks WHERE task_id=?").run(taskId);
}

function dispatchForAttempt(db: DatabaseSyncType, planId: string, taskId: string, attempt: number): StoredDispatch | null {
  const row = db.prepare("SELECT * FROM ai_panic_dispatches WHERE plan_id=? AND task_id=? AND attempt=?").get(planId, taskId, attempt) as Record<string, unknown> | undefined;
  return row === undefined ? null : rowDispatch(row);
}

function nextDispatchAttempt(db: DatabaseSyncType, planId: string, taskId: string): number {
  const row = db.prepare("SELECT MAX(attempt) AS attempt FROM ai_panic_dispatches WHERE plan_id=? AND task_id=?").get(planId, taskId) as { attempt?: unknown };
  return (row.attempt === null || row.attempt === undefined ? 0 : Number(row.attempt)) + 1;
}

function dispatchIsRetryable(state: TaskExecutionState): boolean {
  return state === "DISPATCH_BLOCKED" || state === "FAILED";
}

function adapterReceiptIdentity(receipt: AgentDispatchReceipt): void {
  if (receipt.accepted === true && (typeof receipt.executor_id !== "string" || receipt.executor_id.trim() === "" || typeof receipt.receipt_id !== "string" || receipt.receipt_id.trim() === "")) {
    throw new Error("accepted dispatcher receipts require executor_id and receipt_id");
  }
  const executionStates = ["ACCEPTED", "EXECUTING", "RESULT_CLAIMED", "SUCCEEDED", "FAILED", "INTERRUPTED", "UNKNOWN"] as string[];
  if (receipt.execution_state !== undefined && !executionStates.includes(receipt.execution_state)) {
    throw new Error("dispatcher returned an invalid execution_state");
  }
}

function dispatchReceiptMetrics(receipt: AgentDispatchReceipt): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const scalar: Array<[string, unknown]> = [
    ["host", receipt.host], ["session_id", receipt.session_id], ["correlation_id", receipt.correlation_id],
    ["preflight_id", receipt.preflight_id],
    ["permissions_verified", receipt.permissions_verified],
    ["execution_state", receipt.execution_state], ["execution_outcome", receipt.execution_outcome],
    ["result_ref", receipt.result_ref], ["result_available", receipt.result_available],
    ["completeness", receipt.completeness], ["timed_out", receipt.timed_out],
    ["changed_file_count", receipt.changed_file_count], ["changed_files", receipt.changed_files?.slice(0, 32)], ["observed_at", receipt.observed_at],
    ["started_at", receipt.started_at], ["completed_at", receipt.completed_at],
  ];
  for (const [key, value] of scalar) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value === null) result[key] = value;
    else if (Array.isArray(value) && value.every((item) => typeof item === "string")) result[key] = value.slice(0, 32);
  }
  return result;
}

function verificationReceiptMetrics(receipt: AgentVerificationReceipt, allowExecutionRootKey = false): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const scalar: Array<[string, unknown]> = [
    ["verification_id", receipt.verification_id], ["verification_command", receipt.command],
    ["exit_code", receipt.exit_code], ["duration_ms", receipt.duration_ms],
    ["environment_id", receipt.environment_id], ["artifact_ref", receipt.artifact_ref],
    ["observed_at", receipt.observed_at], ["planned_check_count", receipt.planned_check_count], ["planned_test_count", receipt.planned_test_count],
  ];
  for (const [key, value] of scalar) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value === null) result[key] = value;
  }
  if (allowExecutionRootKey && typeof receipt.execution_root_key === "string" && /^[a-f0-9]{32}$/u.test(receipt.execution_root_key)) {
    result.execution_root_key = receipt.execution_root_key;
  }
  return result;
}

function integrationReceiptMetrics(receipt: AgentIntegrationReceipt): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const scalar: Array<[string, unknown]> = [
    ["integration_id", receipt.integration_id], ["artifact_ref", receipt.artifact_ref],
    ["changed_file_count", receipt.changed_file_count], ["out_of_scope_count", receipt.out_of_scope_count],
    ["observed_at", receipt.observed_at], ["preflight_id", receipt.preflight_id], ["impact_candidate_count", receipt.impact_candidate_count], ["impact_match_count", receipt.impact_match_count],
  ];
  for (const [key, value] of scalar) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value === null) result[key] = value;
  }
  return result;
}

function adapterFailureCount(db: DatabaseSyncType, project: string, planId: string, taskId: string, eventType: "TASK_VERIFICATION_FAILED" | "TASK_INTEGRATION_FAILED", dispatchId: string): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM ai_panic_evidence WHERE project=? AND plan_id=? AND task_id=? AND event_schema_version=? AND event_type=? AND result_json LIKE ?")
    .get(project, planId, taskId, 1, eventType, `%\"dispatch_id\":\"${dispatchId}\"%`) as { n: number };
  return Number(row.n);
}

function updateDispatch(db: DatabaseSyncType, dispatchId: string, state: TaskExecutionState, fields: { executor_id?: string | null; receipt_id?: string | null; host?: string | null; session_id?: string | null; correlation_id?: string | null; cancel_request_id?: string | null; cancel_requested_at?: string | null; result_hash?: string | null; verification_id?: string | null; integration_id?: string | null; reason?: string | null } = {}): void {
  db.prepare("UPDATE ai_panic_dispatches SET state=?,executor_id=COALESCE(?,executor_id),receipt_id=COALESCE(?,receipt_id),host=COALESCE(?,host),session_id=COALESCE(?,session_id),correlation_id=COALESCE(?,correlation_id),cancel_request_id=COALESCE(?,cancel_request_id),cancel_requested_at=COALESCE(?,cancel_requested_at),result_hash=COALESCE(?,result_hash),verification_id=COALESCE(?,verification_id),integration_id=COALESCE(?,integration_id),reason=?,updated_at=? WHERE dispatch_id=?")
    .run(state, fields.executor_id ?? null, fields.receipt_id ?? null, fields.host ?? null, fields.session_id ?? null, fields.correlation_id ?? null, fields.cancel_request_id ?? null, fields.cancel_requested_at ?? null, fields.result_hash ?? null, fields.verification_id ?? null, fields.integration_id ?? null, fields.reason ?? null, nowIso(), dispatchId);
}

function insertDispatch(store: AiPanicStore, plan: StoredPlan, task: StoredTask, agentId: string, attempt: number, brief: Record<string, unknown>, state: TaskExecutionState, dispatchId: string, reason?: string): StoredDispatch {
  const created = nowIso();
  const briefHash = String(brief.brief_hash ?? sha256Hex(canonicalJson(brief)));
  store.db.prepare("INSERT INTO ai_panic_dispatches(dispatch_id,project,plan_id,task_id,agent_id,attempt,state,brief_json,brief_hash,plan_revision,reason,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(dispatchId, plan.project, plan.id, task.id, agentId, attempt, state, JSON.stringify(brief), briefHash, plan.revision, reason ?? null, created, created);
  return rowDispatch(store.db.prepare("SELECT * FROM ai_panic_dispatches WHERE dispatch_id=?").get(dispatchId) as Record<string, unknown>);
}

/**
 * Ask the host to dispatch a task.  The adapter is the only path that can
 * produce ACCEPTED/EXECUTING evidence; with no adapter the task remains READY
 * and the returned BLOCKED state is explicit.
 */
export function dispatchTask(store: AiPanicStore, input: DispatchTaskInput, project: string): Record<string, unknown> {
  const projectName = text(project, "project", 200, true) as string;
  const planId = text(input.plan_id, "plan_id", 120, true) as string;
  const taskId = text(input.task_id, "task_id", 160, true) as string;
  const key = input.idempotency_key === undefined ? undefined : text(input.idempotency_key, "idempotency_key", 200, true);
  if (key !== undefined) { const prior = priorEvent(store.db, "dispatch_task", projectName, key); if (prior !== null) return prior; }
  const plan = planRow(store.db, planId);
  validatePlanProject(plan, projectName);
  if (plan.status !== "ACTIVE") panicError("AI_PANIC_PLAN_NOT_ACTIVE", "only ACTIVE plans can dispatch tasks", { status: plan.status });
  const task = taskForPlan(store, plan.id, taskId);
  if (task.status !== "READY" && !(task.status === "FAILED" && task.attempt < MAX_ATTEMPTS)) panicError("AI_PANIC_TASK_NOT_READY", "task dependencies are not completed or task is already owned", { task_id: task.id, status: task.status, attempts: task.attempt });
  const allTasks = taskRows(store.db, plan.id);
  if (task.dependencies.some((dependency) => !allTasks.some((candidate) => candidate.id === dependency && candidate.status === "COMPLETED"))) panicError("AI_PANIC_TASK_NOT_READY", "task dependencies are not completed", { task_id: task.id, dependencies: task.dependencies });
  const agentId = text(input.agent_id ?? task.owner_role, "agent_id", 160, true) as string;
  const profile = getAgentProfile(agentId, input.prompt_hash === undefined ? undefined : text(input.prompt_hash, "prompt_hash", 128, true));
  if (task.owner_role !== profile.agent_id) panicError("AI_PANIC_ROLE_MISMATCH", "agent profile does not own this task", { task_id: task.id, required: task.owner_role, actual: profile.agent_id });
  const previous = latestDispatch(store.db, task.id);
  if (previous !== null && !dispatchIsRetryable(previous.state)) {
    const payload = { dispatch_id: previous.dispatch_id, state: previous.state, task: publicTaskWithExecution(store.db, task), brief: previous.brief, idempotent: true, execution: executionProjection(store.db, task.id), real_execution: previous.state === "EXECUTING" || ["RESULT_CLAIMED", "VERIFIED", "INTEGRATED"].includes(previous.state) };
    if (key !== undefined) saveEvent(store.db, plan.id, projectName, "dispatch_task", key, payload);
    return payload;
  }
  let preflight: AiPanicPreflightResult | undefined;
  if (input.root !== undefined) {
    const root = text(input.root, "root", 2_000, true) as string;
    try {
      preflight = runAiPanicPreflight({
        plan_id: plan.id,
        task_id: task.id,
        revision: plan.revision,
        project: projectName,
        root,
        target_symbols: input.target_symbols,
        target_paths: input.target_paths,
        authorized_scope: task.file_scope,
        cache_dir: input.cache_dir,
      });
    } catch (error) {
      preflight = unavailableAiPanicPreflight({ plan_id: plan.id, task_id: task.id, revision: plan.revision, project: projectName, root, target_symbols: input.target_symbols, target_paths: input.target_paths, authorized_scope: task.file_scope, cache_dir: input.cache_dir, max_depth: 3, max_results: 30 }, error instanceof Error ? error.message : String(error));
    }
  }
  const attempt = nextDispatchAttempt(store.db, plan.id, task.id);
  if (attempt > MAX_ATTEMPTS) {
    const payload = { dispatch_id: previous?.dispatch_id ?? null, state: previous?.state ?? "DISPATCH_BLOCKED", task: publicTaskWithExecution(store.db, task), brief: previous?.brief ?? null, idempotent: true, execution: executionProjection(store.db, task.id), blocked_reason: "MAX_DISPATCH_ATTEMPTS", real_execution: false };
    if (key !== undefined) saveEvent(store.db, plan.id, projectName, "dispatch_task", key, payload);
    return payload;
  }
  const brief = taskBrief(plan, task, analysisRow(store.db, plan.analysis_id), profile, attempt, preflight);
  const dispatchId = uuid("dispatch");
  const requested = withTransaction(store.db, () => {
    if (key !== undefined) {
      const prior = priorEvent(store.db, "dispatch_task", projectName, key);
      if (prior !== null) return prior;
    }
    if (preflight !== undefined) {
      const savedPreflight = persistCodebasePreflight(store, plan, task, preflight);
      recordExecutionEvent(store, {
        project: projectName, plan_id: plan.id, task_id: task.id, revision: plan.revision,
        event_type: "CODEBASE_PREFLIGHT_COMPLETED", category: "OBSERVED", origin: "INTERNAL_TRANSITION",
        source: "ai_panic.dispatch_task.preflight", source_revision: savedPreflight.preflight_id, actor_id: profile.agent_id, attempt,
        result: {
          status: savedPreflight.status,
          preflight_id: savedPreflight.preflight_id,
          preflight_status: savedPreflight.status,
          preflight_freshness: savedPreflight.map.freshness,
          confirmed_count: savedPreflight.confirmed_impact.length,
          candidate_count: savedPreflight.impact_candidates.length,
          verification_candidate_count: savedPreflight.verification_candidates.length,
          target_count: savedPreflight.targets.symbols.length + savedPreflight.targets.paths.length,
        },
        dedupe_key: `preflight:${savedPreflight.preflight_id}`,
      });
      if (savedPreflight.status !== "READY") {
        const reason = `CODEBASE_PREFLIGHT_${savedPreflight.status}`;
        insertDispatch(store, plan, task, profile.agent_id, attempt, brief, "DISPATCH_BLOCKED", dispatchId, reason);
        recordExecutionEvent(store, {
          project: projectName, plan_id: plan.id, task_id: task.id, revision: plan.revision,
          event_type: "AGENT_DISPATCH_BLOCKED", category: "OBSERVED", origin: "INTERNAL_TRANSITION",
          source: "ai_panic.dispatch_task", actor_id: profile.agent_id, attempt,
          result: { state: "DISPATCH_BLOCKED", dispatch_id: dispatchId, reason, preflight_id: savedPreflight.preflight_id, preflight_status: savedPreflight.status },
          dedupe_key: `dispatch:${dispatchId}:preflight-blocked`,
        });
        return { dispatch_id: dispatchId, state: "DISPATCH_BLOCKED", task: publicTaskWithExecution(store.db, task), brief, preflight: preflightBrief(savedPreflight), idempotent: false, blocked_reason: reason };
      }
    }
    const running = taskRows(store.db, plan.id).filter((candidate) => candidate.status === "RUNNING" && candidate.id !== task.id);
    const conflict = running.find((candidate) => scopesConflict(candidate.file_scope, task.file_scope));
    if (conflict !== undefined) {
      insertDispatch(store, plan, task, profile.agent_id, attempt, brief, "DISPATCH_BLOCKED", dispatchId, "RESOURCE_CONFLICT");
      recordExecutionEvent(store, { project: projectName, plan_id: plan.id, task_id: task.id, revision: plan.revision, event_type: "AGENT_DISPATCH_BLOCKED", category: "OBSERVED", origin: "INTERNAL_TRANSITION", source: "ai_panic.dispatch_task", actor_id: profile.agent_id, attempt, result: { state: "DISPATCH_BLOCKED", dispatch_id: dispatchId, reason: "RESOURCE_CONFLICT", conflicting_task_id: conflict.id }, dedupe_key: `dispatch:${dispatchId}:conflict` });
      return { dispatch_id: dispatchId, state: "DISPATCH_BLOCKED", task: publicTaskWithExecution(store.db, task), brief, preflight: preflight === undefined ? undefined : preflightBrief(preflight), idempotent: false, blocked_reason: "RESOURCE_CONFLICT", conflicting_task_id: conflict.id };
    }
    insertDispatch(store, plan, task, profile.agent_id, attempt, brief, "DISPATCH_REQUESTED", dispatchId);
    recordExecutionEvent(store, { project: projectName, plan_id: plan.id, task_id: task.id, revision: plan.revision, event_type: "AGENT_DISPATCH_REQUESTED", category: "OBSERVED", origin: "INTERNAL_TRANSITION", source: "ai_panic.dispatch_task", source_revision: String(brief.brief_hash), actor_id: profile.agent_id, attempt, result: { state: "DISPATCH_REQUESTED", dispatch_id: dispatchId, brief_hash: String(brief.brief_hash), preflight_id: preflight?.preflight_id ?? null }, dedupe_key: `dispatch:${dispatchId}:requested` });
    return { dispatch_id: dispatchId, state: "DISPATCH_REQUESTED", task: publicTaskWithExecution(store.db, task), brief, preflight: preflight === undefined ? undefined : preflightBrief(preflight), idempotent: false };
  });
  if (requested.idempotent === true || requested.state === "DISPATCH_BLOCKED" || store.dispatcher === undefined) {
    if (store.dispatcher === undefined && requested.idempotent !== true && requested.state === "DISPATCH_REQUESTED") {
      withTransaction(store.db, () => {
        updateDispatch(store.db, dispatchId, "DISPATCH_BLOCKED", { reason: "NO_AGENT_DISPATCHER" });
        recordExecutionEvent(store, { project: projectName, plan_id: plan.id, task_id: task.id, revision: plan.revision, event_type: "AGENT_DISPATCH_BLOCKED", category: "OBSERVED", origin: "INTERNAL_TRANSITION", source: "ai_panic.dispatch_task", actor_id: profile.agent_id, attempt, result: { state: "DISPATCH_BLOCKED", dispatch_id: dispatchId, reason: "NO_AGENT_DISPATCHER" }, dedupe_key: `dispatch:${dispatchId}:blocked` });
      });
      const payload = { ...requested, state: "DISPATCH_BLOCKED", execution: executionProjection(store.db, task.id), blocked_reason: "NO_AGENT_DISPATCHER", real_execution: false };
      if (key !== undefined) saveEvent(store.db, plan.id, projectName, "dispatch_task", key, payload);
      return payload;
    }
    const payload = { ...requested, execution: executionProjection(store.db, task.id), real_execution: requested.state === "EXECUTING" };
    if (key !== undefined) saveEvent(store.db, plan.id, projectName, "dispatch_task", key, payload);
    return payload;
  }
  let receipt: AgentDispatchReceipt;
  try {
    receipt = store.dispatcher.dispatch({ dispatch_id: dispatchId, project: projectName, plan_id: plan.id, task_id: task.id, agent_id: profile.agent_id, attempt, brief });
    if (!isPlainObject(receipt) || typeof receipt.accepted !== "boolean") throw new Error("dispatcher returned an invalid receipt");
    adapterReceiptIdentity(receipt);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    withTransaction(store.db, () => {
      updateDispatch(store.db, dispatchId, "FAILED", { reason });
      recordExecutionEvent(store, { project: projectName, plan_id: plan.id, task_id: task.id, revision: plan.revision, event_type: "AGENT_DISPATCH_FAILED", category: "OBSERVED", origin: "INTERNAL_TRANSITION", source: "ai_panic.dispatch_task", actor_id: profile.agent_id, attempt, result: { state: "FAILED", dispatch_id: dispatchId, reason }, dedupe_key: `dispatch:${dispatchId}:failed` });
    });
    const payload = { ...requested, state: "FAILED", execution: executionProjection(store.db, task.id), blocked_reason: reason, real_execution: false };
    if (key !== undefined) saveEvent(store.db, plan.id, projectName, "dispatch_task", key, payload);
    return payload;
  }
  const callbackState = dispatchForAttempt(store.db, plan.id, task.id, attempt)?.state;
  const hostFailure = receipt.execution_state === "FAILED" || receipt.execution_state === "INTERRUPTED";
  const hostUnknown = receipt.execution_state === "UNKNOWN" || receipt.timed_out === true;
  const reportedState: TaskExecutionState | undefined = receipt.execution_state === "SUCCEEDED"
    ? "RESULT_CLAIMED"
    : receipt.execution_state === "INTERRUPTED"
      ? "FAILED"
      : receipt.execution_state !== undefined && (TASK_EXECUTION_STATES as readonly string[]).includes(receipt.execution_state)
        ? receipt.execution_state as TaskExecutionState
        : undefined;
  const state: TaskExecutionState = callbackState === "RESULT_CLAIMED" || callbackState === "VERIFIED" || callbackState === "INTEGRATED"
    ? callbackState
    : receipt.accepted !== true ? "DISPATCH_BLOCKED" : hostFailure ? "FAILED" : hostUnknown ? "UNKNOWN" : reportedState ?? (receipt.started === true ? "EXECUTING" : "ACCEPTED");
  withTransaction(store.db, () => {
    const currentPlan = planRow(store.db, plan.id);
    updateDispatch(store.db, dispatchId, state, { executor_id: receipt.executor_id ?? null, receipt_id: receipt.receipt_id ?? null, host: receipt.host ?? null, session_id: receipt.session_id ?? null, correlation_id: receipt.correlation_id ?? dispatchId, reason: receipt.reason ?? (receipt.accepted ? null : "DISPATCH_REJECTED") });
    const emit = (eventType: "AGENT_DISPATCH_BLOCKED" | "AGENT_ACCEPTED" | "AGENT_EXECUTION_STARTED" | "AGENT_RESULT_RECEIVED", eventState: TaskExecutionState): void => {
      recordExecutionEvent(store, { project: projectName, plan_id: plan.id, task_id: task.id, revision: currentPlan.revision, event_type: eventType, category: "OBSERVED", origin: eventType === "AGENT_DISPATCH_BLOCKED" ? "INTERNAL_TRANSITION" : "REGISTERED_MECHANISM", source: "ai_panic.dispatch_task.adapter", source_revision: receipt.receipt_id, actor_id: profile.agent_id, attempt, result: { state: eventState, dispatch_id: dispatchId, executor_id: receipt.executor_id ?? null, reason: receipt.reason ?? null, ...dispatchReceiptMetrics(receipt) }, dedupe_key: `dispatch:${dispatchId}:${eventType.toLowerCase()}` });
    };
    if (state === "DISPATCH_BLOCKED" || state === "FAILED") emit("AGENT_DISPATCH_BLOCKED", state);
    else {
      emit("AGENT_ACCEPTED", "ACCEPTED");
      if (["EXECUTING", "UNKNOWN", "RESULT_CLAIMED", "VERIFIED", "INTEGRATED"].includes(state)) emit("AGENT_EXECUTION_STARTED", state === "UNKNOWN" ? "UNKNOWN" : "EXECUTING");
      if (["RESULT_CLAIMED", "VERIFIED", "INTEGRATED"].includes(state)) emit("AGENT_RESULT_RECEIVED", "RESULT_CLAIMED");
    }
    if (key !== undefined) saveEvent(store.db, plan.id, projectName, "dispatch_task", key, { ...requested, state, receipt: dispatchReceiptMetrics(receipt), execution: executionProjection(store.db, task.id), real_execution: receipt.accepted === true && (receipt.started === true || ["UNKNOWN", "RESULT_CLAIMED", "VERIFIED", "INTEGRATED"].includes(state)) });
  });
  return { ...requested, state, execution: executionProjection(store.db, task.id), preflight: preflight === undefined ? undefined : preflightBrief(preflight), receipt: { accepted: receipt.accepted, started: receipt.started === true, executor_id: receipt.executor_id ?? null, receipt_id: receipt.receipt_id ?? null, ...dispatchReceiptMetrics(receipt) }, real_execution: receipt.accepted === true && (receipt.started === true || ["UNKNOWN", "RESULT_CLAIMED", "VERIFIED", "INTEGRATED"].includes(state)) };
}

function briefRoot(dispatch: StoredDispatch): string | undefined {
  const preflight = dispatch.brief.codebase_preflight;
  if (!isPlainObject(preflight) || typeof preflight.root !== "string" || preflight.root.trim() === "") return undefined;
  return preflight.root;
}

function validateLifecycleBinding(plan: StoredPlan, dispatch: StoredDispatch, root: string | undefined, revision: number | undefined): void {
  assertRevision(plan, revision);
  if (revision !== undefined && dispatch.plan_revision !== 0 && dispatch.plan_revision !== revision) {
    panicError("AI_PANIC_REVISION_CONFLICT", "dispatch belongs to a different plan revision", { dispatch_revision: dispatch.plan_revision, requested_revision: revision });
  }
  if (root !== undefined) {
    const plannedRoot = briefRoot(dispatch);
    if (plannedRoot === undefined || !samePath(root, plannedRoot)) panicError("AI_PANIC_ARGUMENT_INVALID", "task root does not match the persisted dispatch root", { field: "root", task_id: dispatch.task_id });
  }
}

function lifecycleResultHash(dispatch: StoredDispatch, receipt: AgentReconciliationReceipt | AgentCancellationReceipt): string {
  return sha256Hex(canonicalJson({
    dispatch_id: dispatch.dispatch_id,
    revision: dispatch.plan_revision,
    session_id: receipt.session_id ?? dispatch.session_id,
    execution_state: receipt.execution_state ?? null,
    execution_outcome: receipt.execution_outcome ?? null,
    result_ref: receipt.result_ref ?? null,
    changed_files: receipt.changed_files?.slice(0, MAX_ARRAY_ITEMS) ?? [],
  }));
}

function cancellationState(receipt: AgentCancellationReceipt, previous: TaskExecutionState): TaskExecutionState {
  if (receipt.confirmed === true || receipt.execution_state === "CANCELLED" || receipt.execution_outcome === "cancelled") return "CANCELLED";
  if (receipt.execution_outcome === "succeeded" || receipt.execution_state === "RESULT_CLAIMED" || receipt.execution_state === "VERIFIED" || receipt.execution_state === "INTEGRATED") return "RESULT_CLAIMED";
  if (receipt.execution_outcome === "failed" || receipt.execution_state === "FAILED") return "FAILED";
  if (receipt.requested === true) return "CANCEL_REQUESTED";
  return previous === "CANCEL_REQUESTED" ? "UNKNOWN" : "UNKNOWN";
}

function reconciliationState(receipt: AgentReconciliationReceipt): TaskExecutionState {
  if (receipt.execution_state === "CANCELLED" || receipt.state === "cancelled") return "CANCELLED";
  if (receipt.execution_state === "FAILED" || receipt.state === "failed") return "FAILED";
  if (receipt.execution_state === "RESULT_CLAIMED" || receipt.state === "completed") return "RESULT_CLAIMED";
  if (receipt.execution_state === "VERIFIED" || receipt.execution_state === "INTEGRATED") return receipt.execution_state;
  if (receipt.state === "running" || receipt.execution_state === "EXECUTING" || receipt.execution_state === "ACCEPTED" || receipt.execution_state === "ASSIGNED") return "EXECUTING";
  return "UNKNOWN";
}

function cancellationEventResult(dispatch: StoredDispatch, receipt: AgentCancellationReceipt, state: TaskExecutionState): Record<string, unknown> {
  return {
    state,
    dispatch_id: dispatch.dispatch_id,
    dispatch_revision: dispatch.plan_revision,
    executor_id: dispatch.executor_id,
    host: receipt.host ?? dispatch.host,
    session_id: receipt.session_id ?? dispatch.session_id,
    correlation_id: receipt.correlation_id ?? dispatch.correlation_id ?? dispatch.dispatch_id,
    cancel_request_id: dispatch.cancel_request_id,
    cancellation_id: receipt.cancellation_id ?? null,
    requested: receipt.requested,
    confirmed: receipt.confirmed ?? false,
    reason: receipt.reason ?? null,
    execution_state: receipt.execution_state ?? null,
    execution_outcome: receipt.execution_outcome ?? "unknown",
    result_ref: receipt.result_ref ?? null,
    changed_file_count: receipt.changed_file_count ?? receipt.changed_files?.length ?? 0,
    observed_at: receipt.observed_at ?? nowIso(),
  };
}

function markTaskCancelled(db: DatabaseSyncType, taskId: string, reason: string, changedFiles: string[] = []): void {
  const row = db.prepare("SELECT status,changed_files_json,error_json FROM ai_panic_tasks WHERE task_id=?").get(taskId) as Record<string, unknown> | undefined;
  if (row === undefined || String(row.status) === "COMPLETED") return;
  const existingFiles = parseJson<string[]>(row.changed_files_json, []);
  const files = [...new Set([...existingFiles, ...changedFiles])].slice(0, MAX_ARRAY_ITEMS);
  db.prepare("UPDATE ai_panic_tasks SET status='BLOCKED',error_json=?,changed_files_json=?,updated_at=? WHERE task_id=?")
    .run(JSON.stringify({ message: reason, cancellation: true, automatic_rollback: false }), JSON.stringify(files), nowIso(), taskId);
  releaseLocks(db, taskId);
}

/** Request cancellation for one persisted dispatch.  A request is recorded before
 * contacting the host so a crash cannot turn a retry into a second abort call. */
export function cancelTask(store: AiPanicStore, input: CancelTaskInput, project: string): Record<string, unknown> {
  const projectName = text(project, "project", 200, true) as string;
  const key = input.idempotency_key === undefined ? undefined : text(input.idempotency_key, "idempotency_key", 200, true);
  if (key !== undefined) { const prior = priorEvent(store.db, "cancel_task", projectName, key); if (prior !== null) return prior; }
  const plan = planRow(store.db, text(input.plan_id, "plan_id", 120, true) as string);
  validatePlanProject(plan, projectName);
  assertRevision(plan, input.revision);
  const task = taskForPlan(store, plan.id, text(input.task_id, "task_id", 160, true) as string);
  const dispatch = latestDispatch(store.db, task.id);
  if (dispatch === null) {
    const payload = withTransaction(store.db, () => {
      markTaskCancelled(store.db, task.id, "CANCELLED_BEFORE_DISPATCH");
      recordExecutionEvent(store, { project: projectName, plan_id: plan.id, task_id: task.id, revision: plan.revision, event_type: "AGENT_CANCELLATION_CONFIRMED", category: "OBSERVED", origin: "INTERNAL_TRANSITION", source: "ai_panic.cancel_task", result: { state: "CANCELLED", reason: "CANCELLED_BEFORE_DISPATCH", cancel_request_id: null, confirmed: true, requested: false }, dedupe_key: `cancel:${task.id}:before-dispatch` });
      const updated = rowTask(store.db.prepare("SELECT * FROM ai_panic_tasks WHERE task_id=?").get(task.id) as Record<string, unknown>);
      return { plan_id: plan.id, task: publicTaskWithExecution(store.db, updated), state: "PLANNED", cancellation_state: "CANCELLED_BEFORE_DISPATCH", host_called: false, real_cancellation: false };
    });
    if (key !== undefined) saveEvent(store.db, plan.id, projectName, "cancel_task", key, payload);
    return payload;
  }
  validateLifecycleBinding(plan, dispatch, input.root === undefined ? undefined : text(input.root, "root", 2_000, true), input.revision);
  if (dispatch.state === "CANCELLED" || dispatch.state === "FAILED" || dispatch.state === "DISPATCH_BLOCKED" || dispatch.state === "RESULT_CLAIMED" || dispatch.state === "VERIFIED" || dispatch.state === "INTEGRATED") {
    const payload = { plan_id: plan.id, task: publicTaskWithExecution(store.db, task), state: dispatch.state, cancellation_state: dispatch.state === "CANCELLED" ? "CANCELLED" : dispatch.state === "RESULT_CLAIMED" ? "COMPLETED_BEFORE_CANCEL" : "NOT_REQUESTED", host_called: false, idempotent: true, real_cancellation: dispatch.state === "CANCELLED" };
    if (key !== undefined) saveEvent(store.db, plan.id, projectName, "cancel_task", key, payload);
    return payload;
  }
  if (dispatch.cancel_request_id !== null || dispatch.state === "CANCEL_REQUESTED") {
    const payload = { plan_id: plan.id, task: publicTaskWithExecution(store.db, task), state: dispatch.state, cancellation_state: "PENDING_CONFIRMATION", cancel_request_id: dispatch.cancel_request_id, host_called: false, idempotent: true, real_cancellation: false };
    if (key !== undefined) saveEvent(store.db, plan.id, projectName, "cancel_task", key, payload);
    return payload;
  }
  if (store.dispatcher?.cancel === undefined) {
    const payload = { plan_id: plan.id, task: publicTaskWithExecution(store.db, task), state: dispatch.state, cancellation_state: "BLOCKED", blocked_reason: "NO_CANCELLATION_ADAPTER", host_called: false, real_cancellation: false };
    if (key !== undefined) saveEvent(store.db, plan.id, projectName, "cancel_task", key, payload);
    return payload;
  }
  const cancelRequestId = `cancel:${sha256Hex(dispatch.dispatch_id).slice(0, 24)}`;
  withTransaction(store.db, () => {
    updateDispatch(store.db, dispatch.dispatch_id, "CANCEL_REQUESTED", { cancel_request_id: cancelRequestId, cancel_requested_at: nowIso(), reason: "CANCELLATION_REQUESTED" });
    recordExecutionEvent(store, { project: projectName, plan_id: plan.id, task_id: task.id, revision: plan.revision, event_type: "AGENT_CANCELLATION_REQUESTED", category: "OBSERVED", origin: "INTERNAL_TRANSITION", source: "ai_panic.cancel_task", actor_id: dispatch.agent_id, attempt: dispatch.attempt, result: { state: "CANCEL_REQUESTED", dispatch_id: dispatch.dispatch_id, cancel_request_id: cancelRequestId, dispatch_revision: dispatch.plan_revision, requested: true, confirmed: false }, dedupe_key: `cancel:${dispatch.dispatch_id}:requested` });
  });
  let receipt: AgentCancellationReceipt;
  try {
    receipt = store.dispatcher.cancel({ dispatch_id: dispatch.dispatch_id, project: projectName, plan_id: plan.id, task_id: task.id, agent_id: dispatch.agent_id, attempt: dispatch.attempt, revision: dispatch.plan_revision, executor_id: dispatch.executor_id, receipt_id: dispatch.receipt_id, host: dispatch.host, session_id: dispatch.session_id, correlation_id: dispatch.correlation_id ?? dispatch.dispatch_id, cancel_request_id: cancelRequestId, brief: dispatch.brief });
    if (!isPlainObject(receipt) || typeof receipt.requested !== "boolean") throw new Error("cancellation adapter returned an invalid receipt");
  } catch (error) {
    // An adapter exception does not prove that the host received the cancel
    // command.  Preserve UNKNOWN and require reconciliation instead of
    // recording a false cancellation request.
    receipt = { requested: false, confirmed: false, reason: error instanceof Error ? error.message : String(error), execution_state: "UNKNOWN", execution_outcome: "unknown", observed_at: nowIso() };
  }
  const state = cancellationState(receipt, dispatch.state);
  const resultHash = state === "RESULT_CLAIMED" && dispatch.result_hash === null ? lifecycleResultHash(dispatch, receipt) : undefined;
  withTransaction(store.db, () => {
    updateDispatch(store.db, dispatch.dispatch_id, state, { host: receipt.host ?? dispatch.host, session_id: receipt.session_id ?? dispatch.session_id, correlation_id: receipt.correlation_id ?? dispatch.correlation_id ?? dispatch.dispatch_id, result_hash: resultHash, reason: receipt.reason ?? (state === "CANCELLED" ? "CANCELLATION_CONFIRMED" : "CANCELLATION_PENDING") });
    if (state === "CANCELLED") markTaskCancelled(store.db, task.id, receipt.reason ?? "CANCELLATION_CONFIRMED", receipt.changed_files ?? []);
    const eventType = state === "CANCELLED" ? "AGENT_CANCELLATION_CONFIRMED" : "AGENT_CANCELLATION_REQUESTED";
    recordExecutionEvent(store, { project: projectName, plan_id: plan.id, task_id: task.id, revision: plan.revision, event_type: eventType, category: "OBSERVED", origin: "REGISTERED_MECHANISM", source: "ai_panic.cancel_task.adapter", source_revision: receipt.cancellation_id ?? cancelRequestId, actor_id: dispatch.agent_id, attempt: dispatch.attempt, files: receipt.changed_files, result: cancellationEventResult({ ...dispatch, cancel_request_id: cancelRequestId }, receipt, state), dedupe_key: `cancel:${dispatch.dispatch_id}:${eventType.toLowerCase()}:${sha256Hex(canonicalJson(cancellationEventResult({ ...dispatch, cancel_request_id: cancelRequestId }, receipt, state))).slice(0, 16)}` });
  });
  const updated = rowTask(store.db.prepare("SELECT * FROM ai_panic_tasks WHERE task_id=?").get(task.id) as Record<string, unknown>);
  const payload = { plan_id: plan.id, task: publicTaskWithExecution(store.db, updated), state, cancellation_state: state === "CANCELLED" ? "CANCELLED" : state === "RESULT_CLAIMED" ? "COMPLETED_BEFORE_CANCEL" : state === "UNKNOWN" ? "UNKNOWN" : "PENDING_CONFIRMATION", cancel_request_id: cancelRequestId, cancellation_receipt: cancellationEventResult({ ...dispatch, cancel_request_id: cancelRequestId }, receipt, state), host_called: true, real_cancellation: state === "CANCELLED" };
  if (key !== undefined) saveEvent(store.db, plan.id, projectName, "cancel_task", key, payload);
  return payload;
}

/** Reconcile one known dispatch by reading the host; never sends a prompt. */
export function reconcileTask(store: AiPanicStore, input: ReconcileTaskInput, project: string): Record<string, unknown> {
  const projectName = text(project, "project", 200, true) as string;
  const key = input.idempotency_key === undefined ? undefined : text(input.idempotency_key, "idempotency_key", 200, true);
  if (key !== undefined) { const prior = priorEvent(store.db, "reconcile_task", projectName, key); if (prior !== null) return prior; }
  const plan = planRow(store.db, text(input.plan_id, "plan_id", 120, true) as string);
  validatePlanProject(plan, projectName);
  assertRevision(plan, input.revision);
  const task = taskForPlan(store, plan.id, text(input.task_id, "task_id", 160, true) as string);
  const dispatch = latestDispatch(store.db, task.id);
  if (dispatch === null) {
    const payload = { plan_id: plan.id, task: publicTaskWithExecution(store.db, task), state: "PLANNED", reconciliation_state: "NOT_DISPATCHED", real_reconciliation: false };
    if (key !== undefined) saveEvent(store.db, plan.id, projectName, "reconcile_task", key, payload);
    return payload;
  }
  validateLifecycleBinding(plan, dispatch, input.root === undefined ? undefined : text(input.root, "root", 2_000, true), input.revision);
  if (dispatch.state === "CANCELLED" || dispatch.state === "INTEGRATED") {
    const payload = { plan_id: plan.id, task: publicTaskWithExecution(store.db, task), state: dispatch.state, reconciliation_state: dispatch.state, idempotent: true, real_reconciliation: true };
    if (key !== undefined) saveEvent(store.db, plan.id, projectName, "reconcile_task", key, payload);
    return payload;
  }
  if (store.dispatcher?.reconcile === undefined) {
    const payload = { plan_id: plan.id, task: publicTaskWithExecution(store.db, task), state: dispatch.state, reconciliation_state: "UNKNOWN", blocked_reason: "NO_RECONCILIATION_ADAPTER", real_reconciliation: false };
    if (key !== undefined) saveEvent(store.db, plan.id, projectName, "reconcile_task", key, payload);
    return payload;
  }
  let receipt: AgentReconciliationReceipt;
  try {
    receipt = store.dispatcher.reconcile({ dispatch_id: dispatch.dispatch_id, project: projectName, plan_id: plan.id, task_id: task.id, agent_id: dispatch.agent_id, attempt: dispatch.attempt, revision: dispatch.plan_revision, executor_id: dispatch.executor_id, receipt_id: dispatch.receipt_id, host: dispatch.host, session_id: dispatch.session_id, correlation_id: dispatch.correlation_id ?? dispatch.dispatch_id, cancellation_requested: dispatch.state === "CANCEL_REQUESTED" || dispatch.cancel_request_id !== null, brief: dispatch.brief });
    if (!isPlainObject(receipt) || typeof receipt.state !== "string" || typeof receipt.execution_state !== "string") throw new Error("reconciliation adapter returned an invalid receipt");
  } catch (error) {
    receipt = { state: "unknown", execution_state: "UNKNOWN", execution_outcome: "unknown", reason: error instanceof Error ? error.message : String(error), session_id: dispatch.session_id ?? undefined, host: dispatch.host ?? undefined, correlation_id: dispatch.correlation_id ?? dispatch.dispatch_id, observed_at: nowIso() };
  }
  const state = reconciliationState(receipt);
  const resultHash = state === "RESULT_CLAIMED" && dispatch.result_hash === null ? lifecycleResultHash(dispatch, receipt) : undefined;
  const evidence = { state, dispatch_id: dispatch.dispatch_id, dispatch_revision: dispatch.plan_revision, reconciliation_state: receipt.state, execution_state: receipt.execution_state, execution_outcome: receipt.execution_outcome, host: receipt.host ?? dispatch.host, session_id: receipt.session_id ?? dispatch.session_id, correlation_id: receipt.correlation_id ?? dispatch.correlation_id ?? dispatch.dispatch_id, result_ref: receipt.result_ref ?? null, result_available: receipt.result_available ?? false, completeness: receipt.completeness ?? "unknown", messages_available: receipt.messages_available ?? false, diff_available: receipt.diff_available ?? false, session_not_found: receipt.state === "not_found", reason: receipt.reason ?? null, changed_file_count: receipt.changed_file_count ?? receipt.changed_files?.length ?? 0, observed_at: receipt.observed_at ?? nowIso() };
  withTransaction(store.db, () => {
    updateDispatch(store.db, dispatch.dispatch_id, state, { host: receipt.host ?? dispatch.host, session_id: receipt.session_id ?? dispatch.session_id, correlation_id: receipt.correlation_id ?? dispatch.correlation_id ?? dispatch.dispatch_id, result_hash: resultHash, reason: receipt.reason ?? (state === "UNKNOWN" ? "RECONCILIATION_INDETERMINATE" : null) });
    if (state === "CANCELLED") markTaskCancelled(store.db, task.id, receipt.reason ?? "CANCELLATION_CONFIRMED", receipt.changed_files ?? []);
    const stableEvidence = { ...evidence };
    delete stableEvidence.observed_at;
    recordExecutionEvent(store, { project: projectName, plan_id: plan.id, task_id: task.id, revision: plan.revision, event_type: state === "UNKNOWN" ? "AGENT_RECONCILIATION_UNKNOWN" : "AGENT_RECONCILIATION_OBSERVED", category: "OBSERVED", origin: "REGISTERED_MECHANISM", source: "ai_panic.reconcile_task.adapter", source_revision: dispatch.dispatch_id, actor_id: dispatch.agent_id, attempt: dispatch.attempt, files: receipt.changed_files, result: evidence, dedupe_key: `reconcile:${dispatch.dispatch_id}:${sha256Hex(canonicalJson(stableEvidence)).slice(0, 24)}` });
  });
  const updated = rowTask(store.db.prepare("SELECT * FROM ai_panic_tasks WHERE task_id=?").get(task.id) as Record<string, unknown>);
  const payload = { plan_id: plan.id, task: publicTaskWithExecution(store.db, updated), state, reconciliation_state: receipt.state, reconciliation_receipt: evidence, real_reconciliation: true };
  if (key !== undefined) saveEvent(store.db, plan.id, projectName, "reconcile_task", key, payload);
  return payload;
}

/** Explicit recovery of unfinished known tasks; no dispatch or background loop. */
export function recoverTasks(store: AiPanicStore, input: RecoverTasksInput, project: string): Record<string, unknown> {
  const projectName = text(project, "project", 200, true) as string;
  const limit = input.limit === undefined ? MAX_TASKS : input.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_TASKS) panicError("AI_PANIC_ARGUMENT_INVALID", `limit must be an integer from 1 through ${MAX_TASKS}`, { limit });
  let planId: string | undefined;
  if (input.plan_id !== undefined) {
    const plan = planRow(store.db, text(input.plan_id, "plan_id", 120, true) as string);
    validatePlanProject(plan, projectName);
    planId = plan.id;
  }
  const args: unknown[] = [projectName];
  const conditions = ["d.project=?", "d.state IN ('UNKNOWN','CANCEL_REQUESTED','DISPATCH_REQUESTED','ACCEPTED','ASSIGNED','EXECUTING')"];
  if (planId !== undefined) { conditions.push("d.plan_id=?"); args.push(planId); }
  if (input.task_id !== undefined) { conditions.push("d.task_id=?"); args.push(text(input.task_id, "task_id", 160, true)); }
  const rows = store.db.prepare(`SELECT d.plan_id,d.task_id FROM ai_panic_dispatches d WHERE ${conditions.join(" AND ")} ORDER BY d.updated_at LIMIT ?`).all(...args, limit) as Array<{ plan_id: unknown; task_id: unknown }>;
  const results = rows.map((row) => reconcileTask(store, { plan_id: String(row.plan_id), task_id: String(row.task_id) }, projectName));
  return { project: projectName, requested: rows.length, results, dispatch_started: false, model_calls: 0 };
}

export function verifyTask(store: AiPanicStore, input: VerifyTaskInput, project: string): Record<string, unknown> {
  const projectName = text(project, "project", 200, true) as string;
  const key = input.idempotency_key === undefined ? undefined : text(input.idempotency_key, "idempotency_key", 200, true);
  if (key !== undefined) { const prior = priorEvent(store.db, "verify_task", projectName, key); if (prior !== null) return prior; }
  const plan = planRow(store.db, text(input.plan_id, "plan_id", 120, true) as string);
  validatePlanProject(plan, projectName);
  const task = taskForPlan(store, plan.id, text(input.task_id, "task_id", 160, true) as string);
  const dispatch = latestDispatch(store.db, task.id);
  if (dispatch === null) {
    const payload = { plan_id: plan.id, task: publicTaskWithExecution(store.db, task), state: "PLANNED", blocked_reason: "NO_DISPATCH", real_verification: false };
    if (key !== undefined) saveEvent(store.db, plan.id, projectName, "verify_task", key, payload);
    return payload;
  }
  if (dispatch.state === "VERIFIED" || dispatch.state === "INTEGRATED") {
    const payload = { plan_id: plan.id, task: publicTaskWithExecution(store.db, task), state: dispatch.state, verification_id: dispatch.verification_id, real_verification: true, idempotent: true };
    if (key !== undefined) saveEvent(store.db, plan.id, projectName, "verify_task", key, payload);
    return payload;
  }
  if (dispatch.state === "FAILED") {
    const payload = { plan_id: plan.id, task: publicTaskWithExecution(store.db, task), state: dispatch.state, blocked_reason: dispatch.reason ?? "VERIFICATION_FAILED", real_verification: false };
    if (key !== undefined) saveEvent(store.db, plan.id, projectName, "verify_task", key, payload);
    return payload;
  }
  if (dispatch.state === "CANCELLED" || dispatch.state === "CANCEL_REQUESTED" || dispatch.state === "UNKNOWN") {
    const payload = { plan_id: plan.id, task: publicTaskWithExecution(store.db, task), state: dispatch.state, blocked_reason: dispatch.state === "CANCELLED" ? "EXECUTION_CANCELLED" : "EXECUTION_REQUIRES_RECONCILIATION", real_verification: false };
    if (key !== undefined) saveEvent(store.db, plan.id, projectName, "verify_task", key, payload);
    return payload;
  }
  if (dispatch.state !== "RESULT_CLAIMED") panicError("AI_PANIC_VERIFICATION_NOT_READY", "a claimed result must arrive before verification", { task_id: task.id, state: dispatch.state });
  if (store.dispatcher?.verify === undefined) {
    const payload = { plan_id: plan.id, task: publicTaskWithExecution(store.db, task), state: dispatch.state, blocked_reason: "NO_VERIFICATION_ADAPTER", real_verification: false };
    if (key !== undefined) saveEvent(store.db, plan.id, projectName, "verify_task", key, payload);
    return payload;
  }
  const agentId = text(input.agent_id ?? dispatch.agent_id, "agent_id", 160, true) as string;
  let receipt: AgentVerificationReceipt;
  try {
    receipt = store.dispatcher.verify({ dispatch_id: dispatch.dispatch_id, project: projectName, plan_id: plan.id, task_id: task.id, agent_id: agentId, result_hash: dispatch.result_hash as string, executor_id: dispatch.executor_id, receipt_id: dispatch.receipt_id, host: dispatch.host, session_id: dispatch.session_id, revision: dispatch.plan_revision, brief: dispatch.brief });
    if (!isPlainObject(receipt) || typeof receipt.verified !== "boolean") throw new Error("verification adapter returned an invalid receipt");
    if (receipt.verified === true && (typeof receipt.verification_id !== "string" || receipt.verification_id.trim() === "")) throw new Error("verified receipts require verification_id");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const failureAttempt = adapterFailureCount(store.db, projectName, plan.id, task.id, "TASK_VERIFICATION_FAILED", dispatch.dispatch_id) + 1;
    const terminal = failureAttempt >= MAX_ATTEMPTS;
    withTransaction(store.db, () => {
      if (terminal) updateDispatch(store.db, dispatch.dispatch_id, "FAILED", { reason });
      recordExecutionEvent(store, { project: projectName, plan_id: plan.id, task_id: task.id, revision: plan.revision, event_type: "TASK_VERIFICATION_FAILED", category: "OBSERVED", origin: "INTERNAL_TRANSITION", source: "ai_panic.verify_task.adapter", source_revision: dispatch.dispatch_id, actor_id: agentId, attempt: dispatch.attempt, result: { state: terminal ? "FAILED" : "RESULT_CLAIMED", dispatch_id: dispatch.dispatch_id, failure_attempt: failureAttempt, terminal, reason }, dedupe_key: `dispatch:${dispatch.dispatch_id}:verification-failed:${failureAttempt}` });
    });
    const payload = { plan_id: plan.id, task: publicTaskWithExecution(store.db, task), state: terminal ? "FAILED" : "RESULT_CLAIMED", blocked_reason: reason, real_verification: false, retryable: !terminal };
    if (key !== undefined) saveEvent(store.db, plan.id, projectName, "verify_task", key, payload);
    return payload;
  }
  if (receipt.verified !== true) {
    const reason = receipt.reason ?? "VERIFICATION_REJECTED";
    const failureAttempt = adapterFailureCount(store.db, projectName, plan.id, task.id, "TASK_VERIFICATION_FAILED", dispatch.dispatch_id) + 1;
    const terminal = failureAttempt >= MAX_ATTEMPTS;
    withTransaction(store.db, () => {
      if (terminal) updateDispatch(store.db, dispatch.dispatch_id, "FAILED", { reason });
      recordExecutionEvent(store, { project: projectName, plan_id: plan.id, task_id: task.id, revision: plan.revision, event_type: "TASK_VERIFICATION_FAILED", category: "OBSERVED", origin: "INTERNAL_TRANSITION", source: "ai_panic.verify_task.adapter", source_revision: dispatch.dispatch_id, actor_id: agentId, attempt: dispatch.attempt, result: { state: terminal ? "FAILED" : "RESULT_CLAIMED", dispatch_id: dispatch.dispatch_id, failure_attempt: failureAttempt, terminal, reason, ...verificationReceiptMetrics(receipt) }, dedupe_key: `dispatch:${dispatch.dispatch_id}:verification-failed:${failureAttempt}` });
    });
    const payload = { plan_id: plan.id, task: publicTaskWithExecution(store.db, task), state: terminal ? "FAILED" : dispatch.state, blocked_reason: reason, real_verification: false, retryable: !terminal };
    if (key !== undefined) saveEvent(store.db, plan.id, projectName, "verify_task", key, payload);
    return payload;
  }
  withTransaction(store.db, () => {
    updateDispatch(store.db, dispatch.dispatch_id, "VERIFIED", { verification_id: receipt.verification_id as string });
    const isRegisteredBae = dispatch.executor_id === "blackbirddb-bae" && dispatch.host === "local-bae";
    const receiptMetrics = verificationReceiptMetrics(receipt, isRegisteredBae);
    recordExecutionEvent(store, { project: projectName, plan_id: plan.id, task_id: task.id, revision: plan.revision, event_type: "TASK_VERIFIED", category: "TEST_RESULT", origin: "REGISTERED_MECHANISM", source: "ai_panic.verify_task.adapter", source_revision: receipt.verification_id, actor_id: agentId, attempt: dispatch.attempt, result: { state: "VERIFIED", dispatch_id: dispatch.dispatch_id, verification_id: receipt.verification_id ?? null, ...receiptMetrics }, dedupe_key: `dispatch:${dispatch.dispatch_id}:verified` });
  });
  const isRegisteredBae = dispatch.executor_id === "blackbirddb-bae" && dispatch.host === "local-bae";
  const payload = { plan_id: plan.id, task: publicTaskWithExecution(store.db, task), state: "VERIFIED", verification_id: receipt.verification_id, verification_receipt: verificationReceiptMetrics(receipt, isRegisteredBae), real_verification: true };
  if (key !== undefined) saveEvent(store.db, plan.id, projectName, "verify_task", key, payload);
  return payload;
}

export function integrateTask(store: AiPanicStore, input: VerifyTaskInput, project: string): Record<string, unknown> {
  const projectName = text(project, "project", 200, true) as string;
  const key = input.idempotency_key === undefined ? undefined : text(input.idempotency_key, "idempotency_key", 200, true);
  if (key !== undefined) { const prior = priorEvent(store.db, "integrate_task", projectName, key); if (prior !== null) return prior; }
  const plan = planRow(store.db, text(input.plan_id, "plan_id", 120, true) as string);
  validatePlanProject(plan, projectName);
  const task = taskForPlan(store, plan.id, text(input.task_id, "task_id", 160, true) as string);
  const dispatch = latestDispatch(store.db, task.id);
  if (dispatch === null || (dispatch.state !== "VERIFIED" && dispatch.state !== "INTEGRATED")) {
    const payload = { plan_id: plan.id, task: publicTaskWithExecution(store.db, task), state: dispatch?.state ?? "PLANNED", blocked_reason: "TASK_NOT_VERIFIED", real_integration: false };
    if (key !== undefined) saveEvent(store.db, plan.id, projectName, "integrate_task", key, payload);
    return payload;
  }
  if (dispatch.state === "INTEGRATED") {
    const payload = { plan_id: plan.id, task: publicTaskWithExecution(store.db, task), state: "INTEGRATED", integration_id: dispatch.integration_id, real_integration: true, idempotent: true };
    if (key !== undefined) saveEvent(store.db, plan.id, projectName, "integrate_task", key, payload);
    return payload;
  }
  if (store.dispatcher?.integrate === undefined) {
    const payload = { plan_id: plan.id, task: publicTaskWithExecution(store.db, task), state: dispatch.state, blocked_reason: "NO_INTEGRATION_ADAPTER", real_integration: false };
    if (key !== undefined) saveEvent(store.db, plan.id, projectName, "integrate_task", key, payload);
    return payload;
  }
  let receipt: AgentIntegrationReceipt;
  try {
    receipt = store.dispatcher.integrate({ dispatch_id: dispatch.dispatch_id, project: projectName, plan_id: plan.id, task_id: task.id, agent_id: dispatch.agent_id, result_hash: dispatch.result_hash as string, executor_id: dispatch.executor_id, receipt_id: dispatch.receipt_id, host: dispatch.host, session_id: dispatch.session_id, revision: dispatch.plan_revision, brief: dispatch.brief });
    if (!isPlainObject(receipt) || typeof receipt.integrated !== "boolean") panicError("AI_PANIC_INTEGRATION_INVALID", "integration adapter returned an invalid receipt");
    if (receipt.integrated === true && (typeof receipt.integration_id !== "string" || receipt.integration_id.trim() === "")) throw new Error("integrated receipts require integration_id");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const failureAttempt = adapterFailureCount(store.db, projectName, plan.id, task.id, "TASK_INTEGRATION_FAILED", dispatch.dispatch_id) + 1;
    const terminal = failureAttempt >= MAX_ATTEMPTS;
    withTransaction(store.db, () => {
      if (terminal) updateDispatch(store.db, dispatch.dispatch_id, "FAILED", { reason });
      recordExecutionEvent(store, { project: projectName, plan_id: plan.id, task_id: task.id, revision: plan.revision, event_type: "TASK_INTEGRATION_FAILED", category: "OBSERVED", origin: "INTERNAL_TRANSITION", source: "ai_panic.integrate_task.adapter", source_revision: dispatch.dispatch_id, actor_id: dispatch.agent_id, attempt: dispatch.attempt, result: { state: terminal ? "FAILED" : "VERIFIED", dispatch_id: dispatch.dispatch_id, failure_attempt: failureAttempt, terminal, reason }, dedupe_key: `dispatch:${dispatch.dispatch_id}:integration-failed:${failureAttempt}` });
    });
    const payload = { plan_id: plan.id, task: publicTaskWithExecution(store.db, task), state: terminal ? "FAILED" : "VERIFIED", blocked_reason: reason, real_integration: false, retryable: !terminal };
    if (key !== undefined) saveEvent(store.db, plan.id, projectName, "integrate_task", key, payload);
    return payload;
  }
  if (receipt.integrated !== true) {
    const reason = receipt.reason ?? "INTEGRATION_REJECTED";
    const failureAttempt = adapterFailureCount(store.db, projectName, plan.id, task.id, "TASK_INTEGRATION_FAILED", dispatch.dispatch_id) + 1;
    const terminal = failureAttempt >= MAX_ATTEMPTS;
    withTransaction(store.db, () => {
      if (terminal) updateDispatch(store.db, dispatch.dispatch_id, "FAILED", { reason });
      recordExecutionEvent(store, { project: projectName, plan_id: plan.id, task_id: task.id, revision: plan.revision, event_type: "TASK_INTEGRATION_FAILED", category: "OBSERVED", origin: "INTERNAL_TRANSITION", source: "ai_panic.integrate_task.adapter", source_revision: dispatch.dispatch_id, actor_id: dispatch.agent_id, attempt: dispatch.attempt, result: { state: terminal ? "FAILED" : "VERIFIED", dispatch_id: dispatch.dispatch_id, failure_attempt: failureAttempt, terminal, reason, ...integrationReceiptMetrics(receipt) }, dedupe_key: `dispatch:${dispatch.dispatch_id}:integration-failed:${failureAttempt}` });
    });
    const payload = { plan_id: plan.id, task: publicTaskWithExecution(store.db, task), state: terminal ? "FAILED" : dispatch.state, blocked_reason: reason, real_integration: false, retryable: !terminal };
    if (key !== undefined) saveEvent(store.db, plan.id, projectName, "integrate_task", key, payload);
    return payload;
  }
  withTransaction(store.db, () => {
    updateDispatch(store.db, dispatch.dispatch_id, "INTEGRATED", { integration_id: receipt.integration_id as string });
    recordExecutionEvent(store, { project: projectName, plan_id: plan.id, task_id: task.id, revision: plan.revision, event_type: "TASK_INTEGRATED", category: "OBSERVED", origin: "REGISTERED_MECHANISM", source: "ai_panic.integrate_task.adapter", source_revision: receipt.integration_id, actor_id: dispatch.agent_id, attempt: dispatch.attempt, result: { state: "INTEGRATED", dispatch_id: dispatch.dispatch_id, integration_id: receipt.integration_id ?? null, ...integrationReceiptMetrics(receipt) }, dedupe_key: `dispatch:${dispatch.dispatch_id}:integrated` });
  });
  const payload = { plan_id: plan.id, task: publicTaskWithExecution(store.db, task), state: "INTEGRATED", integration_id: receipt.integration_id, integration_receipt: integrationReceiptMetrics(receipt), real_integration: true };
  if (key !== undefined) saveEvent(store.db, plan.id, projectName, "integrate_task", key, payload);
  return payload;
}

export function getPlan(store: AiPanicStore, planId: string, project: string): Record<string, unknown> {
  const id = text(planId, "plan_id", 120, true) as string;
  const plan = planRow(store.db, id);
  validatePlanProject(plan, text(project, "project", 200, true) as string);
  const analysis = analysisRow(store.db, plan.analysis_id);
  const link = store.db.prepare("SELECT supersedes_plan_id,reason FROM ai_panic_plan_links WHERE plan_id=?").get(id) as { supersedes_plan_id?: unknown; reason?: unknown } | undefined;
  const orchestrationRow = store.db.prepare("SELECT recommendation_json FROM ai_panic_orchestration WHERE plan_id=?").get(plan.id) as { recommendation_json?: unknown } | undefined;
  return { ...plan, plan_id: plan.id, analysis, tasks: taskRows(store.db, id).map((task) => publicTaskWithExecution(store.db, task)), codebase_preflights: codebasePreflightSnapshots(store.db, id), gate: getGate(store, id), orchestration: parseJson(orchestrationRow?.recommendation_json, null), roles: analysis.required_specializations.map((specialization) => getAgentProfile(roleId(specialization))), supersedes_plan_id: link === undefined ? null : String(link.supersedes_plan_id), revision_reason: link === undefined ? null : String(link.reason) };
}

export function claimTask(store: AiPanicStore, input: TaskClaimInput, project: string): Record<string, unknown> {
  const agentId = text(input.agent_id, "agent_id", 160, true) as string;
  const projectName = text(project, "project", 200, true) as string;
  const promptHash = text(input.prompt_hash, "prompt_hash", 128, true) as string;
  const profile = getAgentProfile(agentId, promptHash);
  const operation = "claim_task";
  const key = input.idempotency_key === undefined ? undefined : text(input.idempotency_key, "idempotency_key", 200, true);
  if (key !== undefined) { const prior = priorEvent(store.db, operation, projectName, key); if (prior !== null) return prior; }
  const requestedPlanId = text(input.plan_id, "plan_id", 120, true) as string;
  const preflightPlan = planRow(store.db, requestedPlanId);
  validatePlanProject(preflightPlan, projectName);
  // Persist lease recovery before the claim transaction. If the claim is then
  // refused because the retry budget is exhausted, the FAILED state must not
  // roll back with that refusal.
  reapExpiredLeases(store, preflightPlan.id, projectName, preflightPlan.revision);
  let result: Record<string, unknown>;
  try {
    result = withTransaction(store.db, () => {
    const plan = planRow(store.db, requestedPlanId);
    validatePlanProject(plan, projectName);
    if (key !== undefined) {
      const prior = priorEvent(store.db, operation, projectName, key);
      if (prior !== null) return prior;
    }
    if (plan.status !== "ACTIVE") panicError("AI_PANIC_PLAN_NOT_ACTIVE", "only ACTIVE plans can claim tasks", { status: plan.status });
    refreshReady(store, plan.id, projectName, plan.revision);
    const tasks = taskRows(store.db, plan.id);
    const analysis = analysisRow(store.db, plan.analysis_id);
    let task = input.task_id === undefined ? tasks.find((candidate) => (candidate.status === "READY" || (candidate.status === "FAILED" && candidate.attempt < MAX_ATTEMPTS)) && candidate.owner_role === profile.agent_id) : tasks.find((candidate) => candidate.id === input.task_id);
    if (task === undefined) panicError("AI_PANIC_TASK_NOT_FOUND", "requested task does not exist", { task_id: input.task_id });
    if (task.status === "RUNNING" && task.claimed_by === agentId) return { plan_id: plan.id, task: publicTaskWithExecution(store.db, task), role: profile, brief: taskBrief(plan, task, analysisRow(store.db, plan.analysis_id), profile), idempotent: true };
    const delegation = analysis.delegation_policy;
    const priorDispatch = latestDispatch(store.db, task.id);
    const dispatchInFlight = priorDispatch !== null && ["DISPATCH_REQUESTED", "ACCEPTED", "ASSIGNED", "EXECUTING", "UNKNOWN", "CANCEL_REQUESTED", "CANCELLED", "RESULT_CLAIMED", "VERIFIED", "INTEGRATED"].includes(priorDispatch.state);
    if (store.dispatcher !== undefined && delegation?.mode === "SPECIALIST_REQUIRED" && !dispatchInFlight) {
      panicError("AI_PANIC_DISPATCH_REQUIRED", "a substantive task must be dispatched through the registered host adapter before it can be claimed", { task_id: task.id, owner_role: task.owner_role, delegation_mode: delegation.mode, dispatch_state: priorDispatch?.state ?? "NONE" });
    }
    if (task.status !== "READY" && !(task.status === "FAILED" && task.attempt < MAX_ATTEMPTS)) panicError("AI_PANIC_TASK_NOT_READY", "task dependencies are not completed or task is already owned", { task_id: task.id, status: task.status, attempts: task.attempt });
    if (task.dependencies.some((dependency) => !tasks.some((candidate) => candidate.id === dependency && candidate.status === "COMPLETED"))) panicError("AI_PANIC_TASK_NOT_READY", "task dependencies are not completed", { task_id: task.id, dependencies: task.dependencies });
    if (task.owner_role !== profile.agent_id) panicError("AI_PANIC_ROLE_MISMATCH", "agent profile does not own this task", { task_id: task.id, required: task.owner_role, actual: profile.agent_id });
    const running = tasks.filter((candidate) => candidate.status === "RUNNING" && candidate.id !== task!.id);
    const conflict = running.find((candidate) => scopesConflict(candidate.file_scope, task!.file_scope));
    if (conflict !== undefined) panicError("AI_PANIC_RESOURCE_CONFLICT", "task file scope conflicts with a running task", { task_id: task.id, conflicting_task_id: conflict.id });
    const leaseSeconds = input.lease_seconds === undefined ? 900 : input.lease_seconds;
    if (!Number.isInteger(leaseSeconds) || leaseSeconds < 1 || leaseSeconds > MAX_LEASE_SECONDS) panicError("AI_PANIC_ARGUMENT_INVALID", `lease_seconds must be an integer from 1 through ${MAX_LEASE_SECONDS}`, { lease_seconds: leaseSeconds });
    const lease = new Date(Date.now() + leaseSeconds * 1000).toISOString();
    store.db.prepare("UPDATE ai_panic_tasks SET status='RUNNING',claimed_by=?,lease_until=?,error_json=NULL,attempt=attempt+1,revision=revision+1,updated_at=? WHERE task_id=? AND status IN ('READY','FAILED')").run(agentId, lease, nowIso(), task.id);
    for (const resource of task.file_scope) store.db.prepare("INSERT INTO ai_panic_locks(resource_key,plan_id,task_id,owner,claimed_at) VALUES(?,?,?,?,?)").run(`${plan.id}:${resource}`, plan.id, task.id, agentId, nowIso());
    const updated = rowTask(store.db.prepare("SELECT * FROM ai_panic_tasks WHERE task_id=?").get(task.id) as Record<string, unknown>);
    const dispatch = latestDispatch(store.db, task.id);
    if (dispatch !== null && (dispatch.state === "DISPATCH_REQUESTED" || dispatch.state === "ACCEPTED")) updateDispatch(store.db, dispatch.dispatch_id, "ASSIGNED");
    if (task.status === "FAILED") {
      recordExecutionEvent(store, {
        project: projectName,
        plan_id: plan.id,
        task_id: task.id,
        revision: plan.revision,
        event_type: "TASK_RETRY_SCHEDULED",
        category: "OBSERVED",
        origin: "INTERNAL_TRANSITION",
        source: "ai_panic.claim_task",
        actor_id: agentId,
        attempt: updated.attempt,
        result: { previous_status: "FAILED", next_status: "RUNNING", retry: true },
        dedupe_key: `task:${task.id}:retry:${updated.attempt}`,
      });
    }
    recordExecutionEvent(store, {
      project: projectName,
      plan_id: plan.id,
      task_id: task.id,
      revision: plan.revision,
      event_type: "TASK_CLAIMED",
      category: "OBSERVED",
      origin: "INTERNAL_TRANSITION",
      source: "ai_panic.claim_task",
      source_revision: profile.prompt_hash,
      actor_id: agentId,
      attempt: updated.attempt,
      result: { status: "RUNNING", lease_until: updated.lease_until, retry: task.status === "FAILED", file_scope_count: task.file_scope.length, execution_mode: dispatchInFlight ? "DISPATCHED" : "MANUAL_FALLBACK", delegation_mode: delegation?.mode ?? "LEGACY_UNSPECIFIED" },
      dedupe_key: `task:${task.id}:claimed:${updated.attempt}`,
    });
    recordExecutionEvent(store, {
      project: projectName,
      plan_id: plan.id,
      task_id: task.id,
      revision: plan.revision,
      event_type: "LEASE_CREATED",
      category: "OBSERVED",
      origin: "INTERNAL_TRANSITION",
      source: "ai_panic.claim_task",
      actor_id: agentId,
      attempt: updated.attempt,
      result: { status: "created", lease_until: updated.lease_until, lease_id: `${task.id}:${updated.attempt}` },
      dedupe_key: `lease:${task.id}:${updated.attempt}:created`,
    });
    const payload = { plan_id: plan.id, task: publicTaskWithExecution(store.db, updated), role: profile, brief: taskBrief(plan, updated, analysisRow(store.db, plan.analysis_id), profile), idempotent: false };
    if (key !== undefined) saveEvent(store.db, plan.id, projectName, operation, key, payload);
    return payload;
    });
  } catch (error) {
    if (error instanceof BlackBirdError && error.code === "AI_PANIC_RESOURCE_CONFLICT") {
      const details = error.details as Record<string, unknown>;
      recordExecutionEvent(store, {
        project: projectName,
        plan_id: preflightPlan.id,
        task_id: typeof details.task_id === "string" ? details.task_id : input.task_id,
        revision: preflightPlan.revision,
        event_type: "RESOURCE_CONFLICT",
        category: "OBSERVED",
        origin: "INTERNAL_TRANSITION",
        source: "ai_panic.claim_task",
        actor_id: agentId,
        result: { status: "REJECTED", resource_key: "task_file_scope", conflicting_task_id: details.conflicting_task_id ?? null, reason: "overlapping file scope" },
        dedupe_key: key === undefined ? `conflict:${preflightPlan.id}:${details.task_id ?? input.task_id ?? "auto"}:${details.conflicting_task_id ?? "unknown"}` : `conflict:${projectName}:${key}`,
      });
    }
    throw error;
  }
  return result;
}

function checkTaskOwner(task: StoredTask, agentId: string, expectedTaskRevision?: number): number {
  if (task.claimed_by !== agentId) panicError("AI_PANIC_TASK_OWNER_MISMATCH", "only the claiming agent may update this task", { task_id: task.id, claimed_by: task.claimed_by });
  const leaseUntil = task.lease_until === null ? Number.NaN : Date.parse(task.lease_until);
  if (!Number.isFinite(leaseUntil) || leaseUntil <= Date.now()) panicError("AI_PANIC_LEASE_EXPIRED", "the task lease expired before the update was accepted", { task_id: task.id });
  if (expectedTaskRevision !== undefined && (!Number.isInteger(expectedTaskRevision) || expectedTaskRevision !== task.revision)) {
    panicError("AI_PANIC_TASK_REVISION_CONFLICT", "the task was re-claimed or changed; reload the current lease before updating", { task_id: task.id, expected: expectedTaskRevision, actual: task.revision });
  }
  return expectedTaskRevision ?? task.revision;
}

export function reportProgress(store: AiPanicStore, input: ProgressInput, project: string): Record<string, unknown> {
  const status = text(input.status, "status", 30, true) as TaskStatus;
  if (!(TASK_STATUSES as readonly string[]).includes(status)) panicError("AI_PANIC_STATUS_INVALID", `unknown task status ${status}`, { status });
  if (status === "PENDING" || status === "READY") panicError("AI_PANIC_STATUS_INVALID", "progress may only report RUNNING, BLOCKED or FAILED", { status });
  if (status === "COMPLETED") panicError("AI_PANIC_RESULT_REQUIRED", "use submit_result to complete a task with its result contract", { status });
  const key = input.idempotency_key === undefined ? undefined : text(input.idempotency_key, "idempotency_key", 200, true);
  const projectName = text(project, "project", 200, true) as string;
  if (key !== undefined) { const prior = priorEvent(store.db, "report_progress", projectName, key); if (prior !== null) return prior; }
  return withTransaction(store.db, () => {
    const plan = planRow(store.db, text(input.plan_id, "plan_id", 120, true) as string);
    validatePlanProject(plan, projectName);
    if (key !== undefined) {
      const prior = priorEvent(store.db, "report_progress", projectName, key);
      if (prior !== null) return prior;
    }
    if (plan.status !== "ACTIVE") panicError("AI_PANIC_PLAN_NOT_ACTIVE", "only ACTIVE plans can report progress", { status: plan.status });
    assertRevision(plan, input.expected_revision);
    const taskRowValue = store.db.prepare("SELECT * FROM ai_panic_tasks WHERE task_id=? AND plan_id=?").get(text(input.task_id, "task_id", 160, true), plan.id) as Record<string, unknown> | undefined;
    if (taskRowValue === undefined) panicError("AI_PANIC_TASK_NOT_FOUND", "task does not belong to this plan", { task_id: input.task_id });
    const task = rowTask(taskRowValue);
    const taskRevision = checkTaskOwner(task, text(input.agent_id, "agent_id", 160, true) as string, input.expected_task_revision);
    if (task.status !== "RUNNING" && !(status === "FAILED" && task.status === "BLOCKED") && !(status === "RUNNING" && task.status === "COMPLETED")) panicError("AI_PANIC_STATUS_INVALID", "task is not in a progressible state", { task_id: task.id, current: task.status });
    if (status === "RUNNING" && task.status === "COMPLETED" && task.attempt >= MAX_ATTEMPTS) {
      panicError("AI_PANIC_REWORK_LIMIT", "task rework budget is exhausted", { task_id: task.id, attempts: task.attempt, max_attempts: MAX_ATTEMPTS });
    }
    const message = text(input.message, "message", MAX_FIELD_CHARS);
    const blockedReason = text(input.blocked_reason, "blocked_reason", MAX_FIELD_CHARS);
    if (status === "BLOCKED" && blockedReason === undefined && message === undefined) panicError("AI_PANIC_BLOCKER_REQUIRED", "BLOCKED progress requires blocked_reason or message");
    const error = status === "FAILED" || status === "BLOCKED" ? { message: blockedReason ?? message ?? "task reported failure" } : null;
    if (status === "RUNNING" && task.status === "COMPLETED") {
      const running = taskRows(store.db, plan.id).filter((candidate) => candidate.status === "RUNNING" && candidate.id !== task.id);
      const conflict = running.find((candidate) => scopesConflict(candidate.file_scope, task.file_scope));
      if (conflict !== undefined) panicError("AI_PANIC_RESOURCE_CONFLICT", "reopened task file scope conflicts with a running task", { task_id: task.id, conflicting_task_id: conflict.id });
      for (const resource of task.file_scope) store.db.prepare("INSERT OR REPLACE INTO ai_panic_locks(resource_key,plan_id,task_id,owner,claimed_at) VALUES(?,?,?,?,?)").run(`${plan.id}:${resource}`, plan.id, task.id, task.claimed_by, nowIso());
    }
    const reworking = status === "RUNNING" && task.status === "COMPLETED";
    const update = store.db.prepare(`UPDATE ai_panic_tasks SET status=?,error_json=?,attempt=attempt+${reworking ? 1 : 0},revision=revision+1,updated_at=? WHERE task_id=? AND claimed_by=? AND revision=? AND lease_until>?`)
      .run(status, error === null ? null : JSON.stringify(error), nowIso(), task.id, task.claimed_by, taskRevision, nowIso());
    if (Number(update.changes) !== 1) panicError("AI_PANIC_TASK_FENCE_CONFLICT", "task lease or revision changed before progress was persisted", { task_id: task.id });
    let eventRevision = plan.revision;
    if (status === "RUNNING" && task.status === "COMPLETED") {
      const nextRevision = plan.revision + 1;
      store.db.prepare("UPDATE ai_panic_plans SET revision=?,updated_at=? WHERE plan_id=?").run(nextRevision, nowIso(), plan.id);
      store.db.prepare("UPDATE ai_panic_gates SET status='BLOCKED',plan_revision=?,remarks_json=?,updated_at=? WHERE plan_id=? AND status='PASS'").run(nextRevision, JSON.stringify(["previous PASS invalidated by task rework"]), nowIso(), plan.id);
      invalidatePlanEvidence(store.db, { project: projectName, plan_id: plan.id, revision: nextRevision, reason: "task rework changed the plan revision" });
      recordRevisionInvalidation(store, projectName, plan, nextRevision, "task rework changed the plan revision");
      eventRevision = nextRevision;
    }
    const eventType = status === "BLOCKED" ? "TASK_BLOCKED" : status === "FAILED" ? "TASK_FAILED" : (reworking || !executionEventExists(store, projectName, plan.id, task.id, "TASK_STARTED", task.attempt) ? "TASK_STARTED" : "TASK_PROGRESS");
    recordExecutionEvent(store, {
      project: projectName,
      plan_id: plan.id,
      task_id: task.id,
      revision: eventRevision,
      event_type: eventType,
      category: "CLAIMED",
      origin: "CALLER_REPORT",
      source: text(input.agent_id, "agent_id", 160, true) as string,
      actor_id: text(input.agent_id, "agent_id", 160, true) as string,
      attempt: reworking ? task.attempt + 1 : task.attempt,
      result: { status, previous_status: task.status, next_status: status, rework: reworking, reason: error?.message ?? null, summary: message ?? null },
      dedupe_key: key === undefined ? `task:${task.id}:${eventType}:${reworking ? task.attempt + 1 : task.attempt}:${task.revision + 1}` : `progress:${projectName}:${key}`,
    });
    if (status !== "RUNNING") releaseLocks(store.db, task.id);
    const updated = rowTask(store.db.prepare("SELECT * FROM ai_panic_tasks WHERE task_id=?").get(task.id) as Record<string, unknown>);
    const payload = { plan_id: plan.id, task: publicTask(updated), message: message ?? null };
    if (key !== undefined) saveEvent(store.db, plan.id, projectName, "report_progress", key, payload);
    return payload;
  });
}

export function submitResult(store: AiPanicStore, input: ResultInput, project: string): Record<string, unknown> {
  if (!isPlainObject(input.result) || jsonSize(input.result) > MAX_RESULT_CHARS) panicError("AI_PANIC_RESULT_INVALID", `result must be a JSON object no larger than ${MAX_RESULT_CHARS} bytes`);
  const checks = stringList(input.checks, "checks", MAX_ARRAY_ITEMS, 1000);
  const changedFiles = stringList(input.changed_files, "changed_files", MAX_ARRAY_ITEMS, 500);
  const key = input.idempotency_key === undefined ? undefined : text(input.idempotency_key, "idempotency_key", 200, true);
  const projectName = text(project, "project", 200, true) as string;
  if (key !== undefined) { const prior = priorEvent(store.db, "submit_result", projectName, key); if (prior !== null) return prior; }
  return withTransaction(store.db, () => {
    const plan = planRow(store.db, text(input.plan_id, "plan_id", 120, true) as string);
    validatePlanProject(plan, projectName);
    if (key !== undefined) {
      const prior = priorEvent(store.db, "submit_result", projectName, key);
      if (prior !== null) return prior;
    }
    if (plan.status !== "ACTIVE") panicError("AI_PANIC_PLAN_NOT_ACTIVE", "only ACTIVE plans can submit results", { status: plan.status });
    assertRevision(plan, input.expected_revision);
    const row = store.db.prepare("SELECT * FROM ai_panic_tasks WHERE task_id=? AND plan_id=?").get(text(input.task_id, "task_id", 160, true), plan.id) as Record<string, unknown> | undefined;
    if (row === undefined) panicError("AI_PANIC_TASK_NOT_FOUND", "task does not belong to this plan", { task_id: input.task_id });
    const task = rowTask(row);
    const agentId = text(input.agent_id, "agent_id", 160, true) as string;
    const taskRevision = checkTaskOwner(task, agentId, input.expected_task_revision);
    if (task.status !== "RUNNING") panicError("AI_PANIC_STATUS_INVALID", "only RUNNING tasks may submit a result", { task_id: task.id, status: task.status });
    const blockers = validateResultContract(input.result, checks, changedFiles);
    const outOfScope = changedFiles.filter((file) => !task.file_scope.some((scope) => pathMatchesScope(file, scope)));
    if (outOfScope.length > 0) panicError("AI_PANIC_FILE_SCOPE_VIOLATION", "result changed_files must stay inside the task file_scope", { task_id: task.id, file_scope: task.file_scope, out_of_scope: outOfScope });
    const dispatch = latestDispatch(store.db, task.id);
    if (dispatch?.state === "CANCELLED") panicError("AI_PANIC_STATUS_INVALID", "a confirmed cancellation cannot be completed by a later caller result", { task_id: task.id, dispatch_id: dispatch.dispatch_id });
    if (blockers.length > 0) {
      const reason = blockers.join("; ");
      const update = store.db.prepare("UPDATE ai_panic_tasks SET status='BLOCKED',error_json=?,result_json=NULL,checks_json=?,changed_files_json=?,revision=revision+1,updated_at=? WHERE task_id=? AND claimed_by=? AND revision=? AND lease_until>?")
        .run(JSON.stringify({ message: reason, blockers }), JSON.stringify(checks), JSON.stringify(changedFiles), nowIso(), task.id, task.claimed_by, taskRevision, nowIso());
      if (Number(update.changes) !== 1) panicError("AI_PANIC_TASK_FENCE_CONFLICT", "task lease or revision changed before the blocked result was persisted", { task_id: task.id });
      releaseLocks(store.db, task.id);
      recordExecutionEvent(store, {
        project: projectName,
        plan_id: plan.id,
        task_id: task.id,
        revision: plan.revision,
        event_type: "TASK_BLOCKED",
        category: "CLAIMED",
        origin: "CALLER_REPORT",
        source: agentId,
        actor_id: agentId,
        attempt: task.attempt,
        result: { status: "BLOCKED", reason, blocker_count: blockers.length },
        dedupe_key: key === undefined ? `result-blocked:${task.id}:${task.attempt}:${sha256Hex(canonicalJson(blockers))}` : `result-blocked:${projectName}:${key}`,
      });
      const updatedBlocked = rowTask(store.db.prepare("SELECT * FROM ai_panic_tasks WHERE task_id=?").get(task.id) as Record<string, unknown>);
      const blockedPayload = { plan_id: plan.id, task: publicTaskWithExecution(store.db, updatedBlocked), blocked_reason: reason, execution_proof: dispatch === null ? "CALLER_REPORT" : "CALLER_REPORT" };
      if (key !== undefined) saveEvent(store.db, plan.id, projectName, "submit_result", key, blockedPayload);
      return blockedPayload;
    }
    const resultHash = sha256Hex(canonicalJson(input.result));
    if (dispatch !== null && dispatch.agent_id === agentId) updateDispatch(store.db, dispatch.dispatch_id, "RESULT_CLAIMED", { result_hash: resultHash });
    const update = store.db.prepare("UPDATE ai_panic_tasks SET status='COMPLETED',result_json=?,checks_json=?,changed_files_json=?,error_json=NULL,revision=revision+1,updated_at=? WHERE task_id=? AND claimed_by=? AND revision=? AND lease_until>?")
      .run(JSON.stringify(input.result), JSON.stringify(checks), JSON.stringify(changedFiles), nowIso(), task.id, task.claimed_by, taskRevision, nowIso());
    if (Number(update.changes) !== 1) panicError("AI_PANIC_TASK_FENCE_CONFLICT", "task lease or revision changed before the result was persisted", { task_id: task.id });
    releaseLocks(store.db, task.id);
    const nextRevision = plan.revision + 1;
    store.db.prepare("UPDATE ai_panic_plans SET revision=?,updated_at=? WHERE plan_id=?").run(nextRevision, nowIso(), plan.id);
    store.db.prepare("UPDATE ai_panic_gates SET status='BLOCKED',plan_revision=?,remarks_json=?,updated_at=? WHERE plan_id=? AND status='PASS'").run(nextRevision, JSON.stringify(["previous PASS invalidated by a new task result"]), nowIso(), plan.id);
    invalidatePlanEvidence(store.db, { project: projectName, plan_id: plan.id, revision: nextRevision, reason: "a new task result changed the plan revision" });
    const submittedEventResult: Record<string, unknown> = {
      status: "COMPLETED",
      result_hash: resultHash,
      check_count: checks.length,
      changed_file_count: changedFiles.length,
      blocker_count: Array.isArray(input.result.blockers) ? input.result.blockers.length : null,
    };
    if (typeof input.result.summary === "string") submittedEventResult.summary = input.result.summary;
    if (typeof input.result.duration_ms === "number" && Number.isFinite(input.result.duration_ms) && input.result.duration_ms >= 0) submittedEventResult.duration_ms = input.result.duration_ms;
    recordExecutionEvent(store, {
      project: projectName,
      plan_id: plan.id,
      task_id: task.id,
      revision: nextRevision,
      event_type: "RESULT_SUBMITTED",
      category: "CLAIMED",
      origin: "CALLER_REPORT",
      source: agentId,
      actor_id: agentId,
      source_revision: resultHash,
      files: changedFiles,
      checks,
      attempt: task.attempt,
      result: submittedEventResult,
      dedupe_key: key === undefined ? `result:${task.id}:${nextRevision}:${resultHash}` : `result:${projectName}:${key}`,
    });
    if (checks.length > 0) {
      recordExecutionEvent(store, {
        project: projectName,
        plan_id: plan.id,
        task_id: task.id,
        revision: nextRevision,
        event_type: "TEST_RUN_REPORTED",
        category: "CLAIMED",
        origin: "CALLER_REPORT",
        source: agentId,
        actor_id: agentId,
        source_revision: resultHash,
        checks,
        attempt: task.attempt,
        result: { status: "REPORTED", check_count: checks.length, result_hash: resultHash },
        dedupe_key: `tests-reported:${task.id}:${nextRevision}:${resultHash}`,
      });
    }
    recordExecutionEvent(store, {
      project: projectName,
      plan_id: plan.id,
      task_id: task.id,
      revision: nextRevision,
      event_type: "TASK_COMPLETED",
      category: "OBSERVED",
      origin: "INTERNAL_TRANSITION",
      source: "ai_panic.submit_result",
      actor_id: agentId,
      source_revision: resultHash,
      attempt: task.attempt,
      result: { status: "COMPLETED", result_hash: resultHash, check_count: checks.length, changed_file_count: changedFiles.length },
      dedupe_key: `task:${task.id}:completed:${task.attempt}:${resultHash}`,
    });
    recordRevisionInvalidation(store, projectName, plan, nextRevision, "a new task result changed the plan revision");
    refreshReady(store, plan.id, projectName, nextRevision);
    const updated = rowTask(store.db.prepare("SELECT * FROM ai_panic_tasks WHERE task_id=?").get(task.id) as Record<string, unknown>);
    const payload = { plan_id: plan.id, task: publicTaskWithExecution(store.db, updated), result_hash: resultHash, plan_revision: nextRevision, execution_proof: dispatch === null ? "CLAIMED" : "CALLER_REPORT" };
    if (key !== undefined) saveEvent(store.db, plan.id, projectName, "submit_result", key, payload);
    return payload;
  });
}

export function getGate(store: AiPanicStore, planId: string, project?: string): Record<string, unknown> {
  const plan = planRow(store.db, text(planId, "plan_id", 120, true) as string);
  if (project !== undefined) validatePlanProject(plan, text(project, "project", 200, true) as string);
  const row = store.db.prepare("SELECT * FROM ai_panic_gates WHERE plan_id=?").get(plan.id) as Record<string, unknown> | undefined;
  if (row === undefined) panicError("AI_PANIC_GATE_NOT_FOUND", "plan has no acceptance gate", { plan_id: plan.id });
  const gate = { plan_id: plan.id, status: String(row.status) as GateStatus, plan_revision: Number(row.plan_revision), valid: String(row.status) === "PASS" && Number(row.plan_revision) === plan.revision, analyzer_id: row.analyzer_id === null ? null : String(row.analyzer_id), analyzer_version: row.analyzer_version === null ? null : String(row.analyzer_version), criteria: parseJson<string[]>(row.criteria_json, []), tests: parseJson<string[]>(row.tests_json, []), result_id: row.result_id === null ? null : String(row.result_id), result_version: row.result_version === null ? null : String(row.result_version), evidence: row.evidence === null ? null : String(row.evidence), remarks: parseJson<string[]>(row.remarks_json, []), verdict_hash: row.verdict_hash === null ? null : String(row.verdict_hash), updated_at: String(row.updated_at) };
  if (gate.status === "PASS" && !gate.valid) gate.remarks = [...gate.remarks, "PASS is stale because the plan revision changed"];
  return gate;
}

function independentAcceptanceReceipt(store: AiPanicStore, plan: StoredPlan, tasks: StoredTask[], requestedDispatchId: string | undefined): { dispatch: StoredDispatch | null; reason: string | null } {
  const acceptanceTask = tasks.find((task) => task.node_id === "independent-acceptance" || task.owner_role === roleId("independent-acceptance"));
  if (acceptanceTask === undefined) return { dispatch: null, reason: "the plan has no independent-acceptance task" };
  if (requestedDispatchId === undefined) return { dispatch: null, reason: "dispatch_id is required to bind PASS to an independent acceptance receipt" };
  const row = store.db.prepare("SELECT * FROM ai_panic_dispatches WHERE dispatch_id=? AND plan_id=?").get(requestedDispatchId, plan.id) as Record<string, unknown> | undefined;
  if (row === undefined) return { dispatch: null, reason: "the supplied independent acceptance dispatch receipt was not found" };
  const dispatch = rowDispatch(row);
  if (dispatch.task_id !== acceptanceTask.id) return { dispatch: null, reason: "the supplied dispatch does not belong to the independent-acceptance task" };
  if (dispatch.agent_id !== roleId("independent-acceptance")) return { dispatch: null, reason: "the supplied dispatch is not owned by the registered independent-acceptance role" };
  if (dispatch.state !== "INTEGRATED" || dispatch.integration_id === null) return { dispatch: null, reason: "the independent-acceptance dispatch is not integrated by a registered mechanism" };
  return { dispatch, reason: null };
}

export function recordVerdict(store: AiPanicStore, input: VerdictInput, project: string): Record<string, unknown> {
  const verdict = text(input.verdict, "verdict", 30, true) as GateStatus;
  if (!(GATE_STATUSES as readonly string[]).includes(verdict)) panicError("AI_PANIC_VERDICT_INVALID", `verdict must be ${GATE_STATUSES.join(", ")}`, { verdict });
  const criteria = stringList(input.criteria, "criteria", MAX_ARRAY_ITEMS, 2000);
  const tests = stringList(input.tests, "tests", MAX_ARRAY_ITEMS, 2000);
  const evidence = text(input.evidence, "evidence", 10_000, true) as string;
  const analyzerId = text(input.analyzer_id, "analyzer_id", 160, true) as string;
  const analyzerVersion = text(input.analyzer_version, "analyzer_version", 80, true) as string;
  const resultId = text(input.result_id, "result_id", 160, true) as string;
  const resultVersion = text(input.result_version, "result_version", 160, true) as string;
  const dispatchId = input.dispatch_id === undefined ? undefined : text(input.dispatch_id, "dispatch_id", 160, true);
  const key = input.idempotency_key === undefined ? undefined : text(input.idempotency_key, "idempotency_key", 200, true);
  const projectName = text(project, "project", 200, true) as string;
  const registeredAnalyzer = ROLE_REGISTRY.find((profile) => profile.agent_id === analyzerId);
  if (registeredAnalyzer !== undefined && registeredAnalyzer.specialization !== "independent-acceptance") {
    panicError("AI_PANIC_ANALYZER_NOT_INDEPENDENT", "a planning or worker profile cannot self-accept a plan; use an independent analyzer identity", { analyzer_id: analyzerId });
  }
  if (key !== undefined) { const prior = priorEvent(store.db, "record_verdict", projectName, key); if (prior !== null) return prior; }
  return withTransaction(store.db, () => {
    const plan = planRow(store.db, text(input.plan_id, "plan_id", 120, true) as string);
    validatePlanProject(plan, projectName);
    if (key !== undefined) {
      const prior = priorEvent(store.db, "record_verdict", projectName, key);
      if (prior !== null) return prior;
    }
    if (plan.status !== "ACTIVE") panicError("AI_PANIC_PLAN_NOT_ACTIVE", "only ACTIVE plans can record a verdict", { status: plan.status });
    const analysis = analysisRow(store.db, plan.analysis_id);
    const tasks = taskRows(store.db, plan.id);
    if (verdict === "PASS" && tasks.some((task) => task.status !== "COMPLETED")) panicError("AI_PANIC_GATE_INCOMPLETE", "PASS cannot be recorded while tasks are incomplete", { incomplete_tasks: tasks.filter((task) => task.status !== "COMPLETED").map((task) => task.id) });
    const dispatched = tasks.map((task) => latestDispatch(store.db, task.id)).filter((dispatch): dispatch is StoredDispatch => dispatch !== null);
    if (verdict === "PASS" && dispatched.some((dispatch) => dispatch.state !== "INTEGRATED")) panicError("AI_PANIC_EXECUTION_NOT_VERIFIED", "PASS cannot be recorded while a dispatched task lacks registered verification and integration", { pending_tasks: dispatched.filter((dispatch) => dispatch.state !== "INTEGRATED").map((dispatch) => ({ task_id: dispatch.task_id, state: dispatch.state })) });
    if (criteria.length === 0 || tests.length === 0) panicError("AI_PANIC_GATE_EVIDENCE_INVALID", "criteria and tests are required for every verdict");
    if (verdict === "PASS") {
      const requiredCriteria = analysis.acceptance_criteria
        .map((criterion) => criterion.split(":", 1)[0]?.trim())
        .filter((criterion): criterion is string => Boolean(criterion));
      const missingCriteria = requiredCriteria.filter((required) => !criteria.some((criterion) => criterion === required || criterion.startsWith(`${required}:`) || criterion.includes(required)));
      if (missingCriteria.length > 0) panicError("AI_PANIC_GATE_COVERAGE_INCOMPLETE", "PASS criteria must cover every acceptance criterion in the plan", { missing_criteria: missingCriteria });
    }
    const remarks = stringList(input.remarks, "remarks", MAX_ARRAY_ITEMS, 2000);
    const acceptanceReceipt = analyzerId !== roleId("independent-acceptance")
      ? { dispatch: null, reason: verdict === "PASS" ? "analyzer_id must be the registered independent-acceptance role for a PASS" : "analyzer_id is not the registered independent-acceptance role" }
      : independentAcceptanceReceipt(store, plan, tasks, dispatchId);
    if (verdict === "PASS" && acceptanceReceipt.dispatch === null) {
      const blockedRemarks = [...remarks, `PASS blocked: ${acceptanceReceipt.reason ?? "independent acceptance evidence is unavailable"}`];
      store.db.prepare("UPDATE ai_panic_gates SET status='BLOCKED',plan_revision=?,analyzer_id=?,analyzer_version=?,criteria_json=?,tests_json=?,result_id=?,result_version=?,evidence=?,remarks_json=?,verdict_hash=NULL,updated_at=? WHERE plan_id=?").run(plan.revision, analyzerId, analyzerVersion, JSON.stringify(criteria), JSON.stringify(tests), resultId, resultVersion, evidence, JSON.stringify(blockedRemarks), nowIso(), plan.id);
      const blocked = { ...getGate(store, plan.id), blocked_reason: acceptanceReceipt.reason };
      if (key !== undefined) saveEvent(store.db, plan.id, projectName, "record_verdict", key, blocked);
      return blocked;
    }
    const verdictHash = sha256Hex(canonicalJson({ plan_id: plan.id, plan_revision: plan.revision, analyzerId, analyzerVersion, verdict, criteria, tests, resultId, resultVersion, evidence, dispatch_id: dispatchId ?? null, acceptance_integration_id: acceptanceReceipt.dispatch?.integration_id ?? null }));
    store.db.prepare("UPDATE ai_panic_gates SET status=?,plan_revision=?,analyzer_id=?,analyzer_version=?,criteria_json=?,tests_json=?,result_id=?,result_version=?,evidence=?,remarks_json=?,verdict_hash=?,updated_at=? WHERE plan_id=?").run(verdict, plan.revision, analyzerId, analyzerVersion, JSON.stringify(criteria), JSON.stringify(tests), resultId, resultVersion, evidence, JSON.stringify(remarks), verdictHash, nowIso(), plan.id);
    const independentReceipt = acceptanceReceipt.dispatch !== null;
    recordExecutionEvent(store, {
      project: projectName,
      plan_id: plan.id,
      revision: plan.revision,
      event_type: "VERDICT_RECORDED",
      category: independentReceipt ? "INDEPENDENT_VERDICT" : "CLAIMED",
      origin: independentReceipt ? "INDEPENDENT_ANALYZER" : "CALLER_REPORT",
      source: independentReceipt ? analyzerId : "ai_panic.record_verdict.caller",
      source_revision: resultVersion,
      criteria,
      command: tests.join("; "),
      result: { verdict, analyzer_id: analyzerId, analyzer_version: analyzerVersion, result_id: resultId, result_version: resultVersion, dispatch_id: dispatchId ?? null, integration_id: acceptanceReceipt.dispatch?.integration_id ?? null, independent_receipt: independentReceipt, summary: independentReceipt ? "Independent analyzer verdict recorded against a registered acceptance receipt." : "Caller-reported verdict recorded without independent analyzer receipt." },
      actor_id: independentReceipt ? analyzerId : undefined,
      attempt: 0,
      dedupe_key: key === undefined ? `verdict:${plan.id}:${plan.revision}:${resultId}:${resultVersion}` : `verdict:${projectName}:${key}`,
    });
    const payload = getGate(store, plan.id);
    if (key !== undefined) saveEvent(store.db, plan.id, projectName, "record_verdict", key, payload);
    return payload;
  });
}

export function finalizePlan(store: AiPanicStore, planId: string, project: string): Record<string, unknown> {
  return withTransaction(store.db, () => {
    const plan = planRow(store.db, text(planId, "plan_id", 120, true) as string);
    validatePlanProject(plan, text(project, "project", 200, true) as string);
    if (plan.status !== "ACTIVE") panicError("AI_PANIC_PLAN_NOT_ACTIVE", "only ACTIVE plans can be finalized", { status: plan.status });
    const tasks = taskRows(store.db, plan.id);
    const gate = getGate(store, plan.id);
    if (tasks.some((task) => task.status !== "COMPLETED")) panicError("AI_PANIC_FINALIZE_INCOMPLETE", "cannot finalize while every task is not COMPLETED", { incomplete_tasks: tasks.filter((task) => task.status !== "COMPLETED").map((task) => task.id) });
    const dispatched = tasks.map((task) => latestDispatch(store.db, task.id)).filter((dispatch): dispatch is StoredDispatch => dispatch !== null);
    if (dispatched.some((dispatch) => dispatch.state !== "INTEGRATED")) panicError("AI_PANIC_FINALIZE_EXECUTION_REQUIRED", "cannot finalize a dispatched plan before every task is verified and integrated", { pending_tasks: dispatched.filter((dispatch) => dispatch.state !== "INTEGRATED").map((dispatch) => ({ task_id: dispatch.task_id, state: dispatch.state })) });
    const acceptanceTask = tasks.find((task) => task.node_id === "independent-acceptance" || task.owner_role === roleId("independent-acceptance"));
    const acceptanceDispatch = acceptanceTask === undefined ? null : latestDispatch(store.db, acceptanceTask.id);
    const acceptanceReceipt = acceptanceDispatch === null ? { dispatch: null, reason: "the independent-acceptance task has no registered dispatch" } : independentAcceptanceReceipt(store, plan, tasks, acceptanceDispatch.dispatch_id);
    if (gate.status === "PASS" && acceptanceReceipt.dispatch === null) panicError("AI_PANIC_FINALIZE_ANALYZER_REQUIRED", "cannot finalize without an integrated independent-acceptance dispatch receipt", { reason: acceptanceReceipt.reason });
    if (gate.status !== "PASS" || !gate.valid) panicError("AI_PANIC_FINALIZE_GATE_REQUIRED", "cannot finalize without a current independent PASS", { gate_status: gate.status, gate_valid: gate.valid });
    store.db.prepare("UPDATE ai_panic_plans SET status='ACCEPTED',updated_at=? WHERE plan_id=?").run(nowIso(), plan.id);
    recordExecutionEvent(store, {
      project: plan.project,
      plan_id: plan.id,
      revision: plan.revision,
      event_type: "PLAN_FINALIZED",
      category: "OBSERVED",
      origin: "INTERNAL_TRANSITION",
      source: "ai_panic.finalize_task",
      source_revision: gate.verdict_hash ?? undefined,
      criteria: gate.criteria,
      checks: gate.tests,
      result: { status: "ACCEPTED", verdict: gate.status, analyzer_id: gate.analyzer_id, result_hash: gate.verdict_hash ?? undefined },
      attempt: 0,
      dedupe_key: `plan:${plan.id}:accepted:${plan.revision}`,
    });
    return { plan_id: plan.id, status: "ACCEPTED", gate, tasks: tasks.map(publicTask) };
  });
}

function taskForPlan(store: AiPanicStore, planId: string, taskId: string): StoredTask {
  const row = store.db.prepare("SELECT * FROM ai_panic_tasks WHERE task_id=? AND plan_id=?").get(taskId, planId) as Record<string, unknown> | undefined;
  if (row === undefined) panicError("AI_PANIC_TASK_NOT_FOUND", "task does not belong to this plan", { task_id: taskId, plan_id: planId });
  return rowTask(row);
}

function codebasePreflightSnapshots(db: DatabaseSyncType, planId: string): Array<Record<string, unknown>> {
  const rows = db.prepare("SELECT preflight_json FROM ai_panic_preflights WHERE plan_id=? ORDER BY created_at DESC,preflight_id DESC LIMIT 64").all(planId) as Array<{ preflight_json?: unknown }>;
  const latest = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    const parsed = parseJson<Record<string, unknown>>(row.preflight_json, {});
    const key = `${String(parsed.task_id ?? "")}|${String(parsed.revision ?? "")}`;
    if (!latest.has(key)) latest.set(key, parsed);
  }
  return [...latest.values()];
}

export function compilePlanContext(store: AiPanicStore, input: { plan_id: string; task_id: string; project: string; root?: string; max_bytes?: number; observability?: ObservabilityRuntime }): Record<string, unknown> {
  const plan = planRow(store.db, text(input.plan_id, "plan_id", 120, true) as string);
  const project = text(input.project, "project", 200, true) as string;
  validatePlanProject(plan, project);
  const task = taskForPlan(store, plan.id, text(input.task_id, "task_id", 160, true) as string);
  const analysis = analysisRow(store.db, plan.analysis_id);
  const sources = analysis.context_sources ?? {};
  const configured = isPlainObject(sources.temporal_knowledge) ? sources.temporal_knowledge : {};
  const temporalAuto = configured.auto === true;
  if (!temporalAuto) {
    return compileContext(store.db, { project, plan_id: plan.id, task: publicTask(task), plan_revision: plan.revision, analysis: analysis as unknown as Record<string, unknown>, root: input.root, max_bytes: input.max_bytes, observability: input.observability });
  }
  // Temporal retrieval is opt-in at the persisted analysis boundary. The
  // existing compiler remains unchanged for older plans, while an explicitly
  // requested channel gets the authoritative store handle and its real schema
  // capability result. The compiler then fails closed for missing schema or
  // root/session scope without creating tables or widening project scope.
  const sessionId = typeof configured.session_id === "string"
    ? configured.session_id
    : typeof sources.session_id === "string" ? sources.session_id : undefined;
  const schemaAvailable = hasTemporalKnowledgeSchema(store.db);
  const temporalAnalysis = {
    ...analysis,
    context_sources: {
      ...sources,
      temporal_knowledge: {
        ...configured,
        schema_available: schemaAvailable,
        ...(sessionId === undefined ? {} : { session_id: sessionId }),
      },
    },
  } as Record<string, unknown>;
  return compileContext(store.db, {
    project,
    plan_id: plan.id,
    task: publicTask(task),
    plan_revision: plan.revision,
    analysis: temporalAnalysis,
    root: input.root,
    max_bytes: input.max_bytes,
    temporal_db: store.db,
    temporal_schema_available: true,
    observability: input.observability,
  });
}

export function readContext(store: AiPanicStore, input: { context_id: string; project: string; root?: string; plan_id?: string; current_revision?: number; observability?: ObservabilityRuntime }): Record<string, unknown> {
  if (input.current_revision !== undefined && (!Number.isInteger(input.current_revision) || input.current_revision < 1)) panicError("AI_PANIC_ARGUMENT_INVALID", "current_revision must be a positive integer", { field: "current_revision" });
  let currentRevision = input.current_revision;
  if (input.plan_id !== undefined) {
    const plan = planRow(store.db, text(input.plan_id, "plan_id", 120, true) as string);
    validatePlanProject(plan, text(input.project, "project", 200, true) as string);
    currentRevision = Math.max(currentRevision ?? 0, plan.revision);
  }
  return getContext(store.db, { context_id: text(input.context_id, "context_id", 160, true) as string, project: text(input.project, "project", 200, true) as string, root: input.root, current_revision: currentRevision, observability: input.observability });
}

export function appendLedgerRecord(store: AiPanicStore, input: EvidenceAppendInput): Record<string, unknown> {
  const project = text(input.project, "project", 200, true) as string;
  if (input.category === "INDEPENDENT_VERDICT") panicError("AI_PANIC_ARGUMENT_INVALID", "use record_verdict for independent acceptance evidence", { category: input.category });
  if (input.plan_id !== undefined) {
    const plan = planRow(store.db, input.plan_id);
    validatePlanProject(plan, project);
    if (input.revision > plan.revision) panicError("AI_PANIC_ARGUMENT_INVALID", "evidence revision cannot be ahead of the current plan revision", { evidence_revision: input.revision, plan_revision: plan.revision });
    if (input.task_id !== undefined) {
      const task = store.db.prepare("SELECT task_id FROM ai_panic_tasks WHERE task_id=? AND plan_id=?").get(input.task_id, plan.id) as { task_id?: unknown } | undefined;
      if (task === undefined) panicError("AI_PANIC_TASK_NOT_FOUND", "evidence task does not belong to the selected plan", { task_id: input.task_id, plan_id: plan.id });
    }
  } else if (input.task_id !== undefined) {
    panicError("AI_PANIC_ARGUMENT_INVALID", "task_id evidence requires plan_id", { field: "plan_id" });
  }
  if ((EXECUTION_EVENT_TYPES as readonly string[]).includes(input.event_type)) {
    return appendExecutionEvent(store.db, {
      ...input,
      project,
      event_type: input.event_type as ExecutionEventType,
      origin: "CALLER_REPORT",
    }, false);
  }
  return appendEvidence(store.db, { ...input, project });
}

export function readLedgerRecord(store: AiPanicStore, input: { evidence_id: string; project: string }): Record<string, unknown> {
  return getEvidence(store.db, { evidence_id: text(input.evidence_id, "evidence_id", 160, true) as string, project: text(input.project, "project", 200, true) as string });
}

export function listLedgerRecords(store: AiPanicStore, input: { project?: string; plan_id?: string; task_id?: string; status?: EvidenceStatus; limit?: number }): Record<string, unknown> {
  return listEvidence(store.db, input);
}

export function listExecutionEventRecords(store: AiPanicStore, input: { project: string; plan_id?: string; task_id?: string; event_type?: ExecutionEventType; limit?: number }): Record<string, unknown> {
  const project = text(input.project, "project", 200, true) as string;
  if (input.plan_id !== undefined) {
    const plan = planRow(store.db, text(input.plan_id, "plan_id", 120, true) as string);
    validatePlanProject(plan, project);
    if (input.task_id !== undefined) taskForPlan(store, plan.id, text(input.task_id, "task_id", 160, true) as string);
  }
  return listExecutionEvents(store.db, { project, plan_id: input.plan_id, task_id: input.task_id, event_type: input.event_type, limit: input.limit });
}

export function verifyLedgerRecord(store: AiPanicStore, input: { evidence_id: string; project: string; current_revision?: number }): Record<string, unknown> {
  return verifyEvidenceStatus(store.db, { evidence_id: text(input.evidence_id, "evidence_id", 160, true) as string, project: text(input.project, "project", 200, true) as string, current_revision: input.current_revision });
}

export function invalidateLedgerRecord(store: AiPanicStore, input: { evidence_id: string; project: string; reason: string; revision?: number }): Record<string, unknown> {
  return invalidateEvidence(store.db, { evidence_id: text(input.evidence_id, "evidence_id", 160, true) as string, project: text(input.project, "project", 200, true) as string, reason: input.reason, revision: input.revision });
}

export function orchestrationForPlan(store: AiPanicStore, input: { plan_id: string; project: string; available_parallelism?: number }): Record<string, unknown> {
  const plan = planRow(store.db, text(input.plan_id, "plan_id", 120, true) as string);
  const project = text(input.project, "project", 200, true) as string;
  validatePlanProject(plan, project);
  const analysis = analysisRow(store.db, plan.analysis_id);
  const historyReport = outcomeStats(store.db, project);
  const historyMetrics = historyReport.metrics as Record<string, unknown> | undefined;
  const recommendation = recommendOrchestration({ project, plan_id: plan.id, tasks: taskRows(store.db, plan.id).map((task) => ({ task_id: task.id, dependencies: task.dependencies, file_scope: task.file_scope, owner_role: task.owner_role })), analysis: analysis as unknown as Record<string, unknown>, available_parallelism: input.available_parallelism, history: { sample_size: Number((historyReport.sample as Record<string, unknown>)?.plans ?? 0), conflict_rate: null, rework_rate: historyMetrics?.rework_rate ?? null } });
  store.db.prepare("INSERT INTO ai_panic_orchestration(plan_id,strategy,recommendation_json,created_at,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(plan_id) DO UPDATE SET strategy=excluded.strategy,recommendation_json=excluded.recommendation_json,updated_at=excluded.updated_at").run(plan.id, String(recommendation.strategy), JSON.stringify(recommendation), plan.created_at, nowIso());
  return recommendation;
}

export function contextComponentStats(store: AiPanicStore, project?: string, observability?: ObservabilityRuntime): Record<string, unknown> { return contextStats(store.db, project, observability); }
export function evidenceComponentStats(store: AiPanicStore, project?: string): Record<string, unknown> { return evidenceStats(store.db, project); }
export function outcomeAnalytics(store: AiPanicStore, project?: string, planId?: string): Record<string, unknown> { return outcomeStats(store.db, project, planId); }
export function protocolInfo(): Record<string, unknown> { return { ...protocolDescriptor(), stats: protocolStats() }; }
export function validateProtocol(type: string, contract: unknown): Record<string, unknown> { return validateProtocolContract(type, contract); }

export function stats(store: AiPanicStore, project?: string, observability?: ObservabilityRuntime): Record<string, unknown> {
  const projectName = project === undefined ? undefined : text(project, "project", 200, true);
  const where = projectName === undefined ? "" : " WHERE project=?";
  const args = projectName === undefined ? [] : [projectName];
  const plans = Number((store.db.prepare(`SELECT count(*) AS count FROM ai_panic_plans${where}`).get(...args) as { count: number }).count);
  const tasks = Number((store.db.prepare(`SELECT count(*) AS count FROM ai_panic_tasks WHERE plan_id IN (SELECT plan_id FROM ai_panic_plans${where})`).get(...args) as { count: number }).count);
  const completed = Number((store.db.prepare(`SELECT count(*) AS count FROM ai_panic_tasks WHERE status='COMPLETED' AND plan_id IN (SELECT plan_id FROM ai_panic_plans${where})`).get(...args) as { count: number }).count);
  const accepted = Number((store.db.prepare(`SELECT count(*) AS count FROM ai_panic_plans WHERE status='ACCEPTED'${projectName === undefined ? "" : " AND project=?"}`).get(...(projectName === undefined ? [] : [projectName])) as { count: number }).count);
  const dispatchWhere = projectName === undefined ? "" : " WHERE project=?";
  const dispatchArgs = projectName === undefined ? [] : [projectName];
  const dispatchRows = store.db.prepare(`SELECT state,COUNT(*) AS count FROM ai_panic_dispatches${dispatchWhere} GROUP BY state`).all(...dispatchArgs) as Array<{ state: string; count: number }>;
  return {
    schema_version: AI_PANIC_SCHEMA_VERSION,
    project: projectName ?? null,
    plans,
    tasks,
    completed_tasks: completed,
    accepted_plans: accepted,
    completion_rate: tasks === 0 ? null : Number((completed / tasks).toFixed(4)),
    execution: { dispatches: dispatchRows.reduce((sum, row) => sum + Number(row.count), 0), states: Object.fromEntries(dispatchRows.map((row) => [row.state, Number(row.count)])), adapter_available: store.dispatcher !== undefined, limitation: store.dispatcher === undefined ? "No agent runtime adapter is registered; dispatch remains BLOCKED." : null },
    role_count: ROLE_REGISTRY.length,
    gate_statuses: [...GATE_STATUSES],
    components: {
      context: { ...contextStats(store.db, projectName, observability), schema_version: CONTEXT_COMPILER_SCHEMA_VERSION, operations: ["compile_context", "get_context", "context_stats"] },
      evidence: { ...evidenceStats(store.db, projectName), schema_version: EVIDENCE_LEDGER_SCHEMA_VERSION, operations: ["append_evidence", "get_evidence", "list_evidence", "list_execution_events", "verify_evidence_status", "invalidate_evidence", "evidence_stats"] },
      protocol: { ...protocolStats(), schema_version: AI_PANIC_PROTOCOL_SCHEMA_VERSION, operations: ["protocol", "validate_protocol"] },
      outcome_analytics: { ...outcomeStats(store.db, projectName), schema_version: OUTCOME_ANALYTICS_SCHEMA_VERSION, operations: ["outcome_stats"] },
      adaptive_orchestration: {
        schema_version: ADAPTIVE_ORCHESTRATION_SCHEMA_VERSION,
        status: "AVAILABLE",
        operations: ["orchestrate"],
        strategies: [...ORCHESTRATION_STRATEGIES],
      },
    },
    storage: { isolated: store.storage !== "primary", mode: store.storage ?? "separate_sqlite", path: store.path },
  };
}

function assertSupportedAiPanicSchema(db: DatabaseSyncType): void {
  db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  const metaTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ai_panic_meta'").get() as { name?: unknown } | undefined;
  if (metaTable?.name !== "ai_panic_meta") return;
  const stored = db.prepare("SELECT value FROM ai_panic_meta WHERE key='schema_version'").get() as { value?: unknown } | undefined;
  if (stored === undefined) return;
  const version = Number(stored.value);
  if (Number.isInteger(version) && version >= 1 && version <= AI_PANIC_SCHEMA_VERSION) return;
  panicError(["AI_PANIC_DB", "INVALID"].join("_"), "AI Panic database has an unsupported schema version", {
    schema_version: stored.value,
    supported_schema_version: AI_PANIC_SCHEMA_VERSION,
  });
}
