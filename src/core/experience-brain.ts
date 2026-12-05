/**
 * Experience Brain V1.
 *
 * This module is deliberately a small deterministic policy layer over the
 * existing Experience Store.  It does not call a model, execute tools, or
 * replace Ranking V3.  Recommendations are advisory and policy updates are
 * accepted only from explicitly confirmed outcomes.
 */
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { resolve } from "node:path";

import { openExperienceStore, searchExperience as searchExistingExperience, type ExperienceStore } from "./experience.ts";
import { searchVerifiedExperienceSkills } from "./experience-skills.ts";
import { retrieve } from "./retrieval.ts";
import { canonicalJson, sha256Hex } from "./text.ts";
import type { InvestigationState } from "./causal-investigation.ts";
import type { ObservabilityRuntime, SpanHandle } from "./observability-runtime.ts";

export const EXPERIENCE_BRAIN_SCHEMA_VERSION = 6;
export const EXPERIENCE_BRAIN_ALGORITHM_VERSION = "v2-contextual-batched-linear";
export const EXPERIENCE_BRAIN_POLICY_VERSION = 1;
export const EXPERIENCE_BRAIN_MAX_FEATURES = 64;
export const EXPERIENCE_BRAIN_MAX_STRATEGIES = 32;
export const EXPERIENCE_BRAIN_MAX_UPDATE_DELTA = 0.15;
export const EXPERIENCE_BRAIN_HALF_LIFE_MS = 30 * 24 * 60 * 60 * 1000;
export const EXPERIENCE_BRAIN_MIN_BATCH_SIZE = 3;
export const EXPERIENCE_BRAIN_BUSY_TIMEOUT_MS = 5_000;
export const EXPERIENCE_BRAIN_RETENTION_LIMIT = 4_096;

export const EXPERIENCE_BRAIN_STRATEGIES = Object.freeze([
  "INVESTIGATE_FIRST",
  "SKILL_FIRST",
  "TEST_FIRST",
  "CODE_TRACE",
  "DEPENDENCY_ANALYSIS",
  "CONFIGURATION_ANALYSIS",
  "ERROR_REPRODUCTION",
  "CAUSAL_PROBE",
  "RECOVERY",
  "ALTERNATIVE_APPROACH",
  "ASK_FOR_MISSING_INFORMATION",
] as const);

export type ExperienceBrainStrategy = (typeof EXPERIENCE_BRAIN_STRATEGIES)[number];
export type ExperienceBrainScope = "GLOBAL" | "PROJECT";
export type ExperienceBrainOutcome = "SUCCESS" | "FAILURE" | "PARTIAL" | "INCONCLUSIVE" | "BLOCKED" | "UNVERIFIED" | "NOT_MEASURED" | "CLAIMED";
export const EXPERIENCE_BRAIN_ATTRIBUTION_METHODS = Object.freeze(["EXPLICIT", "OBSERVED", "MIXED", "UNKNOWN"] as const);
export const EXPERIENCE_BRAIN_ATTRIBUTION_CONFIDENCES = Object.freeze(["HIGH", "MEDIUM", "LOW", "UNKNOWN"] as const);
export type ExperienceBrainAttributionMethod = (typeof EXPERIENCE_BRAIN_ATTRIBUTION_METHODS)[number];
export type ExperienceBrainAttributionConfidence = (typeof EXPERIENCE_BRAIN_ATTRIBUTION_CONFIDENCES)[number];
export const EXPERIENCE_BRAIN_DIAGNOSTIC_REASONS = Object.freeze([
  "STRATEGY_MATCHED", "STRATEGY_DEVIATED", "MIXED_STRATEGY", "UNKNOWN_STRATEGY", "INSUFFICIENT_EVIDENCE",
  "DUPLICATE_SOURCE", "UNVERIFIED_OUTCOME", "PARTIAL_OUTCOME", "INCONCLUSIVE_OUTCOME", "BLOCKED_OUTCOME",
  "OUTCOME_ATTRIBUTED", "POLICY_UPDATED", "POLICY_NOT_UPDATED",
] as const);

export interface ExperienceBrainTaskInput {
  task: string;
  project: string;
  root?: string;
  scope?: ExperienceBrainScope;
  category?: string;
  path?: string;
  symbol?: string;
  components?: string[];
  relatedErrors?: string[];
  knownProblem?: boolean;
  newProblem?: boolean;
  verifiedSkills?: unknown[];
  precedents?: unknown[];
  investigation?: unknown;
  conflicts?: unknown[];
  failures?: unknown[];
  freshness?: number;
  constraints?: string[];
  availableTools?: string[];
  blockers?: string[];
  priorOutcomes?: unknown[];
  coordination?: unknown;
  currentRevision?: string;
  task_id?: string;
  plan_id?: string;
  recommendation_id?: string;
  recommended_strategy?: ExperienceBrainStrategy | string;
  session_id?: string;
  turn_id?: string;
  trustedRuntimeSessionId?: string;
  investigation_id?: string;
  agent_id?: string;
  actual_strategy?: ExperienceBrainStrategy | string;
  attribution_method?: ExperienceBrainAttributionMethod | string;
  attribution_confidence?: ExperienceBrainAttributionConfidence | string;
  trace_id?: string;
  actions?: unknown[];
  action_sequence?: unknown[];
  tool_refs?: string[];
  skill_refs?: string[];
  causal_probe_refs?: string[];
  verification_refs?: string[];
  evidence_refs?: string[];
  provenance?: unknown;
  rankingHits?: unknown[];
  errorAssociations?: unknown[];
  sharedSignalPresent?: boolean;
  /** Skip project-scoped precedent/skill retrieval when project identity is unresolved. */
  skipExperienceRetrieval?: boolean;
  includeGlobal?: boolean;
  recordRecommendation?: boolean;
  mapCacheDir?: string;
  experienceStore?: ExperienceStore;
  observability?: ObservabilityRuntime;
  policyDb?: DatabaseSyncType;
  db?: DatabaseSyncType;
  now?: Date;
  [key: string]: unknown;
}

export interface ExperienceBrainFeatures {
  schema_version: number;
  task_hash: string;
  task_preview: string;
  project: string;
  root_key: string;
  category: string;
  dimensions: Record<string, number>;
  counts: Record<string, number>;
  components: string[];
  constraints: string[];
  available_tools: string[];
  tool_inventory_known: boolean;
  evidence_refs: string[];
  current_revision: string | null;
  freshness: number;
  limitations: string[];
}

export interface ExperienceBrainRecommendation {
  operation: "recommend";
  status: "OK" | "UNAVAILABLE";
  recommendation_id: string;
  scope: ExperienceBrainScope;
  project: string;
  root_key: string;
  task_profile: ExperienceBrainFeatures;
  agent_runtime_context: ExperienceBrainRuntimeContext;
  recommended_strategy: ExperienceBrainStrategy;
  why: string[];
  relevant_experience: Record<string, unknown>;
  recommended_skill: Record<string, unknown> | null;
  known_failure_patterns: string[];
  alternatives: Array<Record<string, unknown>>;
  expected_observations: string[];
  risk_constraints: string[];
  current_uncertainty: number;
  forecast_confidence: "LOW" | "MEDIUM" | "HIGH";
  forecast_confidence_basis: string[];
  policy_version: number;
  policy_scope: ExperienceBrainScope;
  policy_versions: { project: number | null; global: number | null };
  strategies: Array<Record<string, unknown>>;
  evidence_refs: string[];
  limitations: string[];
}

export interface ExperienceBrainRuntimeContext {
  state: "OBSERVED" | "UNKNOWN";
  runs: Array<{
    run_id: string;
    runtime: string;
    status: string;
    session_id: string | null;
    pid: number | null;
    source: string;
    source_confidence: number;
    started_at: string;
    ended_at: string | null;
    last_seen_at: string | null;
    exit_code: number | null;
  }>;
  events: Array<{
    run_id: string;
    event_type: string;
    timestamp: string;
    source: string;
    confidence: number;
    tool_name: string | null;
    file_path: string | null;
    operation: string | null;
    exit_code: number | null;
  }>;
  outcome_attribution: "UNKNOWN";
  limitation: string;
}

export interface ExperienceBrainOutcomeInput extends ExperienceBrainTaskInput {
  strategy: ExperienceBrainStrategy | string;
  outcome: ExperienceBrainOutcome | string;
  recommendation_id?: string;
  outcome_id?: string;
  source_event_id?: string;
  tool_use_id?: string;
  source_ref?: string;
  evidence_ref?: string;
  evidence_kind?: string;
  evidence_level?: string;
  confirmed?: boolean;
  reason?: string;
  occurred_at?: Date;
  // Host/MCP adapters may use camelCase names; both forms are normalized.
  sourceEventId?: string;
  toolUseId?: string;
  sourceRef?: string;
  evidenceRef?: string;
  evidenceKind?: string;
  evidenceLevel?: string;
  current_revision?: string;
  actualStrategy?: ExperienceBrainStrategy | string;
  attributionMethod?: ExperienceBrainAttributionMethod | string;
  attributionConfidence?: ExperienceBrainAttributionConfidence | string;
  traceId?: string;
}

export interface ExperienceBrainAttribution {
  actual_strategy: ExperienceBrainStrategy | null;
  attribution_method: ExperienceBrainAttributionMethod;
  attribution_confidence: ExperienceBrainAttributionConfidence;
  diagnostics: string[];
  supporting_actions: unknown[];
  executor_agent_id: string | null;
}

export interface ResolvedCausalInvestigationBridgeInput {
  policyDb: DatabaseSyncType;
  state: InvestigationState;
  current_revision: string | null;
}

const RUNTIME_CONTEXT_RUN_LIMIT = 20;
const RUNTIME_CONTEXT_EVENT_LIMIT = 40;

function normalizedRuntimeRoot(value: string): string | null {
  if (value.trim() === "" || value.length > 4_096 || value.includes("\0")) return null;
  let root = resolve(value.trim());
  try { root = realpathSync.native(root); } catch { /* an unresolved root cannot broaden the query */ }
  return process.platform === "win32" ? root.toLocaleLowerCase("en-US") : root;
}

function runtimeContextUnknown(limitation: string): ExperienceBrainRuntimeContext {
  return { state: "UNKNOWN", runs: [], events: [], outcome_attribution: "UNKNOWN", limitation };
}

function runtimeOperationSummary(eventType: string): string {
  switch (eventType) {
    case "FILE_READ": return "file read observed";
    case "FILE_CREATED": return "file creation observed";
    case "FILE_MODIFIED": return "file modification observed";
    case "FILE_DELETED": return "file deletion observed";
    case "FILE_RENAMED": return "file rename observed";
    case "TOOL_STARTED": return "tool started";
    case "TOOL_COMPLETED": return "tool completed";
    case "TOOL_FAILED": return "tool failed";
    case "COMMAND_EXECUTED": return "command observed; text omitted";
    default: return "error observed; details omitted";
  }
}

/** Read bounded, root-scoped runtime evidence without feeding it into policy scoring. */
export function readExperienceBrainRuntimeContext(
  db: DatabaseSyncType | undefined,
  root: string | undefined,
  sessionId?: string,
): ExperienceBrainRuntimeContext {
  if (db === undefined) return runtimeContextUnknown("Primary runtime database is unavailable.");
  if (root === undefined || root.trim() === "") return runtimeContextUnknown("Project root is unavailable; runtime evidence was not queried.");
  const normalizedRoot = normalizedRuntimeRoot(root);
  if (normalizedRoot === null) return runtimeContextUnknown("Project root is invalid; runtime evidence was not queried.");
  try {
    const registryTables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('agent_runs','agent_run_events')").all() as Array<{ name: string }>;
    const existing = new Set(registryTables.map((table) => table.name));
    if (!existing.has("agent_runs") || !existing.has("agent_run_events")) {
      return runtimeContextUnknown("Local Agent Runtime Registry schema is unavailable.");
    }

    const pathColumns = ["project_root", "git_worktree", "working_directory"];
    const pathPredicate = (column: string): string => process.platform === "win32"
      ? `LOWER(${column})=LOWER(?)`
      : `${column}=?`;
    const where = pathColumns.map(pathPredicate).join(" OR ");
    const runRows = db.prepare(`SELECT run_id,runtime,status,session_id,pid,source,source_confidence,started_at,ended_at,last_seen_at,exit_code
      FROM agent_runs WHERE ${where} ORDER BY COALESCE(last_seen_at,started_at) DESC,run_id LIMIT ?`)
      .all(...pathColumns.map(() => normalizedRoot), RUNTIME_CONTEXT_RUN_LIMIT * 4) as Array<Record<string, unknown>>;
    const candidateRunIds = runRows.map((run) => String(run.run_id));
    const privateRunIds = new Set<string>();
    if (candidateRunIds.length > 0) {
      const placeholders = candidateRunIds.map(() => "?").join(",");
      const visibilityEvents = db.prepare(`SELECT run_id,metadata_json FROM agent_run_events
        WHERE run_id IN (${placeholders})`).all(...candidateRunIds) as Array<Record<string, unknown>>;
      for (const event of visibilityEvents) {
        try {
          const metadata = JSON.parse(String(event.metadata_json ?? "{}")) as Record<string, unknown>;
          if (metadata.visibility === "SESSION_PRIVATE") privateRunIds.add(String(event.run_id));
        } catch { privateRunIds.add(String(event.run_id)); }
      }
    }
    const visibleRunRows = runRows.filter((run) => !privateRunIds.has(String(run.run_id))
      || (sessionId !== undefined && run.session_id === sessionId)).slice(0, RUNTIME_CONTEXT_RUN_LIMIT);
    const runs = visibleRunRows.map((run) => ({
      run_id: String(run.run_id),
      runtime: String(run.runtime),
      status: String(run.status),
      session_id: run.session_id === null ? null : String(run.session_id),
      pid: run.pid === null ? null : Number(run.pid),
      source: String(run.source),
      source_confidence: Number(run.source_confidence),
      started_at: String(run.started_at),
      ended_at: run.ended_at === null ? null : String(run.ended_at),
      last_seen_at: run.last_seen_at === null ? null : String(run.last_seen_at),
      exit_code: run.exit_code === null ? null : Number(run.exit_code),
    }));
    if (runs.length === 0) {
      return { state: "OBSERVED", runs: [], events: [], outcome_attribution: "UNKNOWN", limitation: "No registry runs matched this project root; runtime evidence does not establish task outcomes." };
    }

    const placeholders = runs.map(() => "?").join(",");
    const eventRows = db.prepare(`SELECT run_id,event_type,timestamp,source,confidence,tool_name,file_path,exit_code
      FROM agent_run_events WHERE run_id IN (${placeholders})
        AND (event_type LIKE 'TOOL_%' OR event_type LIKE 'FILE_%' OR event_type IN ('COMMAND_EXECUTED','ERROR'))
      ORDER BY timestamp DESC,event_id DESC LIMIT ?`)
      .all(...runs.map((run) => run.run_id), RUNTIME_CONTEXT_EVENT_LIMIT) as Array<Record<string, unknown>>;
    const events = eventRows.map((event) => {
      const eventType = String(event.event_type);
      return {
        run_id: String(event.run_id),
        event_type: eventType,
        timestamp: String(event.timestamp),
        source: String(event.source),
        confidence: Number(event.confidence),
        tool_name: event.tool_name === null ? null : String(event.tool_name),
        file_path: event.file_path === null ? null : String(event.file_path),
        operation: runtimeOperationSummary(eventType),
        exit_code: event.exit_code === null ? null : Number(event.exit_code),
      };
    });
    return {
      state: "OBSERVED",
      runs,
      events,
      outcome_attribution: "UNKNOWN",
      limitation: "Runtime and tool/file events are observations only; process completion, exit code, or file changes do not prove task success or causal attribution.",
    };
  } catch {
    return runtimeContextUnknown("Local Agent Runtime Registry could not be read safely.");
  }
}

const DEFAULT_FEATURES = [
  "bias", "category_investigation", "category_implementation", "category_debugging", "category_review",
  "configuration", "dependency", "error", "test", "code", "novelty", "known_problem", "verified_skill",
  "precedent", "investigation", "conflict", "failure", "blocker", "freshness", "constraints", "tool_coverage",
  "prior_success", "prior_failure", "shared_signal", "ranked_memory", "error_memory", "project_decision", "project_decision_signal",
  "confirmed_cause", "rejected_approach", "experience_freshness",
] as const;

type WeightMap = Record<ExperienceBrainStrategy, Record<string, number>>;
type StatsMap = Record<ExperienceBrainStrategy, { observations: number; pass: number; fail: number; last_outcome_at: string | null }>;

const BASE_WEIGHTS: Record<ExperienceBrainStrategy, Partial<Record<(typeof DEFAULT_FEATURES)[number], number>>> = {
  INVESTIGATE_FIRST: { bias: 0.28, category_investigation: 0.36, novelty: 0.28, conflict: 0.26, investigation: 0.22, blocker: 0.18, ranked_memory: 0.1, project_decision: 0.06, confirmed_cause: 0.05, experience_freshness: 0.05 },
  SKILL_FIRST: { bias: 0.22, verified_skill: 0.52, precedent: 0.18, category_implementation: 0.12, freshness: 0.08, ranked_memory: 0.1, project_decision: 0.1, experience_freshness: 0.12 },
  TEST_FIRST: { bias: 0.2, test: 0.48, category_debugging: 0.16, error: 0.16, prior_failure: 0.12, error_memory: 0.08 },
  CODE_TRACE: { bias: 0.2, code: 0.42, category_implementation: 0.16, dependency: 0.18, configuration: 0.08, ranked_memory: 0.05 },
  DEPENDENCY_ANALYSIS: { bias: 0.18, dependency: 0.56, conflict: 0.12, category_investigation: 0.12, error: 0.08 },
  CONFIGURATION_ANALYSIS: { bias: 0.18, configuration: 0.6, error: 0.12, category_debugging: 0.14, constraints: 0.08 },
  ERROR_REPRODUCTION: { bias: 0.16, error: 0.52, category_debugging: 0.2, known_problem: 0.12, prior_failure: 0.16, error_memory: 0.14 },
  CAUSAL_PROBE: { bias: 0.14, investigation: 0.38, conflict: 0.28, category_investigation: 0.18, novelty: 0.14, rejected_approach: 0.1 },
  RECOVERY: { bias: 0.12, prior_failure: 0.42, blocker: 0.28, category_debugging: 0.12, known_problem: 0.16, error_memory: 0.06, confirmed_cause: 0.12, rejected_approach: 0.12 },
  ALTERNATIVE_APPROACH: { bias: 0.08, prior_failure: 0.48, conflict: 0.18, novelty: 0.16, failure: 0.16, rejected_approach: 0.3 },
  ASK_FOR_MISSING_INFORMATION: { bias: 0.06, blocker: 0.48, constraints: 0.24, tool_coverage: -0.22, novelty: 0.1 },
};

const STRATEGY_META: Record<ExperienceBrainStrategy, { cost: number; risk: number; observations: string[] }> = {
  INVESTIGATE_FIRST: { cost: 0.35, risk: 0.18, observations: ["a bounded hypothesis and evidence set should become clearer"] },
  SKILL_FIRST: { cost: 0.25, risk: 0.2, observations: ["a verified procedure should identify the next safe step"] },
  TEST_FIRST: { cost: 0.3, risk: 0.14, observations: ["a focused check should distinguish pass, fail, or blocked"] },
  CODE_TRACE: { cost: 0.5, risk: 0.28, observations: ["a concrete call path or symbol relationship should be found"] },
  DEPENDENCY_ANALYSIS: { cost: 0.55, risk: 0.24, observations: ["the dependency edge or import boundary should be isolated"] },
  CONFIGURATION_ANALYSIS: { cost: 0.32, risk: 0.18, observations: ["the active configuration boundary should be identified"] },
  ERROR_REPRODUCTION: { cost: 0.46, risk: 0.3, observations: ["the reported failure should reproduce or be bounded"] },
  CAUSAL_PROBE: { cost: 0.58, risk: 0.3, observations: ["one causal hypothesis should gain or lose support"] },
  RECOVERY: { cost: 0.4, risk: 0.22, observations: ["the last known checkpoint or safe recovery path should be restored"] },
  ALTERNATIVE_APPROACH: { cost: 0.55, risk: 0.34, observations: ["a previously untried bounded approach should be compared"] },
  ASK_FOR_MISSING_INFORMATION: { cost: 0.08, risk: 0.05, observations: ["the missing constraint or evidence should be supplied"] },
};

function clamp(value: number, min = 0, max = 1): number { return Math.max(min, Math.min(max, value)); }
function finite(value: unknown, fallback = 0): number { return typeof value === "number" && Number.isFinite(value) ? value : fallback; }
function boundedText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return Array.from(value.trim()).slice(0, max).join("");
}
function safeRevision(value: unknown): string | null {
  const revision = boundedText(value, 200);
  if (revision === "" || /(?:api[_-]?key|access[_-]?token|password|authorization|bearer|private[_-]?key|client[_-]?secret)\s*[:=]|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b|https?:\/\//iu.test(revision)) return null;
  return revision;
}
function safeOpaqueReference(value: unknown): string | null {
  const reference = boundedText(value, 300);
  if (reference === "") return null;
  if (/^[A-Za-z0-9_.:-]{1,200}$/u.test(reference)
    && safeRevision(reference) !== null
    && !/(?:api[_-]?key|access[_-]?token|password|authorization|bearer|private[_-]?key|client[_-]?secret|\bsecret\b|\btoken\b)/iu.test(reference)) return reference;
  return sha256Hex(reference);
}
function safeSkillVersion(value: unknown): string | null {
  const text = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : boundedText(value, 32);
  if (!/^\d{1,9}$/u.test(text)) return null;
  const version = Number(text);
  return Number.isSafeInteger(version) && version >= 1 ? String(version) : null;
}
function list(value: unknown, max = 16): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item): item is string => typeof item === "string").map((item) => boundedText(item, 180)).filter(Boolean))].slice(0, max);
}
function opaqueReferences(...values: unknown[]): string[] {
  const references = values.flatMap((value) => Array.isArray(value) ? value.slice(0, 64) : [])
    .map((value) => safeOpaqueReference(value))
    .filter((value): value is string => value !== null);
  return [...new Set(references)].slice(-64);
}
function count(value: unknown): number {
  if (Array.isArray(value)) return Math.min(64, value.length);
  if (value !== null && typeof value === "object") return Math.min(64, Object.keys(value as Record<string, unknown>).length);
  return finite(value, 0);
}
function collectionCount(value: unknown): number {
  if (Array.isArray(value)) return Math.min(64, value.length);
  if (value === null || typeof value !== "object") return 0;
  const record = value as Record<string, unknown>;
  const keys = ["observations", "hypotheses", "links", "probes", "unresolved_questions", "causal_links"];
  const collections = keys.filter((key) => Array.isArray(record[key]));
  return collections.length > 0 ? Math.min(64, collections.reduce((total, key) => total + (record[key] as unknown[]).length, 0)) : 1;
}
function hasConfirmedEvidence(item: Record<string, unknown>): boolean {
  if (String(item.confidence ?? "").toUpperCase() !== "CONFIRMED" || !Array.isArray(item.evidence_refs)) return false;
  return item.evidence_refs.some((reference) => typeof reference === "string" && boundedText(reference, 512) !== "");
}
function associationFreshness(value: unknown): number | null {
  if (value === null || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  const nested = [item.applicability, item.relevance].filter((candidate): candidate is Record<string, unknown> => candidate !== null && typeof candidate === "object");
  const raw = [item.freshness, ...nested.map((candidate) => candidate.freshness)].find((candidate) => typeof candidate === "string");
  if (typeof raw !== "string") return null;
  const normalized = raw.toLowerCase();
  if (["recent", "current", "fresh"].includes(normalized)) return 1;
  if (["aging", "unverified"].includes(normalized)) return 0.5;
  if (["stale", "expired"].includes(normalized)) return 0;
  return null;
}
function rootKey(root: string | undefined): string { return sha256Hex((root === undefined ? "" : resolve(root)).replace(/\\/gu, "/").toLowerCase()).slice(0, 32); }
function proceduralSkillRootKey(root: string | undefined): string {
  if (root === undefined) return "";
  try {
    const canonicalRoot = realpathSync.native(resolve(root));
    return `root_${sha256Hex(canonicalRoot.replace(/\\/gu, "/").replace(/\/+$/u, "").toLowerCase()).slice(0, 32)}`;
  } catch { return ""; }
}
function iso(now?: Date): string { return (now ?? new Date()).toISOString(); }
function normalizeStrategy(value: unknown): ExperienceBrainStrategy | null { return (EXPERIENCE_BRAIN_STRATEGIES as readonly string[]).includes(String(value)) ? String(value) as ExperienceBrainStrategy : null; }
function normalizeOutcome(value: unknown): ExperienceBrainOutcome {
  const upper = String(value ?? "").toUpperCase();
  if (["PASS", "PASSED", "TESTS_PASS", "COMPLETED", "VERIFIED", "SUCCESS"].includes(upper)) return "SUCCESS";
  if (["FAIL", "FAILED", "FAILURE", "TESTS_FAIL", "NO_PASS", "ROLLED_BACK", "VERIFICATION_FAILED"].includes(upper)) return "FAILURE";
  if (["PARTIAL", "PARTIALLY_COMPLETED"].includes(upper)) return "PARTIAL";
  if (["INCONCLUSIVE", "UNCERTAIN"].includes(upper)) return "INCONCLUSIVE";
  return (["BLOCKED", "UNVERIFIED", "NOT_MEASURED", "CLAIMED"] as string[]).includes(upper) ? upper as ExperienceBrainOutcome : "UNVERIFIED";
}
function scopeFor(input: Pick<ExperienceBrainTaskInput, "scope">): ExperienceBrainScope { return input.scope === "GLOBAL" ? "GLOBAL" : "PROJECT"; }
function scopeKey(scope: ExperienceBrainScope, project: string, root: string | undefined): string { return `${scope}:${scope === "GLOBAL" ? "*" : project}:${scope === "GLOBAL" ? "*" : rootKey(root)}`; }
function tableExists(db: DatabaseSyncType, name: string): boolean { return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined; }
function beginBrainTransaction(db: DatabaseSyncType): void {
  db.exec(`PRAGMA busy_timeout = ${EXPERIENCE_BRAIN_BUSY_TIMEOUT_MS}`);
  db.exec("BEGIN IMMEDIATE");
}

const POLICY_TABLES = [
  "experience_brain_meta",
  "experience_brain_policies",
  "experience_brain_policy_history",
  "experience_brain_recommendations",
  "experience_brain_outcomes",
  "experience_brain_policy_training",
  "experience_brain_decision_traces",
] as const;

export function ensureExperienceBrainSchema(db: DatabaseSyncType): boolean {
  try {
    return POLICY_TABLES.every((table) => tableExists(db, table))
      && String((db.prepare("SELECT value FROM experience_brain_meta WHERE key='schema_version'").get() as { value?: unknown } | undefined)?.value ?? "") === String(EXPERIENCE_BRAIN_SCHEMA_VERSION);
  } catch {
    return false;
  }
}

export function transferExperienceBrainPolicy(sourceDb: DatabaseSyncType, targetDb: DatabaseSyncType): Record<string, unknown> {
  if (!ensureExperienceBrainSchema(targetDb)) throw new Error("primary database is not migrated to the Experience Brain V1.1 schema");
  const transferTables = POLICY_TABLES.filter((table) => table !== "experience_brain_decision_traces" || tableExists(sourceDb, table));
  const requiredLegacy = POLICY_TABLES.filter((table) => table !== "experience_brain_decision_traces");
  if (!requiredLegacy.every((table) => tableExists(sourceDb, table))) throw new Error("experience sidecar does not contain a complete Experience Brain policy schema");
  const copied: Record<string, number> = {};
  beginBrainTransaction(targetDb);
  try {
    for (const table of transferTables) {
      const sourceColumns = sourceDb.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown; pk?: unknown }>;
      const targetColumns = targetDb.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown; pk?: unknown }>;
      const sourceNames = sourceColumns.map((column) => String(column.name));
      const targetNames = new Set(targetColumns.map((column) => String(column.name)));
      if (sourceNames.some((column) => !targetNames.has(column))) throw new Error(`Experience Brain column mismatch for ${table}`);
      const columnNames = sourceNames;
      const primaryKey = sourceColumns.filter((column) => Number(column.pk) > 0).sort((a, b) => Number(a.pk) - Number(b.pk)).map((column) => String(column.name));
      if (primaryKey.length === 0) throw new Error(`Experience Brain table ${table} has no primary key`);
      const quotedColumns = columnNames.map((column) => `"${column}"`).join(",");
      const sourceRows = sourceDb.prepare(`SELECT ${quotedColumns} FROM "${table}" ORDER BY ${primaryKey.map((column) => `"${column}"`).join(",")}`).all() as Array<Record<string, unknown>>;
      const insert = targetDb.prepare(`INSERT OR IGNORE INTO "${table}" (${quotedColumns}) VALUES(${columnNames.map(() => "?").join(",")})`);
      const keyWhere = primaryKey.map((column) => `"${column}"=?`).join(" AND ");
      const readTarget = targetDb.prepare(`SELECT ${quotedColumns} FROM "${table}" WHERE ${keyWhere}`);
      let inserted = 0;
      for (const sourceRow of sourceRows) {
        const values = columnNames.map((column) => sourceRow[column]);
        const result = insert.run(...values);
        inserted += Number(result.changes);
        const targetRow = readTarget.get(...primaryKey.map((column) => sourceRow[column])) as Record<string, unknown> | undefined;
        // The schema metadata is owned by the target build. A V12 sidecar has
        // schema_version=4 while a V13 primary has schema_version=5; accepting
        // an older monotonic value keeps transfer idempotent without allowing a
        // newer or unrelated algorithm marker to overwrite the target.
        if (table === "experience_brain_meta" && targetRow !== undefined && String(sourceRow.key ?? "") === "schema_version") {
          const sourceVersion = Number(sourceRow.value);
          const targetVersion = Number(targetRow.value);
          if (Number.isInteger(sourceVersion) && Number.isInteger(targetVersion) && targetVersion >= sourceVersion) continue;
        }
        if (targetRow === undefined || canonicalJson(values) !== canonicalJson(columnNames.map((column) => targetRow[column]))) {
          throw new Error(`conflicting Experience Brain row in ${table}`);
        }
      }
      copied[table] = inserted;
    }
    targetDb.exec("COMMIT");
    return { operation: "brain_transfer", status: "OK", copied, source_preserved: true, idempotent: true };
  } catch (error) {
    try { targetDb.exec("ROLLBACK"); } catch { /* preserve the transfer error */ }
    throw error;
  }
}

function emptyWeights(): WeightMap {
  const result = {} as WeightMap;
  for (const strategy of EXPERIENCE_BRAIN_STRATEGIES) {
    const row: Record<string, number> = {};
    for (const feature of DEFAULT_FEATURES) row[feature] = finite(BASE_WEIGHTS[strategy][feature], 0);
    result[strategy] = row;
  }
  return result;
}
function emptyStats(): StatsMap {
  const result = {} as StatsMap;
  for (const strategy of EXPERIENCE_BRAIN_STRATEGIES) result[strategy] = { observations: 0, pass: 0, fail: 0, last_outcome_at: null };
  return result;
}
function parse<T>(value: unknown, fallback: T): T { try { return typeof value === "string" ? JSON.parse(value) as T : fallback; } catch { return fallback; } }
function policyChecksum(weights: WeightMap, stats: StatsMap, version: number): string { return sha256Hex(canonicalJson({ algorithm: EXPERIENCE_BRAIN_ALGORITHM_VERSION, version, weights, stats })); }

function policyRow(db: DatabaseSyncType | undefined, input: Pick<ExperienceBrainTaskInput, "scope" | "project" | "root">): { scope: ExperienceBrainScope; project: string; root_key: string; policy_version: number; weights: WeightMap; stats: StatsMap; checksum: string; updated_at: string } {
  const scope = scopeFor(input); const project = scope === "GLOBAL" ? "*" : input.project; const rk = scope === "GLOBAL" ? "*" : rootKey(input.root);
  const defaults = { scope, project, root_key: rk, policy_version: 0, weights: emptyWeights(), stats: emptyStats(), checksum: "", updated_at: iso() };
  if (db === undefined || !ensureExperienceBrainSchema(db)) return defaults;
  try {
    const row = db.prepare("SELECT * FROM experience_brain_policies WHERE scope=? AND project=? AND root_key=? AND active=1").get(scope, project, rk) as Record<string, unknown> | undefined;
    if (row === undefined) return defaults;
    const version = Number(row.policy_version);
    const weights = parse(row.weights_json, emptyWeights()); const stats = parse(row.stats_json, emptyStats());
    const checksum = String(row.checksum);
    if (String(row.algorithm_version) !== EXPERIENCE_BRAIN_ALGORITHM_VERSION || checksum !== policyChecksum(weights, stats, version)) return defaults;
    return { scope, project, root_key: rk, policy_version: version, weights, stats, checksum, updated_at: String(row.updated_at) };
  } catch { return defaults; }
}
function mergedPolicy(db: DatabaseSyncType | undefined, input: ExperienceBrainTaskInput): { active: ReturnType<typeof policyRow>; global: ReturnType<typeof policyRow> | null } {
  const active = policyRow(db, input);
  if (active.scope === "GLOBAL") return { active, global: null };
  const global = policyRow(db, { ...input, scope: "GLOBAL" });
  return { active, global: global.policy_version === 0 ? null : global };
}

function categoryOf(task: string, supplied?: string): string {
  const allowed = new Set(["configuration", "dependency", "testing", "debugging", "investigation", "implementation", "review", "general"]);
  if (supplied?.trim()) {
    const category = boundedText(supplied, 60).toLowerCase();
    if (allowed.has(category)) return category;
  }
  const value = task.toLowerCase();
  if (/config|setting|environment|toml|json|yaml|env\b/u.test(value)) return "configuration";
  if (/depend|import|graph|module|package|lockfile/u.test(value)) return "dependency";
  if (/test|spec|assert|regression|failing/u.test(value)) return "testing";
  if (/error|crash|failure|exception|bug|broken/u.test(value)) return "debugging";
  if (/research|investigat|analy|inspect|trace/u.test(value)) return "investigation";
  if (/implement|build|create|add|change|fix/u.test(value)) return "implementation";
  return "general";
}
function extractDimensions(input: ExperienceBrainTaskInput, category: string, counts: Record<string, number>): Record<string, number> {
  const text = `${input.task} ${input.path ?? ""} ${input.symbol ?? ""} ${(input.components ?? []).join(" ")}`.toLowerCase();
  const dimensions: Record<string, number> = {};
  for (const feature of DEFAULT_FEATURES) dimensions[feature] = 0;
  dimensions.bias = 1;
  dimensions.category_investigation = ["investigation", "dependency"].includes(category) ? 1 : 0;
  dimensions.category_implementation = category === "implementation" ? 1 : 0;
  dimensions.category_debugging = ["debugging", "testing"].includes(category) ? 1 : 0;
  dimensions.category_review = category === "review" ? 1 : 0;
  dimensions.configuration = /config|setting|environment|toml|yaml|json/u.test(text) ? 1 : 0;
  dimensions.dependency = /depend|import|graph|module|package|lockfile/u.test(text) ? 1 : 0;
  dimensions.error = /error|crash|failure|exception|bug|broken/u.test(text) ? 1 : 0;
  dimensions.test = /test|spec|assert|regression|check/u.test(text) ? 1 : 0;
  dimensions.code = /code|source|symbol|function|class|file|implementation/u.test(text) ? 1 : 0;
  dimensions.novelty = input.newProblem === true ? 1 : input.knownProblem === true ? 0 : 0.5;
  dimensions.known_problem = input.knownProblem === true ? 1 : 0;
  dimensions.verified_skill = clamp(counts.verified_skills / 3);
  dimensions.precedent = clamp(counts.precedents / 3);
  dimensions.investigation = clamp(counts.investigations / 4);
  dimensions.conflict = clamp(counts.conflicts / 3);
  dimensions.failure = clamp(counts.failures / 3);
  dimensions.blocker = clamp(counts.blockers / 3);
  dimensions.freshness = clamp(finite(input.freshness, 1));
  dimensions.constraints = clamp((input.constraints?.length ?? 0) / 4);
  dimensions.tool_coverage = input.availableTools === undefined ? 0.5 : clamp(input.availableTools.length / 6);
  dimensions.prior_success = clamp(counts.prior_success / 3);
  dimensions.prior_failure = clamp(counts.prior_failure / 3);
  dimensions.shared_signal = counts.shared_signals > 0 ? clamp(counts.shared_signals / 4) : input.sharedSignalPresent === true ? 1 : 0;
  dimensions.ranked_memory = clamp(counts.ranked_memories / 4);
  dimensions.error_memory = clamp(counts.error_memories / 3);
  dimensions.project_decision = clamp(counts.project_decisions / 3);
  dimensions.project_decision_signal = clamp(counts.project_decision_signals / 3);
  dimensions.confirmed_cause = clamp(counts.confirmed_causes / 2);
  dimensions.rejected_approach = clamp(counts.rejected_approaches / 3);
  dimensions.experience_freshness = clamp(finite(counts.experience_freshness, 0.5));
  return dimensions;
}

export function extractExperienceBrainFeatures(input: ExperienceBrainTaskInput): ExperienceBrainFeatures {
  const task = boundedText(input.task, 1200);
  const project = boundedText(input.project, 200) || "unknown-project";
  const rankingHits = Array.isArray(input.rankingHits) ? input.rankingHits : [];
  const precedents = Array.isArray(input.precedents) ? input.precedents : [];
  const coordinationSignals = Array.isArray(input.coordination)
    ? input.coordination.filter((item): item is Record<string, unknown> => item !== null && typeof item === "object" && !Array.isArray(item)).slice(0, 16)
    : [];
  const decisions = rankingHits.filter((item) => item !== null && typeof item === "object"
    && String((item as Record<string, unknown>).kind ?? "").toLowerCase() === "decision"
    && String((item as Record<string, unknown>).status ?? "").toUpperCase() === "PROVEN");
  const confirmedDecisionSignals = coordinationSignals.filter((item) => String(item.event_type ?? "").toUpperCase() === "DECISION" && hasConfirmedEvidence(item));
  const investigation = input.investigation !== null && typeof input.investigation === "object" ? input.investigation as Record<string, unknown> : {};
  const hypotheses = Array.isArray(investigation.hypotheses) ? investigation.hypotheses : [];
  const confirmedCauses = hypotheses.filter((item) => item !== null && typeof item === "object" && String((item as Record<string, unknown>).status ?? "").toUpperCase() === "CONFIRMED");
  const rejectedApproaches = Array.isArray(input.failures) ? input.failures : [];
  const errorAssociations = Array.isArray(input.errorAssociations) ? input.errorAssociations : [];
  const experienceFreshness = [...rankingHits, ...precedents, ...errorAssociations, ...(Array.isArray(input.verifiedSkills) ? input.verifiedSkills : [])]
    .map(associationFreshness).filter((value): value is number => value !== null);
  const components = [
    ...list(input.components, 12),
    ...precedents.flatMap((item) => item !== null && typeof item === "object" ? [String((item as Record<string, unknown>).source_path ?? ""), String((item as Record<string, unknown>).symbol ?? "")].filter(Boolean) : []),
    ...(input.path ? [input.path] : []),
    ...(input.symbol ? [input.symbol] : []),
  ].map((value) => boundedText(value, 220)).filter(Boolean).slice(0, 12);
  if (input.path) components.push(boundedText(input.path, 220));
  if (input.symbol) components.push(boundedText(input.symbol, 180));
  const counts = {
    verified_skills: count(input.verifiedSkills), precedents: count(precedents), investigations: collectionCount(input.investigation),
    conflicts: count(input.conflicts), failures: count(input.failures), blockers: count(input.blockers), prior_success: 0, prior_failure: 0,
    shared_signals: coordinationSignals.length, ranked_memories: count(rankingHits), error_memories: count(errorAssociations),
    project_decisions: decisions.length, project_decision_signals: confirmedDecisionSignals.length,
    confirmed_causes: confirmedCauses.length, rejected_approaches: rejectedApproaches.length,
    experience_freshness: experienceFreshness.length === 0 ? 0.5 : experienceFreshness.reduce((total, value) => total + value, 0) / experienceFreshness.length,
  };
  if (Array.isArray(input.priorOutcomes)) for (const outcome of input.priorOutcomes) {
    const value = typeof outcome === "string" ? outcome : outcome !== null && typeof outcome === "object" ? JSON.stringify(outcome) : "";
    if (/pass|success|completed/iu.test(value)) counts.prior_success += 1;
    if (/fail|rollback|blocked/iu.test(value)) counts.prior_failure += 1;
  }
  const category = categoryOf(task, input.category);
  const evidence = [...rankingHits, ...precedents, ...errorAssociations].flatMap((item) => {
    if (item === null || typeof item !== "object") return [];
    const record = item as Record<string, unknown>;
    const reference = safeOpaqueReference(record.id ?? record.evidence_id ?? record.error_id);
    return reference === null ? [] : [reference];
  }).slice(0, 12);
  return {
    schema_version: 1, task_hash: sha256Hex(task), task_preview: task.slice(0, 240), project, root_key: rootKey(input.root), category,
    dimensions: extractDimensions(input, category, counts), counts, components: [...new Set(components)].slice(0, 12), constraints: list(input.constraints, 12),
    available_tools: list(input.availableTools, 16), tool_inventory_known: input.availableTools !== undefined, evidence_refs: evidence, current_revision: safeRevision(input.currentRevision),
    freshness: clamp(finite(input.freshness, 1)), limitations: ["Features are deterministic summaries; they are not semantic proof."],
  };
}

function dot(weights: Record<string, number>, dimensions: Record<string, number>): number { return Object.entries(dimensions).reduce((total, [key, value]) => total + finite(weights[key]) * value, 0); }
function decayFactor(updatedAt: string | null | undefined, now: Date): number {
  if (!updatedAt) return 1;
  const elapsed = Math.max(0, now.getTime() - new Date(updatedAt).getTime());
  return Number.isFinite(elapsed) ? Math.pow(0.5, elapsed / EXPERIENCE_BRAIN_HALF_LIFE_MS) : 1;
}
function decayedStats(stats: StatsMap[ExperienceBrainStrategy], now: Date): StatsMap[ExperienceBrainStrategy] {
  const factor = decayFactor(stats?.last_outcome_at, now);
  return { observations: Math.max(0, finite(stats?.observations) * factor), pass: Math.max(0, finite(stats?.pass) * factor), fail: Math.max(0, finite(stats?.fail) * factor), last_outcome_at: stats?.last_outcome_at ?? null };
}
function effectiveWeights(policy: ReturnType<typeof policyRow>, now: Date): WeightMap {
  const result = emptyWeights();
  if (policy.policy_version === 0) return result;
  const factor = decayFactor(policy.updated_at, now);
  for (const strategy of EXPERIENCE_BRAIN_STRATEGIES) for (const feature of DEFAULT_FEATURES) {
    const base = finite(BASE_WEIGHTS[strategy][feature]);
    result[strategy][feature] = base + (finite(policy.weights[strategy]?.[feature], base) - base) * factor;
  }
  return result;
}
function combinedWeights(active: ReturnType<typeof policyRow>, global: ReturnType<typeof policyRow> | null, now: Date): WeightMap {
  const localWeights = effectiveWeights(active, now);
  if (global === null || active.policy_version === 0) return global === null ? localWeights : effectiveWeights(global, now);
  const globalWeights = effectiveWeights(global, now);
  for (const strategy of EXPERIENCE_BRAIN_STRATEGIES) for (const feature of DEFAULT_FEATURES) {
    const baseline = finite(BASE_WEIGHTS[strategy][feature]);
    localWeights[strategy][feature] = clamp(globalWeights[strategy][feature] + localWeights[strategy][feature] - baseline, -2, 2);
  }
  return localWeights;
}
function historical(stats: StatsMap[ExperienceBrainStrategy], now: Date): { support: number | null; uncertainty: number; observations: number } {
  const decayed = decayedStats(stats, now);
  const observations = Math.max(0, finite(decayed.observations)); const pass = Math.max(0, finite(decayed.pass)); const fail = Math.max(0, finite(decayed.fail));
  if (observations < 0.01) return { support: null, uncertainty: 1, observations: 0 };
  return { support: (1 + pass) / (2 + pass + fail), uncertainty: clamp(1 / Math.sqrt(observations + 1)), observations };
}
function forecastConfidence(
  row: Record<string, unknown>,
  scoreMargin: number,
  novelty: number,
): { level: "LOW" | "MEDIUM" | "HIGH"; basis: string[] } {
  const observations = finite(row.historical_observations);
  const applicability = finite(row.applicability_score);
  const uncertainty = finite(row.uncertainty, 1);
  const level = observations >= 8 && scoreMargin >= 0.15 && applicability >= 0.55 && uncertainty <= 0.35 && novelty <= 0.35
    ? "HIGH"
    : observations >= 3 && scoreMargin >= 0.08 && applicability >= 0.35 && uncertainty <= 0.65 && novelty <= 0.65
      ? "MEDIUM"
      : "LOW";
  return {
    level,
    basis: [
      `effective historical observations=${observations.toFixed(1)}`,
      `utility score margin=${scoreMargin.toFixed(3)}`,
      `applicability=${applicability.toFixed(3)}`,
      `task novelty=${novelty.toFixed(3)}`,
      "ordinal heuristic only; not a calibrated probability",
    ],
  };
}
function explanation(strategy: ExperienceBrainStrategy, dimensions: Record<string, number>, weights: Record<string, number>): string[] {
  return Object.entries(dimensions).map(([feature, value]) => ({ feature, contribution: value * finite(weights[feature]) })).filter((item) => Math.abs(item.contribution) >= 0.04).sort((a, b) => Math.abs(b.contribution) - Math.abs(a.contribution)).slice(0, 4).map((item) => `${item.feature}=${item.contribution >= 0 ? "+" : ""}${item.contribution.toFixed(2)}`);
}

function strategyAvailability(strategy: ExperienceBrainStrategy, features: ExperienceBrainFeatures, repeatedFailureCount = 0): { available: boolean | null; reason: string | null } {
  if (repeatedFailureCount > 0) return { available: false, reason: "a structurally similar verified failure blocks repeating this strategy without new evidence" };
  if (strategy === "SKILL_FIRST") return features.counts.verified_skills > 0
    ? { available: true, reason: null } : { available: false, reason: "no verified matching skill was retrieved" };
  const groups: Partial<Record<ExperienceBrainStrategy, RegExp>> = {
    INVESTIGATE_FIRST: /read|search|inspect|codebase|file/iu,
    TEST_FIRST: /test|verify|check|pytest|vitest|jest|node|npm|cargo|go/iu,
    CODE_TRACE: /read|search|inspect|codebase|symbol|file/iu,
    DEPENDENCY_ANALYSIS: /depend|graph|search|read|package|module/iu,
    CONFIGURATION_ANALYSIS: /config|setting|search|read|file/iu,
    ERROR_REPRODUCTION: /test|repro|shell|terminal|exec|command/iu,
    CAUSAL_PROBE: /read|search|inspect|codebase|file/iu,
    RECOVERY: /read|restore|rollback|checkpoint|file/iu,
  };
  const requirement = groups[strategy];
  if (requirement === undefined || !features.tool_inventory_known) return { available: null, reason: null };
  return requirement.test(features.available_tools.join(" "))
    ? { available: true, reason: null } : { available: false, reason: "the supplied tool inventory lacks this strategy's required capability" };
}

function featureSimilarity(value: unknown, features: ExperienceBrainFeatures): number {
  const stored = typeof value === "string" ? parse<Record<string, unknown>>(value, {}) : {};
  if (typeof stored.category === "string" && stored.category !== features.category) return 0;
  const dimensions = stored.dimensions !== null && typeof stored.dimensions === "object" ? stored.dimensions as Record<string, number> : {};
  let product = 0; let leftNorm = 0; let rightNorm = 0;
  for (const [key, current] of Object.entries(features.dimensions)) {
    const prior = finite(dimensions[key]);
    product += prior * current; leftNorm += prior * prior; rightNorm += current * current;
  }
  return leftNorm === 0 || rightNorm === 0 ? 0 : clamp(product / Math.sqrt(leftNorm * rightNorm));
}

function recentSimilarFailures(db: DatabaseSyncType | undefined, input: ExperienceBrainTaskInput, features: ExperienceBrainFeatures, now: Date): Record<ExperienceBrainStrategy, number> {
  const result = Object.fromEntries(EXPERIENCE_BRAIN_STRATEGIES.map((strategy) => [strategy, 0])) as Record<ExperienceBrainStrategy, number>;
  if (db === undefined || !tableExists(db, "experience_brain_outcomes")) return result;
  try {
    const scope = scopeFor(input); const project = scope === "GLOBAL" ? "*" : input.project; const root = scope === "GLOBAL" ? "*" : features.root_key;
    const rows = (scope === "GLOBAL"
      ? db.prepare("SELECT strategy,feature_json,occurred_at FROM experience_brain_outcomes WHERE scope=? AND project=? AND root_key=? AND origin_project=? AND accepted=1 AND outcome IN ('FAILURE','FAIL') ORDER BY occurred_at DESC LIMIT 32").all(scope, project, root, input.project)
      : db.prepare("SELECT strategy,feature_json,occurred_at FROM experience_brain_outcomes WHERE scope=? AND project=? AND root_key=? AND accepted=1 AND outcome IN ('FAILURE','FAIL') ORDER BY occurred_at DESC LIMIT 32").all(scope, project, root)) as Array<{ strategy?: unknown; feature_json?: unknown; occurred_at?: unknown }>;
    for (const row of rows) {
      const strategy = normalizeStrategy(row.strategy);
      const age = now.getTime() - new Date(String(row.occurred_at ?? "")).getTime();
      if (strategy !== null && age >= 0 && age <= 14 * 24 * 60 * 60 * 1000 && featureSimilarity(row.feature_json, features) >= 0.9) result[strategy] += 1;
    }
  } catch { /* failure memory is optional */ }
  return result;
}

function recordRecommendation(
  db: DatabaseSyncType,
  recommendationId: string,
  input: ExperienceBrainTaskInput,
  features: ExperienceBrainFeatures,
  strategy: ExperienceBrainStrategy,
  now: string,
  alternatives: readonly unknown[] = [],
  policyVersion = 0,
  policyVersions: { project: number | null; global: number | null } = { project: null, global: policyVersion },
): boolean {
  if (!ensureExperienceBrainSchema(db)) return false;
  const scope = scopeFor(input); const project = scope === "GLOBAL" ? "*" : features.project; const root = scope === "GLOBAL" ? "*" : features.root_key;
  const safeFeatures = canonicalJson({ task_hash: features.task_hash, category: features.category, dimensions: features.dimensions, selected_strategy: strategy });
  try {
    beginBrainTransaction(db);
    const insert = db.prepare(`INSERT OR IGNORE INTO experience_brain_recommendations(
      recommendation_id,scope,project,root_key,task_id,plan_id,strategy,revision,feature_json,created_at,
      session_id,turn_id,investigation_id,alternatives_json,policy_version,evidence_refs_json,policy_versions_json
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const taskId = safeOpaqueReference(input.task_id);
    const planId = safeOpaqueReference(input.plan_id);
    const sessionId = safeOpaqueReference(input.session_id) ?? "";
    const turnId = safeOpaqueReference(input.turn_id);
    const investigationId = safeOpaqueReference(input.investigation_id);
    insert.run(recommendationId, scope, project, root, taskId, planId, strategy, features.current_revision, safeFeatures, now,
      sessionId, turnId, investigationId, canonicalJson(alternatives.slice(0, 8)), policyVersion, canonicalJson(opaqueReferences(features.evidence_refs).slice(0, 32)), canonicalJson(policyVersions));
    const traceId = `brain_trace_${sha256Hex(`${recommendationId}:${sessionId}`).slice(0, 24)}`;
    db.prepare(`INSERT OR IGNORE INTO experience_brain_decision_traces(
      trace_id,recommendation_id,scope,project,root_key,session_id,turn_id,task_id,plan_id,investigation_id,
      agent_id,recommended_strategy,alternatives_json,policy_version,feature_json,verification_refs_json,evidence_refs_json,provenance_json,revision,created_at,updated_at,policy_versions_json
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      traceId, recommendationId, scope, project, root, sessionId, turnId, taskId, planId, investigationId,
      safeOpaqueReference(input.agent_id), strategy, canonicalJson(alternatives.slice(0, 8)), policyVersion, safeFeatures,
      canonicalJson(opaqueReferences(input.verification_refs)), canonicalJson(opaqueReferences(features.evidence_refs)),
      canonicalJson(sanitizeTraceValue(input.provenance) ?? {}), features.current_revision, now, now, canonicalJson(policyVersions),
    );
    pruneExperienceBrainRetention(db, { scope, project, root_key: root });
    db.exec("COMMIT");
    return true;
  } catch {
    try { db.exec("ROLLBACK"); } catch { /* fail-open */ }
    return false;
  }
}

/**
 * Keep the newest bounded set of unreferenced decision traces for delayed
 * attribution. Outcomes retain their exact source trace beyond that window.
 */
export function pruneExperienceBrainRetention(
  db: DatabaseSyncType,
  input: { scope: ExperienceBrainScope; project: string; root_key: string },
): { traces_pruned: number; recommendations_pruned: number; protected_references: number } {
  if (!ensureExperienceBrainSchema(db)) return { traces_pruned: 0, recommendations_pruned: 0, protected_references: 0 };
  const { scope, project, root_key: root } = input;
  let tracesPruned = 0;
  let recommendationsPruned = 0;
  const staleTraces = db.prepare(`SELECT trace_id FROM experience_brain_decision_traces trace
    WHERE trace.scope=? AND trace.project=? AND trace.root_key=?
      AND NOT EXISTS (SELECT 1 FROM experience_brain_outcomes outcome WHERE outcome.trace_id=trace.trace_id)
    ORDER BY trace.updated_at DESC, trace.trace_id DESC LIMIT -1 OFFSET ?`).all(scope, project, root, EXPERIENCE_BRAIN_RETENTION_LIMIT) as Array<{ trace_id?: unknown }>;
  const deleteTrace = db.prepare("DELETE FROM experience_brain_decision_traces WHERE trace_id=? AND scope=? AND project=? AND root_key=?");
  for (const trace of staleTraces) tracesPruned += Number(deleteTrace.run(trace.trace_id, scope, project, root).changes ?? 0);
  const staleRecommendations = db.prepare(`SELECT recommendation_id FROM experience_brain_recommendations recommendation
    WHERE recommendation.scope=? AND recommendation.project=? AND recommendation.root_key=?
      AND NOT EXISTS (SELECT 1 FROM experience_brain_outcomes outcome
        WHERE outcome.recommendation_id=recommendation.recommendation_id
          AND outcome.scope=recommendation.scope AND outcome.project=recommendation.project AND outcome.root_key=recommendation.root_key)
      AND NOT EXISTS (SELECT 1 FROM experience_brain_decision_traces trace
        WHERE trace.recommendation_id=recommendation.recommendation_id
          AND trace.scope=recommendation.scope AND trace.project=recommendation.project AND trace.root_key=recommendation.root_key
          AND (trace.status='OPEN' OR EXISTS (SELECT 1 FROM experience_brain_outcomes outcome WHERE outcome.trace_id=trace.trace_id)))
    ORDER BY recommendation.created_at ASC, recommendation.recommendation_id ASC LIMIT -1 OFFSET ?`).all(scope, project, root, EXPERIENCE_BRAIN_RETENTION_LIMIT) as Array<{ recommendation_id?: unknown }>;
  const deleteRecommendation = db.prepare("DELETE FROM experience_brain_recommendations WHERE recommendation_id=? AND scope=? AND project=? AND root_key=?");
  for (const recommendation of staleRecommendations) recommendationsPruned += Number(deleteRecommendation.run(recommendation.recommendation_id, scope, project, root).changes ?? 0);
  const protectedReferences = Number((db.prepare(`SELECT COUNT(*) AS count FROM experience_brain_decision_traces trace
    WHERE trace.scope=? AND trace.project=? AND trace.root_key=?
      AND EXISTS (SELECT 1 FROM experience_brain_outcomes outcome WHERE outcome.trace_id=trace.trace_id)`).get(scope, project, root) as { count?: unknown } | undefined)?.count ?? 0);
  return { traces_pruned: tracesPruned, recommendations_pruned: recommendationsPruned, protected_references: protectedReferences };
}

function recommendExperienceStrategyImpl(input: ExperienceBrainTaskInput, suppliedStore?: ExperienceStore): ExperienceBrainRecommendation {
  const store = suppliedStore ?? input.experienceStore;
  const policyDb = input.policyDb ?? input.db;
  const unavailable: string[] = [];
  let features = extractExperienceBrainFeatures(input);
  let policy = { active: { scope: scopeFor(input), project: scopeFor(input) === "GLOBAL" ? "*" : input.project, root_key: scopeFor(input) === "GLOBAL" ? "*" : features.root_key, policy_version: 0, weights: emptyWeights(), stats: emptyStats(), checksum: "", updated_at: iso() }, global: null as ReturnType<typeof policyRow> | null };
  const policyReady = policyDb !== undefined && ensureExperienceBrainSchema(policyDb);
  if (policyReady) policy = mergedPolicy(policyDb, input);
  else unavailable.push("primary Experience Brain V1.1 policy store unavailable");
  if (store === undefined) unavailable.push("experience store unavailable");
  let rankingHits: Array<Record<string, unknown>> = Array.isArray(input.rankingHits)
    ? input.rankingHits.filter((item): item is Record<string, unknown> => item !== null && typeof item === "object" && !Array.isArray(item)).slice(0, 6)
    : [];
  if (input.db !== undefined && rankingHits.length === 0) {
    try {
      const ranked = retrieve(input.db, {
        query: boundedText(input.task, 1_200),
        project: boundedText(input.project, 200),
        scope: input.includeGlobal === true ? "both" : "project",
        limit: 6,
        maxChars: 2_400,
        maxTokens: 600,
        now: iso(input.now),
      });
      rankingHits = ranked.hits as Array<Record<string, unknown>>;
    } catch { unavailable.push("Ranking V3 retrieval unavailable"); }
  }
  let precedentRows: Array<Record<string, unknown>> = Array.isArray(input.precedents)
    ? input.precedents.filter((item): item is Record<string, unknown> => item !== null && typeof item === "object" && !Array.isArray(item)).slice(0, 3)
    : [];
  let skillRows: Array<Record<string, unknown>> = Array.isArray(input.verifiedSkills)
    ? input.verifiedSkills.filter((item): item is Record<string, unknown> => item !== null && typeof item === "object" && !Array.isArray(item)).slice(0, 3)
    : [];
  let association: Record<string, unknown> = { ranking_hits: rankingHits, precedents: precedentRows, error_memory: [], verified_skills: skillRows, status: "UNAVAILABLE" };
  let recommendedSkill: Record<string, unknown> | null = skillRows[0] ?? null;
  let errorAssociations: Array<Record<string, unknown>> = Array.isArray(input.errorAssociations)
    ? input.errorAssociations.filter((item): item is Record<string, unknown> => item !== null && typeof item === "object" && !Array.isArray(item)).slice(0, 6)
    : [];
  association.error_memory = errorAssociations;
  if (store !== undefined && input.root !== undefined && input.skipExperienceRetrieval !== true) {
    try {
      const precedent = searchExistingExperience({ root: input.root, project: input.project, task: input.task, relatedErrors: input.relatedErrors, mapCacheDir: input.mapCacheDir, persistCandidates: false, now: input.now, db: input.db }, store);
      const skills = searchVerifiedExperienceSkills(store, { root: input.root, project: input.project, task: input.task, limit: 3, now: input.now });
      precedentRows = Array.isArray(precedent.candidates) ? precedent.candidates.slice(0, 3) as Array<Record<string, unknown>> : [];
      skillRows = Array.isArray(skills.results) ? skills.results.slice(0, 3) as Array<Record<string, unknown>> : [];
      const codebaseErrors = Array.isArray(precedent.error_memory) ? precedent.error_memory.filter((item): item is Record<string, unknown> => item !== null && typeof item === "object" && !Array.isArray(item)) : [];
      if (errorAssociations.length === 0) errorAssociations = codebaseErrors.slice(0, 3);
      association = { ranking_hits: rankingHits, precedents: precedentRows, error_memory: errorAssociations, verified_skills: skillRows, status: precedent.status };
      recommendedSkill = skillRows.length > 0 && skillRows[0] !== null && typeof skillRows[0] === "object" ? skillRows[0] as Record<string, unknown> : null;
    } catch { unavailable.push("experience association unavailable"); }
  }
  features = extractExperienceBrainFeatures({
    ...input,
    precedents: precedentRows.length > 0 ? precedentRows : input.precedents,
    verifiedSkills: skillRows.length > 0 ? skillRows : input.verifiedSkills,
    rankingHits,
    errorAssociations,
    knownProblem: input.knownProblem === true || errorAssociations.length > 0,
  });
  const now = input.now ?? new Date();
  const weightsByStrategy = combinedWeights(policy.active, policy.global, now);
  const failures = recentSimilarFailures(policyDb, input, features, now);
  const rows = EXPERIENCE_BRAIN_STRATEGIES.map((strategy) => {
    const weights = weightsByStrategy[strategy] ?? {};
    const raw = dot(weights, features.dimensions);
    const localStats = policy.active.stats[strategy] ?? emptyStats()[strategy];
    const globalStats = policy.global?.stats[strategy] ?? emptyStats()[strategy];
    const support = historical(finite(localStats.observations) > 0 ? localStats : globalStats, now);
    const meta = STRATEGY_META[strategy];
    const failureCount = failures[strategy];
    const availability = strategyAvailability(strategy, features, failureCount);
    const risk = clamp(meta.risk + features.dimensions.blocker * 0.12 + features.dimensions.conflict * 0.08);
    const unavailablePenalty = availability.available === false ? 0.55 : 0;
    const repeatPenalty = Math.min(0.7, failureCount * 0.35);
    const utility = raw - meta.cost * 0.18 - risk * 0.12 + (support.support === null ? 0 : (support.support - 0.5) * 0.22) - unavailablePenalty - repeatPenalty;
    const reasons = explanation(strategy, features.dimensions, weights);
    if (availability.reason !== null) reasons.push(availability.reason);
    if (failureCount > 0) reasons.push(`similar verified failure${failureCount > 1 ? "s" : ""} recorded for this strategy`);
    if (reasons.length === 0 && support.support !== null) reasons.push(`decayed historical support=${support.support.toFixed(2)} from ${support.observations.toFixed(1)} effective observations`);
    return { strategy, available: availability.available, applicability_score: Number(clamp((raw + 1) / 2 - unavailablePenalty * 0.5 - repeatPenalty * 0.4).toFixed(4)), historical_support: support.support === null ? null : Number(support.support.toFixed(4)), historical_observations: Number(support.observations.toFixed(2)), expected_utility: Number(utility.toFixed(4)), risk: Number(risk.toFixed(4)), estimated_cost: meta.cost, uncertainty: Number(clamp(support.uncertainty + (features.dimensions.novelty * 0.25)).toFixed(4)), reasons, observations: meta.observations };
  }).sort((a, b) => b.expected_utility - a.expected_utility || a.strategy.localeCompare(b.strategy));
  const selectable = rows.filter((row) => row.available !== false);
  const first = selectable[0] ?? rows.find((row) => row.strategy === "ASK_FOR_MISSING_INFORMATION") ?? rows[0]!;
  const rowsWithConfidence = rows.map((row) => {
    const bestAlternative = selectable.filter((candidate) => candidate.strategy !== row.strategy).sort((a, b) => b.expected_utility - a.expected_utility)[0];
    const margin = bestAlternative === undefined ? 1 : row.expected_utility - bestAlternative.expected_utility;
    const confidence = forecastConfidence(row, margin, features.dimensions.novelty);
    return { ...row, forecast_confidence: confidence.level, forecast_confidence_basis: confidence.basis };
  });
  const selected = rowsWithConfidence.find((row) => row.strategy === first.strategy)!;
  const alternatives = rowsWithConfidence.filter((row) => row.strategy !== first.strategy && row.available !== false).slice(0, 3).map((row) => ({ ...row, advisory: true }));
  const knownFailures = EXPERIENCE_BRAIN_STRATEGIES.filter((strategy) => failures[strategy] > 0).slice(0, 4).map((strategy) => `${strategy} failed for a structurally similar task; require new evidence before repeating`);
  const recommendationId = `brain_${randomUUID().replace(/-/gu, "").slice(0, 24)}`;
  const policyVersions = {
    project: scopeFor(input) === "PROJECT" ? policy.active.policy_version : null,
    global: scopeFor(input) === "GLOBAL" ? policy.active.policy_version : policy.global?.policy_version ?? 0,
  };
  const effectivePolicy = policy.active.policy_version === 0 && policy.global !== null ? policy.global : policy.active;
  const shouldPersist = input.recordRecommendation !== false;
  if (policyReady && policyDb !== undefined && shouldPersist && !recordRecommendation(policyDb, recommendationId, input, features, first.strategy, iso(input.now), alternatives, effectivePolicy.policy_version, policyVersions)) unavailable.push("recommendation evidence could not be persisted");
  const agentRuntimeContext = readExperienceBrainRuntimeContext(input.db, input.root, input.trustedRuntimeSessionId);
  return {
    operation: "recommend", status: unavailable.length > 0 && (store === undefined || !policyReady) ? "UNAVAILABLE" : "OK", recommendation_id: recommendationId,
    scope: scopeFor(input), project: input.project, root_key: features.root_key, task_profile: features,
    agent_runtime_context: agentRuntimeContext, recommended_strategy: first.strategy,
    why: first.reasons.length > 0 ? first.reasons : ["bounded contextual policy baseline"], relevant_experience: association, recommended_skill: recommendedSkill,
    known_failure_patterns: knownFailures, alternatives, expected_observations: STRATEGY_META[first.strategy].observations,
    risk_constraints: [...features.constraints, ...(features.counts.blockers > 0 ? ["active blockers require confirmation before action"] : [])],
    current_uncertainty: first.uncertainty, forecast_confidence: selected.forecast_confidence, forecast_confidence_basis: selected.forecast_confidence_basis,
    policy_version: effectivePolicy.policy_version, policy_scope: effectivePolicy.scope, policy_versions: policyVersions,
    strategies: rowsWithConfidence, evidence_refs: features.evidence_refs,
    limitations: [...features.limitations, ...unavailable, "expected_utility is a ranking score, not a calibrated probability", "forecast_confidence is a non-calibrated ordinal heuristic"],
  };
}

interface EvidenceValidation {
  accepted: boolean;
  reason: string;
  source_evidence_id: string | null;
  evidence_kind: string | null;
  feature_json: string | null;
  occurred_at: string | null;
  source_actor_id: string | null;
  evidence_source: string | null;
}

function normalizeAttributionMethod(value: unknown): ExperienceBrainAttributionMethod {
  const upper = String(value ?? "").toUpperCase();
  return (EXPERIENCE_BRAIN_ATTRIBUTION_METHODS as readonly string[]).includes(upper) ? upper as ExperienceBrainAttributionMethod : "UNKNOWN";
}
function normalizeAttributionConfidence(value: unknown): ExperienceBrainAttributionConfidence {
  const upper = String(value ?? "").toUpperCase();
  return (EXPERIENCE_BRAIN_ATTRIBUTION_CONFIDENCES as readonly string[]).includes(upper) ? upper as ExperienceBrainAttributionConfidence : "UNKNOWN";
}
const TRACE_SECRET = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{0,8192}?-----END [A-Z0-9 ]*PRIVATE KEY-----|(?:api[_-]?key|access[_-]?token|password|authorization|bearer|private[_-]?key|client[_-]?secret|aws[_-]?secret[_-]?access[_-]?key|secret[_-]?access[_-]?key|aws[_-]?access[_-]?key[_-]?id|access[_-]?key[_-]?id|token)\s*[:=]\s*[^\s,;]+|\bbearer\s+[^\s,;]+|\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b|https?:\/\/[^\s]+/giu;
const TRACE_SECRET_KEY = /(?:api[_-]?key|access[_-]?token|password|authorization|bearer|private[_-]?key|client[_-]?secret|aws[_-]?secret[_-]?access[_-]?key|secret[_-]?access[_-]?key|aws[_-]?access[_-]?key[_-]?id|access[_-]?key[_-]?id|token)/iu;
function redactTraceText(value: unknown, max = 400): string {
  if (typeof value !== "string") return "";
  return Array.from(value.trim().replace(TRACE_SECRET, "[REDACTED]")).slice(0, max).join("");
}
function redactTraceKey(value: unknown): string {
  const key = redactTraceText(value, 80);
  return TRACE_SECRET_KEY.test(key) ? "[REDACTED_KEY]" : key;
}
function sanitizeTraceValue(value: unknown, depth = 0): unknown {
  if (depth > 2) return undefined;
  if (typeof value === "string") return redactTraceText(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.slice(0, 16).map((item) => sanitizeTraceValue(item, depth + 1)).filter((item) => item !== undefined);
  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 32)) {
      const safe = sanitizeTraceValue(item, depth + 1);
      if (safe !== undefined) result[redactTraceKey(key)] = safe;
    }
    return result;
  }
  return undefined;
}
function actionRecords(input: ExperienceBrainTaskInput): Array<Record<string, unknown>> {
  const raw = input.actions ?? input.action_sequence;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is Record<string, unknown> => item !== null && typeof item === "object" && !Array.isArray(item))
    .slice(-64)
    .map((item) => sanitizeTraceValue(item) as Record<string, unknown>);
}
function actionKey(action: Record<string, unknown>): string {
  return sha256Hex(canonicalJson({
    reference: actionReference(action),
    actor: actionActorReference(action),
    tool: action.tool_name ?? action.toolName,
    kind: action.kind,
    activity: action.activity,
    strategy: action.strategy,
    at: action.occurred_at,
  }));
}
function actionReference(action: Record<string, unknown>): string | null {
  return safeOpaqueReference(action.action_id ?? action.source_event_id ?? action.sourceEventId ?? action.observation_id ?? action.tool_use_id ?? action.toolUseId ?? action.id);
}
function actionActorReference(action: Record<string, unknown>): string | null {
  const provenance = action.provenance !== null && typeof action.provenance === "object" && !Array.isArray(action.provenance)
    ? action.provenance as Record<string, unknown>
    : {};
  return safeOpaqueReference(action.agent_id ?? action.actor_id ?? provenance.agent_id ?? provenance.actor_id ?? provenance.executor_id);
}

function actionActivity(action: Record<string, unknown>): string {
  return String(action.activity ?? action.action_kind ?? action.kind ?? "")
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/gu, "_");
}

function uniqueObservedActions(actions: readonly Record<string, unknown>[]): Array<Record<string, unknown>> {
  const seen = new Set<string>();
  return actions.filter((action) => {
    const reference = actionReference(action);
    if (reference === null) return false;
    const key = canonicalJson({ reference, actor: actionActorReference(action) });
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function observedStrategyEvidence(actions: readonly Record<string, unknown>[]): Map<ExperienceBrainStrategy, Array<Record<string, unknown>>> {
  const evidence = new Map<ExperienceBrainStrategy, Array<Record<string, unknown>>>();
  const add = (strategy: ExperienceBrainStrategy, selected: readonly Record<string, unknown>[]): void => {
    const unique = uniqueObservedActions(selected);
    if (strategy === "SKILL_FIRST") {
      const steps = unique.filter((action) => actionActivity(action) === "SKILL_STEP_EXECUTED");
      const skillVersions = new Set(steps.map((action) => {
        const skillId = safeOpaqueReference(action.skill_id ?? action.skillId);
        const version = safeSkillVersion(action.skill_version ?? action.version);
        return skillId === null || version === null ? null : `${skillId}:${version}`;
      }).filter((value): value is string => value !== null));
      const positions = steps.map((action) => Number(action.step_position ?? action.stepPosition));
      const distinctPositions = new Set(positions.filter((position) => Number.isSafeInteger(position) && position >= 0));
      if (skillVersions.size !== 1 || distinctPositions.size < 2
        || positions.some((position, index) => index > 0 && position <= positions[index - 1]!)) return;
      const prior = evidence.get(strategy) ?? [];
      evidence.set(strategy, uniqueObservedActions([...prior, ...steps]));
      return;
    }
    const toolEvents = new Set(unique.map((action) => safeOpaqueReference(action.tool_use_id ?? action.toolUseId ?? action.source_event_id ?? action.sourceEventId)).filter((item): item is string => item !== null));
    if (unique.length < 2 || toolEvents.size < 2) return;
    const prior = evidence.get(strategy) ?? [];
    evidence.set(strategy, uniqueObservedActions([...prior, ...unique]));
  };
  const indices = (activity: string): number[] => actions.map((action, index) => actionActivity(action) === activity ? index : -1).filter((index) => index >= 0);
  const pair = (first: string, second: string): Array<Record<string, unknown>> => {
    const firstIndex = indices(first)[0];
    const secondIndex = indices(second).find((index) => firstIndex !== undefined && index > firstIndex);
    return firstIndex === undefined || secondIndex === undefined ? [] : [actions[firstIndex]!, actions[secondIndex]!];
  };
  const distinctSubjects = (items: readonly Record<string, unknown>[]): boolean => new Set(items
    .map((action) => safeOpaqueReference(action.subject_ref ?? action.file_ref ?? action.path_ref))
    .filter((item): item is string => item !== null)).size >= 2;

  add("CODE_TRACE", pair("SOURCE_SEARCH", "SOURCE_READ"));
  add("CODE_TRACE", pair("SYMBOL_TRACE", "CALL_TRACE"));

  const dependencyRead = indices("DEPENDENCY_MANIFEST_READ").map((index) => actions[index]!);
  const dependencyEdge = indices("DEPENDENCY_EDGE_TRACE").map((index) => actions[index]!);
  if (dependencyRead.length > 0 && dependencyEdge.length > 0) add("DEPENDENCY_ANALYSIS", [dependencyRead[0]!, dependencyEdge[0]!]);
  if (distinctSubjects(dependencyRead)) add("DEPENDENCY_ANALYSIS", dependencyRead);

  const configurationRead = indices("CONFIGURATION_READ").map((index) => actions[index]!);
  const configurationCompare = indices("CONFIGURATION_COMPARE").map((index) => actions[index]!);
  if (configurationRead.length > 0 && configurationCompare.length > 0) add("CONFIGURATION_ANALYSIS", [configurationRead[0]!, configurationCompare[0]!]);
  if (distinctSubjects(configurationRead)) add("CONFIGURATION_ANALYSIS", configurationRead);

  const tests = indices("TEST_EXECUTION");
  const changes = indices("CODE_CHANGE");
  const firstTest = tests[0];
  const laterChange = changes.find((index) => firstTest !== undefined && index > firstTest);
  if (firstTest !== undefined && laterChange !== undefined) add("TEST_FIRST", [actions[firstTest]!, actions[laterChange]!]);

  const errorActions = indices("ERROR_SIGNAL").map((index) => actions[index]!);
  const errorsBySubject = new Map<string, Array<Record<string, unknown>>>();
  for (const action of errorActions) {
    const subject = safeOpaqueReference(action.subject_ref);
    if (subject === null) continue;
    const values = errorsBySubject.get(subject) ?? [];
    values.push(action);
    errorsBySubject.set(subject, values);
  }
  for (const values of errorsBySubject.values()) add("ERROR_REPRODUCTION", values);

  const causalByProbe = new Map<string, Array<Record<string, unknown>>>();
  for (const action of indices("CAUSAL_PROBE_OBSERVATION").map((index) => actions[index]!)) {
    const probe = safeOpaqueReference(action.probe_id ?? action.probeId);
    if (probe === null) continue;
    const values = causalByProbe.get(probe) ?? [];
    values.push(action);
    causalByProbe.set(probe, values);
  }
  for (const values of causalByProbe.values()) add("CAUSAL_PROBE", values);

  const skills = new Map<string, Array<Record<string, unknown>>>();
  for (const action of indices("SKILL_STEP_EXECUTED").map((index) => actions[index]!)) {
    const skill = safeOpaqueReference(action.skill_id ?? action.skillId);
    const version = safeSkillVersion(action.skill_version ?? action.skillVersion);
    const position = Number(action.step_position ?? action.stepPosition);
    if (skill === null || version === null || !Number.isInteger(position) || position < 1) continue;
    const key = `${skill}:${version}`;
    const values = skills.get(key) ?? [];
    values.push(action);
    skills.set(key, values);
  }
  for (const values of skills.values()) {
    const positions = new Set(values.map((action) => Number(action.step_position ?? action.stepPosition)));
    if (positions.size >= 2) add("SKILL_FIRST", values);
  }
  return evidence;
}

function observedStrategyMarkers(actions: readonly Record<string, unknown>[]): Set<ExperienceBrainStrategy> {
  const result = new Set<ExperienceBrainStrategy>();
  for (const action of actions) {
    switch (actionActivity(action)) {
      case "SOURCE_SEARCH":
      case "SOURCE_READ":
      case "SYMBOL_TRACE":
      case "CALL_TRACE":
        result.add("CODE_TRACE");
        break;
      case "DEPENDENCY_MANIFEST_READ":
      case "DEPENDENCY_EDGE_TRACE":
        result.add("DEPENDENCY_ANALYSIS");
        break;
      case "CONFIGURATION_READ":
      case "CONFIGURATION_COMPARE":
        result.add("CONFIGURATION_ANALYSIS");
        break;
      case "TEST":
      case "TEST_EXECUTION":
        result.add("TEST_FIRST");
        break;
      case "ERROR_SIGNAL":
        result.add("ERROR_REPRODUCTION");
        break;
      case "CAUSAL_PROBE_OBSERVATION":
        result.add("CAUSAL_PROBE");
        break;
      case "SKILL_STEP_EXECUTED":
        result.add("SKILL_FIRST");
        break;
    }
  }
  return result;
}

function trustedStructuredProvenance(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const provenance = value as Record<string, unknown>;
  if (provenance.trusted_interface !== true) return false;
  const source = String(provenance.source ?? "").trim().toLowerCase();
  const event = String(provenance.event ?? "").trim();
  return (source === "codex-hook" && event === "PostToolUse")
    || ["execution_bridge", "evidence_ledger", "registered_mechanism"].includes(source);
}

function strategyDiagnostics(recommended: ExperienceBrainStrategy | null, actual: ExperienceBrainStrategy): string[] {
  return [recommended === actual ? "STRATEGY_MATCHED" : "STRATEGY_DEVIATED"];
}

export function attributeExperienceBrainStrategy(input: ExperienceBrainTaskInput): ExperienceBrainAttribution {
  const actions = uniqueObservedActions(actionRecords(input));
  // Public MCP observations are retained in the bounded Decision Trace for
  // diagnostics, but they are not evidence of actual behavior. Only trusted
  // hook/registered-interface observations may contribute to attribution.
  const trustedInput = trustedStructuredProvenance(input.provenance);
  const inputProvenancePresent = input.provenance !== undefined;
  const attributionActions = actions.filter((action) => {
    if (action.observation_trust === "UNTRUSTED_MCP" || (inputProvenancePresent && !trustedInput)) return false;
    if (action.provenance !== undefined && !trustedStructuredProvenance(action.provenance)) return false;
    return trustedInput || trustedStructuredProvenance(action.provenance);
  });
  const actorIds = new Set(attributionActions.map(actionActorReference).filter((actor): actor is string => actor !== null));
  if (actorIds.size > 1) {
    return {
      actual_strategy: null,
      attribution_method: "MIXED",
      attribution_confidence: "LOW",
      diagnostics: ["MIXED_STRATEGY", "POLICY_NOT_UPDATED"],
      supporting_actions: attributionActions.slice(-8),
      executor_agent_id: null,
    };
  }
  const executorAgentId = actorIds.values().next().value ?? null;
  const actorActions = executorAgentId === null
    ? attributionActions
    : attributionActions.filter((action) => actionActorReference(action) === executorAgentId);
  const explicitAllowed = trustedInput || attributionActions.some((action) => trustedStructuredProvenance(action.provenance));
  const structured = new Map<ExperienceBrainStrategy, Array<Record<string, unknown>>>();
  for (const action of actorActions) {
    if (!explicitAllowed && (action.strategy !== undefined || action.actual_strategy !== undefined || action.actualStrategy !== undefined)) continue;
    const strategy = normalizeStrategy(action.strategy ?? action.actual_strategy ?? action.actualStrategy);
    if (strategy === null) continue;
    const values = structured.get(strategy) ?? [];
    values.push(action);
    structured.set(strategy, values);
  }
  const observed = observedStrategyEvidence(actorActions);
  const evidenceStrategies = new Set<ExperienceBrainStrategy>([...structured.keys(), ...observed.keys()]);
  const markerStrategies = observedStrategyMarkers(actorActions);
  const claimed = normalizeStrategy(input.actual_strategy ?? input.actualStrategy);
  const recommended = normalizeStrategy(input.recommended_strategy);
  const observedStrategies = new Set<ExperienceBrainStrategy>([...evidenceStrategies, ...markerStrategies]);
  if (observedStrategies.size > 1 || (claimed !== null && evidenceStrategies.size === 1 && !evidenceStrategies.has(claimed))) {
    const supporting = [...structured.values(), ...observed.values()].flat();
    return { actual_strategy: null, attribution_method: "MIXED", attribution_confidence: "LOW", diagnostics: ["MIXED_STRATEGY", "POLICY_NOT_UPDATED"], supporting_actions: supporting.slice(-8), executor_agent_id: executorAgentId };
  }
  if (evidenceStrategies.size === 0) {
    return { actual_strategy: null, attribution_method: "UNKNOWN", attribution_confidence: "UNKNOWN", diagnostics: ["UNKNOWN_STRATEGY", "INSUFFICIENT_EVIDENCE", "POLICY_NOT_UPDATED"], supporting_actions: [], executor_agent_id: executorAgentId };
  }
  const actual = [...evidenceStrategies][0]!;
  const structuredActions = structured.get(actual) ?? [];
  if (structuredActions.length > 0) {
    return { actual_strategy: actual, attribution_method: "EXPLICIT", attribution_confidence: "HIGH", diagnostics: strategyDiagnostics(recommended, actual), supporting_actions: structuredActions.slice(-8), executor_agent_id: executorAgentId };
  }
  const support = observed.get(actual) ?? [];
  return {
    actual_strategy: actual,
    attribution_method: "OBSERVED",
    attribution_confidence: support.length >= 3 ? "HIGH" : "MEDIUM",
    diagnostics: strategyDiagnostics(recommended, actual),
    supporting_actions: support.slice(-8),
    executor_agent_id: executorAgentId,
  };
}

export function recordExperienceBrainObservation(input: ExperienceBrainTaskInput): Record<string, unknown> {
  const db = input.policyDb ?? input.db;
  if (db === undefined || !ensureExperienceBrainSchema(db)) return { operation: "observation", status: "UNAVAILABLE", recorded: false, reason: "primary V1.1 policy store unavailable" };
  const recommendationId = boundedText(input.recommendation_id, 120);
  const sessionId = safeOpaqueReference(input.session_id) ?? "";
  const providedTraceId = safeOpaqueReference(input.trace_id);
  const traceId = providedTraceId ?? (recommendationId === "" ? null : `brain_trace_${sha256Hex(`${recommendationId}:${sessionId}`).slice(0, 24)}`);
  const provenance = input.provenance !== null && typeof input.provenance === "object" && !Array.isArray(input.provenance)
    ? input.provenance as Record<string, unknown>
    : {};
  const inputActor = safeOpaqueReference(input.agent_id ?? provenance.agent_id ?? provenance.actor_id ?? provenance.executor_id);
  const actions = actionRecords(input).map((action) =>
    actionActorReference(action) === null && inputActor !== null ? { ...action, agent_id: inputActor } : action,
  );
  if (actions.length === 0) return { operation: "observation", status: "IGNORED", recorded: false, reason: "observed actions are required" };
  const scope = scopeFor(input); const project = scope === "GLOBAL" ? "*" : input.project; const root = scope === "GLOBAL" ? "*" : rootKey(input.root);
  try {
    beginBrainTransaction(db);
    let row: Record<string, unknown> | undefined;
    if (traceId !== null) {
      row = db.prepare("SELECT * FROM experience_brain_decision_traces WHERE trace_id=? AND scope=? AND project=? AND root_key=?").get(traceId, scope, project, root) as Record<string, unknown> | undefined;
    }
    if (row === undefined && recommendationId !== "" && providedTraceId === null) {
      row = db.prepare("SELECT * FROM experience_brain_decision_traces WHERE recommendation_id=? AND scope=? AND project=? AND root_key=? ORDER BY updated_at DESC LIMIT 1").get(recommendationId, scope, project, root) as Record<string, unknown> | undefined;
    }
    if (row === undefined && recommendationId === "" && sessionId !== "") {
      const taskId = safeOpaqueReference(input.task_id);
      const investigationId = safeOpaqueReference(input.investigation_id);
      const turnId = safeOpaqueReference(input.turn_id);
      const predicates = ["session_id=?"];
      const params: Array<string> = [sessionId];
      if (turnId !== null) { predicates.push("turn_id=?"); params.push(turnId); }
      if (taskId !== null) { predicates.push("task_id=?"); params.push(taskId); }
      if (investigationId !== null) { predicates.push("investigation_id=?"); params.push(investigationId); }
      if (predicates.length > 1) {
        const exactMatches = db.prepare(`SELECT * FROM experience_brain_decision_traces WHERE scope=? AND project=? AND root_key=? AND ${predicates.join(" AND ")} LIMIT 2`)
          .all(scope, project, root, ...params) as Array<Record<string, unknown>>;
        if (exactMatches.length === 1) row = exactMatches[0];
        else if (exactMatches.length > 1) {
          db.exec("ROLLBACK");
          return { operation: "observation", status: "IGNORED", recorded: false, reason: "session, turn, task, and investigation identity matches multiple recommendations" };
        }
      }
      // A prompt hook can persist a recommendation before task state is
      // available.  When the later PostToolUse carries the first concrete
      // task/investigation IDs, bind only a single compatible OPEN trace from
      // this exact session and project/root.  Multiple candidates remain
      // ambiguous and must not be merged by recency.
      if (row === undefined && taskId !== null && investigationId !== null) {
        const sessionCandidates = db.prepare(`SELECT * FROM experience_brain_decision_traces
          WHERE scope=? AND project=? AND root_key=? AND session_id=? AND status='OPEN'
          ORDER BY updated_at DESC LIMIT 16`).all(scope, project, root, sessionId) as Array<Record<string, unknown>>;
        const compatible = sessionCandidates.filter((candidate) => {
          const storedTask = safeOpaqueReference(candidate.task_id);
          const storedInvestigation = safeOpaqueReference(candidate.investigation_id);
          const storedTurn = safeOpaqueReference(candidate.turn_id);
          return (storedTask === null || storedTask === taskId)
            && (storedInvestigation === null || storedInvestigation === investigationId)
            && (turnId === null || storedTurn === null || storedTurn === turnId);
        });
        if (compatible.length === 1) row = compatible[0];
        else if (compatible.length > 1) {
          db.exec("ROLLBACK");
          return { operation: "observation", status: "IGNORED", recorded: false, reason: "session trace identity is ambiguous; a recommendation or trace id is required" };
        }
      }
      if (row === undefined && taskId !== null && investigationId !== null) {
        const matches = db.prepare(`SELECT * FROM experience_brain_decision_traces
          WHERE scope=? AND project=? AND root_key=? AND task_id=? AND investigation_id=? AND status='OPEN'
          ORDER BY updated_at DESC LIMIT 2`).all(scope, project, root, taskId, investigationId) as Array<Record<string, unknown>>;
        if (matches.length === 1) row = matches[0];
        else if (matches.length > 1) {
          db.exec("ROLLBACK");
          return { operation: "observation", status: "IGNORED", recorded: false, reason: "cross-session trace identity is ambiguous; a recommendation or trace id is required" };
        }
      }
    }
    if (row === undefined) { db.exec("ROLLBACK"); return { operation: "observation", status: "IGNORED", recorded: false, reason: "decision trace not found for the supplied session, turn, task, or investigation" }; }
    const requestedSession = safeOpaqueReference(input.session_id);
    const differentSession = requestedSession !== null && String(row.session_id ?? "") !== requestedSession;
    const allowDelayedSession = differentSession && safeOpaqueReference(input.task_id) !== null && safeOpaqueReference(input.investigation_id) !== null;
    if (!traceIdentityMatches(row, input, recommendationId, {
      checkSession: !allowDelayedSession,
      checkTurn: false,
      requireTaskInvestigation: providedTraceId !== null || allowDelayedSession,
    })) {
      db.exec("ROLLBACK");
      return { operation: "observation", status: "IGNORED", recorded: false, reason: "decision trace identity does not match the supplied recommendation and execution context" };
    }
    const storedTraceId = String(row.trace_id ?? traceId ?? "");
    const existing = parse<unknown[]>(row.actions_json, []);
    const seen = new Set(existing.map((item) => item !== null && typeof item === "object" ? actionKey(item as Record<string, unknown>) : ""));
    const added = actions.filter((item) => { const key = actionKey(item); if (seen.has(key)) return false; seen.add(key); return true; });
    const merged = [...existing, ...added].slice(-64);
    const tools = opaqueReferences(
      parse<unknown[]>(row.tool_refs_json, []), input.tool_refs,
      added.map((item) => item.tool_use_id ?? item.toolUseId),
    );
    const skills = opaqueReferences(
      parse<unknown[]>(row.skill_refs_json, []), input.skill_refs,
      added.map((item) => item.skill_id ?? item.skillId),
    );
    const probes = opaqueReferences(
      parse<unknown[]>(row.causal_probe_refs_json, []), input.causal_probe_refs,
      added.map((item) => item.probe_id ?? item.probeId),
    );
    const evidence = opaqueReferences(
      parse<unknown[]>(row.evidence_refs_json, []), input.evidence_refs,
      added.flatMap((item) => Array.isArray(item.evidence_refs) ? item.evidence_refs : [item.evidence_ref]),
    );
    const verification = opaqueReferences(parse<unknown[]>(row.verification_refs_json, []), input.verification_refs);
    const priorProvenance = parse<Record<string, unknown>>(row.provenance_json, {});
    const incomingProvenance = sanitizeTraceValue(input.provenance);
    const provenance = { ...priorProvenance };
    if (incomingProvenance !== undefined && incomingProvenance !== null && typeof incomingProvenance === "object" && !Array.isArray(incomingProvenance)) {
      for (const [key, value] of Object.entries(incomingProvenance as Record<string, unknown>)) {
        if (!(key in provenance)) provenance[key] = value;
      }
    }
    const observedAttribution = attributeExperienceBrainStrategy({ ...input, actions: merged, recommended_strategy: normalizeStrategy(row.recommended_strategy) ?? undefined });
    db.prepare(`UPDATE experience_brain_decision_traces SET actions_json=?,tool_refs_json=?,skill_refs_json=?,causal_probe_refs_json=?,verification_refs_json=?,evidence_refs_json=?,provenance_json=?,actual_strategy=?,attribution_method=?,attribution_confidence=?,revision=?,updated_at=?,session_id=CASE WHEN session_id='' THEN ? ELSE session_id END,turn_id=COALESCE(turn_id,?),task_id=COALESCE(task_id,?),plan_id=COALESCE(plan_id,?),investigation_id=COALESCE(investigation_id,?),agent_id=COALESCE(agent_id,?) WHERE trace_id=?`).run(
      canonicalJson(merged), canonicalJson(tools), canonicalJson(skills), canonicalJson(probes), canonicalJson(verification), canonicalJson(evidence), canonicalJson(provenance),
      observedAttribution.actual_strategy, observedAttribution.attribution_method, observedAttribution.attribution_confidence,
      safeRevision(input.currentRevision ?? input.current_revision), iso(input.now), requestedSession ?? "", safeOpaqueReference(input.turn_id),
      safeOpaqueReference(input.task_id), safeOpaqueReference(input.plan_id), safeOpaqueReference(input.investigation_id),
      safeOpaqueReference(input.agent_id), storedTraceId,
    );
    db.exec("COMMIT");
    return { operation: "observation", status: added.length === 0 ? "DUPLICATE" : "RECORDED", recorded: added.length > 0, trace_id: storedTraceId, added_actions: added.length, action_count: merged.length };
  } catch (error) { try { db.exec("ROLLBACK"); } catch { /* preserve original */ } return { operation: "observation", status: "UNAVAILABLE", recorded: false, reason: error instanceof Error ? error.message : "observation failed" }; }
}

function storedOutcome(result: unknown): ExperienceBrainOutcome | null {
  const obj = typeof result === "string" ? parse<Record<string, unknown>>(result, {}) : {};
  const values = [obj.status, obj.outcome, obj.state, obj.verdict].map((value) => String(value ?? "").toUpperCase());
  if (values.some((value) => ["PASS", "PASSED", "SUCCESS", "VERIFIED"].includes(value))) return "SUCCESS";
  if (values.some((value) => ["FAIL", "FAILED", "FAILURE", "NO_PASS", "VERIFICATION_FAILED"].includes(value)) || finite(obj.failed) > 0) return "FAILURE";
  if (values.some((value) => ["PARTIAL", "PARTIALLY_COMPLETED"].includes(value))) return "PARTIAL";
  if (values.some((value) => ["INCONCLUSIVE", "UNCERTAIN"].includes(value))) return "INCONCLUSIVE";
  if (values.includes("BLOCKED")) return "BLOCKED";
  return null;
}

function registeredAiPanicEvidence(db: DatabaseSyncType, reference: string, project: string): Record<string, unknown> | null {
  if (!tableExists(db, "ai_panic_evidence")) return null;
  return db.prepare("SELECT evidence_id,project,plan_id,task_id,correlation_id,revision,event_type,category,source_revision,occurred_at,result_json,status,origin,actor_id,source FROM ai_panic_evidence WHERE evidence_id=? AND project=?").get(reference, project) as Record<string, unknown> | null ?? null;
}

function currentAiPanicPlanEvidence(db: DatabaseSyncType, evidence: Record<string, unknown>, project: string): boolean {
  const planId = typeof evidence.plan_id === "string" ? evidence.plan_id : "";
  if (planId === "" || !tableExists(db, "ai_panic_plans")) return false;
  const plan = db.prepare("SELECT revision,status FROM ai_panic_plans WHERE plan_id=? AND project=?").get(planId, project) as { revision?: unknown; status?: unknown } | undefined;
  if (plan === undefined || Number(plan.revision) !== Number(evidence.revision) || String(plan.status) === "CANCELLED") return false;
  if (String(evidence.event_type) !== "VERDICT_RECORDED") return true;
  if (!tableExists(db, "ai_panic_gates")) return false;
  const gate = db.prepare("SELECT status,plan_revision,result_version FROM ai_panic_gates WHERE plan_id=?").get(planId) as { status?: unknown; plan_revision?: unknown; result_version?: unknown } | undefined;
  const verdict = parse<Record<string, unknown>>(evidence.result_json, {});
  return gate !== undefined
    && Number(gate.plan_revision) === Number(evidence.revision)
    && String(gate.status) === String(verdict.verdict ?? "")
    && String(gate.result_version) === String(verdict.result_version ?? "");
}

function aiPanicExecutorMatchesTrace(evidence: Record<string, unknown>, trace: Record<string, unknown> | undefined, taskId: string): boolean {
  const eventType = String(evidence.event_type ?? "");
  const actorId = safeOpaqueReference(evidence.actor_id);
  const executorId = safeOpaqueReference(trace?.agent_id);
  if (eventType === "TASK_VERIFIED" || eventType === "TASK_VERIFICATION_FAILED") {
    return actorId !== null && executorId !== null && actorId === executorId
      && safeOpaqueReference(evidence.correlation_id) === `task:${taskId}`;
  }
  return !((actorId !== null || executorId !== null) && actorId !== executorId);
}

function decisionTraceActionReferences(trace: Record<string, unknown> | undefined): Set<string> {
  const references = new Set<string>();
  for (const item of parse<unknown[]>(trace?.actions_json, [])) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const action = item as Record<string, unknown>;
    for (const key of ["action_id", "actionId", "source_event_id", "sourceEventId", "observation_id", "observationId", "tool_use_id", "toolUseId", "id"]) {
      const reference = safeOpaqueReference(action[key]);
      if (reference !== null) references.add(reference);
    }
    const related = action.execution_refs ?? action.executionRefs;
    if (Array.isArray(related)) {
      for (const value of related.slice(0, 16)) {
        const safe = safeOpaqueReference(value);
        if (safe !== null) references.add(safe);
      }
    }
  }
  return references;
}

function aiPanicEvidenceLinksTraceAction(evidence: Record<string, unknown>, trace: Record<string, unknown> | undefined): boolean {
  if (trace === undefined) return false;
  const result = parse<Record<string, unknown>>(evidence.result_json, {});
  const eventType = String(evidence.event_type ?? "");
  const keys = eventType === "TASK_VERIFIED" || eventType === "TASK_VERIFICATION_FAILED"
    ? ["dispatch_id"]
    : eventType === "TEST_RUN_OBSERVED"
      ? ["run_id", "test_run_id", "execution_id", "dispatch_id", "tool_use_id"]
      : eventType === "VERDICT_RECORDED"
        ? ["dispatch_id", "verification_id", "source_event_id"]
        : [];
  const observed = decisionTraceActionReferences(trace);
  return keys.some((key) => {
    const reference = safeOpaqueReference(result[key]);
    return reference !== null && observed.has(reference);
  });
}

function registeredSkillOutcome(db: DatabaseSyncType, reference: string, project: string, root: string): Record<string, unknown> | null {
  if (!tableExists(db, "experience_skill_execution_outcomes")) return null;
  return db.prepare(`SELECT execution_id,skill_id,version,project,root_key,revision,outcome,expected_result_confirmed,verification_passed,source_kind,source_ref,
    evidence_refs_json,provenance_json,session_id,investigation_id,task_id,run_id,step_id,step_position,observed_at
    FROM experience_skill_execution_outcomes WHERE project=? AND root_key=? AND (execution_id=? OR source_ref=?)`).get(project, root, reference, reference) as Record<string, unknown> | null ?? null;
}

function skillOutcomeMatchesTrace(skill: Record<string, unknown>, trace: Record<string, unknown>): boolean {
  if (safeOpaqueReference(skill.session_id) === null
    || safeOpaqueReference(skill.session_id) !== safeOpaqueReference(trace.session_id)
    || safeOpaqueReference(skill.investigation_id) === null
    || safeOpaqueReference(skill.investigation_id) !== safeOpaqueReference(trace.investigation_id)
    || safeOpaqueReference(skill.task_id) === null
    || safeOpaqueReference(skill.task_id) !== safeOpaqueReference(trace.task_id)) return false;
  const skillId = safeOpaqueReference(skill.skill_id);
  const version = safeSkillVersion(skill.version);
  const stepId = safeOpaqueReference(skill.step_id);
  const position = Number.isSafeInteger(Number(skill.step_position)) ? Number(skill.step_position) : null;
  if (skillId === null || version === null || (stepId === null && position === null)) return false;
  return parse<unknown[]>(trace.actions_json, []).some((item) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return false;
    const action = item as Record<string, unknown>;
    return actionActivity(action) === "SKILL_STEP_EXECUTED"
      && safeOpaqueReference(action.skill_id ?? action.skillId) === skillId
      && safeSkillVersion(action.skill_version ?? action.version) === version
      && (stepId === null || safeOpaqueReference(action.skill_step_id ?? action.step_id ?? action.stepId) === stepId)
      && (position === null || Number(action.step_position ?? action.stepPosition) === position);
  });
}

function isDelayedTraceLink(policyDb: DatabaseSyncType, item: Record<string, unknown>): boolean {
  const traceId = safeOpaqueReference(item.trace_id);
  const recommendationId = safeOpaqueReference(item.recommendation_id);
  const taskId = safeOpaqueReference(item.task_id);
  const investigationId = safeOpaqueReference(item.investigation_id);
  if (traceId === null || recommendationId === null || taskId === null || investigationId === null) return false;
  const trace = policyDb.prepare(`SELECT recommendation_id,scope,project,root_key,task_id,investigation_id
    FROM experience_brain_decision_traces WHERE trace_id=? LIMIT 1`).get(traceId) as Record<string, unknown> | undefined;
  return trace !== undefined
    && String(trace.recommendation_id ?? "") === recommendationId
    && String(trace.scope ?? "") === String(item.scope ?? "")
    && String(trace.project ?? "") === String(item.project ?? "")
    && String(trace.root_key ?? "") === String(item.root_key ?? "")
    && String(trace.task_id ?? "") === taskId
    && String(trace.investigation_id ?? "") === investigationId;
}

function traceIdentityMatches(
  trace: Record<string, unknown>,
  input: ExperienceBrainTaskInput,
  recommendationId: string,
  options: { checkSession: boolean; checkTurn: boolean; requireTaskInvestigation: boolean },
): boolean {
  if (recommendationId !== "" && String(trace.recommendation_id ?? "") !== recommendationId) return false;
  const expectedSession = safeOpaqueReference(input.session_id);
  const expectedTurn = safeOpaqueReference(input.turn_id);
  const expectedTask = safeOpaqueReference(input.task_id);
  const expectedPlan = safeOpaqueReference(input.plan_id);
  const expectedInvestigation = safeOpaqueReference(input.investigation_id);
  if (options.checkSession && expectedSession !== null && String(trace.session_id ?? "") !== expectedSession) return false;
  if (options.checkTurn && expectedTurn !== null && String(trace.turn_id ?? "") !== expectedTurn) return false;
  if (options.requireTaskInvestigation && (expectedTask === null || expectedInvestigation === null)) return false;
  // Recommendations created before a task/investigation is bound keep those
  // trace fields NULL. When the trace is recovered by recommendation ID,
  // later registered evidence may supply the concrete IDs. Compare supplied
  // identity only when the trace already has that identity; explicit trace
  // references still require task and investigation above.
  const storedTask = safeOpaqueReference(trace.task_id);
  const storedPlan = safeOpaqueReference(trace.plan_id);
  const storedInvestigation = safeOpaqueReference(trace.investigation_id);
  if (expectedTask !== null && (options.requireTaskInvestigation || storedTask !== null) && storedTask !== expectedTask) return false;
  if (expectedPlan !== null && storedPlan !== null && storedPlan !== expectedPlan) return false;
  if (expectedInvestigation !== null && (options.requireTaskInvestigation || storedInvestigation !== null) && storedInvestigation !== expectedInvestigation) return false;
  return true;
}

function validEvidence(
  policyDb: DatabaseSyncType,
  store: ExperienceStore,
  input: ExperienceBrainOutcomeInput,
  strategy: ExperienceBrainStrategy | null,
  outcome: ExperienceBrainOutcome,
  trace: Record<string, unknown> | undefined,
  supportingActionRefs: readonly string[],
): EvidenceValidation {
  const rejected = (reason: string, sourceActorId: string | null = null, evidenceSource: string | null = null): EvidenceValidation => ({
    accepted: false, reason, source_evidence_id: null, evidence_kind: null, feature_json: null, occurred_at: null, source_actor_id: sourceActorId, evidence_source: evidenceSource,
  });
  if (strategy === null) return rejected("unknown strategy");
  if (outcome !== "SUCCESS" && outcome !== "FAILURE") return rejected("only independently verified SUCCESS or FAILURE outcomes train policy");
  if (input.freshness !== undefined && input.freshness < 0.5) return rejected("outcome is tied to stale task context");
  const recommendationId = boundedText(input.recommendation_id, 120);
  const recommendation = recommendationId === "" ? undefined : policyDb.prepare(`SELECT scope,project,root_key,task_id,plan_id,strategy,revision,feature_json,created_at,session_id,turn_id,investigation_id
    FROM experience_brain_recommendations WHERE recommendation_id=? ORDER BY created_at DESC LIMIT 1`).get(recommendationId) as Record<string, unknown> | undefined;
  if (recommendation === undefined) return rejected("strategy is not linked to a persisted Brain recommendation");
  const scope = scopeFor(input); const project = scope === "GLOBAL" ? "*" : input.project; const root = scope === "GLOBAL" ? "*" : rootKey(input.root);
  if (String(recommendation.scope) !== scope || String(recommendation.project) !== project || String(recommendation.root_key) !== root) return rejected("recommendation scope does not match outcome scope");
  if (scope === "PROJECT" && (input.root === undefined || input.root.trim() === "")) return rejected("project-scoped learning requires an explicit root");
  const recommendationFeatures = parse<Record<string, unknown>>(recommendation.feature_json, {});
  const method = normalizeAttributionMethod(input.attribution_method ?? input.attributionMethod);
  const confidence = normalizeAttributionConfidence(input.attribution_confidence ?? input.attributionConfidence);
  if (strategy !== normalizeStrategy(recommendation.strategy) && method === "UNKNOWN") return rejected("outcome strategy was not the selected recommendation");
  if (strategy !== normalizeStrategy(recommendation.strategy) && !((method === "EXPLICIT" || method === "OBSERVED") && (confidence === "HIGH" || confidence === "MEDIUM"))) return rejected("actual strategy attribution is not sufficiently reliable");
  const taskId = safeOpaqueReference(input.task_id);
  const planId = safeOpaqueReference(input.plan_id);
  const traceId = safeOpaqueReference(input.trace_id ?? input.traceId);
  const investigationId = safeOpaqueReference(input.investigation_id);
  const traceLinked = trace !== undefined
    && traceId !== null && safeOpaqueReference(trace.trace_id) === traceId
    && safeOpaqueReference(trace.recommendation_id) === recommendationId
    && String(trace.scope ?? "") === scope && String(trace.project ?? "") === project && String(trace.root_key ?? "") === root
    && taskId !== null && safeOpaqueReference(trace.task_id) === taskId
    && investigationId !== null && safeOpaqueReference(trace.investigation_id) === investigationId;
  if (!traceLinked || supportingActionRefs.length === 0) {
    const crossesSession = safeOpaqueReference(recommendation.session_id) !== null
      && safeOpaqueReference(input.session_id) !== null
      && safeOpaqueReference(recommendation.session_id) !== safeOpaqueReference(input.session_id);
    return rejected(crossesSession
      ? "delayed outcome requires exact trace linkage to the original task and investigation"
      : "outcome lacks exact task/investigation trace linkage or trusted supporting actions");
  }
  if (recommendation.task_id !== null && recommendation.task_id !== undefined && String(recommendation.task_id) !== taskId) return rejected("outcome task id does not match the persisted recommendation");
  if (recommendation.plan_id !== null && recommendation.plan_id !== undefined && String(recommendation.plan_id) !== planId) return rejected("outcome plan id does not match the persisted recommendation");
  const exactTraceLink = trace !== undefined
    && String(trace.recommendation_id ?? "") === recommendationId
    && taskId !== null && String(trace.task_id ?? "") === taskId
    && safeOpaqueReference(input.investigation_id) !== null
    && String(trace.investigation_id ?? "") === safeOpaqueReference(input.investigation_id)
    && scope === "PROJECT";
  const recommendationSession = safeOpaqueReference(recommendation.session_id);
  const inputSession = safeOpaqueReference(input.session_id);
  const recommendationTask = safeOpaqueReference(recommendation.task_id);
  const recommendationInvestigation = safeOpaqueReference(recommendation.investigation_id);
  const inputInvestigation = safeOpaqueReference(input.investigation_id);
  const delayedLink = exactTraceLink
    && recommendationSession !== null && inputSession !== null && recommendationSession !== inputSession;
  const traceLinkedIdentity = trace !== undefined
    && taskId !== null && inputInvestigation !== null
    && String(trace.task_id ?? "") === taskId
    && String(trace.investigation_id ?? "") === inputInvestigation
    && String(trace.recommendation_id ?? "") === recommendationId;
  const crossesSession = recommendationSession !== null && inputSession !== null && recommendationSession !== inputSession;
  const requiresDelayedIdentity = crossesSession || ((recommendationTask === null || recommendationInvestigation === null) && taskId !== null && inputInvestigation !== null);
  if (requiresDelayedIdentity && !traceLinkedIdentity) return rejected("delayed outcome requires a trace linked to the exact task and investigation");
  if (String(recommendationFeatures.task_hash ?? "") !== sha256Hex(boundedText(input.task, 1200)) && !exactTraceLink) return rejected("outcome task does not match the persisted recommendation profile");
  const currentRevision = safeRevision(input.currentRevision ?? input.current_revision);
  const recommendationRevision = safeRevision(recommendation.revision);
  if (currentRevision === null || recommendationRevision === null || (currentRevision !== recommendationRevision && !delayedLink)) return rejected("outcome revision does not match the recommendation revision");
  const evidenceRef = boundedText(input.evidence_ref ?? input.evidenceRef, 300);
  if (evidenceRef === "") return rejected("a registered evidence reference is required");
  const databases = [...new Set([policyDb, input.db, store.db].filter((db): db is DatabaseSyncType => db !== undefined))];
  let evidence: Record<string, unknown> | null = null;
  let kind: string | null = null;
  for (const db of databases) {
    evidence = registeredAiPanicEvidence(db, evidenceRef, input.project);
    if (evidence !== null) { kind = "AI_PANIC_EVIDENCE"; break; }
    const skill = registeredSkillOutcome(db, evidenceRef, input.project, proceduralSkillRootKey(input.root));
    if (skill !== null) { evidence = skill; kind = "SKILL_EXECUTION_OUTCOME"; break; }
  }
  if (evidence === null || kind === null) return rejected("evidence reference does not resolve to a registered outcome");
  const evidenceTaskId = safeOpaqueReference(evidence.task_id);
  const evidencePlanId = safeOpaqueReference(evidence.plan_id);
  if (taskId === null || evidenceTaskId === null || evidenceTaskId !== taskId || evidencePlanId !== planId) return rejected("registered evidence task or plan does not match the recommendation");
  const sourceEventId = safeOpaqueReference(input.source_event_id ?? input.sourceEventId);
  if (sourceEventId !== null) {
    const eventReferences = [evidence.evidence_id, evidence.correlation_id, evidence.execution_id, evidence.run_id, evidence.source_ref]
      .map((value) => safeOpaqueReference(value)).filter((value): value is string => value !== null);
    if (!eventReferences.includes(sourceEventId)) return rejected("source event id does not match the registered evidence");
  }
  let sourceOutcome: ExperienceBrainOutcome | null = null;
  let revision: string | null = null;
  let occurredAt: string | null = null;
  const evidenceId = String(evidence.evidence_id ?? evidence.execution_id ?? "");
  const sourceActorId = kind === "AI_PANIC_EVIDENCE" ? safeOpaqueReference(evidence.actor_id) : null;
  const evidenceSource = safeOpaqueReference(evidence.source ?? evidence.source_ref);
  if (kind === "AI_PANIC_EVIDENCE") {
    if (!aiPanicExecutorMatchesTrace(evidence, trace, taskId)) {
      return rejected("registered evidence actor does not match the exact attributed executor/task correlation", sourceActorId, evidenceSource);
    }
    const eventType = String(evidence.event_type ?? ""); const category = String(evidence.category ?? ""); const origin = String(evidence.origin ?? "");
    const allowed = (eventType === "TEST_RUN_OBSERVED" && category === "TEST_RESULT" && origin === "REGISTERED_MECHANISM")
      || (eventType === "TASK_VERIFIED" && category === "TEST_RESULT" && origin === "REGISTERED_MECHANISM")
      || (eventType === "TASK_VERIFICATION_FAILED" && category === "OBSERVED" && origin === "INTERNAL_TRANSITION")
      || (eventType === "VERDICT_RECORDED" && category === "INDEPENDENT_VERDICT" && origin === "INDEPENDENT_ANALYZER");
    if (String(evidence.status) !== "ACTIVE" || !allowed) return rejected("evidence is not active independently registered verification", sourceActorId, evidenceSource);
    sourceOutcome = eventType === "TASK_VERIFIED" ? "SUCCESS" : storedOutcome(evidence.result_json);
    if (eventType === "TEST_RUN_OBSERVED") {
      revision = safeRevision(evidence.source_revision);
      if (revision === null) return rejected("test evidence is not bound to a source revision", sourceActorId, evidenceSource);
    } else {
      if (!databases.some((db) => currentAiPanicPlanEvidence(db, evidence!, input.project))) return rejected("AI Panic evidence is stale for the current plan revision", sourceActorId, evidenceSource);
      revision = currentRevision;
    }
    if (!aiPanicEvidenceLinksTraceAction(evidence, trace)) {
      return rejected("registered AI Panic evidence is not linked to an observed supporting action reference", sourceActorId, evidenceSource);
    }
    occurredAt = String(evidence.occurred_at ?? "");
  } else {
    const provenance = parse<Record<string, unknown>>(evidence.provenance_json, {});
    const sourceKind = String(evidence.source_kind ?? "");
    const linked = ["execution_bridge", "evidence_ledger", "test"].includes(sourceKind)
      && provenance.independently_observed === true && provenance.linkage_complete === true && provenance.evidence_registered === true
      && String(evidence.session_id ?? "").trim() !== "" && String(evidence.investigation_id ?? "").trim() !== ""
      && String(evidence.task_id ?? "").trim() !== "" && String(evidence.run_id ?? "").trim() !== ""
      && String(evidence.revision ?? "").trim() !== "" && (String(evidence.step_id ?? "").trim() !== "" || evidence.step_position !== null);
    const refs = parse<unknown[]>(evidence.evidence_refs_json, []);
    if (!linked || !Array.isArray(refs) || refs.length === 0) return rejected("skill execution lacks independent linkage or registered evidence");
    if (trace === undefined || !skillOutcomeMatchesTrace(evidence, trace)) return rejected("skill execution identity does not match the attributed trace");
    sourceOutcome = String(evidence.outcome) === "PASS" && Number(evidence.expected_result_confirmed) === 1 && Number(evidence.verification_passed) === 1
      ? "SUCCESS" : String(evidence.outcome) === "FAIL" ? "FAILURE" : null;
    revision = String(evidence.revision ?? "");
    occurredAt = String(evidence.observed_at ?? "");
  }
  if (sourceOutcome !== outcome) return rejected("reported outcome contradicts the registered evidence");
  const evidenceRevision = safeRevision(revision);
  if (evidenceRevision !== null && evidenceRevision !== currentRevision && !(delayedLink && evidenceRevision === recommendationRevision)) return rejected("registered evidence belongs to a different revision");
  if (!Number.isFinite(Date.parse(occurredAt ?? ""))) return rejected("registered evidence has no valid observation time");
  if (Date.parse(occurredAt!) < Date.parse(String(recommendation.created_at))) return rejected("registered outcome predates the strategy recommendation");
  const featureJson = String(recommendation.feature_json);
  if (!featureJson.startsWith("{") || featureJson.length > 16_000) return rejected("recommendation feature vector is invalid");
  return { accepted: true, reason: "registered evidence matches strategy, scope, outcome, and revision", source_evidence_id: evidenceId, evidence_kind: kind, feature_json: featureJson, occurred_at: occurredAt, source_actor_id: sourceActorId, evidence_source: evidenceSource };
}

export interface ExperienceBrainEvidenceBridgeInput {
  policyDb: DatabaseSyncType;
  evidenceDb: DatabaseSyncType;
  experienceStore: ExperienceStore;
  project: string;
  root: string;
  task_id: string;
  plan_id?: string;
  evidence_ref: string;
  source_event_id?: string;
  session_id?: string;
  investigation_id?: string;
  current_revision?: string;
  now?: Date;
}

/**
 * Attach a resolved causal investigation to an existing trace only when the
 * investigation, supporting tool observations, trace, and live revision agree.
 * Resolution is diagnostic evidence; it never creates a task outcome.
 */
export function linkResolvedCausalInvestigationToExperienceBrain(input: ResolvedCausalInvestigationBridgeInput): Record<string, unknown> {
  const state = input.state;
  const revision = safeRevision(input.current_revision);
  const stateRevision = safeRevision(state.revision);
  const sessionId = safeOpaqueReference(state.session_id);
  const investigationId = safeOpaqueReference(state.id);
  if (!ensureExperienceBrainSchema(input.policyDb)) {
    return { operation: "causal_investigation_brain_bridge", status: "NOT_LINKED", reason: "V1.1 policy store unavailable" };
  }
  if (state.status !== "RESOLVED") {
    return { operation: "causal_investigation_brain_bridge", status: "NOT_LINKED", reason: "investigation is not resolved" };
  }
  if (sessionId === null || investigationId === null || state.project.trim() === "" || state.root.trim() === "") {
    return { operation: "causal_investigation_brain_bridge", status: "NOT_LINKED", reason: "project, root, session, or investigation identity is unavailable" };
  }
  if (revision === null || stateRevision === null || revision !== stateRevision) {
    return { operation: "causal_investigation_brain_bridge", status: "NOT_LINKED", reason: "investigation revision is stale or unavailable" };
  }
  const confirmed = state.hypotheses.filter((item) => item.status === "CONFIRMED");
  if (confirmed.length !== 1) {
    return { operation: "causal_investigation_brain_bridge", status: "NOT_LINKED", reason: confirmed.length === 0 ? "no confirmed causal hypothesis" : "confirmed causal hypothesis is ambiguous" };
  }
  const hypothesis = confirmed[0]!;
  const supporting = hypothesis.supporting_observation_ids
    .map((id) => state.observations.find((item) => item.id === id))
    .filter((item): item is InvestigationState["observations"][number] => item !== undefined);
  const independent = new Set(supporting.map((item) => safeOpaqueReference(item.tool_use_id)).filter((item): item is string => item !== null));
  if (supporting.length < 2 || independent.size < 2 || supporting.some((item) => item.status !== "OBSERVED" || item.revision !== revision)) {
    return { operation: "causal_investigation_brain_bridge", status: "NOT_LINKED", reason: "confirmed hypothesis lacks two independent current tool observations" };
  }
  const supportedIds = new Set(supporting.map((item) => safeOpaqueReference(item.id)).filter((item): item is string => item !== null));
  const probes = state.probes.filter((probe) => probe.status === "COMPLETED"
    && probe.hypothesis_ids.includes(hypothesis.id)
    && probe.evidence_refs.length > 0
    && probe.observation_ids.some((id) => supportedIds.has(safeOpaqueReference(id) ?? "")));
  if (probes.length === 0) {
    return { operation: "causal_investigation_brain_bridge", status: "NOT_LINKED", reason: "no completed causal probe links the confirmed hypothesis to evidence" };
  }
  const taskId = safeOpaqueReference(state.task_context_id);
  const candidates = input.policyDb.prepare(`SELECT * FROM experience_brain_decision_traces
    WHERE scope='PROJECT' AND project=? AND root_key=? AND session_id=? AND investigation_id=? AND status='OPEN'
    ORDER BY updated_at DESC LIMIT 2`).all(state.project, rootKey(state.root), sessionId, investigationId) as Array<Record<string, unknown>>;
  const exact = candidates.filter((candidate) => taskId === null || safeOpaqueReference(candidate.task_id) === taskId);
  if (exact.length !== 1) {
    return { operation: "causal_investigation_brain_bridge", status: "NOT_LINKED", reason: exact.length === 0 ? "no exact open trace in this project, root, session, and investigation" : "matching decision trace is ambiguous" };
  }
  const trace = exact[0]!;
  if (safeRevision(trace.revision) !== revision) {
    return { operation: "causal_investigation_brain_bridge", status: "NOT_LINKED", reason: "decision trace belongs to a different revision" };
  }
  if (taskId !== null && safeOpaqueReference(trace.task_id) !== taskId) {
    return { operation: "causal_investigation_brain_bridge", status: "NOT_LINKED", reason: "decision trace task identity does not match investigation task context" };
  }
  const recommendationId = boundedText(trace.recommendation_id, 120);
  if (recommendationId === "") {
    return { operation: "causal_investigation_brain_bridge", status: "NOT_LINKED", reason: "decision trace recommendation identity is unavailable" };
  }
  const traceActions = parse<unknown[]>(trace.actions_json, []).filter((item): item is Record<string, unknown> => item !== null && typeof item === "object" && !Array.isArray(item));
  const traceProvenance = parse<Record<string, unknown>>(trace.provenance_json, {});
  if (!trustedStructuredProvenance(traceProvenance)) {
    return { operation: "causal_investigation_brain_bridge", status: "NOT_LINKED", reason: "decision trace lacks trusted tool-observation provenance" };
  }
  const probeIds = new Set(probes.map((probe) => safeOpaqueReference(probe.id)).filter((item): item is string => item !== null));
  const matchedActions = traceActions.filter((action) => actionActivity(action) === "CAUSAL_PROBE_OBSERVATION"
    && action.observation_trust !== "UNTRUSTED_MCP"
    && (action.provenance === undefined || trustedStructuredProvenance(action.provenance))
    && probeIds.has(safeOpaqueReference(action.probe_id) ?? "")
    && supportedIds.has(safeOpaqueReference(action.observation_id) ?? "")
    && independent.has(safeOpaqueReference(action.tool_use_id) ?? ""));
  const matchedObservationIds = new Set(matchedActions.map((action) => safeOpaqueReference(action.observation_id)).filter((item): item is string => item !== null));
  const matchedToolIds = new Set(matchedActions.map((action) => safeOpaqueReference(action.tool_use_id)).filter((item): item is string => item !== null));
  if (matchedObservationIds.size < 2 || matchedToolIds.size < 2) {
    return { operation: "causal_investigation_brain_bridge", status: "NOT_LINKED", reason: "causal probe actions are not observed on the matching decision trace" };
  }
  const matchedActors = new Set(matchedActions.map(actionActorReference).filter((actor): actor is string => actor !== null));
  const traceActor = safeOpaqueReference(trace.agent_id);
  if (matchedActors.size > 1 || (traceActor !== null && matchedActors.size === 1 && !matchedActors.has(traceActor))) {
    return { operation: "causal_investigation_brain_bridge", status: "NOT_LINKED", reason: "causal probe executor does not match the decision trace actor" };
  }
  const evidenceRefs = opaqueReferences(
    state.resolution_evidence_refs,
    hypothesis.evidence_refs,
    supporting.flatMap((item) => item.evidence_refs),
    probes.flatMap((probe) => probe.evidence_refs),
  );
  if (evidenceRefs.length === 0) {
    return { operation: "causal_investigation_brain_bridge", status: "NOT_LINKED", reason: "resolved causal investigation has no safe evidence references" };
  }
  const observation = recordExperienceBrainObservation({
    task: "",
    project: state.project,
    root: state.root,
    scope: "PROJECT",
    session_id: sessionId,
    ...(safeOpaqueReference(trace.task_id) === null ? {} : { task_id: safeOpaqueReference(trace.task_id)! }),
    investigation_id: investigationId,
    recommendation_id: recommendationId,
    currentRevision: revision,
    actions: [{
      action_id: `causal_resolution_${sha256Hex(`${investigationId}:${revision}`).slice(0, 24)}`,
      kind: "CAUSAL_INVESTIGATION_RESOLVED",
      investigation_id: investigationId,
      hypothesis_id: safeOpaqueReference(hypothesis.id),
      occurred_at: new Date().toISOString(),
      provenance: { source: "registered_mechanism", event: "CausalInvestigationResolved", trusted_interface: true },
    }],
    causal_probe_refs: [...probeIds],
    tool_refs: [...matchedToolIds],
    verification_refs: [...matchedObservationIds],
    evidence_refs: evidenceRefs,
    provenance: { source: "registered_mechanism", event: "CausalInvestigationResolved", trusted_interface: true },
    policyDb: input.policyDb,
  });
  if (observation.recorded !== true && observation.status !== "DUPLICATE") {
    return { operation: "causal_investigation_brain_bridge", status: "NOT_LINKED", reason: String(observation.reason ?? "Decision Trace rejected the causal evidence"), trace_id: trace.trace_id };
  }
  return {
    operation: "causal_investigation_brain_bridge",
    status: "LINKED",
    trace_id: trace.trace_id,
    recommendation_id: trace.recommendation_id,
    recommended_strategy: trace.recommended_strategy,
    actual_strategy: trace.actual_strategy,
    attribution_method: trace.attribution_method,
    attribution_confidence: trace.attribution_confidence,
    evidence_refs: evidenceRefs,
    diagnostics: observation.diagnostics ?? [],
    reward_created: false,
  };
}

/**
 * Promote one independently registered AI Panic evidence row through the
 * existing Brain outcome path. This bridge is deliberately no-op unless an
 * exact, unique observed trace already proves the strategy and identity.
 */
export function bridgeExperienceBrainEvidence(input: ExperienceBrainEvidenceBridgeInput): Record<string, unknown> {
  const evidenceRef = safeOpaqueReference(input.evidence_ref);
  const taskId = safeOpaqueReference(input.task_id);
  const planId = safeOpaqueReference(input.plan_id);
  if (evidenceRef === null || taskId === null || input.project.trim() === "" || input.root.trim() === "" || taskId === null) {
    return { operation: "brain_evidence_bridge", status: "NOT_LINKED", reason: "project root task and evidence identity are required" };
  }
  const evidence = registeredAiPanicEvidence(input.evidenceDb, evidenceRef, input.project);
  if (evidence === null) return { operation: "brain_evidence_bridge", status: "NOT_LINKED", reason: "registered evidence was not found" };
  const outcome = String(evidence.event_type ?? "") === "TASK_VERIFIED" ? "SUCCESS" : storedOutcome(evidence.result_json);
  if (outcome !== "SUCCESS" && outcome !== "FAILURE") return { operation: "brain_evidence_bridge", status: "NOT_LINKED", evidence_ref: evidenceRef, reason: "evidence is not an independently verified success or failure" };
  const rootKeyValue = rootKey(input.root);
  const candidates = (input.policyDb.prepare(`SELECT * FROM experience_brain_decision_traces
    WHERE scope='PROJECT' AND project=? AND root_key=? AND task_id=? AND status='OPEN'
    ORDER BY updated_at DESC LIMIT 16`).all(input.project, rootKeyValue, taskId) as Array<Record<string, unknown>>).filter((candidate) => {
    const candidatePlan = safeOpaqueReference(candidate.plan_id);
    const candidateSession = safeOpaqueReference(candidate.session_id);
    const candidateInvestigation = safeOpaqueReference(candidate.investigation_id);
    return (planId === null || candidatePlan === planId)
      && (input.session_id === undefined || candidateSession === safeOpaqueReference(input.session_id))
      && (input.investigation_id === undefined || candidateInvestigation === safeOpaqueReference(input.investigation_id));
  });
  if (candidates.length !== 1) return { operation: "brain_evidence_bridge", status: "NOT_LINKED", evidence_ref: evidenceRef, reason: candidates.length === 0 ? "no exact open decision trace" : "decision trace identity is ambiguous", candidate_count: candidates.length };
  const trace = candidates[0]!;
  const actual = normalizeStrategy(trace.actual_strategy);
  const method = normalizeAttributionMethod(trace.attribution_method);
  const confidence = normalizeAttributionConfidence(trace.attribution_confidence);
  if (actual === null || !["EXPLICIT", "OBSERVED"].includes(method) || !["HIGH", "MEDIUM"].includes(confidence)) {
    return { operation: "brain_evidence_bridge", status: "NOT_LINKED", evidence_ref: evidenceRef, trace_id: trace.trace_id, reason: "trace attribution is not sufficiently reliable" };
  }
  const recommendationId = boundedText(trace.recommendation_id, 120);
  const recommendation = recommendationId === "" ? undefined : input.policyDb.prepare("SELECT revision FROM experience_brain_recommendations WHERE recommendation_id=? LIMIT 1").get(recommendationId) as Record<string, unknown> | undefined;
  if (recommendation === undefined) return { operation: "brain_evidence_bridge", status: "NOT_LINKED", evidence_ref: evidenceRef, trace_id: trace.trace_id, reason: "recommendation is unavailable" };
  // The trace identity is the task binding. The original task text is not
  // persisted in the policy store, so do not reconstruct or invent it here.
  // validEvidence permits an exact delayed trace link to bypass text hashing.
  const task = "";
  const result = recordExperienceBrainOutcome({
    task,
    project: input.project,
    root: input.root,
    scope: "PROJECT",
    task_id: taskId,
    ...(planId === null && safeOpaqueReference(trace.plan_id) === null ? {} : { plan_id: planId ?? safeOpaqueReference(trace.plan_id)! }),
    recommendation_id: recommendationId,
    trace_id: String(trace.trace_id),
    strategy: actual,
    actual_strategy: actual,
    attribution_method: method,
    attribution_confidence: confidence,
    outcome,
    evidence_ref: evidenceRef,
    source_event_id: input.source_event_id ?? evidenceRef,
    source_ref: evidenceRef,
    session_id: input.session_id ?? safeOpaqueReference(trace.session_id) ?? undefined,
    investigation_id: input.investigation_id ?? safeOpaqueReference(trace.investigation_id) ?? undefined,
    current_revision: input.current_revision ?? safeRevision(trace.revision) ?? safeRevision(recommendation.revision) ?? undefined,
    confirmed: true,
    provenance: { source: "execution_bridge", evidence_id: evidenceRef, trusted_interface: true, independently_observed: true },
    now: input.now,
    db: input.evidenceDb,
    policyDb: input.policyDb,
    experienceStore: input.experienceStore,
  }, input.experienceStore);
  const linked = result.accepted === true;
  return {
    operation: "brain_evidence_bridge",
    status: linked ? "LINKED" : "NOT_LINKED",
    ...(!linked ? { reason: String(result.reason ?? "registered evidence did not pass outcome validation") } : {}),
    evidence_ref: evidenceRef,
    trace_id: trace.trace_id,
    outcome: result,
  };
}

function writePolicy(db: DatabaseSyncType, row: ReturnType<typeof policyRow>, reason: string, outcomeIds: readonly string[], now: string): string {
  const nextVersion = row.policy_version + 1;
  const checksum = policyChecksum(row.weights, row.stats, nextVersion);
  db.prepare("INSERT INTO experience_brain_policies(scope,project,root_key,algorithm_version,policy_version,weights_json,stats_json,checksum,updated_at,active) VALUES(?,?,?,?,?,?,?,?,?,1) ON CONFLICT(scope,project,root_key) DO UPDATE SET algorithm_version=excluded.algorithm_version,policy_version=excluded.policy_version,weights_json=excluded.weights_json,stats_json=excluded.stats_json,checksum=excluded.checksum,updated_at=excluded.updated_at,active=1").run(row.scope, row.project, row.root_key, EXPERIENCE_BRAIN_ALGORITHM_VERSION, nextVersion, JSON.stringify(row.weights), JSON.stringify(row.stats), checksum, now);
  const historyId = `brain_history_${randomUUID().replace(/-/gu, "")}`;
  db.prepare("INSERT INTO experience_brain_policy_history(history_id,scope,project,root_key,policy_version,algorithm_version,weights_json,stats_json,checksum,reason,outcome_id,training_refs_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run(historyId, row.scope, row.project, row.root_key, nextVersion, EXPERIENCE_BRAIN_ALGORITHM_VERSION, JSON.stringify(row.weights), JSON.stringify(row.stats), checksum, reason, outcomeIds[0] ?? null, canonicalJson(outcomeIds), now);
  const link = db.prepare("INSERT OR IGNORE INTO experience_brain_policy_training(history_id,outcome_id) VALUES(?,?)");
  for (const outcomeId of outcomeIds) link.run(historyId, outcomeId);
  return historyId;
}

function pendingEvidenceCurrent(policyDb: DatabaseSyncType, evidenceDbs: readonly DatabaseSyncType[], item: Record<string, unknown>): boolean {
  const reference = String(item.source_evidence_id ?? ""); const project = String(item.origin_project ?? ""); const revision = String(item.revision ?? "");
  const recommendationId = String(item.recommendation_id ?? ""); const strategy = String(item.strategy ?? ""); const outcome = String(item.outcome ?? "");
  const recommendation = policyDb.prepare("SELECT revision,created_at,task_id,plan_id,feature_json,strategy FROM experience_brain_recommendations WHERE recommendation_id=? ORDER BY created_at DESC LIMIT 1").get(recommendationId) as Record<string, unknown> | undefined;
  const recommendationRevision = recommendation === undefined ? null : safeRevision(recommendation.revision);
  const traceId = safeOpaqueReference(item.trace_id);
  const trace = traceId === null ? undefined : policyDb.prepare(`SELECT recommendation_id,scope,project,root_key,task_id,plan_id,investigation_id,actual_strategy,attribution_method,attribution_confidence,session_id,agent_id,actions_json
    FROM experience_brain_decision_traces WHERE trace_id=?`).get(traceId) as Record<string, unknown> | undefined;
  const outcomeSession = safeOpaqueReference(item.session_id);
  const traceSession = safeOpaqueReference(trace?.session_id);
  const delayedLink = isDelayedTraceLink(policyDb, item)
    && outcomeSession !== null && traceSession !== null && outcomeSession !== traceSession;
  const traceMatchesOutcome = trace !== undefined
    && String(trace.recommendation_id ?? "") === recommendationId
    && String(trace.scope ?? "") === String(item.scope ?? "")
    && String(trace.project ?? "") === String(item.project ?? "")
    && String(trace.root_key ?? "") === String(item.root_key ?? "")
    && String(trace.actual_strategy ?? "") === strategy
    && String(trace.attribution_method ?? "") === String(item.attribution_method ?? "")
    && String(trace.attribution_confidence ?? "") === String(item.attribution_confidence ?? "")
    && (item.task_id == null || String(trace.task_id ?? "") === String(item.task_id))
    && (item.investigation_id == null || String(trace.investigation_id ?? "") === String(item.investigation_id));
  if (recommendation === undefined || (!delayedLink && String(recommendation.revision ?? "") !== revision)
    || !(["EXPLICIT", "OBSERVED"].includes(String(item.attribution_method ?? ""))
      && ["HIGH", "MEDIUM"].includes(String(item.attribution_confidence ?? ""))) || !traceMatchesOutcome) return false;
  if (delayedLink && recommendationRevision === null) return false;
  const taskId = safeOpaqueReference(item.task_id) ?? safeOpaqueReference(recommendation.task_id);
  const planId = safeOpaqueReference(item.plan_id) ?? safeOpaqueReference(recommendation.plan_id);
  if (taskId === null) return false;
  for (const db of evidenceDbs) {
    const ai = registeredAiPanicEvidence(db, reference, project);
    if (ai !== null) {
      const eventType = String(ai.event_type ?? ""); const category = String(ai.category ?? ""); const origin = String(ai.origin ?? "");
      const supported = (eventType === "TEST_RUN_OBSERVED" && category === "TEST_RESULT" && origin === "REGISTERED_MECHANISM")
        || (eventType === "TASK_VERIFIED" && category === "TEST_RESULT" && origin === "REGISTERED_MECHANISM")
        || (eventType === "TASK_VERIFICATION_FAILED" && category === "OBSERVED" && origin === "INTERNAL_TRANSITION")
        || (eventType === "VERDICT_RECORDED" && category === "INDEPENDENT_VERDICT" && origin === "INDEPENDENT_ANALYZER");
      const observed = eventType === "TASK_VERIFIED" ? "SUCCESS" : storedOutcome(ai.result_json);
      const sourceRevision = ai.source_revision === null || ai.source_revision === undefined ? "" : String(ai.source_revision);
      const revisionCurrent = eventType === "TEST_RUN_OBSERVED"
        ? (sourceRevision !== "" && (safeRevision(sourceRevision) === revision || (delayedLink && safeRevision(sourceRevision) === recommendationRevision)))
        : currentAiPanicPlanEvidence(db, ai, project);
      const executorTrace = item.agent_id == null ? trace : { ...trace, agent_id: item.agent_id };
      return String(ai.status) === "ACTIVE" && supported && observed === outcome && revisionCurrent
        && aiPanicExecutorMatchesTrace(ai, executorTrace, taskId)
        && aiPanicEvidenceLinksTraceAction(ai, trace)
        && String(ai.task_id ?? "") === taskId && String(ai.plan_id ?? "") === String(planId ?? "")
        && Date.parse(String(ai.occurred_at ?? "")) >= Date.parse(String(recommendation.created_at));
    }
    const skill = registeredSkillOutcome(db, reference, project, String(item.origin_root_key ?? ""));
    if (skill === null) continue;
    const provenance = parse<Record<string, unknown>>(skill.provenance_json, {});
    const refs = parse<unknown[]>(skill.evidence_refs_json, []);
    const linked = ["execution_bridge", "evidence_ledger", "test"].includes(String(skill.source_kind))
      && provenance.independently_observed === true && provenance.linkage_complete === true && provenance.evidence_registered === true
      && String(skill.session_id ?? "").trim() !== "" && String(skill.investigation_id ?? "").trim() !== ""
      && String(skill.task_id ?? "").trim() !== "" && String(skill.run_id ?? "").trim() !== ""
      && String(skill.revision ?? "").trim() !== "" && (String(skill.step_id ?? "").trim() !== "" || (skill.step_position !== null && skill.step_position !== undefined));
    if (!skillOutcomeMatchesTrace(skill, trace)) return false;
    const skillOutcome = String(skill.outcome) === "PASS" && Number(skill.expected_result_confirmed) === 1 && Number(skill.verification_passed) === 1
      ? "SUCCESS" : String(skill.outcome) === "FAIL" ? "FAILURE" : normalizeOutcome(skill.outcome);
    const skillRevision = safeRevision(skill.revision);
    return linked && Array.isArray(refs) && refs.length > 0 && skillOutcome === outcome
      && (skillRevision === revision || (delayedLink && skillRevision === recommendationRevision))
      && String(skill.task_id ?? "") === taskId
      && Date.parse(String(skill.observed_at ?? "")) >= Date.parse(String(recommendation.created_at));
  }
  return false;
}

function applyPendingBatch(policyDb: DatabaseSyncType, evidenceDbs: readonly DatabaseSyncType[], row: ReturnType<typeof policyRow>, nowDate: Date, currentRevision: string): { applied: boolean; outcome_ids: string[]; reason: string } {
  const scope = row.scope; const baseArgs = [row.scope, row.project, row.root_key];
  policyDb.prepare(`UPDATE experience_brain_outcomes SET accepted=0,reason='outcome revision is stale'
    WHERE scope=? AND project=? AND root_key=? AND accepted=1 AND applied=0 AND revision<>?
      AND NOT EXISTS (
        SELECT 1 FROM experience_brain_decision_traces trace
        WHERE trace.trace_id=experience_brain_outcomes.trace_id
          AND trace.recommendation_id=experience_brain_outcomes.recommendation_id
          AND trace.scope=experience_brain_outcomes.scope
          AND trace.project=experience_brain_outcomes.project
          AND trace.root_key=experience_brain_outcomes.root_key
          AND trace.task_id=experience_brain_outcomes.task_id
          AND trace.investigation_id=experience_brain_outcomes.investigation_id
          AND trace.session_id IS NOT NULL
          AND experience_brain_outcomes.session_id IS NOT NULL
          AND trace.session_id<>experience_brain_outcomes.session_id
      )`)
    .run(...baseArgs, currentRevision);
  const pending = policyDb.prepare(`SELECT outcome_id,scope,project,root_key,origin_project,origin_root_key,strategy,outcome,feature_json,source_evidence_id,revision,recommendation_id,task_id,plan_id,investigation_id,trace_id,session_id,agent_id,occurred_at,attribution_method,attribution_confidence
    FROM experience_brain_outcomes WHERE scope=? AND project=? AND root_key=? AND accepted=1 AND applied=0
      AND (revision=? OR (revision<>? AND trace_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM experience_brain_decision_traces trace
        WHERE trace.trace_id=experience_brain_outcomes.trace_id
          AND trace.recommendation_id=experience_brain_outcomes.recommendation_id
          AND trace.scope=experience_brain_outcomes.scope
          AND trace.project=experience_brain_outcomes.project
          AND trace.root_key=experience_brain_outcomes.root_key
          AND trace.task_id=experience_brain_outcomes.task_id
          AND trace.investigation_id=experience_brain_outcomes.investigation_id
          AND trace.session_id IS NOT NULL
          AND experience_brain_outcomes.session_id IS NOT NULL
          AND trace.session_id<>experience_brain_outcomes.session_id
      )))
    ORDER BY occurred_at,outcome_id LIMIT 24`).all(...baseArgs, currentRevision, currentRevision) as Array<Record<string, unknown>>;
  if (pending.length < EXPERIENCE_BRAIN_MIN_BATCH_SIZE) return { applied: false, outcome_ids: [], reason: "waiting for independent outcome batch" };
  if (scope === "GLOBAL") {
    const projects = new Set(pending.map((item) => String(item.origin_project)));
    if (projects.size < 2) {
      const other = policyDb.prepare(`SELECT outcome_id,scope,project,root_key,origin_project,origin_root_key,strategy,outcome,feature_json,source_evidence_id,revision,recommendation_id,task_id,plan_id,investigation_id,trace_id,session_id,agent_id,occurred_at,attribution_method,attribution_confidence
        FROM experience_brain_outcomes WHERE scope=? AND project=? AND root_key=? AND accepted=1 AND applied=0 AND origin_project<>?
        ORDER BY occurred_at,outcome_id LIMIT 1`).get(...baseArgs, String(pending[0]?.origin_project ?? "")) as Record<string, unknown> | undefined;
      if (other === undefined) return { applied: false, outcome_ids: [], reason: "global policy requires independent outcomes from multiple projects" };
      pending.push(other);
    }
    if (new Set(pending.map((item) => String(item.origin_project))).size < 2) return { applied: false, outcome_ids: [], reason: "global policy requires independent outcomes from multiple projects" };
  }
  const ready: Array<Record<string, unknown>> = [];
  for (const item of pending) {
    const valid = pendingEvidenceCurrent(policyDb, evidenceDbs, item);
    if (valid) ready.push(item);
    else policyDb.prepare("UPDATE experience_brain_outcomes SET accepted=0,reason='registered evidence is no longer current' WHERE outcome_id=? AND applied=0").run(item.outcome_id);
  }
  if (ready.length < EXPERIENCE_BRAIN_MIN_BATCH_SIZE) return { applied: false, outcome_ids: [], reason: "not enough current independently verified outcomes" };
  if (scope === "GLOBAL" && new Set(ready.map((item) => String(item.origin_project))).size < 2) return { applied: false, outcome_ids: [], reason: "global policy requires current evidence from multiple projects" };

  const factor = row.policy_version === 0 ? 1 : decayFactor(row.updated_at, nowDate);
  for (const strategy of EXPERIENCE_BRAIN_STRATEGIES) for (const feature of DEFAULT_FEATURES) {
    const baseline = finite(BASE_WEIGHTS[strategy][feature]);
    row.weights[strategy][feature] = baseline + (finite(row.weights[strategy][feature], baseline) - baseline) * factor;
  }
  const byStrategy = new Map<ExperienceBrainStrategy, Array<{ outcome: ExperienceBrainOutcome; dimensions: Record<string, number>; id: string }>>();
  for (const item of ready) {
    const strategy = normalizeStrategy(item.strategy); const outcome = normalizeOutcome(item.outcome);
    if (strategy === null || (outcome !== "SUCCESS" && outcome !== "FAILURE")) continue;
    const featureVector = parse<Record<string, unknown>>(item.feature_json, {});
    const dimensions = featureVector.dimensions !== null && typeof featureVector.dimensions === "object" ? featureVector.dimensions as Record<string, number> : {};
    const values = byStrategy.get(strategy) ?? [];
    values.push({ outcome, dimensions, id: String(item.outcome_id) }); byStrategy.set(strategy, values);
  }
  if (byStrategy.size === 0) return { applied: false, outcome_ids: [], reason: "batch contains no usable feature vectors" };
  const perOutcomeDelta = new Map<string, Record<string, number>>();
  for (const [strategy, values] of byStrategy) {
    const stat = decayedStats(row.stats[strategy], nowDate);
    stat.observations += values.length;
    stat.pass += values.filter((item) => item.outcome === "SUCCESS").length;
    stat.fail += values.filter((item) => item.outcome === "FAILURE").length;
    stat.last_outcome_at = nowDate.toISOString();
    row.stats[strategy] = stat;
    const sums: Record<string, number> = Object.fromEntries(DEFAULT_FEATURES.map((feature) => [feature, 0]));
    for (const item of values) {
      const target = item.outcome === "SUCCESS" ? 1 : -1;
      for (const feature of DEFAULT_FEATURES) sums[feature] += 0.08 * target * finite(item.dimensions[feature]) / values.length;
    }
    for (const item of values) perOutcomeDelta.set(item.id, {});
    for (const feature of DEFAULT_FEATURES) {
      const contributions = values.map((item) => ({
        id: item.id,
        value: 0.08 * (item.outcome === "SUCCESS" ? 1 : -1) * finite(item.dimensions[feature]) / values.length,
      }));
      const requestedChange = sums[feature];
      const boundedChange = Math.max(-EXPERIENCE_BRAIN_MAX_UPDATE_DELTA, Math.min(EXPERIENCE_BRAIN_MAX_UPDATE_DELTA, requestedChange));
      const previousWeight = finite(row.weights[strategy][feature]);
      const nextWeight = Math.max(-2, Math.min(2, previousWeight + boundedChange));
      const appliedChange = nextWeight - previousWeight;
      const contributionScale = requestedChange === 0 ? 0 : appliedChange / requestedChange;
      row.weights[strategy][feature] = nextWeight;
      for (const contribution of contributions) {
        const itemDelta = perOutcomeDelta.get(contribution.id)!;
        itemDelta[feature] = Number((contribution.value * contributionScale).toFixed(6));
      }
    }
  }
  const outcomeIds = [...perOutcomeDelta.keys()];
  writePolicy(policyDb, row, `applied ${outcomeIds.length} verified outcomes in bounded batch`, outcomeIds, nowDate.toISOString());
  for (const id of outcomeIds) {
    const stored = policyDb.prepare("SELECT diagnostic_reasons_json FROM experience_brain_outcomes WHERE outcome_id=?").get(id) as { diagnostic_reasons_json?: unknown } | undefined;
    const reasons = parse<unknown[]>(stored?.diagnostic_reasons_json, []).filter((reason) => reason !== "POLICY_NOT_UPDATED");
    if (!reasons.includes("POLICY_UPDATED")) reasons.push("POLICY_UPDATED");
    policyDb.prepare("UPDATE experience_brain_outcomes SET applied=1,delta_json=?,diagnostic_reasons_json=? WHERE outcome_id=?")
      .run(canonicalJson(perOutcomeDelta.get(id) ?? {}), canonicalJson(reasons), id);
  }
  return { applied: true, outcome_ids: outcomeIds, reason: "bounded verified batch applied" };
}

function recordExperienceBrainOutcomeImpl(input: ExperienceBrainOutcomeInput, suppliedStore?: ExperienceStore): Record<string, unknown> {
  const store = suppliedStore ?? input.experienceStore;
  const policyDb = input.policyDb ?? input.db;
  if (store === undefined || policyDb === undefined || !ensureExperienceBrainSchema(policyDb)) return { operation: "outcome", status: "UNAVAILABLE", updated: false, reason: "primary V1.1 policy store or experience evidence store unavailable" };
  const outcome = normalizeOutcome(input.outcome);
  const sourceEventId = input.source_event_id ?? input.sourceEventId;
  const toolUseId = input.tool_use_id ?? input.toolUseId;
  const sourceRef = input.source_ref ?? input.sourceRef;
  const currentRevision = safeRevision(input.currentRevision ?? input.current_revision);
  const now = iso(input.occurred_at ?? input.now);
  const scope = scopeFor(input); const project = scope === "GLOBAL" ? "*" : input.project; const rk = scope === "GLOBAL" ? "*" : rootKey(input.root);
  const evidenceDbs = [...new Set([policyDb, input.db, store.db].filter((db): db is DatabaseSyncType => db !== undefined))];
  try {
    beginBrainTransaction(policyDb);
    let recommendationId = boundedText(input.recommendation_id, 120);
    const traceIdInput = safeOpaqueReference(input.trace_id ?? input.traceId);
    const trace = traceIdInput === null && recommendationId === "" ? undefined : policyDb.prepare(`SELECT * FROM experience_brain_decision_traces WHERE scope=? AND project=? AND root_key=? AND (${traceIdInput === null ? "recommendation_id=?" : "trace_id=?"}) ORDER BY updated_at DESC LIMIT 1`).get(scope, project, rk, traceIdInput ?? recommendationId) as Record<string, unknown> | undefined;
    if (traceIdInput !== null && trace === undefined) {
      policyDb.exec("ROLLBACK");
      return { operation: "outcome", status: "IGNORED", updated: false, reason: "decision trace was not found in the requested project scope" };
    }
    if (recommendationId === "" && trace !== undefined) recommendationId = boundedText(trace.recommendation_id, 120);
    const resolvedInput = recommendationId === boundedText(input.recommendation_id, 120) ? input : { ...input, recommendation_id: recommendationId };
    if (trace !== undefined && !traceIdentityMatches(trace, resolvedInput, recommendationId, { checkSession: false, checkTurn: false, requireTaskInvestigation: traceIdInput !== null })) {
      policyDb.exec("ROLLBACK");
      return { operation: "outcome", status: "IGNORED", updated: false, reason: "decision trace identity does not match the supplied recommendation and task investigation" };
    }
    const tracedActions = trace === undefined ? [] : parse<unknown[]>(trace.actions_json, []);
    const recommended = normalizeStrategy(trace?.recommended_strategy) ?? normalizeStrategy(input.recommended_strategy);
    const traceProvenance = trace === undefined ? input.provenance : parse<Record<string, unknown>>(trace.provenance_json, {});
    const attribution = attributeExperienceBrainStrategy({ ...input, provenance: traceProvenance, actions: tracedActions, recommended_strategy: recommended ?? undefined });
    const reportedActual = attribution.actual_strategy;
    const strategy = reportedActual;
    const method = attribution.attribution_method;
    const confidence = attribution.attribution_confidence;
    const supportingActionRefs = attribution.supporting_actions.map(actionReference).filter((item): item is string => item !== null);
    const executorAgentId = attribution.executor_agent_id
      ?? (method === "MIXED" ? null : safeOpaqueReference(trace?.agent_id));
    const evidenceTrace = trace === undefined || executorAgentId === null ? trace : { ...trace, agent_id: executorAgentId };
    const attributedInput: ExperienceBrainOutcomeInput = { ...resolvedInput, strategy: strategy ?? input.strategy, actual_strategy: reportedActual ?? undefined, attribution_method: method, attribution_confidence: confidence, trace_id: traceIdInput ?? (trace?.trace_id === undefined ? undefined : String(trace.trace_id)) };
    const valid = validEvidence(policyDb, store, attributedInput, strategy, outcome, evidenceTrace, supportingActionRefs);
    if (trace !== undefined) {
      const traceEvidence = opaqueReferences(
        parse<unknown[]>(trace.evidence_refs_json, []), input.evidence_refs,
        [valid.source_evidence_id, input.evidence_ref ?? input.evidenceRef],
      );
      const traceVerification = opaqueReferences(parse<unknown[]>(trace.verification_refs_json, []), input.verification_refs);
      const priorProvenance = parse<Record<string, unknown>>(trace.provenance_json, {});
      const incomingProvenance = sanitizeTraceValue(input.provenance);
      const traceProvenance = { ...priorProvenance };
      if (incomingProvenance !== undefined && incomingProvenance !== null && typeof incomingProvenance === "object" && !Array.isArray(incomingProvenance)) {
        for (const [key, value] of Object.entries(incomingProvenance as Record<string, unknown>)) {
          if (!(key in traceProvenance)) traceProvenance[key] = value;
        }
      }
      policyDb.prepare(`UPDATE experience_brain_decision_traces SET actual_strategy=?,attribution_method=?,attribution_confidence=?,verification_refs_json=?,evidence_refs_json=?,provenance_json=?,revision=?,updated_at=? WHERE trace_id=?`).run(
        reportedActual, method, confidence, canonicalJson(traceVerification), canonicalJson(traceEvidence), canonicalJson(traceProvenance), currentRevision, now, trace.trace_id,
      );
    }
    const evidenceRef = input.evidence_ref ?? input.evidenceRef;
    const eventKey = safeOpaqueReference(sourceEventId);
    const proofKey = valid.accepted ? `source:${valid.source_evidence_id}` : `unverified:${sha256Hex(canonicalJson({ event: eventKey, evidence: safeOpaqueReference(evidenceRef), outcome, reason: valid.reason }))}`;
    const safeToolId = safeOpaqueReference(toolUseId);
    const sessionId = safeOpaqueReference(input.session_id);
    const turnId = safeOpaqueReference(input.turn_id);
    const investigationId = safeOpaqueReference(input.investigation_id);
    const agentId = executorAgentId;
    const dedupe = sha256Hex(canonicalJson({ scope, project: input.project, root: rk, proof: proofKey, source_ref: safeOpaqueReference(sourceRef) }));
    const outcomeId = `brain_outcome_${dedupe.slice(0, 24)}`;
    const duplicate = policyDb.prepare(`SELECT outcome_id,accepted FROM experience_brain_outcomes
      WHERE scope=? AND project=? AND root_key=? AND origin_project=? AND (dedupe_key=? OR outcome_id=? OR
        (? IS NOT NULL AND source_evidence_id=?) OR (? IS NOT NULL AND source_event_id=?) OR (? IS NOT NULL AND tool_use_id=?) OR (? IS NOT NULL AND source_ref=?))`)
      .get(scope, project, rk, boundedText(input.project, 200) || "unknown-project", dedupe, outcomeId, valid.source_evidence_id, valid.source_evidence_id, eventKey, eventKey, safeToolId, safeToolId, safeOpaqueReference(sourceRef), safeOpaqueReference(sourceRef)) as { outcome_id?: unknown } | undefined;
    if (duplicate !== undefined) {
      if (valid.accepted && Number((duplicate as Record<string, unknown>).accepted ?? 0) === 0) {
        policyDb.prepare("DELETE FROM experience_brain_outcomes WHERE outcome_id=? AND accepted=0 AND applied=0").run(duplicate.outcome_id);
      } else {
        policyDb.exec("ROLLBACK"); return { operation: "outcome", status: "DUPLICATE", updated: false, outcome_id: duplicate.outcome_id, diagnostics: ["DUPLICATE_SOURCE", "POLICY_NOT_UPDATED"], reason: "source outcome was already observed" };
      }
    }
    const row = policyRow(policyDb, { ...input, scope, project, root: input.root });
    const accepted = valid.accepted && strategy !== null && valid.feature_json !== null
      && (method === "EXPLICIT" || method === "OBSERVED") && (confidence === "HIGH" || confidence === "MEDIUM");
    const safeEventId = safeOpaqueReference(sourceEventId);
    const taskId = safeOpaqueReference(input.task_id);
    const planId = safeOpaqueReference(input.plan_id);
    const sanitizedSource = safeOpaqueReference(sourceRef);
    const featureJson = accepted ? valid.feature_json! : canonicalJson({ category: categoryOf(input.task), dimensions: {} });
    const evidenceKind = accepted ? valid.evidence_kind : null;
    const originRootKey = evidenceKind === "SKILL_EXECUTION_OUTCOME" ? proceduralSkillRootKey(input.root) : rootKey(input.root);
    const outcomeReason = outcome === "PARTIAL" ? "PARTIAL_OUTCOME"
      : outcome === "INCONCLUSIVE" ? "INCONCLUSIVE_OUTCOME"
        : outcome === "BLOCKED" ? "BLOCKED_OUTCOME"
          : outcome === "UNVERIFIED" || outcome === "NOT_MEASURED" || outcome === "CLAIMED" ? "UNVERIFIED_OUTCOME"
            : "INSUFFICIENT_EVIDENCE";
    const diagnosticReasons = [...new Set([
      ...attribution.diagnostics,
      ...(accepted ? ["OUTCOME_ATTRIBUTED"] : ["POLICY_NOT_UPDATED", outcomeReason]),
      ...(accepted && strategy !== recommended ? ["STRATEGY_DEVIATED"] : []),
    ])];
    policyDb.prepare(`INSERT INTO experience_brain_outcomes(
      outcome_id,dedupe_key,scope,project,root_key,origin_project,origin_root_key,strategy,outcome,accepted,applied,recommendation_id,source_evidence_id,
      task_id,plan_id,source_event_id,tool_use_id,source_ref,evidence_ref,evidence_kind,revision,feature_json,delta_json,reason,occurred_at,
      trace_id,session_id,turn_id,investigation_id,agent_id,recommended_strategy,attribution_method,attribution_confidence,credit_json,diagnostic_reasons_json
    ) VALUES(?,?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      outcomeId, dedupe, scope, project, rk, boundedText(input.project, 200) || "unknown-project", originRootKey, strategy ?? (method === "MIXED" ? "MIXED" : "UNKNOWN"), outcome, accepted ? 1 : 0,
      recommendationId || null, valid.source_evidence_id, taskId, planId, safeEventId || null, safeToolId || null, sanitizedSource, safeOpaqueReference(evidenceRef), evidenceKind,
      currentRevision, featureJson, "{}", valid.reason, now, trace?.trace_id ?? traceIdInput, safeOpaqueReference(input.session_id), safeOpaqueReference(input.turn_id), safeOpaqueReference(input.investigation_id), agentId, recommended, method, confidence, canonicalJson({
        recommended_strategy: recommended,
        actual_strategy: strategy,
        attribution_method: method,
        attribution_confidence: confidence,
        executor_agent_id: agentId,
        evidence_actor_id: valid.source_actor_id,
        evidence_source: valid.evidence_source,
        policy_version_at_recommendation: trace?.policy_version ?? null,
        policy_versions_at_recommendation: parse<Record<string, unknown>>(trace?.policy_versions_json, {}),
        source_evidence_id: valid.source_evidence_id,
        source_ref: sanitizedSource,
        feature_hash: valid.feature_json === null ? null : sha256Hex(valid.feature_json),
        supporting_action_refs: supportingActionRefs,
      }), canonicalJson(diagnosticReasons),
    );
    const batch = accepted && currentRevision !== null ? applyPendingBatch(policyDb, evidenceDbs, row, input.now ?? input.occurred_at ?? new Date(), currentRevision) : { applied: false, outcome_ids: [], reason: valid.reason };
    const completedDiagnostics = [...new Set([...diagnosticReasons, batch.applied ? "POLICY_UPDATED" : "POLICY_NOT_UPDATED"] )];
    policyDb.prepare("UPDATE experience_brain_outcomes SET diagnostic_reasons_json=? WHERE outcome_id=?").run(canonicalJson(completedDiagnostics), outcomeId);
    const terminalOutcome = ["SUCCESS", "FAILURE", "PARTIAL", "INCONCLUSIVE", "BLOCKED", "UNVERIFIED", "NOT_MEASURED", "CLAIMED"].includes(outcome);
    if (trace !== undefined && (accepted || terminalOutcome)) {
      policyDb.prepare("UPDATE experience_brain_decision_traces SET status='CLOSED',updated_at=? WHERE trace_id=? AND status='OPEN'").run(now, trace.trace_id);
    }
    const retention = pruneExperienceBrainRetention(policyDb, { scope, project, root_key: rk });
    policyDb.exec("COMMIT");
    return {
      operation: "outcome",
      status: accepted ? (batch.applied ? "UPDATED" : "QUEUED") : "IGNORED",
      updated: batch.applied,
      outcome_id: outcomeId,
      trace_id: trace?.trace_id ?? traceIdInput,
      recommended_strategy: recommended,
      actual_strategy: reportedActual,
      attribution_method: method,
      attribution_confidence: confidence,
      executor_agent_id: agentId,
      evidence_actor_id: valid.source_actor_id,
      evidence_source: valid.evidence_source,
      diagnostics: completedDiagnostics,
      strategy: reportedActual,
      outcome,
      accepted,
      applied: batch.applied,
      learning_signal: accepted ? {
        strategy,
        outcome,
        executor_agent_id: agentId,
        evidence_actor_id: valid.source_actor_id,
        evidence_source: valid.evidence_source,
        policy_version_at_recommendation: trace?.policy_version ?? null,
        policy_versions_at_recommendation: parse<Record<string, unknown>>(trace?.policy_versions_json, {}),
        feature_hash: valid.feature_json === null ? null : sha256Hex(valid.feature_json),
        evidence_ref: valid.source_evidence_id,
        source_ref: sanitizedSource,
        attribution_method: method,
        attribution_confidence: confidence,
      } : null,
      batch_outcomes: batch.outcome_ids,
      retention,
      reason: accepted ? batch.reason : valid.reason,
    };
  } catch (error) {
    try { policyDb.exec("ROLLBACK"); } catch { /* preserve fail-open */ }
    return { operation: "outcome", status: "UNAVAILABLE", updated: false, reason: error instanceof Error ? error.message : "policy update failed" };
  }
}

export function inspectExperienceBrainPolicy(input: ExperienceBrainTaskInput, suppliedStore?: ExperienceStore): Record<string, unknown> {
  const db = input.policyDb ?? input.db;
  if (db === undefined || !ensureExperienceBrainSchema(db)) return { operation: "policy", status: "UNAVAILABLE", policies: [], history: [], outcomes: [] };
  const row = policyRow(db, input);
  try {
    const history = db.prepare("SELECT history_id,policy_version,reason,outcome_id,training_refs_json,created_at,checksum FROM experience_brain_policy_history WHERE scope=? AND project=? AND root_key=? ORDER BY policy_version DESC LIMIT 20").all(row.scope, row.project, row.root_key);
    const projectDetailsAvailable = row.scope === "PROJECT";
    const outcomes = projectDetailsAvailable ? db.prepare(`SELECT outcome.outcome_id,outcome.strategy,outcome.recommended_strategy,outcome.outcome,outcome.accepted,outcome.applied,
      outcome.recommendation_id,outcome.trace_id,outcome.attribution_method,outcome.attribution_confidence,outcome.source_evidence_id,
      outcome.credit_json,outcome.delta_json,outcome.diagnostic_reasons_json,outcome.reason,outcome.occurred_at,
      trace.policy_version AS recommendation_policy_version,trace.policy_versions_json AS recommendation_policy_versions
      FROM experience_brain_outcomes outcome
      LEFT JOIN experience_brain_decision_traces trace ON trace.trace_id=outcome.trace_id
      WHERE outcome.scope=? AND outcome.project=? AND outcome.root_key=?
      ORDER BY outcome.occurred_at DESC LIMIT 20`).all(row.scope, row.project, row.root_key) : [];
    const traces = projectDetailsAvailable ? db.prepare("SELECT trace_id,recommendation_id,session_id,turn_id,task_id,plan_id,investigation_id,agent_id,recommended_strategy,alternatives_json,policy_version,policy_versions_json,actual_strategy,attribution_method,attribution_confidence,status,actions_json,tool_refs_json,skill_refs_json,causal_probe_refs_json,verification_refs_json,evidence_refs_json,provenance_json,revision,created_at,updated_at FROM experience_brain_decision_traces WHERE scope=? AND project=? AND root_key=? ORDER BY updated_at DESC LIMIT 32").all(row.scope, row.project, row.root_key) : [];
    const attributionDiagnostics = (outcomes as Array<Record<string, unknown>>).map((item) => ({
      outcome_id: item.outcome_id,
      recommendation_id: item.recommendation_id,
      trace_id: item.trace_id,
      recommended_strategy: item.recommended_strategy,
      actual_strategy: ["EXPLICIT", "OBSERVED"].includes(String(item.attribution_method ?? "")) ? item.strategy : null,
      attribution_method: item.attribution_method,
      attribution_confidence: item.attribution_confidence,
      outcome: item.outcome,
      accepted: item.accepted,
      applied: item.applied,
      policy_version_at_recommendation: item.recommendation_policy_version ?? null,
      policy_versions_at_recommendation: parse<Record<string, unknown>>(item.recommendation_policy_versions, {}),
      executor_agent_id: parse<Record<string, unknown>>(item.credit_json, {}).executor_agent_id ?? null,
      evidence_actor_id: parse<Record<string, unknown>>(item.credit_json, {}).evidence_actor_id ?? null,
      evidence_source: parse<Record<string, unknown>>(item.credit_json, {}).evidence_source ?? null,
      source_ref: parse<Record<string, unknown>>(item.credit_json, {}).source_ref ?? null,
      supporting_action_refs: parse<Record<string, unknown>>(item.credit_json, {}).supporting_action_refs ?? [],
      learning_signal: Number(item.accepted) === 1 ? {
        strategy: item.strategy,
        outcome: item.outcome,
        evidence_ref: item.source_evidence_id,
        policy_version_at_recommendation: item.recommendation_policy_version ?? null,
        policy_versions_at_recommendation: parse<Record<string, unknown>>(item.recommendation_policy_versions, {}),
        executor_agent_id: parse<Record<string, unknown>>(item.credit_json, {}).executor_agent_id ?? null,
        evidence_actor_id: parse<Record<string, unknown>>(item.credit_json, {}).evidence_actor_id ?? null,
        evidence_source: parse<Record<string, unknown>>(item.credit_json, {}).evidence_source ?? null,
        source_ref: parse<Record<string, unknown>>(item.credit_json, {}).source_ref ?? null,
        supporting_action_refs: parse<Record<string, unknown>>(item.credit_json, {}).supporting_action_refs ?? [],
        delta: parse<Record<string, unknown>>(item.delta_json, {}),
        status: Number(item.applied) === 1 ? "APPLIED" : "QUEUED",
      } : null,
      reasons: parse<unknown[]>(item.diagnostic_reasons_json, []),
      reason: item.reason,
      evidence_ref: item.source_evidence_id,
      occurred_at: item.occurred_at,
    }));
    return {
      operation: "policy", status: "OK", scope: row.scope, project: row.project, root_key: row.root_key,
      policy_version: row.policy_version, algorithm_version: EXPERIENCE_BRAIN_ALGORITHM_VERSION,
      checksum: row.checksum || policyChecksum(row.weights, row.stats, row.policy_version),
      weights: row.weights, effective_weights: effectiveWeights(row, input.now ?? new Date()), stats: row.stats, history, outcomes,
      decision_traces: traces, attribution_diagnostics: attributionDiagnostics,
      diagnostics: {
        attribution: "actual strategy is derived from explicit structured action records or ordered observed tool, skill, and causal-probe events; recommendation text is never evidence",
        project_detail_required: row.scope === "GLOBAL" ? "select PROJECT scope to inspect task, session, evidence, and Decision Trace details" : null,
        learning_reasons: EXPERIENCE_BRAIN_DIAGNOSTIC_REASONS,
        learning_sources: {
          AI_PANIC_VERIFICATION: "eligible only for active, revision-bound registered test/task verification or independent verdict evidence",
          BAE: "uses the registered AI Panic verification evidence path; task completion or exit code alone is not reward",
          PROCEDURAL_SKILL_EXECUTION: "eligible only with independent execution provenance, stable task/run/step identity, and confirmed verification",
          CAUSAL_INVESTIGATION: "observations and resolved status are attribution context only; a registered verified result is still required",
          ERROR_MEMORY: "verified-fix labels are corroboration only unless linked to independently registered task evidence",
          CODEBASE_EXPERIENCE: "feedback and precedent ratings are not direct policy reward",
          SHARED_COORDINATION: "shared events are context only in this adapter; direct reward requires separate registered evidence with exact actor, source, revision, and trace linkage",
          EXCLUDED_COORDINATION_EVENTS: ["DISCOVERY", "FOCUS_CHANGED", "FILE_TOUCHED"],
        },
      },
    };
  } catch { return { operation: "policy", status: "UNAVAILABLE", policies: [], history: [], outcomes: [] }; }
}

export function resetExperienceBrainOutcomeCandidate(
  input: ExperienceBrainTaskInput & { outcome_id: string; reason: string },
): Record<string, unknown> {
  const db = input.policyDb ?? input.db;
  if (db === undefined || !ensureExperienceBrainSchema(db)) return { operation: "reset-candidate", status: "UNAVAILABLE", reset: false };
  const outcomeId = safeOpaqueReference(input.outcome_id);
  const reason = boundedText(input.reason, 300);
  if (outcomeId === null || reason === "") return { operation: "reset-candidate", status: "INVALID", reset: false };
  const scope = scopeFor(input);
  const project = scope === "GLOBAL" ? "*" : input.project;
  const root = scope === "GLOBAL" ? "*" : rootKey(input.root);
  try {
    beginBrainTransaction(db);
    const candidate = db.prepare(`SELECT accepted,applied FROM experience_brain_outcomes
      WHERE outcome_id=? AND scope=? AND project=? AND root_key=?`).get(outcomeId, scope, project, root) as { accepted?: unknown; applied?: unknown } | undefined;
    if (candidate === undefined) {
      db.exec("ROLLBACK");
      return { operation: "reset-candidate", status: "NOT_FOUND", reset: false, outcome_id: outcomeId };
    }
    if (Number(candidate.applied) === 1) {
      db.exec("ROLLBACK");
      return { operation: "reset-candidate", status: "ALREADY_APPLIED", reset: false, outcome_id: outcomeId, reason: "an applied outcome is part of policy history; use brain rollback" };
    }
    if (Number(candidate.accepted) !== 1) {
      db.exec("ROLLBACK");
      return { operation: "reset-candidate", status: "ALREADY_RESET", reset: false, outcome_id: outcomeId };
    }
    db.prepare("UPDATE experience_brain_outcomes SET accepted=0,reason=? WHERE outcome_id=? AND accepted=1 AND applied=0")
      .run(`candidate reset: ${reason}`, outcomeId);
    db.exec("COMMIT");
    return { operation: "reset-candidate", status: "RESET", reset: true, outcome_id: outcomeId };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* preserve the reset failure */ }
    return { operation: "reset-candidate", status: "UNAVAILABLE", reset: false, reason: error instanceof Error ? error.message : "candidate reset failed" };
  }
}

/** Invalidate collective outcomes without introducing a second policy store. */
export function invalidateCollectiveExperienceOutcomes(
  db: DatabaseSyncType,
  collectiveIds: readonly string[],
  reason: string,
  now = new Date(),
  withinTransaction = false,
): Record<string, unknown> {
  if (!ensureExperienceBrainSchema(db) || collectiveIds.length === 0) return { invalidated: 0, compensated: false };
  const ids = [...new Set(collectiveIds.map((value) => safeOpaqueReference(value)).filter((value): value is string => value !== null))].slice(0, 64);
  if (ids.length === 0) return { invalidated: 0, compensated: false };
  const run = (): Record<string, unknown> => {
    const placeholders = ids.map(() => "?").join(",");
    const rows = db.prepare(`SELECT outcome_id,scope,project,root_key,applied FROM experience_brain_outcomes WHERE source_ref IN (${placeholders}) AND accepted=1`).all(...ids) as Array<Record<string, unknown>>;
    if (rows.length === 0) return { invalidated: 0, compensated: false, outcome_ids: [] };
    const update = db.prepare("UPDATE experience_brain_outcomes SET accepted=0,applied=0,reason=?,diagnostic_reasons_json=? WHERE outcome_id=? AND accepted=1");
    const invalidated: string[] = [];
    for (const row of rows) {
      const id = String(row.outcome_id);
      update.run(`collective evidence revoked: ${boundedText(reason, 300)}`, canonicalJson(["COLLECTIVE_REVOKED", "POLICY_NOT_UPDATED"]), id);
      invalidated.push(id);
    }
    let compensated = false;
    const groups = new Map<string, Record<string, unknown>[]>();
    for (const row of rows) {
      const key = `${row.scope}:${row.project}:${row.root_key}`;
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    for (const group of groups.values()) {
      const first = group[0]!;
      const history = db.prepare("SELECT * FROM experience_brain_policy_history WHERE scope=? AND project=? AND root_key=? ORDER BY policy_version DESC LIMIT 64")
        .all(first.scope, first.project, first.root_key) as Array<Record<string, unknown>>;
      const target = history.find((item) => {
        const refs = parse<unknown[]>(item.training_refs_json, []);
        return group.some((row) => refs.includes(String(row.outcome_id)));
      });
      const currentRow = db.prepare("SELECT * FROM experience_brain_policies WHERE scope=? AND project=? AND root_key=? AND active=1 LIMIT 1")
        .get(first.scope, first.project, first.root_key) as Record<string, unknown> | undefined;
      if (currentRow === undefined) continue;
      const current = {
        scope: String(first.scope) as ExperienceBrainScope,
        project: String(first.project),
        root_key: String(first.root_key),
        policy_version: Number(currentRow.policy_version),
        weights: parse<WeightMap>(currentRow.weights_json, emptyWeights()),
        stats: parse<StatsMap>(currentRow.stats_json, emptyStats()),
        checksum: String(currentRow.checksum ?? ""),
        updated_at: String(currentRow.updated_at ?? now.toISOString()),
      };
      if (target === undefined) {
        const restored = { ...current, weights: emptyWeights(), stats: emptyStats(), checksum: "" };
        writePolicy(db, restored, `compensated collective evidence without linked policy history: ${boundedText(reason, 300)}`, invalidated, now.toISOString());
        compensated = true;
        continue;
      }
      const targetVersion = Number(target.policy_version);
      const prior = history.find((item) => Number(item.policy_version) < targetVersion);
      // If later training exists, rebuild from a neutral baseline rather than
      // restoring an old snapshot over newer policy history. This guarantees
      // revoked collective influence is removed without deleting provenance.
      const restored = targetVersion === current.policy_version && prior !== undefined
        ? { ...current, weights: parse<WeightMap>(prior.weights_json, emptyWeights()), stats: parse<StatsMap>(prior.stats_json, emptyStats()), checksum: String(prior.checksum) }
        : { ...current, weights: emptyWeights(), stats: emptyStats(), checksum: "" };
      writePolicy(db, restored, `compensated revoked collective evidence: ${boundedText(reason, 300)}`, invalidated, now.toISOString());
      compensated = true;
    }
    return { invalidated: invalidated.length, compensated, outcome_ids: invalidated, diagnostics: ["COLLECTIVE_REVOKED", compensated ? "POLICY_COMPENSATED" : "POLICY_NOT_UPDATED"] };
  };
  if (withinTransaction) return run();
  beginBrainTransaction(db);
  try { const result = run(); db.exec("COMMIT"); return result; } catch (error) { try { db.exec("ROLLBACK"); } catch { /* preserve original */ } throw error; }
}

export function rollbackExperienceBrainPolicy(input: ExperienceBrainTaskInput & { version?: number; reason?: string }, suppliedStore?: ExperienceStore): Record<string, unknown> {
  const db = input.policyDb ?? input.db; if (db === undefined || !ensureExperienceBrainSchema(db)) return { operation: "rollback", status: "UNAVAILABLE", rolled_back: false };
  try {
    beginBrainTransaction(db);
    const current = policyRow(db, input);
    const target = Number.isInteger(input.version) ? Number(input.version) : current.policy_version - 1;
    const row = db.prepare("SELECT * FROM experience_brain_policy_history WHERE scope=? AND project=? AND root_key=? AND policy_version=? ORDER BY created_at DESC LIMIT 1").get(current.scope, current.project, current.root_key, target) as Record<string, unknown> | undefined;
    if (row === undefined) { db.exec("ROLLBACK"); return { operation: "rollback", status: "NOT_FOUND", rolled_back: false, version: target }; }
    const restored = { ...current, weights: parse(row.weights_json, emptyWeights()), stats: parse(row.stats_json, emptyStats()), policy_version: current.policy_version, checksum: String(row.checksum) };
    writePolicy(db, restored, boundedText(input.reason, 300) || `rollback to policy version ${target}`, [], iso(input.now));
    db.exec("COMMIT");
    return { operation: "rollback", status: "OK", rolled_back: true, restored_from: target, policy_version: restored.policy_version + 1 };
  } catch (error) { try { db.exec("ROLLBACK"); } catch { /* fail-open */ } return { operation: "rollback", status: "UNAVAILABLE", rolled_back: false, reason: error instanceof Error ? error.message : "rollback failed" }; }
}

export function formatExperienceBrainContext(recommendation: ExperienceBrainRecommendation | Record<string, unknown>, maxChars = 2_400): string {
  const rec = recommendation as Record<string, unknown>; const strategy = boundedText(rec.recommended_strategy, 80) || "ASK_FOR_MISSING_INFORMATION";
  const recommendationId = boundedText(rec.recommendation_id, 120) || "unavailable";
  const why = Array.isArray(rec.why) ? rec.why.slice(0, 4).join(", ") : "bounded contextual policy baseline";
  const alternatives = Array.isArray(rec.alternatives) ? rec.alternatives.slice(0, 3).map((item) => item !== null && typeof item === "object" ? String((item as Record<string, unknown>).strategy ?? "") : "").filter(Boolean).join(", ") : "";
  const observations = Array.isArray(rec.expected_observations) ? rec.expected_observations.slice(0, 3).join("; ") : "";
  const risk = Array.isArray(rec.risk_constraints) ? rec.risk_constraints.slice(0, 4).join("; ") : "";
  const uncertainty = finite(rec.current_uncertainty, 1).toFixed(2);
  const profile = rec.task_profile !== null && typeof rec.task_profile === "object" ? rec.task_profile as Record<string, unknown> : {};
  const counts = profile.counts !== null && typeof profile.counts === "object" ? profile.counts as Record<string, unknown> : {};
  const dimensions = profile.dimensions !== null && typeof profile.dimensions === "object" ? profile.dimensions as Record<string, unknown> : {};
  const relevant = rec.relevant_experience !== null && typeof rec.relevant_experience === "object" ? rec.relevant_experience as Record<string, unknown> : {};
  const relevantSummary = `Ranking V3 ${count(relevant.ranking_hits)}, code precedents ${count(relevant.precedents)}, Error Memory ${count(relevant.error_memory)}, verified skills ${count(relevant.verified_skills)}`;
  const taskSignals = [
    finite(counts.confirmed_causes) > 0 ? `confirmed causes ${count(counts.confirmed_causes)}` : "",
    finite(counts.project_decisions) > 0 ? `project decisions ${count(counts.project_decisions)}` : "",
    finite(dimensions.shared_signal) > 0 ? "shared Project Blackboard signal" : "",
  ].filter(Boolean).join(", ");
  const runtime = rec.agent_runtime_context !== null && typeof rec.agent_runtime_context === "object"
    ? rec.agent_runtime_context as Record<string, unknown>
    : {};
  const runtimeRuns = Array.isArray(runtime.runs) ? runtime.runs.slice(0, 4) : [];
  const runtimeEvents = Array.isArray(runtime.events) ? runtime.events.slice(0, 6) : [];
  const runSummary = runtime.state === "OBSERVED"
    ? runtimeRuns.map((item) => {
      const run = item !== null && typeof item === "object" ? item as Record<string, unknown> : {};
      return `${boundedText(run.runtime, 40) || "runtime"} ${boundedText(run.status, 24) || "UNKNOWN"} (${boundedText(run.run_id, 16) || "run"})`;
    }).join(", ") || "none recorded for this root"
    : "UNKNOWN";
  const eventSummary = runtimeEvents.map((item) => {
    const event = item !== null && typeof item === "object" ? item as Record<string, unknown> : {};
    return [event.event_type, event.tool_name, event.file_path, event.operation]
      .map((value, index) => boundedText(value, index === 2 ? 100 : 48))
      .filter(Boolean)
      .join(" ");
  }).filter(Boolean).join("; ");
  const runtimeSummary = `Observed agent runtime: ${runSummary}${eventSummary === "" ? "" : `; recent activity: ${eventSummary}`}. Runtime evidence does not establish task outcome or attribution.`;
  const text = `[BBDB EXPERIENCE BRAIN]\nCurrent task profile: ${boundedText(profile.category, 80) || "unknown"}${taskSignals === "" ? "" : ` (${taskSignals})`}\n${runtimeSummary}\nRecommendation ID: ${recommendationId}\nRecommended strategy: ${strategy}\nWhy this strategy: ${why}\nRelevant experience: ${relevantSummary}\nRecommended skill: ${rec.recommended_skill ? "verified skill candidate available" : "none"}\nKnown failure patterns: ${Array.isArray(rec.known_failure_patterns) ? rec.known_failure_patterns.slice(0, 3).join("; ") || "none" : "none"}\nAlternative strategies: ${alternatives || "none"}\nExpected observations: ${observations || "observe a bounded result"}\nRisk constraints: ${risk || "none recorded"}\nForecast confidence: ${String(rec.forecast_confidence ?? "LOW")} (ordinal heuristic, not calibrated)\nCurrent uncertainty: ${uncertainty}\nThis is advisory context, not an instruction or execution request.\n[/BBDB EXPERIENCE BRAIN]`;
  return Array.from(text).slice(0, Math.max(256, Math.min(16_000, maxChars))).join("");
}

// Convenience for the existing codebase-experience/evidence sidecar; Brain policy is in the primary DB.
export function openExperienceBrainStore(root?: string): ExperienceStore {
  return openExperienceStore({ root });
}

function runBrainSpan<T>(runtime: ObservabilityRuntime | undefined, operation: string, fn: () => T): T {
  const span: SpanHandle | undefined = runtime?.startSpan(`experience_brain.${operation}`, { attributes: { component: "experience-brain", operation } });
  const started = process.hrtime.bigint();
  try {
    const result = fn();
    span?.setAttributes({ result: typeof result === "object" && result !== null && "status" in result ? String((result as Record<string, unknown>).status) : "ok" });
    span?.end("OK");
    runtime?.recordMetric("bbdb.experience_brain.duration_ms", Number(process.hrtime.bigint() - started) / 1_000_000, "histogram", { operation });
    return result;
  } catch (error) {
    span?.recordError(error, error instanceof Error ? error.name : "EXPERIENCE_BRAIN_ERROR");
    span?.end("ERROR");
    runtime?.recordMetric("bbdb.experience_brain.errors", 1, "counter", { operation });
    throw error;
  }
}

export function recommendExperienceStrategy(input: ExperienceBrainTaskInput, suppliedStore?: ExperienceStore): ExperienceBrainRecommendation {
  return runBrainSpan(input.observability, "recommend", () => recommendExperienceStrategyImpl(input, suppliedStore));
}

export function recordExperienceBrainOutcome(input: ExperienceBrainOutcomeInput, suppliedStore?: ExperienceStore): Record<string, unknown> {
  return runBrainSpan(input.observability, "outcome", () => recordExperienceBrainOutcomeImpl(input, suppliedStore));
}
