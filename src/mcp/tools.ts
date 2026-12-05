/**
 * The public MCP tools: their model-visible JSON Schemas and their handlers
 * (SPEC.md §6, §7).
 *
 * Three rules shape this module.
 *
 * 1. Session attribution is NOT a model-visible argument. Memory tools may
 *    receive a caller supplied host label through request metadata. Legacy
 *    workspace coordination uses the server-bound coordinationSessionId; the
 *    opt-in control plane has a separate metadata attribution fallback.
 *    `project` is a
 *    declared argument of `memory_search` and `memory_save` (SPEC.md §6 lists it)
 *    and defaults to the project of the calling session; on `memory_snapshot` it
 *    is server-derived, so supplying it is refused rather than overridden and a
 *    caller can never believe it chose a project it did not.
 * 2. The declared schema is enforced, not just advertised. Every schema declares
 *    `additionalProperties: false` and every handler rejects an argument it does
 *    not declare, naming the offending key. Silently dropping an argument would
 *    let the model believe it stored something the store never received, which is
 *    the failure SPEC 9 item 15 forbids. The whitelist is read from the
 *    very `inputSchema` the model is shown, so the two cannot drift. `meta` is
 *    the one declared exception: its schema says `additionalProperties: true`, so
 *    annotations inside it stay open.
 * 3. Nothing here can fail as a JSON-RPC error. Every rejection - a bad
 *    argument, a storage rejection, an unexpected crash - becomes a tool result
 *    with `isError: true`, because SPEC 9 item 15 requires a failed
 *    memory operation to be visible as a failed memory operation rather than as
 *    a broken MCP connection, which would read as a crashed server.
 * 4. Descriptions are NOT written here. The one-line tool descriptions come from
 *    `TOOL_DESCRIPTIONS` in src/core/text.ts so the MCP layer and the skills
 *    cannot drift; property-level constraints are expressed structurally
 *    (enum / minimum / maximum / required) instead of as invented prose.
 *
 * All storage work is delegated to src/core. This module only translates between
 * JSON and the core API.
 */

import { createHash } from "node:crypto";
import { basename, resolve as resolvePath } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { ObservabilityRecorder } from "../core/observability.ts";
import type { ObservabilityRuntime, SpanHandle } from "../core/observability-runtime.ts";
import type { RuntimeTraceRecorder } from "../core/runtime-trace.ts";
import type { RuntimeProvenanceEnvelope } from "../core/runtime-provenance.ts";
import { openCoordinationStore, type CoordinationStore } from "../core/coordination-store.ts";
import { openCoordinationPlaneStore, type CoordinationPlaneStore } from "../core/coordination-plane-store.ts";
import {
  createCoordinationTask,
  deriveCoordinationProjectIdentity,
  finishCoordinationSession,
  getCoordinationSession,
  getCoordinationSnapshot,
  getCoordinationTaskForScope,
  heartbeatCoordinationSession,
  listCoordinationSessions,
  listCoordinationTasks,
  publishCoordinationWarning,
  readCoordinationEvents,
  registerCoordinationSession,
  updateCoordinationSession,
  updateCoordinationTask,
} from "../core/coordination-control-plane.ts";

import { BlackBirdError, fail } from "../core/store.ts";
import { ALLOWED_EVIDENCE_KINDS, DEFAULT_STATUS, RECORD_STATUSES } from "../core/evidence.ts";
import {
  ENGINEERING_INVARIANT_CONFLICT_POLICY,
  ENGINEERING_INVARIANTS_VERSION,
  currentInvariantContext,
  getEngineeringInvariant,
  listEngineeringInvariants,
} from "../core/engineering-invariants.ts";
// R3c. `normalizeLimit` stays the gate on `limit`: it owns v1's LIMIT_INVALID and
// the 1..20 clamp, and `retrieve`'s own clampBudget is not allowed to become a
// second, quieter answer to the same argument.
import {
  DIRECT_SAVE_KINDS,
  RECORD_KINDS,
  SEARCH_SCOPES,
  getRecord,
  normalizeLimit,
  saveRecord,
  type SearchHit,
  type SearchScope,
} from "../core/records.ts";
import {
  ERROR_MEMORY_OPERATIONS,
  confirmErrorMemory,
  contestErrorMemory,
  getErrorMemory,
  saveErrorMemory,
  searchErrorMemory,
  supersedeErrorMemory,
  updateErrorMemory,
} from "../core/error-memory.ts";
import {
  LIFECYCLE_OPERATIONS,
  archiveRecord,
  mergeRecords,
  readLifecycle,
  reinforceRecord,
  retractRecord,
  supersedeRecord,
  type LifecycleOperation,
} from "../core/lifecycle.ts";
import { SOURCE_TYPES } from "../core/cluster-meta.ts";
import {
  findCodebaseRelatedTests,
  findCodebaseSymbol,
  getCodebaseFile,
  getCodebaseMapStats,
  analyzeCodebaseImpact,
  refreshCodebaseMap,
  resolveCodebaseMapRoot,
  searchCodebaseMap,
  type CodebaseRefreshCommit,
} from "../core/codebase-map.ts";
import { currentCodebaseMapIdentity } from "../core/context-compiler.ts";
import {
  EXPERIENCE_EVIDENCE_LEVELS,
  EXPERIENCE_OPERATIONS,
  EXPERIENCE_OUTCOMES,
  EXPERIENCE_REACTIONS,
  EXPERIENCE_SOURCE_TYPES,
  getExperience,
  getExperienceStats,
  openExperienceStore,
  prepareExperience,
  recordExperienceFeedback,
  searchExperience,
  type ExperienceStore,
} from "../core/experience.ts";
import {
  EXPERIENCE_SKILL_APPLICATIONS,
  EXPERIENCE_SKILL_OUTCOMES,
  DEFAULT_SKILL_VERIFICATION_MAX_AGE_DAYS,
  MAX_SKILL_VERIFICATION_AGE_DAYS,
  correctExperienceSkillFeedback,
  composeExperienceSkills,
  deprecateExperienceSkill,
  evaluateExperienceSkill,
  experienceSkillAcceptanceText,
  experienceSkillTaskClassesFromAnalysis,
  experienceSkillStats,
  experienceTaskLogicalKey,
  experienceTaskFingerprint,
  extractExperienceSkillCandidates,
  getExperienceSkillForEvaluation,
  getExperienceSkill,
  recordExperienceSkillFeedback,
  searchVerifiedExperienceSkills,
} from "../core/experience-skills.ts";
import {
  EXPERIENCE_BRAIN_STRATEGIES,
  formatExperienceBrainContext,
  inspectExperienceBrainPolicy,
  recommendExperienceStrategy,
  recordExperienceBrainObservation,
  recordExperienceBrainOutcome,
  bridgeExperienceBrainEvidence,
  rollbackExperienceBrainPolicy,
  type ExperienceBrainScope,
} from "../core/experience-brain.ts";
import { hasTemporalKnowledgeSchema } from "../core/temporal-knowledge.ts";
import { projectCodebaseMapRefresh, projectMemoryRecordEvent, projectErrorMemoryObserved, projectExperienceObservation } from "../core/temporal-projectors.ts";
import {
  bridgeCollectiveExperienceLearning,
  collectiveExperienceContext,
  collectiveExperienceLearningSignals,
  fuseCollectiveEvidence,
  ingestCollectiveCoordinationEvent,
  inspectCollectiveExperience,
  retractCollectiveExperience,
} from "../core/collective-experience.ts";
const EXPERIENCE_BRAIN_OUTCOMES = Object.freeze(["PASS", "FAIL", "PARTIAL", "INCONCLUSIVE", "BLOCKED", "UNVERIFIED", "NOT_MEASURED", "CLAIMED"] as const);
const EXPERIENCE_BRAIN_OPERATIONS = Object.freeze(["brain_recommend", "brain_observe", "brain_outcome", "brain_policy", "brain_rollback", "collective_ingest", "collective_fuse", "collective_inspect", "collective_context", "collective_learning", "collective_retract", "collective_bridge"] as const);
// R3c. THE 2.0 READ PATH. `searchRecords` is deliberately no longer imported: it
// stays exported from records.ts as the v1 reference oracle, and the unit suites
// diff 2.0 against it. The MCP layer reads through `retrieve`.
import { retrieve, type RetrievalHit, type RetrievalParams } from "../core/retrieval.ts";
import { recordSearch, type SearchTelemetryEntry } from "../core/telemetry.ts";
import { findConflicts, type ConflictInput, type ConflictPair } from "../core/conflict.ts";
import {
  AI_PANIC_OPERATIONS,
  AI_PANIC_CONTEXT_SOURCES_MAX_BYTES,
  GATE_STATUSES,
  TASK_STATUSES,
  appendLedgerRecord,
  analyzePrompt,
  cancelTask,
  claimTask,
  compilePlanContext,
  contextComponentStats,
  createPlan,
  dispatchTask,
  evidenceComponentStats,
  finalizePlan,
  getAgentProfile,
  getGate,
  getPlan,
  invalidateLedgerRecord,
  integrateTask,
  listExecutionEventRecords,
  listLedgerRecords,
  orchestrationForPlan,
  outcomeAnalytics,
  openAiPanicStore,
  protocolInfo,
  readContext,
  readLedgerRecord,
  recordVerdict,
  reconcileTask,
  recoverTasks,
  reportProgress,
  revisePlan,
  saveAnalysis,
  stats as aiPanicStats,
  submitResult,
  verifyTask,
  validateProtocol,
  verifyLedgerRecord,
  type AiPanicStore,
  type GateStatus,
  type TaskStatus,
} from "../core/ai-panic.ts";
import {
  acceptHandoff,
  acquireAdvisoryClaim,
  advisoryConflicts,
  completeHandoff,
  declineHandoff,
  deriveWorkspaceIdentity,
  endPresence,
  inspectAdvisoryClaims,
  listCoordinationEvents,
  listHandoffs,
  listPresence,
  offerHandoff,
  publishCoordinationEvent,
  registerPresence,
  releaseAdvisoryClaim,
  renewAdvisoryClaim,
  returnHandoff,
  touchPresence,
  WORKSPACE_EVENT_TYPES,
} from "../core/workspace-coordination.ts";
import { EVIDENCE_CATEGORIES, EVIDENCE_STATUSES, type EvidenceStatus } from "../core/evidence-ledger.ts";
import { PROTOCOL_CONTRACT_TYPES } from "../core/universal-protocol.ts";
// R3c-I2 (E4). Only `promoteCandidates` is needed here now: snapshot mining moved
// into `createSnapshot`. The other two names are deliberately NOT kept as unused
// imports - an import that exists only for a reader's benefit is a second place for
// the wiring to be re-broken.
import { promoteCandidates } from "../core/candidates.ts";
// MIN_CONTEXT_CHARS_PER_RECORD is named in the `max_chars` comment below but
// deliberately NOT imported: nothing here reads it, and an import that exists
// only to be mentioned in prose is a second place for the constant to be renamed.
import { DEFAULT_CONTEXT_BUDGET, SCORING_POLICY } from "../core/policy.ts";
import {
  REQUIRED_SNAPSHOT_FIELDS,
  SNAPSHOT_EVIDENCE_KEYS,
  SNAPSHOT_LIST_FIELDS,
  SNAPSHOT_TEXT_FIELDS,
  createSnapshot,
} from "../core/snapshot.ts";
import {
  EXCERPT_MAX_CHARS,
  SEARCH_LIMIT_DEFAULT,
  SEARCH_LIMIT_MAX,
  TITLE_MAX_CHARS,
  TOOL_DESCRIPTIONS,
  charCount,
  isPlainObject,
  type ToolName,
} from "../core/text.ts";

/* -------------------------------------------------------------------------- */
/* Names, enums, and the derivation of server-side fields                     */
/* -------------------------------------------------------------------------- */

/** The public memory tools, in their advertised order. */
export const TOOL_NAMES = [
  "memory_search",
  "memory_get",
  "memory_save",
  "memory_snapshot",
  "memory_lifecycle",
  "codebase_map",
  "error_memory",
  "engineering_invariants",
  "codebase_experience",
  "ai_panic",
  "coordination",
] as const satisfies readonly ToolName[];

export const CODEBASE_MAP_OPERATIONS = ["search", "file", "symbol", "related_tests", "refresh", "stats", "impact"] as const;
export const COORDINATION_TOOL_OPERATIONS = [
  "register_session", "list_sessions", "get_session", "set_status", "set_task", "set_blockers",
  "heartbeat", "finish_session", "create_task", "list_tasks", "get_task", "update_task", "events",
  "snapshot", "warning",
] as const;

/** Env var that overrides the derived project name; injectable for tests. */
export const PROJECT_ENV_VAR = "BLACKBIRD_PROJECT";

/**
 * Project of the calling session (SPEC.md §6: "project defaults to the project
 * of the calling session").
 *
 * Over stdio there is no per-request project, so the project of the session is
 * the working directory the server was started in - `.opencode/opencode.jsonc`
 * starts it with `cwd: "."`. `BLACKBIRD_PROJECT` overrides that for the cases
 * where a directory name is not the project name (or when cwd is `/`).
 */
export function deriveProject(
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
): string {
  const configured = env[PROJECT_ENV_VAR];
  if (typeof configured === "string" && configured.trim() !== "") return configured.trim();
  const absolute = resolvePath(cwd);
  const base = basename(absolute);
  return base === "" ? absolute : base;
}

/**
 * Statuses a caller may set. `SUPERSEDED` is deliberately absent: SPEC.md §7
 * says it is set only by the supersede operation, never by a caller, so it is
 * not advertised either.
 */
export const SETTABLE_STATUSES: readonly string[] = RECORD_STATUSES.filter((status) => status !== "SUPERSEDED");

/** The §4 snapshot fields a caller supplies; the rest are server-derived. */
export const SNAPSHOT_CALLER_FIELDS: readonly string[] = [
  ...SNAPSHOT_TEXT_FIELDS,
  ...SNAPSHOT_LIST_FIELDS,
  "evidence",
];

/**
 * §4 fields the server fills in (`timestamp`, `project`, `session_id`).
 * Computed from the core's own required-field list, so if SPEC.md §4 ever gains
 * or loses a field this follows automatically and the test that asserts their
 * absence from the schema keeps asserting the right thing.
 */
export const SERVER_DERIVED_SNAPSHOT_FIELDS: readonly string[] = REQUIRED_SNAPSHOT_FIELDS.filter(
  (field) => !SNAPSHOT_CALLER_FIELDS.includes(field),
);

/**
 * Field names that must never appear in ANY model-visible schema.
 *
 * `project` is deliberately absent: SPEC.md §6 lists it as an argument of
 * `memory_search` and `memory_save` (it merely defaults to the derived project),
 * so it is model-visible on those two and derived-only on `memory_snapshot`,
 * where it is covered by SERVER_DERIVED_SNAPSHOT_FIELDS instead.
 */
export const SERVER_DERIVED_FIELD_NAMES: readonly string[] = [
  "session_id",
  "sessionId",
  "ai.opencode/sessionID",
  "_meta",
  "timestamp",
];

/* -------------------------------------------------------------------------- */
/* Tool result shape (MCP `tools/call` result)                                */
/* -------------------------------------------------------------------------- */

export interface TextContent {
  type: "text";
  text: string;
}

export interface ToolResult {
  content: TextContent[];
  /** True when the operation was refused or failed. Never a JSON-RPC error. */
  isError?: boolean;
  structuredContent?: unknown;
}

/**
 * Durable one-way Experience Brain -> Memory Brain publication. The callback
 * is host-owned: model supplied project/session values are never used to
 * authorize publication. It only enqueues a bounded outcome event; delivery
 * is handled by the existing Memory outbox lifecycle.
 */
export interface ExperienceMemoryPublishInput {
  readonly project: string;
  readonly root: string;
  readonly session: string;
  readonly outcome: Readonly<Record<string, unknown>>;
  readonly evidenceRefs: readonly string[];
}

export interface ExperienceMemoryPublishResult {
  readonly status: "ENQUEUED" | "DUPLICATE" | "DISABLED" | "UNATTRIBUTED" | "FAILED";
  readonly eventId?: string;
  readonly reason?: string;
}

export type ExperienceMemoryPublisher = (input: ExperienceMemoryPublishInput) => ExperienceMemoryPublishResult;

export interface ToolContext {
  /**
   * The open SQLite handle, obtained lazily. It is a function, not a value, so
   * that an unavailable store becomes an `isError` tool result (caught by the
   * same boundary as everything else) instead of a protocol error.
   */
  db: () => DatabaseSync;
  /** Caller supplied host attribution from MCP metadata; not an authorization identity. */
  sessionId: string | null;
  /** Server-bound identity retained for legacy AI Panic coordination. */
  coordinationSessionId?: string | null | undefined;
  /** Host-authenticated session identity used for durable brain exchange. */
  trustedHostSessionId?: string | null | undefined;
  /** Attribution identity for the opt-in control plane; never execution proof. */
  coordinationPlaneSessionId?: string | null | undefined;
  /** Server-derived workspace root used by coordination operations. */
  root?: string | undefined;
  /** JSON-RPC request id, when this call came through the request/response transport. */
  requestId?: string | number | null | undefined;
  /** Result of deriveProject(); used when the caller omits `project`. */
  defaultProject: string;
  /** Host opt-in for projecting into Temporal Knowledge in the primary database. */
  temporalProjectionEnabled?: boolean | undefined;
  /** Diagnostics sink. Defaults to stderr - never stdout (SPEC.md / TASK.md). */
  log?: ((line: string) => void) | undefined;
  /** Clock, injectable so a test can pin the derived `timestamp`. */
  now?: (() => Date) | undefined;
  /**
   * R3c. Where one search is recorded (TASK.md §20/§21). Defaults to
   * `recordSearch`, which is what the server gets.
   *
   * It is a FUNCTION and not a direct call for the same reason `db` is: a sink
   * that cannot be substituted cannot be proven harmless. `recordSearch` swallows
   * its own failures, which is correct but also invisible from outside - so this
   * hook exists to let a test hand `handleSearch` a sink that throws outright and
   * assert the hits still come back. That is the MCP-level proof R3a could not
   * give from the unit layer.
   */
  telemetry?: ((db: DatabaseSync, entry: SearchTelemetryEntry) => void) | undefined;
  /** Optional separate local observer. Its failures are never request failures. */
  observability?: ObservabilityRecorder | undefined;
  /** Optional OpenTelemetry-shaped runtime observer; disabled by default. */
  runtimeObservability?: ObservabilityRuntime | undefined;
  /** Primary-database runtime trace recorder, or a lazy getter. */
  runtimeTrace?: RuntimeTraceRecorder | (() => RuntimeTraceRecorder | undefined) | undefined;
  /** Optional turn/tool correlation supplied by a trusted host adapter. */
  turnId?: string | null | undefined;
  toolUseId?: string | null | undefined;
  traceId?: string | null | undefined;
  traceparent?: string | null | undefined;
  /** Server-created provenance; client metadata is only host-reported attribution. */
  provenance?: RuntimeProvenanceEnvelope | null | undefined;
  /** Resolve the actual opened primary database identity after lazy open. */
  databaseIdentity?: (() => string | null) | undefined;
  /** Separate experience store; never the primary memory database. */
  experienceStore?: ExperienceStore | ((root?: string) => ExperienceStore) | undefined;
  /** Separate AI Panic control-state store; never the primary memory database. */
  aiPanicStore?: AiPanicStore | ((project?: string) => AiPanicStore) | undefined;
  /** Optional durable Experience -> Memory publisher owned by the host server. */
  experienceMemory?: ExperienceMemoryPublisher | undefined;
  /** Legacy primary database handle used by AI Panic coordination operations. */
  coordinationStore?: CoordinationStore | (() => CoordinationStore) | undefined;
  /** Opt-in sidecar handle used by the Coordination Control Plane MCP tool. */
  coordinationPlaneStore?: CoordinationPlaneStore | (() => CoordinationPlaneStore) | undefined;
}

/* -------------------------------------------------------------------------- */
/* Schemas                                                                    */
/* -------------------------------------------------------------------------- */

export type JsonSchema = Record<string, unknown>;

export interface McpToolDefinition {
  name: ToolName;
  description: string;
  inputSchema: JsonSchema;
}

const ARRAY_OF_STRING: JsonSchema = { type: "array", items: { type: "string" } };

const META_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    // Declared so that `status: "PROVEN"` is answerable from the schema alone:
    // evidence_kind lives inside meta (SPEC.md §7) and is not a top-level
    // argument. The enum is the closed allowlist from evidence.ts.
    evidence_kind: { type: "string", enum: [...ALLOWED_EVIDENCE_KINDS] },
  },
  additionalProperties: true,
};

function snapshotSchema(): JsonSchema {
  const properties: JsonSchema = {
    objective: { type: "string", minLength: 1, maxLength: TITLE_MAX_CHARS },
    current_state: { type: "string", minLength: 1 },
    next_action: { type: "string", minLength: 1 },
    evidence: {
      type: "array",
      items: {
        type: "object",
        properties: {
          claim: { type: "string", minLength: 1 },
          status: { type: "string", enum: [...SETTABLE_STATUSES] },
          evidence: { type: "string", minLength: 1 },
          at: { type: "string", format: "date-time" },
        },
        required: [...SNAPSHOT_EVIDENCE_KEYS],
        additionalProperties: false,
      },
    },
  };
  for (const field of SNAPSHOT_LIST_FIELDS) properties[field] = { ...ARRAY_OF_STRING };
  return {
    type: "object",
    properties,
    required: [...SNAPSHOT_CALLER_FIELDS],
    additionalProperties: false,
  };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
  }
  return value;
}

/**
 * The tool definitions. `TOOL_DESCRIPTIONS` supplies every description;
 * nothing here is invented.
 */
export const MCP_TOOLS: readonly McpToolDefinition[] = deepFreeze(
  [
    {
      name: "memory_search",
      description: TOOL_DESCRIPTIONS.memory_search,
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 1 },
          project: { type: "string", minLength: 1 },
          kind: { type: "string", enum: [...RECORD_KINDS] },
          limit: { type: "integer", minimum: 1, maximum: SEARCH_LIMIT_MAX, default: SEARCH_LIMIT_DEFAULT },
          include_superseded: { type: "boolean", default: false },
          include_history: { type: "boolean", default: false },
          scope: { type: "string", enum: [...SEARCH_SCOPES], default: "project" },
          // R3c, TASK.md §8. All three are OPTIONAL with the policy default, and
          // all three are clamped by policy.ts rather than by this schema: the
          // schema says which values may be SENT, the policy decides which are
          // USED. In particular `max_chars` declares minimum 1 even though a
          // budget below MIN_CONTEXT_CHARS_PER_RECORD is raised to one record's
          // worth - silently returning a different number than was asked for is
          // exactly what the policy is there to prevent, and the schema is not
          // the place to restate a policy constant.
          max_chars: { type: "integer", minimum: 1, default: DEFAULT_CONTEXT_BUDGET.maxChars },
          max_tokens: { type: "integer", minimum: 1 },
          view: { type: "string", enum: ["full", "compact"], default: "full" },
          pool_size: {
            type: "integer",
            minimum: SCORING_POLICY.pool.min,
            maximum: SCORING_POLICY.pool.max,
            default: SCORING_POLICY.pool.default,
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
    {
      name: "memory_get",
      description: TOOL_DESCRIPTIONS.memory_get,
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", minLength: 1 },
        },
        required: ["id"],
        additionalProperties: false,
      },
    },
    {
      name: "memory_save",
      description: TOOL_DESCRIPTIONS.memory_save,
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string", minLength: 1, maxLength: TITLE_MAX_CHARS },
          body: { type: "string", minLength: 1 },
          kind: { type: "string", enum: [...DIRECT_SAVE_KINDS] },
          project: { type: "string", minLength: 1 },
          status: { type: "string", enum: [...SETTABLE_STATUSES], default: DEFAULT_STATUS },
          evidence: { type: "string", minLength: 1 },
          supersedes: { type: "string", minLength: 1 },
          meta: META_SCHEMA,
        },
        required: ["title", "body", "kind"],
        additionalProperties: false,
      },
    },
    {
      name: "memory_snapshot",
      description: TOOL_DESCRIPTIONS.memory_snapshot,
      inputSchema: snapshotSchema(),
    },
    {
      name: "memory_lifecycle",
      description: TOOL_DESCRIPTIONS.memory_lifecycle,
      inputSchema: {
        type: "object",
        properties: {
          operation: { type: "string", enum: [...LIFECYCLE_OPERATIONS] },
          record_id: { type: "string", minLength: 1 },
          related_record_id: { type: "string", minLength: 1 },
          canonical_id: { type: "string", minLength: 1 },
          duplicate_id: { type: "string", minLength: 1 },
          reason: { type: "string", minLength: 1, maxLength: 2000 },
          source_type: { type: "string", enum: [...SOURCE_TYPES] },
          source_ref: { type: "string" },
          verified_at: { type: "string", format: "date-time" },
          evidence_strength: { type: "number", minimum: 0, exclusiveMaximum: 1 },
          title: { type: "string", minLength: 1, maxLength: TITLE_MAX_CHARS },
          body: { type: "string", minLength: 1 },
          kind: { type: "string", enum: [...DIRECT_SAVE_KINDS] },
          project: { type: "string", minLength: 1 },
          status: { type: "string", enum: [...SETTABLE_STATUSES], default: DEFAULT_STATUS },
          evidence: { type: "string", minLength: 1 },
          meta: META_SCHEMA,
        },
        required: ["operation", "record_id"],
        additionalProperties: false,
      },
    },
    {
      name: "codebase_map",
      description: TOOL_DESCRIPTIONS.codebase_map,
      inputSchema: {
        type: "object",
        properties: {
          operation: { type: "string", enum: [...CODEBASE_MAP_OPERATIONS] },
          root: { type: "string", minLength: 1 },
          query: { type: "string", minLength: 1, maxLength: 300 },
          path: { type: "string", minLength: 1 },
          symbol: { type: "string", minLength: 1, maxLength: 300 },
          limit: { type: "integer", minimum: 1, maximum: 20, default: 8 },
          rebuild: { type: "boolean", default: false },
          verify_freshness: { type: "boolean", default: false },
          mode: { type: "string", enum: ["direct", "impact"], default: "impact" },
          max_depth: { type: "integer", minimum: 0, maximum: 8, default: 3 },
          max_results: { type: "integer", minimum: 1, maximum: 100, default: 30 },
          include_candidates: { type: "boolean", default: true },
          edge_types: {
            type: "array", maxItems: 8,
            items: { type: "string", enum: ["calls", "imports", "test_for", "candidates"] },
          },
        },
        required: ["operation"],
        additionalProperties: false,
      },
    },
    {
      name: "error_memory",
      description: TOOL_DESCRIPTIONS.error_memory,
      inputSchema: {
        type: "object",
        properties: {
          operation: { type: "string", enum: [...ERROR_MEMORY_OPERATIONS] },
          project: { type: "string", minLength: 1 },
          scope: { type: "string", enum: [...SEARCH_SCOPES], default: "project" },
          query: { type: "string", minLength: 1, maxLength: 300 },
          limit: { type: "integer", minimum: 1, maximum: SEARCH_LIMIT_MAX, default: SEARCH_LIMIT_DEFAULT },
          record_id: { type: "string", minLength: 1 },
          state: { type: "string", enum: ["OBSERVED", "HYPOTHESIS", "FIXED_UNVERIFIED"] },
          symptoms: { type: "array", minItems: 1, maxItems: 8, items: { type: "string", minLength: 1, maxLength: 500 } },
          error_code: { type: "string", maxLength: 120 },
          context: { type: "string", maxLength: 1000 },
          technology: { type: "array", maxItems: 8, items: { type: "string", minLength: 1, maxLength: 80 } },
          cause: { type: "string", maxLength: 1200 },
          cause_confidence: { type: "string", enum: ["hypothesis", "confirmed"] },
          fix: { type: "string", maxLength: 1500 },
          test_command: { type: "string", maxLength: 500 },
          test_result: { type: "string", maxLength: 1000 },
          evidence: { type: "string", maxLength: 2000 },
          evidence_kind: { type: "string", enum: [...ALLOWED_EVIDENCE_KINDS] },
          origin_reference: { type: "string", maxLength: 300 },
          codebase_root: { type: "string", minLength: 1 },
          code_refs: {
            type: "array", maxItems: 8,
            items: {
              type: "object",
              properties: { path: { type: "string", minLength: 1, maxLength: 300 }, symbol: { type: "string", maxLength: 200 } },
              required: ["path"], additionalProperties: false,
            },
          },
          invariant_refs: {
            type: "array", maxItems: 8,
            items: { type: "string", minLength: 1, maxLength: 60, enum: listEngineeringInvariants(undefined, 20).map((item) => item.id) },
          },
          reason: { type: "string", minLength: 1, maxLength: 2000 },
          related_record_id: { type: "string", minLength: 1 },
        },
        required: ["operation"],
        additionalProperties: false,
      },
    },
    {
      name: "engineering_invariants",
      description: TOOL_DESCRIPTIONS.engineering_invariants,
      inputSchema: {
        type: "object",
        properties: {
          operation: { type: "string", enum: ["list", "get"] },
          query: { type: "string", minLength: 1, maxLength: 200 },
          id: { type: "string", minLength: 1, maxLength: 60 },
          limit: { type: "integer", minimum: 1, maximum: 20, default: 8 },
        },
        required: ["operation"],
        additionalProperties: false,
      },
    },
    {
      name: "codebase_experience",
      description: TOOL_DESCRIPTIONS.codebase_experience,
      inputSchema: {
        type: "object",
        properties: {
          operation: { type: "string", enum: [...EXPERIENCE_OPERATIONS, ...EXPERIENCE_BRAIN_OPERATIONS] },
          root: { type: "string", minLength: 1 },
          project: { type: "string", minLength: 1 },
          task: { type: "string", minLength: 1, maxLength: 1200 },
          language: { type: "string", maxLength: 120 },
          framework: { type: "string", maxLength: 300 },
          change_type: { type: "string", maxLength: 120 },
          path: { type: "string", maxLength: 300 },
          symbol: { type: "string", maxLength: 200 },
          requirements: { type: "array", maxItems: 12, items: { type: "string", maxLength: 500 } },
          related_errors: { type: "array", maxItems: 8, items: { type: "string", maxLength: 500 } },
          limit: { type: "integer", minimum: 1, maximum: 3, default: 3 },
          id: { type: "string", minLength: 1, maxLength: 100 },
          target_path: { type: "string", maxLength: 300 },
          target_symbol: { type: "string", maxLength: 200 },
          slot_values: { type: "object", additionalProperties: { type: "string", maxLength: 500 } },
          recommendation_id: { type: "string", minLength: 1, maxLength: 100 },
          reaction: { type: "string", enum: [...EXPERIENCE_REACTIONS] },
          outcome: { type: "string", enum: [...EXPERIENCE_OUTCOMES, ...EXPERIENCE_BRAIN_OUTCOMES] },
          evidence_level: { type: "string", enum: [...EXPERIENCE_EVIDENCE_LEVELS] },
          source_type: { type: "string", enum: [...EXPERIENCE_SOURCE_TYPES] },
          source_ref: { type: "string", maxLength: 300 },
          applied_diff_hash: { type: "string", maxLength: 128 },
          evidence_kind: { type: "string", enum: [...ALLOWED_EVIDENCE_KINDS] },
          evidence: { type: "string", maxLength: 2000 },
          failure_reason: { type: "string", maxLength: 1000 },
          skill_id: { type: "string", minLength: 1, maxLength: 100 },
          skill_ids: { type: "array", minItems: 2, maxItems: 4, items: { type: "string", minLength: 1, maxLength: 100 } },
          version: { type: "integer", minimum: 1 },
          minimum_held_out_cases: { type: "integer", minimum: 3, maximum: 50 },
          minimum_precision: { type: "number", minimum: 1, maximum: 1 },
          max_skill_verification_age_days: { type: "integer", minimum: 1, maximum: MAX_SKILL_VERIFICATION_AGE_DAYS, default: DEFAULT_SKILL_VERIFICATION_MAX_AGE_DAYS },
          skill_application: { type: "string", enum: [...EXPERIENCE_SKILL_APPLICATIONS] },
          skill_outcome: { type: "string", enum: [...EXPERIENCE_SKILL_OUTCOMES] },
          skill_source_type: { type: "string", enum: ["user", "tool", "test", "model", "system"] },
          task_id: { type: "string", maxLength: 160 },
          run_id: { type: "string", maxLength: 160 },
          feedback_id: { type: "string", minLength: 1, maxLength: 100 },
          correction_reason: { type: "string", minLength: 1, maxLength: 500 },
          skill_reason: { type: "string", minLength: 1, maxLength: 500 },
          category: { type: "string", maxLength: 80 },
          components: { type: "array", maxItems: 12, items: { type: "string", maxLength: 220 } },
          constraints: { type: "array", maxItems: 12, items: { type: "string", maxLength: 500 } },
          available_tools: { type: "array", maxItems: 16, items: { type: "string", maxLength: 120 } },
          known_problem: { type: "boolean" },
          new_problem: { type: "boolean" },
          current_revision: { type: "string", maxLength: 200 },
          plan_id: { type: "string", maxLength: 160 },
          strategy: { type: "string", enum: [...EXPERIENCE_BRAIN_STRATEGIES] },
          actual_strategy: { type: "string", enum: [...EXPERIENCE_BRAIN_STRATEGIES] },
          attribution_method: { type: "string", enum: ["EXPLICIT", "OBSERVED", "MIXED", "UNKNOWN"] },
          attribution_confidence: { type: "string", enum: ["HIGH", "MEDIUM", "LOW", "UNKNOWN"] },
          turn_id: { type: "string", maxLength: 200 },
          investigation_id: { type: "string", maxLength: 200 },
          agent_id: { type: "string", maxLength: 200 },
          trace_id: { type: "string", maxLength: 200 },
          source_event_id: { type: "string", maxLength: 200 },
          collective_id: { type: "string", minLength: 1, maxLength: 120 },
          collective_ids: { type: "array", maxItems: 64, items: { type: "string", minLength: 1, maxLength: 120 } },
          fusion_key: { type: "string", maxLength: 200 },
          collective_scope: { type: "string", enum: ["SESSION", "PROJECT", "WORKSPACE", "GLOBAL"] },
          collective_status: { type: "string", enum: ["ACTIVE", "FUSED", "CONTESTED", "SUPERSEDED", "EXPIRED", "REVOKED"] },
          reason: { type: "string", minLength: 1, maxLength: 1000 },
          tool_use_id: { type: "string", maxLength: 200 },
          evidence_ref: { type: "string", maxLength: 300 },
          evidence_refs: { type: "array", maxItems: 32, items: { type: "string", maxLength: 300 } },
          skill_refs: { type: "array", maxItems: 16, items: { type: "string", maxLength: 200 } },
          causal_probe_refs: { type: "array", maxItems: 16, items: { type: "string", maxLength: 200 } },
          actions: { type: "array", maxItems: 64, items: { type: "object", additionalProperties: true } },
          provenance: { type: "object", maxProperties: 32, additionalProperties: true },
          confirmed: { type: "boolean" },
          max_chars: { type: "integer", minimum: 256, maximum: 16000 },
          version: { type: "integer", minimum: 1 },
        },
        required: ["operation"],
        additionalProperties: false,
      },
    },
    {
      name: "ai_panic",
      description: TOOL_DESCRIPTIONS.ai_panic,
      inputSchema: {
        type: "object",
        properties: {
          operation: { type: "string", enum: [...AI_PANIC_OPERATIONS] },
          prompt: { type: "string", minLength: 1, maxLength: 20000 },
          project: { type: "string", minLength: 1, maxLength: 200 },
          root: { type: "string", minLength: 1, maxLength: 1000 },
          target_symbols: { type: "array", maxItems: 32, items: { type: "string", minLength: 1, maxLength: 300 } },
          target_paths: { type: "array", maxItems: 32, items: { type: "string", minLength: 1, maxLength: 500 } },
          file_scope: { type: "array", maxItems: 64, items: { type: "string", minLength: 1, maxLength: 512 } },
          evaluation_skill_id: { type: "string", pattern: "^skill_[a-f0-9]{24}$" },
          include_verified_skills: { type: "boolean" },
          current_state: { type: "string", maxLength: 4000 },
          deliverables: { type: "array", maxItems: 32, items: { type: "string", minLength: 1, maxLength: 4000 } },
          acceptance_criteria: { type: "array", maxItems: 32, items: { type: "string", minLength: 1, maxLength: 4000 } },
          constraints: { type: "array", maxItems: 32, items: { type: "string", minLength: 1, maxLength: 4000 } },
          analysis_id: { type: "string", minLength: 1, maxLength: 120 },
          plan_id: { type: "string", minLength: 1, maxLength: 120 },
          reason: { type: "string", minLength: 1, maxLength: 4000 },
          task_id: { type: "string", minLength: 1, maxLength: 160 },
          agent_id: { type: "string", minLength: 1, maxLength: 160 },
          prompt_hash: { type: "string", minLength: 1, maxLength: 128 },
          lease_seconds: { type: "integer", minimum: 1, maximum: 86400 },
          status: { type: "string", enum: [...new Set([...TASK_STATUSES, "IDLE", "STALE", "ENDED"])] },
          message: { type: "string", maxLength: 4000 },
          blocked_reason: { type: "string", maxLength: 4000 },
          result: { type: "object", additionalProperties: true },
          revision: { type: "integer", minimum: 1 },
          checks: { type: "array", maxItems: 32, items: { type: "string", maxLength: 1000 } },
          changed_files: { type: "array", maxItems: 32, items: { type: "string", maxLength: 500 } },
          analyzer_id: { type: "string", minLength: 1, maxLength: 160 },
          dispatch_id: { type: "string", minLength: 1, maxLength: 160 },
          analyzer_version: { type: "string", minLength: 1, maxLength: 80 },
          verdict: { type: "string", enum: [...GATE_STATUSES] },
          criteria: { type: "array", maxItems: 32, items: { type: "string", maxLength: 2000 } },
          tests: { type: "array", maxItems: 32, items: { type: "string", maxLength: 2000 } },
          result_id: { type: "string", minLength: 1, maxLength: 160 },
          result_version: { type: "string", minLength: 1, maxLength: 160 },
          evidence: { type: "string", minLength: 1, maxLength: 10000 },
          remarks: { type: "array", maxItems: 32, items: { type: "string", maxLength: 2000 } },
          expected_revision: { type: "integer", minimum: 1 },
          expected_task_revision: { type: "integer", minimum: 1 },
          idempotency_key: { type: "string", minLength: 1, maxLength: 200 },
          context_sources: { type: "object", maxProperties: 32, additionalProperties: true },
          context_id: { type: "string", minLength: 1, maxLength: 160 },
          max_bytes: { type: "integer", minimum: 1000, maximum: 100000, default: 24000 },
          evidence_id: { type: "string", minLength: 1, maxLength: 160 },
          event_type: { type: "string", enum: [...WORKSPACE_EVENT_TYPES] },
          category: { type: "string", enum: [...EVIDENCE_CATEGORIES] },
          evidence_status: { type: "string", enum: [...EVIDENCE_STATUSES] },
          source: { type: "string", minLength: 1, maxLength: 200 },
          source_revision: { type: "string", maxLength: 200 },
          symbols: { type: "array", maxItems: 32, items: { type: "string", maxLength: 1000 } },
          command: { type: "string", maxLength: 2000 },
          dedupe_key: { type: "string", minLength: 1, maxLength: 300 },
          previous_id: { type: "string", minLength: 1, maxLength: 160 },
          actor_id: { type: "string", minLength: 1, maxLength: 160 },
          attempt: { type: "integer", minimum: 0, maximum: 1000000 },
          correlation_id: { type: "string", minLength: 1, maxLength: 300 },
          current_revision: { type: "integer", minimum: 1 },
          contract_type: { type: "string", enum: [...PROTOCOL_CONTRACT_TYPES] },
          contract: { type: "object", additionalProperties: true },
          available_parallelism: { type: "integer", minimum: 1, maximum: 16 },
          limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
          ttl_ms: { type: "integer", minimum: 1000, maximum: 86400000 },
          metadata: { type: "object", additionalProperties: true },
          visibility: { type: "string", enum: ["PROJECT_SHARED", "SESSION_PRIVATE"] },
          presence_visibility: { type: "string", enum: ["PROJECT_SHARED", "SESSION_PRIVATE"] },
          private_mode: { type: "boolean" },
          payload: { type: "object", additionalProperties: true },
          task_ids: { type: "array", maxItems: 32, items: { type: "string", minLength: 1, maxLength: 256 } },
          file_refs: { type: "array", maxItems: 64, items: { type: "string", minLength: 1, maxLength: 512 } },
          symbol_refs: { type: "array", maxItems: 64, items: { type: "string", minLength: 1, maxLength: 512 } },
          provenance: { type: "string", maxLength: 512 },
          confidence: { type: "string", enum: ["CONFIRMED", "HYPOTHESIS", "INTENT", "UNMEASURED"] },
          event_status: { type: "string", enum: ["ACTIVE", "RESOLVED", "SUPERSEDED", "CONTESTED"] },
          tool: { type: "string", maxLength: 256 },
          dedup_key: { type: "string", minLength: 1, maxLength: 256 },
          scopes: { type: "array", maxItems: 64, items: { type: "string", minLength: 1, maxLength: 512 } },
          work_type: { type: "string", maxLength: 128 },
          reason: { type: "string", maxLength: 2000 },
          paths: { type: "array", maxItems: 64, items: { type: "string", minLength: 1, maxLength: 512 } },
          modules: { type: "array", maxItems: 64, items: { type: "string", minLength: 1, maxLength: 512 } },
          claim_id: { type: "string", minLength: 1, maxLength: 256 },
          handoff_id: { type: "string", minLength: 1, maxLength: 256 },
          to_session: { type: "string", minLength: 1, maxLength: 256 },
          summary: { type: "string", maxLength: 4000 },
          goal: { type: "string", maxLength: 4000 },
          investigation_ref: { type: "string", minLength: 1, maxLength: 256 },
          facts: { type: "array", maxItems: 32, items: { type: "string", maxLength: 2000 } },
          hypotheses: { type: "array", maxItems: 32, items: { type: "string", maxLength: 2000 } },
          disproved: { type: "array", maxItems: 32, items: { type: "string", maxLength: 2000 } },
          blockers: { type: "array", maxItems: 32, items: { type: "string", maxLength: 2000 } },
          next_step: { type: "string", maxLength: 2000 },
          evidence_refs: { type: "array", maxItems: 64, items: { type: "string", maxLength: 512 } },
          skill_refs: { type: "array", maxItems: 64, items: { type: "string", maxLength: 512 } },
        },
        required: ["operation"],
        additionalProperties: false,
      },
    },
    {
      name: "coordination",
      description: TOOL_DESCRIPTIONS.coordination,
      inputSchema: {
        type: "object",
        properties: {
          operation: { type: "string", enum: [...COORDINATION_TOOL_OPERATIONS] },
          declared_task: { type: "string", maxLength: 2_000 },
          metadata: { type: "object", additionalProperties: true },
          ttl_ms: { type: "integer", minimum: 1_000, maximum: 86_400_000 },
          target_session_id: { type: "string", minLength: 1, maxLength: 256 },
          status: { type: "string", enum: ["ACTIVE", "BLOCKED", "COMPLETED", "FAILED"] },
          blockers: { type: "array", maxItems: 32, items: { type: "string", minLength: 1, maxLength: 1_000 } },
          task_id: { type: "string", minLength: 1, maxLength: 160 },
          title: { type: "string", minLength: 1, maxLength: 500 },
          description: { type: "string", maxLength: 4_000 },
          dependencies: { type: "array", maxItems: 64, items: { type: "string", minLength: 1, maxLength: 160 } },
          affected_components: { type: "array", maxItems: 64, items: { type: "string", minLength: 1, maxLength: 500 } },
          declared_file_scope: { type: "array", maxItems: 64, items: { type: "string", minLength: 1, maxLength: 512 } },
          project_id: { type: "string", minLength: 1, maxLength: 80 },
          project_root: { type: "string", minLength: 1, maxLength: 2_048 },
          include_stale: { type: "boolean", default: true },
          after_cursor: { type: "integer", minimum: 0, default: 0 },
          limit: { type: "integer", minimum: 1, maximum: 100, default: 25 },
          max_bytes: { type: "integer", minimum: 1_024, maximum: 32_000, default: 12_000 },
          message: { type: "string", minLength: 1, maxLength: 1_000 },
          idempotency_key: { type: "string", minLength: 1, maxLength: 200 },
        },
        required: ["operation"],
        additionalProperties: false,
      },
    },
  ] as McpToolDefinition[],
);

/**
 * The `tools/list` payload. Deep-copied per call so that no caller can mutate
 * the frozen definitions through the returned value.
 */
export function listTools(): McpToolDefinition[] {
  return structuredClone(MCP_TOOLS) as McpToolDefinition[];
}

/* -------------------------------------------------------------------------- */
/* Result helpers                                                             */
/* -------------------------------------------------------------------------- */

function ok(payload: unknown): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
}

export function publishLinkedExperienceMemory(
  ctx: ToolContext,
  project: string,
  root: string | undefined,
  result: Record<string, unknown>,
  sourceRef?: string,
): ExperienceMemoryPublishResult | undefined {
  if (ctx.experienceMemory === undefined || result.status !== "LINKED" || root === undefined) return undefined;
  const normalizedRoot = (value: string): string => {
    const resolved = resolvePath(value).replace(/\\/gu, "/").replace(/\/$/u, "");
    return process.platform === "win32" ? resolved.toLocaleLowerCase("en-US") : resolved;
  };
  if (project.trim() !== ctx.defaultProject.trim() || ctx.root === undefined || normalizedRoot(root) !== normalizedRoot(ctx.root)) {
    return { status: "UNATTRIBUTED", reason: "experience publication scope does not match the trusted server identity" };
  }
  const trustedSession = ctx.trustedHostSessionId ?? ctx.coordinationSessionId ?? null;
  if (trustedSession === null) return { status: "UNATTRIBUTED", reason: "trusted host session is unavailable" };
  const nested = isPlainObject(result.outcome) ? result.outcome : result;
  const evidenceRefs = [...new Set([
    ...(Array.isArray(nested.evidence_refs) ? nested.evidence_refs.filter((item): item is string => typeof item === "string") : []),
    ...(typeof nested.evidence_ref === "string" ? [nested.evidence_ref] : []),
    ...(typeof result.evidence_ref === "string" ? [result.evidence_ref] : []),
  ])].slice(0, 16);
  if (evidenceRefs.length === 0 || nested.accepted !== true) return undefined;
  try {
    return ctx.experienceMemory({
      project,
      root,
      session: trustedSession,
      outcome: {
        outcome_id: typeof nested.outcome_id === "string" ? nested.outcome_id : undefined,
        trace_id: typeof nested.trace_id === "string" ? nested.trace_id : undefined,
        strategy: typeof nested.strategy === "string" ? nested.strategy : undefined,
        outcome: typeof nested.outcome === "string" ? nested.outcome : "SUCCESS",
        source_ref: sourceRef ?? (typeof nested.source_ref === "string" ? nested.source_ref : undefined),
        status: result.status,
      },
      evidenceRefs,
    });
  } catch {
    return { status: "FAILED", reason: "experience outcome publication failed" };
  }
}

function toErrorPayload(error: unknown): { code: string; message: string; details: Record<string, unknown> } {
  if (error instanceof BlackBirdError) {
    return { code: error.code, message: error.message, details: error.details };
  }
  if (error instanceof Error) {
    return { code: "INTERNAL_ERROR", message: error.message, details: { name: error.name } };
  }
  return { code: "INTERNAL_ERROR", message: String(error), details: {} };
}

/**
 * Render a rejection as a tool result. The code is in the text so the agent can
 * act on it, and every detail the core attached (`missing`, `invalid`,
 * `reasons`) is serialized so one round trip tells the caller the whole list.
 */
function errorResult(error: unknown, log?: (line: string) => void): ToolResult {
  const payload = toErrorPayload(error);
  const detailKeys = Object.keys(payload.details);
  const text =
    `[${payload.code}] ${payload.message}` +
    (detailKeys.length > 0 ? `\n${JSON.stringify(payload.details)}` : "");
  if (log !== undefined) {
    // A BlackBirdError is a deliberate refusal: one line is the right amount of
    // log. A stack trace is reserved for an unexpected throw, which is the only
    // case where the call site is worth knowing.
    if (error instanceof BlackBirdError) {
      log(`[blackbirddb] refused ${payload.code}: ${payload.message}`);
    } else {
      const stack = error instanceof Error && typeof error.stack === "string" ? `\n${error.stack}` : "";
      log(`[blackbirddb] tool failure ${payload.code}: ${payload.message}${stack}`);
    }
  }
  return {
    content: [{ type: "text", text }],
    isError: true,
    structuredContent: { error: payload },
  };
}

/* -------------------------------------------------------------------------- */
/* Argument reading                                                           */
/* -------------------------------------------------------------------------- */

function asArguments(args: unknown): Record<string, unknown> {
  if (args === undefined || args === null) return {};
  if (!isPlainObject(args)) {
    fail("ARGUMENTS_INVALID", `arguments must be a JSON object, received ${describe(args)}`);
  }
  return args;
}

function describe(value: unknown): string {
  if (Array.isArray(value)) return "an array";
  if (value === null) return "null";
  return typeof value;
}

/* -------------------------------------------------------------------------- */
/* Schema enforcement                                                         */
/* -------------------------------------------------------------------------- */

/** Why a rejected key cannot be an argument, so a refusal explains itself. */
const DERIVED_FIELD_NOTES: Readonly<Record<string, string>> = {
  session_id: "session_id is request metadata from ai.opencode/sessionID, not a tool argument",
  sessionId: "sessionId is request metadata from ai.opencode/sessionID, not a tool argument",
  "ai.opencode/sessionID": "that key is request metadata, not a tool argument",
  _meta: "_meta is request metadata, not a tool argument",
  timestamp: "timestamp is server-derived and is generated once per operation",
  project: "project is server-derived for memory_snapshot",
};

/** The argument names one tool declares, read from the schema the model sees. */
export function acceptedProperties(name: ToolName): readonly string[] {
  const schema = MCP_TOOLS.find((tool) => tool.name === name)?.inputSchema;
  const properties = schema?.["properties"];
  return isPlainObject(properties) ? Object.keys(properties) : [];
}

/**
 * Recursive `additionalProperties: false` enforcement.
 *
 * The accepted keys come from the schema itself, so the advertised surface and
 * the enforced surface are the same object. A node that declares
 * `additionalProperties: true` (only `meta`) is left open by design; type and
 * range checks stay in src/core, which already produces better messages than a
 * second validator here would.
 */
function enforceDeclaredProperties(
  tool: ToolName,
  schema: JsonSchema,
  value: unknown,
  path: string,
): void {
  if (!isPlainObject(value)) return;
  if (schema["additionalProperties"] !== false) return;

  const properties = isPlainObject(schema["properties"]) ? schema["properties"] : {};
  const unknown = Object.keys(value).filter((key) => !Object.hasOwn(properties, key));
  if (unknown.length > 0) {
    const accepted = Object.keys(properties).sort();
    const quoted = unknown.map((key) => JSON.stringify(key));
    const where = path === "$" ? "" : ` at ${path}`;
    const notes = unknown
      .map((key) => DERIVED_FIELD_NOTES[key])
      .filter((note): note is string => note !== undefined);
    const hint = notes.length > 0 ? ` ${notes.join(" ")}` : "";
    fail(
      "ARG_UNKNOWN",
      `${tool} does not accept ${unknown.length === 1 ? "the argument" : "the arguments"} ` +
        `${quoted.join(", ")}${where}, so nothing was written. Accepted arguments: ${accepted.join(", ")}.${hint}`,
      { tool, unknown, accepted, path, ...(notes.length > 0 ? { derived: unknown.filter((key) => DERIVED_FIELD_NOTES[key] !== undefined) } : {}) },
    );
  }

  // Descend into declared sub-schemas: `meta` stops here because it is open.
  for (const [key, child] of Object.entries(properties)) {
    if (!isPlainObject(child)) continue;
    const childValue = value[key];
    if (childValue === undefined) continue;
    const items = child["items"];
    if (Array.isArray(childValue) && isPlainObject(items)) {
      childValue.forEach((item, index) => {
        enforceDeclaredProperties(tool, items, item, `${path}.${key}[${index}]`);
      });
      continue;
    }
    enforceDeclaredProperties(tool, child, childValue, `${path}.${key}`);
  }
}

/** Entry point of the guard, called once per tool call before any handler. */
function assertDeclaredProperties(tool: ToolName, args: Record<string, unknown>): void {
  const schema = MCP_TOOLS.find((entry) => entry.name === tool)?.inputSchema ?? {};
  // `scope` is intentionally absent from the generic codebase_experience
  // schema: it is meaningful only to the brain_* operations, not to the
  // ordinary experience operations. Older callers still send it for those
  // brain operations, so accept that one narrowly scoped compatibility field
  // while keeping the public contract and unknown-argument checks precise.
  if (
    tool === "codebase_experience" &&
    EXPERIENCE_BRAIN_OPERATIONS.includes(String(args["operation"]) as (typeof EXPERIENCE_BRAIN_OPERATIONS)[number]) &&
    Object.hasOwn(args, "scope")
  ) {
    const compatibilityArgs = { ...args };
    delete compatibilityArgs["scope"];
    enforceDeclaredProperties(tool, schema, compatibilityArgs, "$");
    return;
  }
  enforceDeclaredProperties(tool, schema, args, "$");
}

function requireString(args: Record<string, unknown>, field: string): string {
  const value = args[field];
  if (typeof value !== "string" || value.trim() === "") {
    fail("ARG_REQUIRED", `${field} is required and must be a non-empty string`, { field });
  }
  return value;
}

function optionalString(args: Record<string, unknown>, field: string): string | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    fail("ARG_INVALID", `${field} must be a string when supplied, received ${describe(value)}`, { field });
  }
  return value;
}

/**
 * `scope`: caller argument, narrowed to the core's union so no unvalidated value
 * is ever cast into `SearchParams`. The core refuses anything outside the enum
 * with SCOPE_INVALID; the same membership test is repeated here, from the same
 * SEARCH_SCOPES list, so the refusal also lands at the tool boundary and the two
 * copies cannot drift.
 */
function optionalScope(args: Record<string, unknown>): SearchScope | undefined {
  const value = args["scope"];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    fail("ARG_INVALID", `scope must be a string when supplied, received ${describe(value)}`, { field: "scope" });
  }
  if (!(SEARCH_SCOPES as readonly string[]).includes(value)) {
    fail("SCOPE_INVALID", `unknown scope ${JSON.stringify(value)}; allowed scopes are ${SEARCH_SCOPES.join(", ")}`, {
      scope: value,
    });
  }
  return value as SearchScope;
}

/**
 * `max_chars` / `max_tokens` / `pool_size`: integer arguments, REFUSED rather
 * than silently narrowed.
 *
 * These three are the only OPTIONAL arguments added in 2.0, and the failure they
 * guard against is specific: a caller that sends `max_chars: "many"` and gets
 * back the 4000-char default has been told nothing by the refusal, and will
 * assume it asked for something it did not get. `optionalString`'s ARG_INVALID
 * is the precedent, and the code is reused rather than invented: these are v1's
 * own argument-refusal rules, applied to arguments v1 never had.
 *
 * What is NOT decided here is the value's RANGE. `max_chars: 1` is a legal
 * integer that `policy.clampBudget` will raise to one record's worth, and
 * `pool_size: 5000` is a legal integer that `candidatePoolSize` will clamp to 50.
 * The schema states which values may be SENT; policy.ts states which are USED,
 * and restating a policy bound here would give the two a second place to drift.
 */
function optionalInteger(args: Record<string, unknown>, field: string): number | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
    fail("ARG_INVALID", `${field} must be an integer when supplied, received ${describe(value)}`, { field });
  }
  return value;
}

function optionalBoolean(args: Record<string, unknown>, field: string): boolean | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") {
    fail("ARG_INVALID", `${field} must be a boolean when supplied, received ${describe(value)}`, { field });
  }
  return value;
}

function optionalNumber(args: Record<string, unknown>, field: string): number | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    fail("ARG_INVALID", `${field} must be a finite number when supplied, received ${describe(value)}`, { field });
  }
  return value;
}

/**
 * The v1 hit shape, rebuilt key by key rather than spread from the 2.0 hit.
 *
 * `RetrievalHit` EXTENDS `SearchHit` with relevance, source_scope, match,
 * evidence, freshness, score and stability. `{ ...hit }` would therefore carry
 * all of those - and `RetrievalHit` is also what `diagnostics.explanations` is
 * built from, so a spread is a field list that grows by accident. So the v1 part
 * is excluded by CONSTRUCTION here: this function is the only thing that builds
 * the seven keys, in v1 order, and a future field cannot reach the response
 * unless somebody adds it to `searchHitView` as well.
 *
 * R6 widened what the RESPONSE carries, not what this function builds. These seven
 * keys are still the first seven of every hit on both channels, byte-identical;
 * the 2.0 additions are appended after them by `searchHitView`. Build contract
 * 26.2 requires "additive only", and tests/integration-2.test.ts R6.4 pins the
 * order and checks the seven values against records.ts's own `searchRecords`.
 */
function legacyHit(hit: RetrievalHit): SearchHit {
  return {
    id: hit.id,
    kind: hit.kind,
    title: hit.title,
    status: hit.status,
    project: hit.project,
    updated_at: hit.updated_at,
    excerpt: hit.excerpt,
  };
}

/**
 * The 2.0 explain markers: five tokens, no prose, no numbers.
 *
 * The full ten-factor decomposition is in `diagnostics.explanations`, which is
 * deliberately internal - 40 candidates x 10 factors is not context an agent
 * should be paying for. What the model needs is the ability to say WHY two hits
 * are ordered the way they are, and five tokens answer that.
 */
function explainMarkers(hit: RetrievalHit): string[] {
  return [
    `MATCH:${hit.match}`,
    `SCOPE:${hit.source_scope}`,
    `STATUS:${hit.status}`,
    `EVIDENCE:${hit.evidence}`,
    `FRESHNESS:${hit.freshness}`,
  ];
}

/**
 * ONE hit view, in the shape BOTH response channels carry: the seven v1 keys
 * first, then the 2.0 additions.
 *
 * `legacyHit` remains the only thing that builds the v1 part and
 * `explainMarkers` remains the only thing that builds the markers, so this is an
 * assembly rather than a second implementation: a v1 key cannot drift, an
 * additive field cannot leak in front of a v1 key, and `explain` is COMPUTED ONCE
 * for the two channels instead of twice.
 *
 * That single computation is the fix for the defect this function had: the
 * rendered text and `structuredContent` were two projections of one result set,
 * built at two different return sites, and only one of them carried the 2.0
 * fields. Measured, end to end: an OpenCode client reading `structuredContent`
 * saw zero-hit results with no `no_hit` block and hits with no `relevance` and no
 * `explain`, while every test over `content[0].text` was green.
 */
type SearchHitView = Record<string, unknown>;

function searchHitView(hit: RetrievalHit, view: "full" | "compact"): SearchHitView {
  const full: SearchHitView = {
    ...legacyHit(hit),
    source_scope: hit.source_scope,
    relevance: hit.relevance,
    stability: hit.stability,
    explain: explainMarkers(hit),
  };
  if (view === "compact") {
    // `updated_at` is useful when a caller needs the exact timestamp, but it does
    // not change the current/history decision: freshness and stability remain in
    // the explain markers and the full record is still one memory_get away.
    // Keeping this opt-in preserves the established hit shape for existing MCP
    // clients while avoiding a repeated ISO timestamp in selection-oriented
    // searches.
    const { updated_at: _updatedAt, ...compact } = full;
    return compact;
  }
  return full;
}

/**
 * Contradictions AMONG the returned hits.
 *
 * TASK.md A12 requires that two silent current claims never coexist without a
 * conflict marker. The marker exists on the write path (records.ts's
 * `verdict.conflicts`), but a search is where a model is most likely to read
 * both sides at once - so a result set containing two rows that contradict each
 * other has to say so, or the model reads them as two facts.
 *
 * The bodies are needed and the hits do not carry them, so the rows are re-read
 * by id: at most `budget.limit` (<= 20) primary-key lookups, only when there
 * are at least two hits. `findConflicts` is a pure function over the list, so
 * this reports each pair once, and it is REPORT-ONLY - nothing is written,
 * retired or suppressed.
 */
function searchConflictPairs(db: DatabaseSync, hits: readonly RetrievalHit[]): ConflictPair[] {
  if (hits.length < 2) return [];
  const inputs: ConflictInput[] = [];
  for (const hit of hits) {
    const record = getRecord(db, hit.id);
    if (record === null) continue;
    inputs.push({
      id: record.id,
      title: record.title,
      body: record.body,
      kind: record.kind,
      project: record.project,
      status: record.status,
    });
  }
  return findConflicts(inputs);
}

function optionalMeta(args: Record<string, unknown>): Record<string, unknown> | undefined {
  const value = args["meta"];
  if (value === undefined || value === null) return undefined;
  if (!isPlainObject(value)) {
    fail("ARG_INVALID", `meta must be a JSON object when supplied, received ${describe(value)}`, { field: "meta" });
  }
  return value;
}

function rejectReservedErrorMemoryMeta(args: Record<string, unknown>): void {
  const meta = optionalMeta(args);
  if (meta !== undefined && Object.hasOwn(meta, "error_memory")) {
    fail("ERROR_MEMORY_NAMESPACE_RESERVED", "meta.error_memory is reserved for structured error_memory operations");
  }
}

function rejectErrorMemorySupersedeTarget(db: DatabaseSync, recordId: string): void {
  const target = getRecord(db, recordId);
  if (target !== null && Object.hasOwn(target.meta, "error_memory")) {
    fail(
      "ERROR_MEMORY_TARGET_REQUIRES_TYPED_OPERATION",
      "Use the structured error_memory operations to replace an Error Memory record",
      { id: recordId },
    );
  }
}

/** `project`: caller argument, else the project of the calling session. */
function resolveProject(args: Record<string, unknown>, ctx: ToolContext): string {
  const explicit = optionalString(args, "project");
  if (explicit !== undefined && explicit.trim() !== "") return explicit.trim();
  return ctx.defaultProject;
}

/**
 * `session_id`: request metadata ONLY.
 *
 * There is deliberately no argument path. A caller-supplied session id is not a
 * harmless convenience: the column is the attribution of who observed a fact, so
 * honouring it would let a model permanently record "session X established this"
 * for a session that never saw it. `memory_snapshot` already worked this way;
 * this keeps `memory_save` identical to it, and assertDeclaredProperties refuses
 * the argument before this function is ever reached.
 */
function derivedSessionId(ctx: ToolContext): string | null {
  return ctx.sessionId;
}

/* -------------------------------------------------------------------------- */
/* Handlers                                                                   */
/* -------------------------------------------------------------------------- */

function handleSearch(args: Record<string, unknown>, ctx: ToolContext): ToolResult {
  const db = ctx.db();
  const startedAt = Date.now();
  // `kind` keeps v1's own reader (a non-string is ARG_INVALID here) and is then
  // cast into the core's union, where `retrieve` re-tests it against RECORD_KINDS
  // and raises the same KIND_INVALID v1 raised. Narrowing here would give two
  // answers to one wrong argument.
  const params: RetrievalParams = {
    query: requireString(args, "query"),
    project: resolveProject(args, ctx),
    kind: optionalString(args, "kind") as RetrievalParams["kind"],
    // `normalizeLimit` - not `clampBudget` - is what reads `limit`, because it
    // owns v1's LIMIT_INVALID and the 1..20 cap. Letting the policy clamp it
    // instead would silently answer a different way to a bad argument.
    limit: normalizeLimit(args["limit"] as number | undefined),
    includeSuperseded: optionalBoolean(args, "include_superseded") ?? false,
    includeHistory: optionalBoolean(args, "include_history") ?? false,
    scope: optionalScope(args),
    maxChars: optionalInteger(args, "max_chars"),
    maxTokens: optionalInteger(args, "max_tokens"),
    poolSize: optionalInteger(args, "pool_size"),
    now: ctx.now?.().toISOString(),
    observability: ctx.runtimeObservability,
  };
  const requestedView = optionalString(args, "view") ?? "full";
  if (requestedView !== "full" && requestedView !== "compact") {
    fail("SEARCH_VIEW_INVALID", `unknown view ${JSON.stringify(requestedView)}; allowed views are full, compact`, {
      view: requestedView,
    });
  }
  const result = retrieve(db, params);

  // SPEC.md §6 promises a shape at the tool boundary, so it is checked here
  // rather than assumed from the core: a hit carrying a body, or an excerpt over
  // the cap, is reported as a failure instead of being handed to the model.
  // This is unchanged from v1 and now runs over a hit type that carries six more
  // fields, which is exactly why it is kept.
  for (const hit of result.hits) {
    if (Object.hasOwn(hit, "body")) {
      fail("SEARCH_SHAPE_VIOLATION", `search hit ${hit.id} carries a body; memory_search must never return one`, {
        id: hit.id,
      });
    }
    const length = charCount(hit.excerpt);
    if (length > EXCERPT_MAX_CHARS) {
      fail("SEARCH_SHAPE_VIOLATION", `search hit ${hit.id} has a ${length}-char excerpt; the maximum is ${EXCERPT_MAX_CHARS}`, {
        id: hit.id,
        chars: length,
        max: EXCERPT_MAX_CHARS,
      });
    }
  }

  // Telemetry is bookkeeping, and bookkeeping is not the product. The sink is
  // swappable (see ToolContext.telemetry) precisely so this could be proven
  // rather than asserted, and the try/catch is here because the DEFAULT sink
  // swallowing its own errors is correct behaviour that would otherwise be
  // invisible from outside - an injected sink can throw anything at all.
  const sink = ctx.telemetry ?? recordSearch;
  try {
    sink(db, {
      at: ctx.now?.().toISOString(),
      project: params.project ?? null,
      scope: result.diagnostics.scope,
      query: params.query,
      candidate_count: result.diagnostics.candidate_count,
      returned_count: result.diagnostics.returned_count,
      pool_size: result.diagnostics.pool_size,
      latency_ms: Math.max(0, Date.now() - startedAt),
      top_relevance: result.hits[0]?.relevance ?? null,
      no_hit_reason: result.diagnostics.no_hit_reason,
      no_hit_code: result.diagnostics.no_hit_code,
    });
  } catch {
    // Deliberately empty. See above: a search that cannot be logged must still
    // answer, and the entry carries nothing the caller does not already have.
  }

  // Contradictions among the returned rows, REPORT-ONLY. Contained the same way
  // as the telemetry write: a detector that throws costs the model a marker, not
  // the results it asked for.
  let conflicts: ConflictPair[] = [];
  try {
    conflicts = searchConflictPairs(db, result.hits);
  } catch {
    conflicts = [];
  }

  // ONE set of hit views, TWO channels.
  //
  // This block used to build the 2.0 additions for the RENDERED TEXT ONLY, and
  // hand `structuredContent` a second, reduced projection built from
  // `result.hits.map(legacyHit)`. The two shapes then drifted apart:
  //
  //   content[0].text    hits[11 keys] + truncated + no_hit? + CONFLICT_DETECTED?
  //   structuredContent  hits[ 7 keys] + truncated
  //
  // So TASK.md 9 ("every result must let the model understand why it was found")
  // and TASK.md 21 (NO_MATCH_IN_PROJECT / NO_MATCH_IN_GLOBAL / NO_CURRENT_MATCH)
  // were IMPLEMENTED and SHIPPED, and were unreachable for any client that reads
  // `structuredContent` - the block an MCP client is handed first. An end-to-end
  // OpenCode run observed zero-hit results with no `no_hit` block, and hits with
  // no `relevance` and no `explain`. Every test over `content[0].text` was green
  // throughout, because the text channel was never the broken one.
  //
  // The views are built ONCE, here, and both channels receive the SAME array.
  // Projecting per channel would restore today's values and re-open this defect
  // on the next field; sharing the array makes disagreement structurally
  // impossible rather than merely absent today.
  //
  // Backward compatibility (build contract 26.2, "additive only") is preserved by
  // ORDER and by VALUE, not by omission: the seven v1 keys come FIRST and
  // byte-identical, because `legacyHit` still rebuilds them one by one. A v1
  // consumer reads a superset of exactly what it read before.
  const hitViews: SearchHitView[] = result.hits.map((hit) => searchHitView(hit, requestedView));

  const rendered: Record<string, unknown> = {
    hits: hitViews,
    truncated: result.truncated,
  };
  const structured: Record<string, unknown> = {
    hits: hitViews,
    truncated: result.truncated,
  };

  // `no_hit` exists only for an empty result. A search that returned hits already
  // says so, and a `no_hit_code` printed next to a hit would be a second,
  // contradictory statement about the same call.
  //
  // The KEY IS ABSENT on a hit rather than present-and-null: a consumer testing
  // `"no_hit" in result` - the cheapest test there is - has to be able to rely on
  // it, and `no_hit: null` would make it answer true on a successful search.
  if (result.hits.length === 0) {
    const noHit = {
      no_hit_code: result.diagnostics.no_hit_code,
      no_hit_reason: result.diagnostics.no_hit_reason,
    };
    rendered["no_hit"] = noHit;
    structured["no_hit"] = noHit;
  }
  // ONE marker list, TWO channels - and this is the same shape `no_hit` has.
  //
  // This block used to write the marker into `rendered` alone, so the two
  // channels of ONE search answer different questions about the same result set:
  //
  //   content[0].text    hits + truncated + no_hit? + CONFLICT_DETECTED?
  //   structuredContent  hits + truncated + no_hit           <- no marker at all
  //
  // TASK.md §12 ("Нельзя получить два молчащих current PROVEN claims по одному
  // вопросу без conflict marker") then had no force against the channel a client
  // is handed FIRST. Measured over the real protocol layer on this tree: a
  // search that returned two contradicting rows reported the marker in the text
  // and was SILENT in `structuredContent`, and no test caught it because no test
  // read that channel for this key. The write path never had the defect -
  // `handleSave` ends in `ok(payload)`, and `ok` hands one object to both
  // channels - which is exactly why the key had to be checked per tool rather
  // than assumed from the write path.
  //
  // The list is built ONCE, here, and both channels receive the SAME array.
  // Projecting per channel would restore today's values and re-open this defect on
  // the next key; sharing the array makes disagreement structurally impossible
  // rather than merely absent today.
  //
  // Backward compatibility (build contract 26.2, "additive only") is preserved by
  // ORDER and by VALUE: `hits` and `truncated` still come first, `no_hit` still
  // comes next and is still absent on a hit, and the marker is appended after it
  // exactly where the text channel already put it. `structuredContent` gains the
  // key and changes no existing key.
  if (conflicts.length > 0) {
    // BOTH ids, because a contradiction has two sides and reporting one of them
    // is how the model ends up believing the other is uncontested.
    const conflictMarkers = conflicts.map((pair) => ({
      records: [pair.a, pair.b],
      reason: pair.reason,
      lexical: pair.lexical,
      scope: pair.scope,
      kind: pair.kind,
    }));
    rendered["CONFLICT_DETECTED"] = conflictMarkers;
    structured["CONFLICT_DETECTED"] = conflictMarkers;
  }

  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(rendered, null, 2),
      },
    ],
    structuredContent: structured,
  };
}

function handleGet(args: Record<string, unknown>, ctx: ToolContext): ToolResult {
  const db = ctx.db();
  const id = requireString(args, "id");
  const record = getRecord(db, id);
  if (record === null) {
    fail("RECORD_NOT_FOUND", `no record with id ${id}`, { id });
  }
  if (record.kind === "snapshot") {
    // SPEC.md §6: "full record, or full snapshot body for kind=snapshot".
    // The raw body is always returned too; a body that does not parse is
    // reported rather than hidden, because a snapshot that cannot be read is a
    // fact the caller needs.
    try {
      const parsed: unknown = JSON.parse(record.body);
      return ok({ ...record, snapshot: parsed });
    } catch (error) {
      return ok({
        ...record,
        snapshot: null,
        snapshot_error: `stored snapshot body is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
  return ok(record);
}

function handleSave(args: Record<string, unknown>, ctx: ToolContext): ToolResult {
  rejectReservedErrorMemoryMeta(args);
  const db = ctx.db();
  const supersedes = optionalString(args, "supersedes") ?? null;
  if (supersedes !== null) rejectErrorMemorySupersedeTarget(db, supersedes);
  const result = saveRecord(db, {
    title: requireString(args, "title"),
    body: requireString(args, "body"),
    kind: requireString(args, "kind"),
    project: resolveProject(args, ctx),
    status: optionalString(args, "status"),
    evidence: optionalString(args, "evidence"),
    supersedes,
    session_id: derivedSessionId(ctx),
    meta: optionalMeta(args),
  });
  // Temporal Knowledge is an advisory projection. A missing schema or projection
  // failure must never change the authoritative memory result.
  if (!result.deduplicated) {
    try {
      const root = ctx.root;
      if (root && hasTemporalKnowledgeSchema(db)) {
        const session = ctx.trustedHostSessionId ?? ctx.coordinationSessionId ?? ctx.sessionId ?? "session:unattributed";
        projectMemoryRecordEvent(db, { project: result.record.project, root, session, recordId: result.record.id, eventType: supersedes === null ? "MEMORY_CREATED" : "MEMORY_UPDATED", observedAt: result.record.created_at, evidenceRefs: [result.record.id], supersedesRecordId: supersedes, provenance: { source: "mcp", tool: "memory_save" } });
      }
    } catch { /* advisory projection */ }
  }

  // R3c (D5). A saved record CONFIRMS any pending candidate that now claims the
  // same thing. TASK.md §13 is explicit that this is a POINTER, never a status
  // change - the candidate stays UNPROVEN and keeps its own evidence history -
  // and it is REPORT-ONLY in the strictest sense: contained, because a
  // promotion failure must not cost the caller the save that already happened.
  let promoted = 0;
  try {
    promoted = promoteCandidates(db, result.record).promoted.length;
  } catch {
    promoted = 0;
  }

  // R3c (D4). v1's `deduplicated` flag answers "was a row written?", which is a
  // different question from "what did the write mean?". These three answer the
  // second one, and they are ADVISORY: `saveRecord` has already been called and
  // nothing below can undo it. The verdict therefore describes what the system
  // decided, never what it did.
  const verdict = result.verdict;
  const payload: Record<string, unknown> = {
    id: result.record.id,
    status: result.record.status,
    superseded: result.superseded,
    // Reported because a deduplicated save wrote nothing: without this the agent
    // could believe a new record exists when it does not (SPEC 9 item 15).
    deduplicated: result.deduplicated,
    dedup_classification: verdict.classification,
    // A stable token from dedup.ts, never prose: a caller branching on it must
    // not have to match English.
    dedup_reason: verdict.reason,
    dedup_match_id: verdict.match_id,
    // How many live same-scope rows the classifier actually saw. Reported so a
    // CREATED verdict on a 200-record project is distinguishable from one on an
    // empty one.
    dedup_inspected: verdict.inspected,
    promoted_candidates: promoted,
  };

  // TASK.md §12: two silent current claims must never coexist without a conflict
  // marker. Emitted whenever findConflicts found a pair involving this save -
  // NOT only when the classifier's primary verdict happened to be CONFLICT - so
  // the signal cannot be lost to a difference of opinion between two detectors.
  // The flat pair is for the model; `conflicts` is the full list.
  if (verdict.conflicts.length > 0) {
    const first = verdict.conflicts[0] as (typeof verdict.conflicts)[number];
    payload["CONFLICT_DETECTED"] = {
      conflicting_record_id: first.conflicting_record_id,
      reason: first.reason,
      lexical: first.lexical,
      count: verdict.conflicts.length,
      conflicts: verdict.conflicts,
    };
  }
  return ok(payload);
}

function lifecycleOperation(args: Record<string, unknown>): LifecycleOperation {
  const value = requireString(args, "operation");
  if (!(LIFECYCLE_OPERATIONS as readonly string[]).includes(value)) {
    fail(
      "LIFECYCLE_OPERATION_INVALID",
      `unknown lifecycle operation ${JSON.stringify(value)}; allowed operations are ${LIFECYCLE_OPERATIONS.join(", ")}`,
      { operation: value, allowed: [...LIFECYCLE_OPERATIONS] },
    );
  }
  return value as LifecycleOperation;
}

function lifecycleSourceType(args: Record<string, unknown>): "user" | "file" | "tool" | "test" | "model" | "system" | undefined {
  const value = optionalString(args, "source_type");
  if (value === undefined) return undefined;
  if (!(SOURCE_TYPES as readonly string[]).includes(value)) {
    fail("SOURCE_TYPE_INVALID", `source_type ${JSON.stringify(value)} is invalid; allowed values are ${SOURCE_TYPES.join(", ")}`, {
      source_type: value,
      allowed: [...SOURCE_TYPES],
    });
  }
  return value as "user" | "file" | "tool" | "test" | "model" | "system";
}

const LIFECYCLE_FIELDS: Readonly<Record<LifecycleOperation, readonly string[]>> = Object.freeze({
  reinforce: ["operation", "record_id", "source_type", "source_ref", "verified_at", "evidence_strength"],
  supersede: ["operation", "record_id", "title", "body", "kind", "project", "status", "evidence", "meta"],
  retract: ["operation", "record_id", "related_record_id", "reason", "source_type", "source_ref", "verified_at", "evidence_strength"],
  archive: ["operation", "record_id", "reason", "source_type", "source_ref", "verified_at", "evidence_strength"],
  merge: ["operation", "record_id", "canonical_id", "duplicate_id", "reason", "source_type", "source_ref"],
});

function validateLifecycleArguments(args: Record<string, unknown>, operation: LifecycleOperation): void {
  const allowed = new Set(LIFECYCLE_FIELDS[operation]);
  const ignored = Object.keys(args).filter((key) => !allowed.has(key));
  if (ignored.length > 0) {
    fail(
      "LIFECYCLE_ARGUMENT_NOT_APPLICABLE",
      `${ignored.join(", ")} ${ignored.length === 1 ? "is" : "are"} not applicable to lifecycle operation ${operation}; remove ${ignored.length === 1 ? "it" : "them"} and retry`,
      { operation, ignored, allowed: [...allowed] },
    );
  }
}

function handleLifecycle(args: Record<string, unknown>, ctx: ToolContext): ToolResult {
  const db = ctx.db();
  const operation = lifecycleOperation(args);
  validateLifecycleArguments(args, operation);
  if (operation === "supersede") rejectReservedErrorMemoryMeta(args);
  const recordId = requireString(args, "record_id");
  if (operation === "supersede") rejectErrorMemorySupersedeTarget(db, recordId);
  const sourceType = lifecycleSourceType(args);
  const sourceRef = optionalString(args, "source_ref") ?? null;
  const verifiedAt = optionalString(args, "verified_at") ?? null;
  const evidenceStrength = optionalNumber(args, "evidence_strength");
  const canonicalId = optionalString(args, "canonical_id");
  if (canonicalId !== undefined && canonicalId !== recordId) {
    fail("CANONICAL_ID_MISMATCH", "canonical_id must match record_id; record_id is the canonical lifecycle target", {
      record_id: recordId,
      canonical_id: canonicalId,
    });
  }
  let result: unknown;
  switch (operation) {
    case "reinforce":
      if (sourceType === undefined) fail("SOURCE_TYPE_REQUIRED", "reinforce requires source_type", { operation });
      result = reinforceRecord(db, { recordId, sourceType, sourceRef, verifiedAt, evidenceStrength });
      break;
    case "supersede":
      result = supersedeRecord(db, {
        recordId,
        title: requireString(args, "title"),
        body: requireString(args, "body"),
        kind: optionalString(args, "kind"),
        project: optionalString(args, "project"),
        status: optionalString(args, "status"),
        evidence: optionalString(args, "evidence"),
        meta: optionalMeta(args),
        sessionId: derivedSessionId(ctx),
      });
      break;
    case "retract":
      result = retractRecord(db, {
        recordId,
        reason: requireString(args, "reason"),
        sourceType,
        sourceRef,
        verifiedAt,
        evidenceStrength,
        relatedRecordId: optionalString(args, "related_record_id") ?? null,
      });
      break;
    case "archive":
      result = archiveRecord(db, {
        recordId,
        reason: requireString(args, "reason"),
        sourceType,
        sourceRef,
        verifiedAt,
        evidenceStrength,
      });
      break;
    case "merge":
      result = mergeRecords(db, {
        canonicalId: canonicalId ?? recordId,
        duplicateId: requireString(args, "duplicate_id"),
        reason: requireString(args, "reason"),
        sourceType,
        sourceRef,
      });
      break;
  }
  const payload = result as { record?: { id: string } };
  if (operation === "supersede" && payload.record?.id && isPlainObject(result) && typeof result["related_record_id"] === "string" && isPlainObject(result["save"]) && result["save"]["deduplicated"] === false) {
    try {
      const root = ctx.root;
      if (root && hasTemporalKnowledgeSchema(db)) {
        const replacement = getRecord(db, payload.record.id);
        if (replacement !== null) {
          projectMemoryRecordEvent(db, {
            project: replacement.project, root, session: ctx.trustedHostSessionId ?? ctx.coordinationSessionId ?? ctx.sessionId ?? "session:unattributed",
            recordId: replacement.id, eventType: "MEMORY_UPDATED", observedAt: replacement.created_at,
            evidenceRefs: [replacement.id, result["related_record_id"]], supersedesRecordId: result["related_record_id"],
            provenance: { source: "mcp", tool: "memory_lifecycle", operation: "supersede" },
          });
        }
      }
    } catch { /* temporal projection must not change the lifecycle result */ }
  }
  const view = payload.record === undefined ? undefined : readLifecycle(db, payload.record.id);
  return ok(view === undefined ? result : { ...(result as Record<string, unknown>), lifecycle: { meta: view.meta, provenance: view.provenance, links: view.links } });
}

const ERROR_MEMORY_FIELDS: Readonly<Record<(typeof ERROR_MEMORY_OPERATIONS)[number], readonly string[]>> = Object.freeze({
  save: ["operation", "project", "state", "symptoms", "error_code", "context", "technology", "cause", "cause_confidence", "fix", "test_command", "test_result", "origin_reference", "codebase_root", "code_refs", "invariant_refs"],
  search: ["operation", "project", "scope", "query", "limit"],
  get: ["operation", "record_id"],
  update: ["operation", "record_id", "state", "symptoms", "error_code", "context", "technology", "cause", "cause_confidence", "fix", "test_command", "test_result", "origin_reference", "codebase_root", "code_refs", "invariant_refs"],
  confirm: ["operation", "record_id", "test_command", "test_result", "evidence", "evidence_kind"],
  contest: ["operation", "record_id", "reason", "related_record_id"],
  supersede: ["operation", "record_id", "state", "symptoms", "error_code", "context", "technology", "cause", "cause_confidence", "fix", "test_command", "test_result", "evidence", "evidence_kind", "origin_reference", "codebase_root", "code_refs", "invariant_refs"],
});

function errorMemoryInput(args: Record<string, unknown>, ctx: ToolContext, includeProject: boolean) {
  return {
    ...(includeProject ? { project: resolveProject(args, ctx) } : {}),
    sessionId: derivedSessionId(ctx),
    now: ctx.now?.() ?? new Date(),
    state: args["state"],
    symptoms: args["symptoms"],
    errorCode: args["error_code"],
    context: args["context"],
    technology: args["technology"],
    cause: args["cause"],
    causeConfidence: args["cause_confidence"],
    fix: args["fix"],
    testCommand: args["test_command"],
    testResult: args["test_result"],
    evidence: args["evidence"],
    evidenceKind: args["evidence_kind"],
    originReference: args["origin_reference"],
    codebaseRoot: optionalString(args, "codebase_root"),
    codeRefs: args["code_refs"],
    invariantRefs: args["invariant_refs"],
  };
}

function handleErrorMemory(args: Record<string, unknown>, ctx: ToolContext): ToolResult {
  const operation = requireString(args, "operation");
  if (!(ERROR_MEMORY_OPERATIONS as readonly string[]).includes(operation)) {
    fail("ERROR_MEMORY_OPERATION_INVALID", `unknown error_memory operation; use ${ERROR_MEMORY_OPERATIONS.join(", ")}`, { operation, allowed: [...ERROR_MEMORY_OPERATIONS] });
  }
  const selected = operation as (typeof ERROR_MEMORY_OPERATIONS)[number];
  const ignored = Object.keys(args).filter((key) => !ERROR_MEMORY_FIELDS[selected]!.includes(key));
  if (ignored.length > 0) {
    fail("ERROR_MEMORY_ARGUMENT_NOT_APPLICABLE", `arguments ${ignored.join(", ")} are not applicable to error_memory operation ${selected}`, {
      operation: selected, ignored, allowed: [...ERROR_MEMORY_FIELDS[selected]!],
    });
  }
  const db = ctx.db();
  const recordId = optionalString(args, "record_id");
  let payload: unknown;
  switch (selected) {
    case "save":
      payload = saveErrorMemory(db, errorMemoryInput(args, ctx, true));
      break;
    case "search":
      payload = searchErrorMemory(db, {
        query: requireString(args, "query"), project: resolveProject(args, ctx), scope: optionalScope(args),
        limit: normalizeLimit(optionalInteger(args, "limit")), now: ctx.now?.() ?? new Date(),
      });
      break;
    case "get":
      payload = getErrorMemory(db, requireString(args, "record_id"));
      break;
    case "update":
      payload = updateErrorMemory(db, { ...errorMemoryInput(args, ctx, false), recordId: requireString(args, "record_id") });
      break;
    case "confirm":
      payload = confirmErrorMemory(db, {
        recordId: requireString(args, "record_id"),
        testCommand: args["test_command"], testResult: args["test_result"],
        evidence: args["evidence"], evidenceKind: args["evidence_kind"], now: ctx.now?.() ?? new Date(),
      });
      break;
    case "contest":
      payload = contestErrorMemory(db, {
        recordId: requireString(args, "record_id"), reason: requireString(args, "reason"),
        relatedRecordId: optionalString(args, "related_record_id"),
      });
      break;
    case "supersede":
      payload = supersedeErrorMemory(db, { ...errorMemoryInput(args, ctx, false), recordId: requireString(args, "record_id") });
      break;
  }
  // Error Memory remains authoritative. This optional temporal projection
  // records only a caller-reported occurrence and explicit Codebase Map refs;
  // it does not prove reproduction, symbol causality, or resolution.
  if (selected === "save" && isPlainObject(payload) && payload["created"] === true && typeof payload["id"] === "string") {
    try {
      const root = optionalString(args, "codebase_root") ?? ctx.root;
      if (root && hasTemporalKnowledgeSchema(db)) {
        const stored = getErrorMemory(db, payload["id"]);
        const entry = isPlainObject(stored["error_memory"]) ? stored["error_memory"] : {};
        projectErrorMemoryObserved(db, {
          project: resolveProject(args, ctx), root, session: derivedSessionId(ctx) ?? "session:unattributed",
          recordId: payload["id"],
          errorCode: typeof entry["error_code"] === "string" ? entry["error_code"] : null,
          state: typeof entry["state"] === "string" ? entry["state"] : null,
          codeRefs: Array.isArray(entry["code_refs"]) ? entry["code_refs"] as Array<{ path: string; symbol?: string | null; verified_by?: string | null }> : [],
          observedAt: (ctx.now?.() ?? new Date()).toISOString(),
          provenance: { source: "mcp", tool: "error_memory", operation: "save", caller_reported: true },
        });
      }
    } catch { /* temporal projection must not change the Error Memory result */ }
  }
  return ok(payload);
}

function handleSnapshot(args: Record<string, unknown>, ctx: ToolContext): ToolResult {
  const db = ctx.db();
  const now = ctx.now?.() ?? new Date();
  const result = createSnapshot(
    db,
    {
      objective: args["objective"],
      current_state: args["current_state"],
      completed: args["completed"],
      in_progress: args["in_progress"],
      blocked: args["blocked"],
      decisions: args["decisions"],
      evidence: args["evidence"],
      important_files: args["important_files"],
      next_action: args["next_action"],
    },
    {
      now,
      project: ctx.defaultProject,
      sessionId: ctx.sessionId,
    },
  );
  // R3c-I2 (E4). The mining this handler used to do here now happens inside
  // `createSnapshot` itself, so that `src/plugin/index.ts` - which calls
  // `createSnapshot` directly and never went through this function - stops being
  // the one caller that produced snapshots with no candidates.
  //
  // This handler is now a REPORTER of what createSnapshot did. It must not mine
  // again: a second pass would find the same drafts, and `saveCandidates` would
  // silently skip them as duplicates, so the count would be 0 and the model would
  // be told the snapshot produced nothing. The reported numbers are read straight
  // off the result so there is exactly one code path that can produce them.
  const candidatesError = result.candidates_error;
  return ok({
    id: result.id,
    created: result.created,
    ...(result.reason === undefined ? {} : { reason: result.reason }),
    superseded: result.superseded,
    candidates: result.candidates,
    ...(candidatesError === undefined ? {} : { candidates_error: candidatesError }),
  });
}

const CODEBASE_OPERATION_FIELDS: Readonly<Record<(typeof CODEBASE_MAP_OPERATIONS)[number], readonly string[]>> = Object.freeze({
  search: ["operation", "root", "query", "limit"],
  file: ["operation", "root", "path", "limit"],
  symbol: ["operation", "root", "symbol", "limit"],
  related_tests: ["operation", "root", "path", "symbol", "limit"],
  refresh: ["operation", "root", "rebuild"],
  stats: ["operation", "root", "verify_freshness"],
  impact: ["operation", "root", "path", "symbol", "mode", "max_depth", "max_results", "include_candidates", "edge_types", "verify_freshness"],
});

function handleCodebaseMap(args: Record<string, unknown>, ctx: ToolContext): ToolResult {
  const operation = requireString(args, "operation");
  if (!(CODEBASE_MAP_OPERATIONS as readonly string[]).includes(operation)) {
    fail("CODEBASE_OPERATION_INVALID", "unknown codebase map operation; use search, file, symbol, related_tests, refresh, stats, or impact", {
      operation,
      allowed: [...CODEBASE_MAP_OPERATIONS],
    });
  }
  const selected = operation as (typeof CODEBASE_MAP_OPERATIONS)[number];
  const allowed = CODEBASE_OPERATION_FIELDS[selected];
  const ignored = Object.keys(args).filter((key) => !allowed.includes(key) && args[key] !== null);
  if (ignored.length > 0) {
    fail("CODEBASE_ARGUMENT_NOT_APPLICABLE", "arguments " + ignored.join(", ") + " are not applicable to codebase_map operation " + selected, {
      operation: selected,
      ignored,
      allowed: [...allowed],
    });
  }
  const rootValue = optionalString(args, "root");
  const root = resolveCodebaseMapRoot(rootValue);
  const limitValue = optionalInteger(args, "limit");
  const limit = limitValue === undefined ? undefined : limitValue;
  let payload: unknown;
  switch (selected) {
    case "search":
      payload = searchCodebaseMap(root, requireString(args, "query"), { limit });
      break;
    case "file":
      payload = getCodebaseFile(root, requireString(args, "path"), { limit });
      break;
    case "symbol":
      payload = findCodebaseSymbol(root, requireString(args, "symbol"), { limit });
      break;
    case "related_tests": {
      const path = optionalString(args, "path");
      const symbol = optionalString(args, "symbol");
      payload = findCodebaseRelatedTests(root, { path, symbol }, { limit });
      break;
    }
    case "refresh": {
      const rebuild = optionalBoolean(args, "rebuild") ?? false;
      const projectionRootAvailable = Boolean(ctx.root || rootValue);
      let temporalProjectionDb: DatabaseSync | null = null;
      if (ctx.temporalProjectionEnabled && projectionRootAvailable) {
        try {
          const candidate = ctx.db();
          if (hasTemporalKnowledgeSchema(candidate)) temporalProjectionDb = candidate;
        } catch { /* temporal projection must not gate Codebase Map */ }
      }
      const onCommit = temporalProjectionDb === null ? undefined : (commit: CodebaseRefreshCommit): void => {
        if (commit.result.changes.added + commit.result.changes.updated + commit.result.changes.deleted === 0) return;
        try {
          const db = temporalProjectionDb!;
          const refresh = commit.result;
          const stats = { freshness: refresh.complete ? "current_at_check" : "partial", complete: refresh.complete, status: refresh.status, skipped: refresh.skipped, files: refresh.files, symbols: refresh.symbols, edges: refresh.edges, refreshed_at: refresh.refreshed_at, changed_symbols_truncated: commit.changed_symbols_truncated };
          const project = ctx.defaultProject;
          const session = ctx.trustedHostSessionId ?? ctx.coordinationSessionId ?? ctx.sessionId ?? "session:unattributed";
          projectCodebaseMapRefresh(db, { project, root, session, revision: `${refresh.refreshed_at}:${refresh.files}:${refresh.symbols}`, stats, changedSymbols: commit.changed_symbols, changedRelations: commit.changed_relations, changedRelationsTruncated: commit.changed_relations_truncated, observedAt: refresh.refreshed_at, provenance: { source: "mcp", tool: "codebase_map", operation: "refresh", refreshed_at: refresh.refreshed_at, changed_symbols_truncated: commit.changed_symbols_truncated, changed_relations_truncated: commit.changed_relations_truncated } });
        } catch { /* advisory projection */ }
      };
      payload = refreshCodebaseMap(root, { rebuild, ...(onCommit === undefined ? {} : { onCommit }) });
      break;
    }
    case "stats": {
      const verifyFreshness = optionalBoolean(args, "verify_freshness") ?? false;
      payload = getCodebaseMapStats(root, { verifyFreshness });
      break;
    }
    case "impact": {
      const path = optionalString(args, "path");
      const symbol = optionalString(args, "symbol");
      const mode = optionalString(args, "mode") ?? "impact";
      if (mode !== "direct" && mode !== "impact") {
        fail("CODEBASE_IMPACT_MODE_INVALID", "mode must be direct or impact", { mode });
      }
      const edgeTypes = optionalStringArray(args, "edge_types", 8);
      const allowedEdgeTypes = new Set(["calls", "imports", "test_for", "candidates"]);
      const invalidEdgeTypes = (edgeTypes ?? []).filter((item) => !allowedEdgeTypes.has(item));
      if (invalidEdgeTypes.length > 0) {
        fail("CODEBASE_IMPACT_EDGE_TYPES_INVALID", "edge_types contains unsupported values", {
          invalid: invalidEdgeTypes, allowed: [...allowedEdgeTypes],
        });
      }
      payload = analyzeCodebaseImpact(root, { path, symbol }, {
        mode,
        max_depth: optionalInteger(args, "max_depth"),
        max_results: optionalInteger(args, "max_results"),
        include_candidates: optionalBoolean(args, "include_candidates"),
        edge_types: edgeTypes,
        verify_freshness: optionalBoolean(args, "verify_freshness"),
      });
      break;
    }
  }
  return ok(payload);
}

function handleEngineeringInvariants(args: Record<string, unknown>): ToolResult {
  const operation = requireString(args, "operation");
  if (operation !== "list" && operation !== "get") {
    fail("ENGINEERING_INVARIANT_OPERATION_INVALID", "operation must be list or get", { operation, allowed: ["list", "get"] });
  }
  const allowed = operation === "list" ? ["operation", "query", "limit"] : ["operation", "id"];
  const ignored = Object.keys(args).filter((key) => !allowed.includes(key));
  if (ignored.length > 0) {
    fail("ENGINEERING_INVARIANT_ARGUMENT_NOT_APPLICABLE", `arguments ${ignored.join(", ")} are not applicable to engineering_invariants ${operation}`, {
      operation, ignored, allowed,
    });
  }
  if (operation === "get") {
    const id = requireString(args, "id").toUpperCase();
    if (id.length > 60) fail("ARG_INVALID", "id must not exceed 60 characters", { field: "id", maximum: 60 });
    const invariant = getEngineeringInvariant(id);
    if (invariant === null) fail("ENGINEERING_INVARIANT_NOT_FOUND", `no confirmed engineering invariant ${id} exists`, { id });
    return ok({
      catalog_version: ENGINEERING_INVARIANTS_VERSION,
      authority: ENGINEERING_INVARIANT_CONFLICT_POLICY,
      invariant,
    });
  }

  const query = optionalString(args, "query");
  if (query !== undefined && (query.trim() === "" || Array.from(query).length > 200)) {
    fail("ARG_INVALID", "query must contain 1 through 200 characters", { field: "query", maximum: 200 });
  }
  const requestedLimit = optionalInteger(args, "limit");
  if (requestedLimit !== undefined && (requestedLimit < 1 || requestedLimit > 20)) {
    fail("ENGINEERING_INVARIANT_LIMIT_INVALID", "limit must be an integer from 1 through 20", { limit: requestedLimit });
  }
  const results = listEngineeringInvariants(query, requestedLimit ?? 8);
  return ok({
    catalog_version: ENGINEERING_INVARIANTS_VERSION,
    authority: ENGINEERING_INVARIANT_CONFLICT_POLICY,
    total: results.length,
    results,
  });
}

const EXPERIENCE_OPERATION_FIELDS: Readonly<Record<(typeof EXPERIENCE_OPERATIONS)[number], readonly string[]>> = Object.freeze({
  search: ["operation", "root", "project", "task", "language", "framework", "change_type", "path", "symbol", "requirements", "related_errors", "limit", "max_skill_verification_age_days"],
  get: ["operation", "id", "root", "project"],
  prepare: ["operation", "id", "root", "project", "task", "target_path", "target_symbol", "slot_values"],
  feedback: ["operation", "recommendation_id", "project", "reaction", "outcome", "evidence_level", "source_type", "source_ref", "applied_diff_hash", "evidence_kind", "evidence", "failure_reason"],
  stats: ["operation"],
  skill_extract: ["operation", "root", "project"],
  skill_evaluate: ["operation", "root", "project", "skill_id", "version", "minimum_held_out_cases", "minimum_precision"],
  skill_get: ["operation", "root", "project", "skill_id", "version"],
  skill_feedback: ["operation", "root", "project", "skill_id", "version", "task_id", "run_id", "skill_application", "skill_outcome", "skill_source_type", "source_ref", "evidence", "feedback_id", "correction_reason"],
  skill_compose: ["operation", "root", "project", "skill_ids"],
  skill_deprecate: ["operation", "root", "project", "skill_id", "version", "skill_reason"],
  skill_stats: ["operation", "project"],
});

type ExperienceBrainOperation = (typeof EXPERIENCE_BRAIN_OPERATIONS)[number];
const EXPERIENCE_BRAIN_OPERATION_FIELDS: Readonly<Record<ExperienceBrainOperation, readonly string[]>> = Object.freeze({
  brain_recommend: ["operation", "root", "project", "scope", "task", "task_id", "plan_id", "category", "path", "symbol", "components", "related_errors", "constraints", "available_tools", "known_problem", "new_problem", "current_revision", "turn_id", "investigation_id", "max_chars"],
  brain_observe: ["operation", "root", "project", "scope", "task", "task_id", "plan_id", "category", "path", "symbol", "components", "related_errors", "constraints", "available_tools", "known_problem", "new_problem", "current_revision", "recommendation_id", "turn_id", "investigation_id", "agent_id", "trace_id", "source_event_id", "tool_use_id", "actual_strategy", "strategy", "actions", "skill_refs", "causal_probe_refs", "evidence_refs", "provenance", "reason"],
  brain_outcome: ["operation", "root", "project", "scope", "task", "task_id", "plan_id", "category", "path", "symbol", "components", "related_errors", "constraints", "available_tools", "known_problem", "new_problem", "current_revision", "recommendation_id", "turn_id", "investigation_id", "agent_id", "trace_id", "strategy", "actual_strategy", "attribution_method", "attribution_confidence", "outcome", "outcome_id", "source_event_id", "tool_use_id", "source_ref", "evidence_ref", "evidence_refs", "evidence_kind", "evidence_level", "confirmed", "reason"],
  brain_policy: ["operation", "root", "project", "scope"],
  brain_rollback: ["operation", "root", "project", "scope", "version", "reason"],
  collective_ingest: ["operation", "source_event_id"],
  collective_fuse: ["operation", "collective_ids", "fusion_key"],
  collective_inspect: ["operation", "collective_id", "collective_status", "collective_scope", "limit"],
  collective_context: ["operation", "task", "task_id", "investigation_id", "current_revision", "collective_scope", "limit", "max_chars"],
  collective_learning: ["operation", "current_revision", "collective_scope", "limit"],
  collective_retract: ["operation", "collective_id", "reason"],
  collective_bridge: ["operation", "task", "collective_id", "current_revision", "collective_scope", "limit"],
});

function optionalStringArray(args: Record<string, unknown>, field: string, maxItems: number): string[] | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > maxItems) fail("ARG_INVALID", `${field} must be an array with at most ${maxItems} items`, { field, maxItems });
  return value.map((item, index) => asExperienceString(item, `${field}[${index}]`, 500, true));
}

function optionalRecordArray(args: Record<string, unknown>, field: string, maxItems: number): Array<Record<string, unknown>> | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > maxItems) fail("ARG_INVALID", `${field} must be an array with at most ${maxItems} items`, { field, maxItems });
  return value.map((item, index) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) fail("ARG_INVALID", `${field}[${index}] must be an object`, { field, index });
    return item as Record<string, unknown>;
  });
}

function optionalRecord(args: Record<string, unknown>, field: string): Record<string, unknown> | undefined {
  const value = args[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) fail("ARG_INVALID", `${field} must be an object`, { field });
  return value as Record<string, unknown>;
}

/**
 * MCP callers can report observations, but they cannot assert that an action
 * came from a trusted hook or registered execution interface. Keep the
 * bounded claims for diagnostics while removing strategy/provenance markers
 * from the attribution input that the Brain uses for learning.
 */
function untrustedBrainActions(value: Array<Record<string, unknown>> | undefined): Array<Record<string, unknown>> | undefined {
  if (value === undefined) return undefined;
  return value.map((action) => {
    const copy = { ...action };
    delete copy.strategy;
    delete copy.actual_strategy;
    delete copy.actualStrategy;
    // Keep the caller's bounded action payload for diagnostics, but make its
    // trust boundary explicit. Attribution must ignore these actions because
    // MCP callers cannot prove that the activity actually happened.
    delete copy.observation_trust;
    copy.observation_trust = "UNTRUSTED_MCP";
    if (copy.provenance !== undefined) copy.provenance = { source: "mcp-caller", claims: copy.provenance };
    return copy;
  });
}

function asExperienceString(value: unknown, field: string, max: number, required = false): string {
  if (typeof value !== "string" || value.trim() === "") {
    if (required) fail("ARG_REQUIRED", `${field} is required and must be a non-empty string`, { field });
    fail("ARG_INVALID", `${field} must be a non-empty string`, { field });
  }
  if (Array.from(value).length > max) fail("ARG_INVALID", `${field} exceeds ${max} characters`, { field, max });
  return value.trim();
}

function optionalExperienceBrainScope(args: Record<string, unknown>): ExperienceBrainScope | undefined {
  const value = optionalString(args, "scope");
  if (value === undefined) return undefined;
  if (value !== "PROJECT" && value !== "GLOBAL") {
    fail("ARG_INVALID", "scope must be PROJECT or GLOBAL", { field: "scope", allowed: ["PROJECT", "GLOBAL"] });
  }
  return value;
}

function optionalCollectiveScope(args: Record<string, unknown>): "SESSION" | "PROJECT" | "WORKSPACE" | "GLOBAL" | undefined {
  const value = optionalString(args, "collective_scope");
  if (value === undefined) return undefined;
  if (value !== "SESSION" && value !== "PROJECT" && value !== "WORKSPACE" && value !== "GLOBAL") {
    fail("ARG_INVALID", "collective_scope must be SESSION, PROJECT, WORKSPACE, or GLOBAL", { field: "collective_scope" });
  }
  return value;
}

function collectiveParticipant(row: Record<string, unknown>, session: string): boolean {
  if ([row.source_session_id, row.executor_session_id, row.verifier_session_id].some((value) => String(value ?? "") === session)) return true;
  try {
    const parsed = JSON.parse(String(row.participant_roles_json ?? "[]")) as unknown;
    return Array.isArray(parsed) && parsed.some((item) => item !== null && typeof item === "object" && !Array.isArray(item) && String((item as Record<string, unknown>).session_id ?? "") === session);
  } catch { return false; }
}

function trustedCollectiveSession(db: DatabaseSync, identity: ReturnType<typeof richWorkspaceIdentity>, session: string | null, now: Date): boolean {
  if (!session) return false;
  return db.prepare(`SELECT 1 FROM coordination_sessions
    WHERE workspace_id=? AND project_id=? AND root_key=? AND session_id=?
      AND presence_status IN ('ACTIVE','IDLE')
      AND (presence_expires_at IS NULL OR presence_expires_at>?) LIMIT 1`)
    .get(identity.workspace_id, identity.project_id, identity.root_key, session, now.toISOString()) !== undefined;
}

function experienceStoreFor(ctx: ToolContext, root?: string): { store: ExperienceStore; owned: boolean } {
  if (ctx.experienceStore !== undefined) {
    return { store: typeof ctx.experienceStore === "function" ? ctx.experienceStore(root) : ctx.experienceStore, owned: false };
  }
  return { store: openExperienceStore({ root }), owned: true };
}

function handleCodebaseExperience(args: Record<string, unknown>, ctx: ToolContext): ToolResult {
  const operation = requireString(args, "operation");
  const isBrainOperation = (EXPERIENCE_BRAIN_OPERATIONS as readonly string[]).includes(operation);
  if (!isBrainOperation && !(EXPERIENCE_OPERATIONS as readonly string[]).includes(operation)) {
    fail("EXPERIENCE_OPERATION_INVALID", `unknown codebase_experience operation; use ${[...EXPERIENCE_OPERATIONS, ...EXPERIENCE_BRAIN_OPERATIONS].join(", ")}`, { operation, allowed: [...EXPERIENCE_OPERATIONS, ...EXPERIENCE_BRAIN_OPERATIONS] });
  }
  const selected = operation as (typeof EXPERIENCE_OPERATIONS)[number];
  const brainSelected = operation as ExperienceBrainOperation;
  const allowed = isBrainOperation ? EXPERIENCE_BRAIN_OPERATION_FIELDS[brainSelected] : EXPERIENCE_OPERATION_FIELDS[selected];
  const ignored = Object.keys(args).filter((key) => !allowed.includes(key));
  if (ignored.length > 0) {
    fail("EXPERIENCE_ARGUMENT_NOT_APPLICABLE", `arguments ${ignored.join(", ")} are not applicable to codebase_experience ${selected}`, { operation: selected, ignored, allowed });
  }
  const root = optionalString(args, "root");
  const project = optionalString(args, "project") ?? ctx.defaultProject;
  const { store, owned } = experienceStoreFor(ctx, root ?? undefined);
  try {
    const now = ctx.now?.() ?? new Date();
    if (isBrainOperation) {
      if (operation.startsWith("collective_")) {
        const collectiveIdentity = richWorkspaceIdentity(ctx);
        const collectiveDb = ctx.db();
        const trustedSession = ctx.coordinationSessionId?.trim() || null;
        if ((operation === "collective_ingest" || operation === "collective_retract" || operation === "collective_bridge") && trustedSession === null) {
          return unattributedResult(operation);
        }
        if (operation === "collective_fuse" && !trustedCollectiveSession(collectiveDb, collectiveIdentity, trustedSession, now)) {
          return unattributedResult(operation);
        }
        if (operation === "collective_ingest") {
          return ok(ingestCollectiveCoordinationEvent(collectiveDb, {
            identity: collectiveIdentity,
            source_event_id: asExperienceString(args["source_event_id"], "source_event_id", 300, true),
            evidence_db: collectiveDb,
            now,
          }));
        }
        if (operation === "collective_fuse") {
          const ids = optionalStringArray(args, "collective_ids", 64);
          const fusionKey = optionalString(args, "fusion_key");
          const candidateRows = ids !== undefined && ids.length > 0
            ? collectiveDb.prepare(`SELECT source_session_id,executor_session_id,verifier_session_id,participant_roles_json FROM experience_brain_collective_events WHERE workspace_id=? AND project_id=? AND root_key=? AND collective_id IN (${ids.map(() => "?").join(",")}) AND status='ACTIVE'`).all(collectiveIdentity.workspace_id, collectiveIdentity.project_id, collectiveIdentity.root_key, ...ids) as Array<Record<string, unknown>>
            : fusionKey
              ? collectiveDb.prepare("SELECT source_session_id,executor_session_id,verifier_session_id,participant_roles_json FROM experience_brain_collective_events WHERE workspace_id=? AND project_id=? AND root_key=? AND fusion_key=? AND status='ACTIVE'").all(collectiveIdentity.workspace_id, collectiveIdentity.project_id, collectiveIdentity.root_key, fusionKey) as Array<Record<string, unknown>>
              : [];
          if (trustedSession === null || candidateRows.length === 0 || !candidateRows.some((row) => collectiveParticipant(row, trustedSession))) {
            return ok({ operation, status: "DENIED", reason: "trusted session is not a participant in the collective source set" });
          }
          return ok(fuseCollectiveEvidence(collectiveDb, {
            identity: collectiveIdentity,
            collective_ids: ids,
            fusion_key: fusionKey,
            now,
          }));
        }
        if (operation === "collective_inspect") {
          return ok(inspectCollectiveExperience(collectiveDb, {
            identity: collectiveIdentity,
            collective_id: optionalString(args, "collective_id"),
            status: optionalString(args, "collective_status") as never,
            limit: optionalInteger(args, "limit"),
            scope: optionalCollectiveScope(args),
            session_id: trustedSession ?? undefined,
          }));
        }
        if (operation === "collective_context") {
          return ok(collectiveExperienceContext(collectiveDb, {
            identity: collectiveIdentity,
            task: optionalString(args, "task") ?? undefined,
            task_id: optionalString(args, "task_id"),
            investigation_id: optionalString(args, "investigation_id"),
            revision: optionalString(args, "current_revision"),
            limit: optionalInteger(args, "limit"),
            max_chars: optionalInteger(args, "max_chars"),
            scope: optionalCollectiveScope(args),
            session_id: trustedSession ?? undefined,
            experienceStore: store,
          }));
        }
        if (operation === "collective_learning") {
          const learningScope = optionalCollectiveScope(args);
          if (learningScope === "SESSION") fail("ARG_INVALID", "collective_learning does not support SESSION scope; use collective_context with a trusted session", { field: "collective_scope" });
          return ok({ operation, status: "OK", signals: collectiveExperienceLearningSignals(collectiveDb, {
            identity: collectiveIdentity,
            revision: optionalString(args, "current_revision"),
            limit: optionalInteger(args, "limit"),
            scope: learningScope as "PROJECT" | "WORKSPACE" | "GLOBAL" | undefined,
          }) });
        }
        if (operation === "collective_retract") {
          const collectiveId = asExperienceString(args["collective_id"], "collective_id", 120, true);
          const owner = collectiveDb.prepare("SELECT source_session_id,executor_session_id,verifier_session_id FROM experience_brain_collective_events WHERE collective_id=? AND workspace_id=? AND project_id=? AND root_key=? LIMIT 1")
            .get(collectiveId, collectiveIdentity.workspace_id, collectiveIdentity.project_id, collectiveIdentity.root_key) as { source_session_id?: string; executor_session_id?: string; verifier_session_id?: string } | undefined;
          if (owner === undefined || ![owner.source_session_id, owner.executor_session_id, owner.verifier_session_id].includes(trustedSession)) {
            return ok({ operation, status: "DENIED", collective_id: collectiveId, reason: "trusted session is not a participant in this collective record" });
          }
          return ok(retractCollectiveExperience(collectiveDb, { identity: collectiveIdentity, collective_id: collectiveId, reason: asExperienceString(args["reason"], "reason", 1_000, true), now }));
        }
        if (trustedSession === null || !trustedCollectiveSession(collectiveDb, collectiveIdentity, trustedSession, now)) return unattributedResult(operation);
        const bridgeCandidates = collectiveExperienceLearningSignals(collectiveDb, {
          identity: collectiveIdentity,
          revision: optionalString(args, "current_revision"),
          limit: optionalInteger(args, "limit"),
          scope: (() => {
            const bridgeScope = optionalCollectiveScope(args);
            if (bridgeScope === "SESSION" || bridgeScope === "GLOBAL") fail("ARG_INVALID", "collective_bridge supports PROJECT or WORKSPACE scope only", { field: "collective_scope" });
            return bridgeScope as "PROJECT" | "WORKSPACE" | undefined;
          })(),
        });
        const requestedCollectiveId = optionalString(args, "collective_id");
        const bridgeCandidate = requestedCollectiveId === undefined
          ? bridgeCandidates.find((candidate) => collectiveDb.prepare("SELECT 1 FROM experience_brain_outcomes WHERE scope='PROJECT' AND project=? AND root_key=? AND source_ref=? LIMIT 1").get(collectiveIdentity.project_id, collectiveIdentity.root_key, String(candidate.signal_id)) === undefined) ?? bridgeCandidates[0]
          : bridgeCandidates.find((candidate) => String(candidate.signal_id) === requestedCollectiveId);
        if (bridgeCandidate !== undefined) {
          const bridgeRow = collectiveDb.prepare("SELECT source_session_id,executor_session_id,verifier_session_id,participant_roles_json FROM experience_brain_collective_events WHERE collective_id=? AND workspace_id=? AND project_id=? AND root_key=? LIMIT 1")
            .get(String(bridgeCandidate.signal_id), collectiveIdentity.workspace_id, collectiveIdentity.project_id, collectiveIdentity.root_key) as Record<string, unknown> | undefined;
          if (bridgeRow === undefined || !collectiveParticipant(bridgeRow, trustedSession)) return ok({ operation, status: "DENIED", signal_id: bridgeCandidate.signal_id, reason: "trusted session is not a participant in the collective signal" });
        }
        const bridgeResult = bridgeCollectiveExperienceLearning(collectiveDb, {
          identity: collectiveIdentity,
          policyDb: collectiveDb,
          experienceStore: store,
          task: asExperienceString(args["task"], "task", 1_200, true),
          collective_id: String(bridgeCandidate?.signal_id ?? requestedCollectiveId ?? ""),
          revision: optionalString(args, "current_revision"),
          limit: optionalInteger(args, "limit"),
          scope: optionalCollectiveScope(args) as "PROJECT" | "WORKSPACE" | undefined,
        });
        const memoryExchange = publishLinkedExperienceMemory(ctx, project, root, bridgeResult, bridgeCandidate?.signal_id === undefined ? requestedCollectiveId : String(bridgeCandidate.signal_id));
        return ok({ ...bridgeResult, ...(memoryExchange === undefined ? {} : { memory_exchange: memoryExchange }) });
      }
      const brainInput = {
        task: optionalString(args, "task") ?? "",
        project,
        root: root ?? undefined,
        task_id: optionalString(args, "task_id"),
        plan_id: optionalString(args, "plan_id"),
        recommendation_id: optionalString(args, "recommendation_id"),
         session_id: ctx.sessionId ?? undefined,
         turn_id: optionalString(args, "turn_id"),
         investigation_id: optionalString(args, "investigation_id"),
         agent_id: optionalString(args, "agent_id"),
         trace_id: optionalString(args, "trace_id"),
        scope: optionalExperienceBrainScope(args),
        category: optionalString(args, "category"),
        path: optionalString(args, "path"),
        symbol: optionalString(args, "symbol"),
        components: optionalStringArray(args, "components", 12),
        relatedErrors: optionalStringArray(args, "related_errors", 8),
        constraints: optionalStringArray(args, "constraints", 12),
        availableTools: optionalStringArray(args, "available_tools", 16),
        knownProblem: args["known_problem"] === true,
        newProblem: args["new_problem"] === true,
        currentRevision: optionalString(args, "current_revision"),
        now,
        db: ctx.db(),
        policyDb: ctx.db(),
        experienceStore: store,
        observability: ctx.runtimeObservability,
      };
      if (brainSelected === "brain_recommend") {
        const recommendation = recommendExperienceStrategy(brainInput, store);
        const maxChars = optionalInteger(args, "max_chars");
        return ok({ ...recommendation, ...(maxChars === undefined ? {} : { context: formatExperienceBrainContext(recommendation, maxChars) }) });
      }
      if (brainSelected === "brain_observe") {
        const callerProvenance = optionalRecord(args, "provenance");
        const observationResult = recordExperienceBrainObservation({
          ...brainInput,
          // Strategy claims are intentionally ignored at this public
          // boundary. The Brain may attribute only the observed action
          // sequence; explicit attribution is reserved for trusted hooks or
          // registered execution interfaces.
          strategy: undefined,
          actual_strategy: undefined,
          source_event_id: optionalString(args, "source_event_id"),
          tool_use_id: optionalString(args, "tool_use_id"),
          actions: untrustedBrainActions(optionalRecordArray(args, "actions", 64)),
          skill_refs: optionalStringArray(args, "skill_refs", 16),
          causal_probe_refs: optionalStringArray(args, "causal_probe_refs", 16),
          evidence_refs: optionalStringArray(args, "evidence_refs", 32),
          provenance: callerProvenance === undefined ? { source: "mcp-caller", event: "brain_observe" } : { source: "mcp-caller", event: "brain_observe", claims: callerProvenance },
          reason: optionalString(args, "reason"),
        }, store);
        const observationEvidence = optionalStringArray(args, "evidence_refs", 32) ?? [];
        const projectionRoot = ctx.root ?? root;
        if (projectionRoot && (observationResult.status === "RECORDED" || observationResult.status === "DUPLICATE") && typeof observationResult.trace_id === "string") {
          try {
            const db = ctx.db();
            if (hasTemporalKnowledgeSchema(db)) projectExperienceObservation(db, { project, root: projectionRoot, session: ctx.trustedHostSessionId ?? ctx.coordinationSessionId ?? ctx.sessionId ?? "session:unattributed", eventId: observationResult.trace_id, outcome: "OBSERVATION", evidenceState: "CANDIDATE", evidenceRefs: observationEvidence, observedAt: now.toISOString(), provenance: { source: "mcp", tool: "brain_observe" } });
          } catch { /* advisory projection */ }
        }
        if (ctx.experienceMemory !== undefined && observationResult.status === "RECORDED" && observationEvidence.length > 0) {
          const trustedSession = ctx.trustedHostSessionId ?? ctx.coordinationSessionId ?? null;
          const trustedRoot = ctx.root ?? root;
          const exchange = trustedSession === null || trustedRoot === undefined
            ? { status: "UNATTRIBUTED" as const, reason: "trusted host session/root is unavailable" }
            : (() => {
              try {
                return ctx.experienceMemory!({
                  project,
                  root: trustedRoot,
                  session: trustedSession,
                  outcome: {
                    trace_id: observationResult.trace_id,
                    outcome: "OBSERVATION",
                    status: observationResult.status,
                    text: `Experience observation recorded (${String(observationResult.added_actions ?? 0)} actions)`,
                  },
                  evidenceRefs: [...new Set(observationEvidence)].slice(0, 16),
                });
              } catch {
                return { status: "FAILED" as const, reason: "experience observation publication failed" };
              }
            })();
          return ok({ ...observationResult, memory_exchange: exchange });
        }
        return ok(observationResult);
      }
      if (brainSelected === "brain_outcome") {
        const submittedStrategy = optionalString(args, "strategy") ?? optionalString(args, "actual_strategy");
        if (submittedStrategy === undefined) fail("ARG_REQUIRED", "strategy or actual_strategy is required", { field: "strategy" });
        const outcomeResult = recordExperienceBrainOutcome({
          ...brainInput,
          strategy: submittedStrategy,
          actual_strategy: optionalString(args, "actual_strategy"),
          attribution_method: optionalString(args, "attribution_method"),
          attribution_confidence: optionalString(args, "attribution_confidence"),
          outcome: asExperienceString(args["outcome"], "outcome", 40, true),
          outcome_id: optionalString(args, "outcome_id"),
          source_event_id: optionalString(args, "source_event_id"),
          tool_use_id: optionalString(args, "tool_use_id"),
          source_ref: optionalString(args, "source_ref"),
          evidence_ref: optionalString(args, "evidence_ref"),
          evidence_refs: optionalStringArray(args, "evidence_refs", 32),
          evidence_kind: optionalString(args, "evidence_kind"),
          evidence_level: optionalString(args, "evidence_level"),
          confirmed: args["confirmed"] === true,
          reason: optionalString(args, "reason"),
        }, store);
        const projectionRoot = ctx.root ?? root;
        const temporalOutcomeId = typeof outcomeResult.outcome_id === "string" ? outcomeResult.outcome_id : undefined;
        if (projectionRoot && temporalOutcomeId) {
          try {
            const db = ctx.db();
            if (!hasTemporalKnowledgeSchema(db)) throw new Error("TEMPORAL_SCHEMA_UNAVAILABLE");
            const evidenceRefs = [...new Set([...(optionalStringArray(args, "evidence_refs", 32) ?? []), ...(typeof outcomeResult.evidence_ref === "string" ? [outcomeResult.evidence_ref] : [])])].slice(0, 16);
            projectExperienceObservation(db, { project, root: projectionRoot, session: ctx.trustedHostSessionId ?? ctx.coordinationSessionId ?? ctx.sessionId ?? "session:unattributed", eventId: temporalOutcomeId, outcome: String(outcomeResult.outcome ?? "UNKNOWN"), outcomeId: temporalOutcomeId, evidenceState: outcomeResult.accepted === true ? "VERIFIED" : "CANDIDATE", evidenceRefs, observedAt: now.toISOString(), provenance: { source: "mcp", tool: "brain_outcome" } });
          } catch { /* advisory projection */ }
        }
        const publishableOutcome = outcomeResult.status === "QUEUED" || outcomeResult.status === "UPDATED";
        if (ctx.experienceMemory !== undefined && publishableOutcome) {
          const signal = outcomeResult.learning_signal !== null && typeof outcomeResult.learning_signal === "object" && !Array.isArray(outcomeResult.learning_signal)
            ? outcomeResult.learning_signal as Record<string, unknown>
            : {};
          const evidenceRefs = [...new Set([
            ...(optionalStringArray(args, "evidence_refs", 32) ?? []),
            ...(typeof outcomeResult.evidence_ref === "string" ? [outcomeResult.evidence_ref] : []),
            ...(typeof signal.evidence_ref === "string" ? [signal.evidence_ref] : []),
          ])].slice(0, 16);
          const trustedSession = ctx.trustedHostSessionId ?? ctx.coordinationSessionId ?? null;
          const trustedRoot = ctx.root ?? root;
          const exchange = trustedSession === null || trustedRoot === undefined
            ? { status: "UNATTRIBUTED" as const, reason: "trusted host session/root is unavailable" }
            : (() => {
              try {
                return ctx.experienceMemory!({
                  project,
                  root: trustedRoot,
                  session: trustedSession,
                  outcome: {
                    outcome_id: outcomeResult.outcome_id,
                    trace_id: outcomeResult.trace_id,
                    strategy: outcomeResult.strategy,
                    outcome: outcomeResult.outcome,
                    accepted: outcomeResult.accepted,
                    status: outcomeResult.status,
                  },
                  evidenceRefs,
                });
              } catch {
                return { status: "FAILED" as const, reason: "experience outcome publication failed" };
              }
            })();
          return ok({ ...outcomeResult, memory_exchange: exchange });
        }
        return ok(outcomeResult);
      }
      if (brainSelected === "brain_policy") return ok(inspectExperienceBrainPolicy(brainInput, store));
      return ok(rollbackExperienceBrainPolicy({ ...brainInput, version: optionalInteger(args, "version"), reason: optionalString(args, "reason") }, store));
    }
    if (selected === "search") {
      const task = asExperienceString(args["task"], "task", 1200, true);
      const maxSkillAgeDays = optionalInteger(args, "max_skill_verification_age_days");
      if (maxSkillAgeDays !== undefined && (maxSkillAgeDays < 1 || maxSkillAgeDays > MAX_SKILL_VERIFICATION_AGE_DAYS)) {
        fail("ARG_INVALID", `max_skill_verification_age_days must be between 1 and ${MAX_SKILL_VERIFICATION_AGE_DAYS}`, { field: "max_skill_verification_age_days" });
      }
        const precedents = searchExperience({
        db: ctx.db(), root: asExperienceString(root, "root", 1000, true), project,
        task, language: optionalString(args, "language"), framework: optionalString(args, "framework"), changeType: optionalString(args, "change_type"), path: optionalString(args, "path"), symbol: optionalString(args, "symbol"), requirements: optionalStringArray(args, "requirements", 12), relatedErrors: optionalStringArray(args, "related_errors", 8), limit: optionalInteger(args, "limit"), now, observability: ctx.runtimeObservability,
      }, store);
      let verifiedSkills: Record<string, unknown>;
      try {
        verifiedSkills = searchVerifiedExperienceSkills(store, { task, project, root: asExperienceString(root, "root", 1000, true), limit: Math.min(5, optionalInteger(args, "limit") ?? 3), maxVerificationAgeDays: maxSkillAgeDays, now });
      } catch (error) {
        verifiedSkills = { status: "UNAVAILABLE", results: [], reason: error instanceof Error ? error.message : String(error) };
      }
      return ok({ ...precedents, verified_skills: verifiedSkills });
    }
    if (selected === "get") return ok(getExperience({ id: asExperienceString(args["id"], "id", 100, true), root: root ?? undefined, project, now, observability: ctx.runtimeObservability }, store));
    if (selected === "prepare") return ok(prepareExperience({ id: asExperienceString(args["id"], "id", 100, true), root: asExperienceString(root, "root", 1000, true), project, task: optionalString(args, "task"), targetPath: optionalString(args, "target_path"), targetSymbol: optionalString(args, "target_symbol"), slotValues: (args["slot_values"] as Record<string, string> | undefined), now, observability: ctx.runtimeObservability }, store));
    if (selected === "feedback") return ok(recordExperienceFeedback({ recommendationId: asExperienceString(args["recommendation_id"], "recommendation_id", 100, true), project, reaction: args["reaction"], outcome: args["outcome"], evidenceLevel: args["evidence_level"], sourceType: args["source_type"], sourceRef: args["source_ref"], appliedDiffHash: args["applied_diff_hash"], evidenceKind: args["evidence_kind"], evidence: args["evidence"], failureReason: args["failure_reason"], now, observability: ctx.runtimeObservability }, store));
    if (selected === "skill_extract") {
      const { store: aiPanic, owned: ownedAiPanic } = aiPanicStoreFor(ctx, project);
      try { return ok(extractExperienceSkillCandidates(store, aiPanic, { project, root: asExperienceString(root, "root", 1000, true), now })); }
      catch (error) { return ok({ operation: "skill_extract", status: "BLOCKED", candidates: [], reason: error instanceof Error ? error.message : String(error) }); }
      finally { if (ownedAiPanic) aiPanic.close(); }
    }
    if (selected === "skill_evaluate") {
      const { store: aiPanic, owned: ownedAiPanic } = aiPanicStoreFor(ctx, project);
      try {
        return ok(evaluateExperienceSkill(store, aiPanic, {
          skillId: asExperienceString(args["skill_id"], "skill_id", 100, true),
          version: optionalInteger(args, "version"), project,
          root: asExperienceString(root, "root", 1000, true),
          minimumHeldOutCases: optionalInteger(args, "minimum_held_out_cases"),
          minimumPrecision: typeof args["minimum_precision"] === "number" ? args["minimum_precision"] : undefined,
          now,
        }));
      } catch (error) { return ok({ operation: "skill_evaluate", status: "BLOCKED", promotion_eligible: false, reason: error instanceof Error ? error.message : String(error) }); }
      finally { if (ownedAiPanic) aiPanic.close(); }
    }
    if (selected === "skill_get") return ok(getExperienceSkill(store, { skillId: asExperienceString(args["skill_id"], "skill_id", 100, true), version: optionalInteger(args, "version"), project, root: asExperienceString(root, "root", 1000, true) }));
    if (selected === "skill_feedback") {
      const version = optionalInteger(args, "version");
      if (version === undefined) fail("ARG_REQUIRED", "version is required for skill feedback");
      const input = {
        skillId: asExperienceString(args["skill_id"], "skill_id", 100, true),
        version,
        project,
        root: asExperienceString(root, "root", 1000, true),
        taskId: optionalString(args, "task_id"),
        runId: optionalString(args, "run_id"),
        application: args["skill_application"],
        outcome: args["skill_outcome"],
        sourceType: args["skill_source_type"],
        sourceRef: asExperienceString(args["source_ref"], "source_ref", 300, true),
        evidence: optionalString(args, "evidence"),
      };
      const feedbackId = optionalString(args, "feedback_id");
      const correctionReason = optionalString(args, "correction_reason");
      if ((feedbackId === undefined) !== (correctionReason === undefined)) fail("ARG_REQUIRED", "feedback_id and correction_reason must be supplied together for a correction");
      if (feedbackId !== undefined && correctionReason !== undefined) return ok(correctExperienceSkillFeedback(store, { ...input, feedbackId, reason: correctionReason }));
      return ok(recordExperienceSkillFeedback(store, input));
    }
    if (selected === "skill_compose") return ok(composeExperienceSkills(store, { skillIds: optionalStringArray(args, "skill_ids", 4) ?? [], project, root: asExperienceString(root, "root", 1000, true), now }));
    if (selected === "skill_deprecate") return ok(deprecateExperienceSkill(store, { skillId: asExperienceString(args["skill_id"], "skill_id", 100, true), version: optionalInteger(args, "version"), project, root: asExperienceString(root, "root", 1000, true), reason: asExperienceString(args["skill_reason"], "skill_reason", 500, true), now }));
    if (selected === "skill_stats") return ok(experienceSkillStats(store, optionalString(args, "project") ?? project));
    return ok(getExperienceStats(store));
  } finally {
    if (owned) store.close();
  }
}

const AI_PANIC_OPERATION_FIELDS: Readonly<Record<(typeof AI_PANIC_OPERATIONS)[number], readonly string[]>> = Object.freeze({
  analyze_prompt: ["operation", "prompt", "project", "root", "target_symbols", "target_paths", "file_scope", "evaluation_skill_id", "include_verified_skills", "current_state", "deliverables", "acceptance_criteria", "constraints", "context_sources"],
  create_plan: ["operation", "analysis_id", "project", "idempotency_key"],
  revise_plan: ["operation", "plan_id", "analysis_id", "project", "reason", "idempotency_key"],
  get_plan: ["operation", "plan_id", "project"],
  get_agent_profile: ["operation", "agent_id", "prompt_hash"],
  claim_task: ["operation", "plan_id", "project", "agent_id", "task_id", "prompt_hash", "lease_seconds", "idempotency_key"],
  report_progress: ["operation", "plan_id", "project", "task_id", "agent_id", "status", "message", "blocked_reason", "expected_revision", "expected_task_revision", "idempotency_key"],
  submit_result: ["operation", "plan_id", "project", "task_id", "agent_id", "result", "checks", "changed_files", "expected_revision", "expected_task_revision", "idempotency_key"],
  get_gate: ["operation", "plan_id", "project"],
  record_verdict: ["operation", "plan_id", "project", "analyzer_id", "analyzer_version", "verdict", "criteria", "tests", "result_id", "result_version", "evidence", "dispatch_id", "remarks", "idempotency_key"],
  finalize_task: ["operation", "plan_id", "project"],
  stats: ["operation", "project"],
  compile_context: ["operation", "plan_id", "project", "task_id", "root", "max_bytes"],
  get_context: ["operation", "context_id", "project", "root", "plan_id", "current_revision"],
  context_stats: ["operation", "project"],
  append_evidence: ["operation", "project", "plan_id", "task_id", "revision", "event_type", "category", "source", "source_revision", "criteria", "checks", "changed_files", "symbols", "command", "result", "evidence_status", "previous_id", "dedupe_key", "idempotency_key", "actor_id", "attempt", "correlation_id"],
  get_evidence: ["operation", "project", "evidence_id"],
  list_evidence: ["operation", "project", "plan_id", "task_id", "evidence_status", "limit"],
  list_execution_events: ["operation", "project", "plan_id", "task_id", "event_type", "limit"],
  verify_evidence_status: ["operation", "project", "evidence_id", "current_revision"],
  invalidate_evidence: ["operation", "project", "evidence_id", "reason", "current_revision"],
  evidence_stats: ["operation", "project"],
  protocol: ["operation"],
  validate_protocol: ["operation", "contract_type", "contract"],
  outcome_stats: ["operation", "project", "plan_id"],
  orchestrate: ["operation", "plan_id", "project", "available_parallelism"],
  dispatch_task: ["operation", "plan_id", "project", "task_id", "agent_id", "prompt_hash", "idempotency_key", "root", "target_symbols", "target_paths"],
  verify_task: ["operation", "plan_id", "project", "task_id", "agent_id", "idempotency_key"],
  integrate_task: ["operation", "plan_id", "project", "task_id", "agent_id", "idempotency_key"],
  cancel_task: ["operation", "plan_id", "project", "task_id", "revision", "root", "idempotency_key"],
  reconcile_task: ["operation", "plan_id", "project", "task_id", "revision", "root", "idempotency_key"],
  recover_tasks: ["operation", "plan_id", "project", "task_id", "limit"],
  presence_register: ["operation", "agent_id", "status", "ttl_ms", "metadata", "presence_visibility", "private_mode"],
  presence_touch: ["operation", "ttl_ms"],
  presence_list: ["operation"],
  presence_end: ["operation"],
  event_publish: ["operation", "event_type", "visibility", "payload", "source", "tool", "dedup_key", "task_ids", "file_refs", "symbol_refs", "provenance", "confidence", "event_status", "evidence_refs"],
  event_feed: ["operation", "event_type", "limit"],
  claim_acquire: ["operation", "agent_id", "task_id", "work_type", "reason", "scopes", "paths", "modules", "symbols", "ttl_ms"],
  claim_renew: ["operation", "claim_id", "ttl_ms"],
  claim_release: ["operation", "claim_id", "reason"],
  claim_inspect: ["operation"],
  claim_conflicts: ["operation"],
  handoff_offer: ["operation", "to_session", "task_id", "claim_id", "summary", "goal", "criteria", "changed_files", "investigation_ref", "evidence_refs", "skill_refs", "facts", "hypotheses", "disproved", "checks", "blockers", "next_step", "constraints", "ttl_ms", "dedup_key"],
  handoff_list: ["operation"],
  handoff_accept: ["operation", "handoff_id"],
  handoff_decline: ["operation", "handoff_id"],
  handoff_complete: ["operation", "handoff_id"],
  handoff_return: ["operation", "handoff_id"],
});

function aiPanicStoreFor(ctx: ToolContext, project?: string): { store: AiPanicStore; owned: boolean } {
  if (ctx.aiPanicStore !== undefined) {
    return { store: typeof ctx.aiPanicStore === "function" ? ctx.aiPanicStore(project) : ctx.aiPanicStore, owned: false };
  }
  return { store: openAiPanicStore(), owned: true };
}

const COORDINATION_OPERATIONS = new Set<string>([
  "presence_register", "presence_touch", "presence_list", "presence_end", "event_publish", "event_feed",
  "claim_acquire", "claim_renew", "claim_release", "claim_inspect", "claim_conflicts",
  "handoff_offer", "handoff_list", "handoff_accept", "handoff_decline", "handoff_complete", "handoff_return",
]);

function coordinationSession(ctx: ToolContext): string | null {
  return ctx.coordinationSessionId?.trim() || null;
}

function coordinationPlaneSession(ctx: ToolContext): string | null {
  return ctx.coordinationPlaneSessionId?.trim() || null;
}

function coordinationPayload(args: Record<string, unknown>, field: string): Record<string, unknown> | undefined {
  const value = args[field];
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) fail("ARG_INVALID", `${field} must be a JSON object`, { field });
  return value;
}

function coordinationArray(args: Record<string, unknown>, field: string, max = 64): string[] | undefined {
  return optionalStringArray(args, field, max);
}

function coordinationStoreFor(ctx: ToolContext): { store: CoordinationStore; owned: boolean } {
  try {
    if (ctx.coordinationStore !== undefined) {
      return {
        store: typeof ctx.coordinationStore === "function" ? ctx.coordinationStore() : ctx.coordinationStore,
        owned: false,
      };
    }
    return {
          store: openCoordinationStore({ env: process.env, cwd: ctx.root ?? process.cwd(), observability: ctx.runtimeObservability }),
      owned: true,
    };
  } catch (error) {
    if (error instanceof BlackBirdError && [
      "COORDINATION_STORE_UNAVAILABLE",
      "COORDINATION_SCHEMA_REQUIRED",
    ].includes(error.code)) throw error;
    fail(
      "COORDINATION_STORE_UNAVAILABLE",
      `coordination storage is unavailable; no coordination state was changed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error instanceof Error ? error.message : String(error) },
    );
  }
}

function coordinationPlaneStoreFor(ctx: ToolContext): { store: CoordinationPlaneStore; owned: boolean } {
  try {
    if (ctx.coordinationPlaneStore !== undefined) {
      return {
        store: typeof ctx.coordinationPlaneStore === "function" ? ctx.coordinationPlaneStore() : ctx.coordinationPlaneStore,
        owned: false,
      };
    }
    const mode = process.env.BBDB_COORDINATION_USE_PRIMARY?.trim().toLowerCase();
    if (mode !== "false") {
      try {
        // Lite/UI uses the primary V16 coordination tables when the migrated
        // schema is available. An unset flag may fall back to the legacy
        // sidecar for older compatibility deployments; explicit true fails
        // closed instead of silently changing storage.
        return {
          store: openCoordinationStore({ env: process.env, cwd: ctx.root ?? process.cwd(), observability: ctx.runtimeObservability }) as CoordinationPlaneStore,
          owned: true,
        };
      } catch (error) {
        if (mode === "true") throw error;
      }
    }
    return {
      store: openCoordinationPlaneStore({ env: process.env, cwd: ctx.root ?? process.cwd() }),
      owned: true,
    };
  } catch (error) {
    if (error instanceof BlackBirdError && [
      "COORDINATION_STORE_UNAVAILABLE",
      "COORDINATION_DB_NOT_CONFIGURED",
      "COORDINATION_DB_MUST_BE_SEPARATE",
    ].includes(error.code)) throw error;
    fail(
      "COORDINATION_STORE_UNAVAILABLE",
      `coordination control plane is unavailable; no coordination state was changed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error instanceof Error ? error.message : String(error) },
    );
  }
}

function boundedWorkspaceEventRows(rows: Array<Record<string, unknown>>, maxBytes = 24_000): Array<Record<string, unknown>> {
  const selected: Array<Record<string, unknown>> = [];
  let used = 2;
  // Keep the newest rows while retaining ascending sequence order in the
  // response. A single oversized payload is represented as metadata rather
  // than allowing an unbounded MCP response.
  for (const row of [...rows].reverse()) {
    let candidate = row;
    const encoded = JSON.stringify(candidate);
    if (encoded.length > maxBytes) {
      candidate = { ...row, payload_json: '{"truncated":true}', payload_truncated: true };
    }
    const size = JSON.stringify(candidate).length + 1;
    if (used + size > maxBytes) break;
    selected.unshift(candidate);
    used += size;
  }
  return selected;
}

function richSessionIsPrivate(db: DatabaseSync, projectId: string, sessionId: string): boolean {
  try {
    const row = db.prepare("SELECT visibility FROM coordination_sessions WHERE project_id=? AND session_id=? LIMIT 1")
      .get(projectId, sessionId) as { visibility?: string } | undefined;
    return row?.visibility === "SESSION_PRIVATE";
  } catch {
    // Compatibility fixtures may predate the enriched coordination session columns.
    return false;
  }
}

function filterPrivateLegacyRows<T extends Record<string, unknown>>(
  rows: T[],
  db: DatabaseSync,
  projectId: string,
  callerSessionId: string,
): T[] {
  return rows.filter((row) => {
    const owner = typeof row.session_id === "string"
      ? row.session_id
      : typeof row.owner_session_id === "string" ? row.owner_session_id : undefined;
    return owner === undefined || owner === callerSessionId || !richSessionIsPrivate(db, projectId, owner);
  });
}

function handleCoordination(args: Record<string, unknown>, ctx: ToolContext, operation: string): ToolResult {
  const sessionId = coordinationSession(ctx);
  if (sessionId === null) return unattributedResult(operation);
  const identity = deriveWorkspaceIdentity(ctx.root ?? process.cwd(), ctx.defaultProject);
  const { store, owned } = coordinationStoreFor(ctx);
  const db = store.db;
  try {
    if (ctx.coordinationSessionId?.trim() && operation !== "presence_register" && operation !== "presence_touch" && operation !== "presence_end") {
      const privateMode = process.env.BBDB_WORKSPACE_PRIVATE_MODE?.trim().toLowerCase() === "true";
      touchPresence(db, identity, sessionId, 30_000, process.env.BBDB_AGENT_ID?.trim() || undefined, {
        canonical_root: identity.canonical_root,
        working_directory: identity.working_directory,
        coordination_transport: "mcp-stdio",
        agent_type: "MCP",
        ...(identity.branch === undefined ? {} : { branch: identity.branch }),
        ...(identity.revision === undefined ? {} : { revision: identity.revision }),
      }, privateMode ? "SESSION_PRIVATE" : undefined);
    }
    if (operation === "presence_register") return ok(registerPresence(db, identity, {
      session_id: sessionId,
      agent_id: optionalString(args, "agent_id"),
      status: optionalString(args, "status") as never,
      ttl_ms: optionalInteger(args, "ttl_ms"),
      metadata: {
        ...(coordinationPayload(args, "metadata") ?? {}),
        canonical_root: identity.canonical_root,
        working_directory: identity.working_directory,
        ...(identity.branch === undefined ? {} : { branch: identity.branch }),
        ...(identity.revision === undefined ? {} : { revision: identity.revision }),
      },
      visibility: optionalString(args, "presence_visibility") as never,
      private_mode: optionalBoolean(args, "private_mode"),
    }));
    if (operation === "presence_touch") return ok(touchPresence(db, identity, sessionId, optionalInteger(args, "ttl_ms") ?? 30_000));
    if (operation === "presence_list") return ok(listPresence(db, identity, sessionId, sessionId)
      .map((row) => ({ ...row, is_current_session: row.session_id === sessionId })));
    if (operation === "presence_end") { endPresence(db, identity, sessionId); return ok({ status: "ENDED", session_id: sessionId }); }
    if (operation === "event_publish") return ok(publishCoordinationEvent(db, identity, { session_id: sessionId, agent_id: optionalString(args, "agent_id"), event_type: requireString(args, "event_type"), visibility: optionalString(args, "visibility") as never, payload: coordinationPayload(args, "payload"), source: optionalString(args, "source"), tool: optionalString(args, "tool"), dedup_key: optionalString(args, "dedup_key"), task_ids: coordinationArray(args, "task_ids", 32), file_refs: coordinationArray(args, "file_refs", 64), symbol_refs: coordinationArray(args, "symbol_refs", 64), provenance: optionalString(args, "provenance"), confidence: optionalString(args, "confidence") as never, evidence_refs: coordinationArray(args, "evidence_refs", 64), status: optionalString(args, "event_status") as never }));
    if (operation === "event_feed") {
      const eventType = optionalString(args, "event_type");
      const limit = optionalInteger(args, "limit") ?? 50;
      if (limit < 1 || limit > 200) fail("ARG_INVALID", "limit must be between 1 and 200", { field: "limit" });
      const maxEvents = Math.min(500, eventType === undefined ? limit : limit * 4);
      const events = listCoordinationEvents(db, identity, { session_id: sessionId, caller_session_id: sessionId, maxEvents });
      return ok(boundedWorkspaceEventRows(events.filter((event) => eventType === undefined || event.event_type === eventType).slice(-limit)));
    }
    if (operation === "claim_acquire") return ok(acquireAdvisoryClaim(db, identity, { session_id: sessionId, agent_id: optionalString(args, "agent_id"), task_id: optionalString(args, "task_id"), work_type: optionalString(args, "work_type"), reason: optionalString(args, "reason"), scopes: coordinationArray(args, "scopes"), paths: coordinationArray(args, "paths"), modules: coordinationArray(args, "modules"), symbols: coordinationArray(args, "symbols"), ttl_ms: optionalInteger(args, "ttl_ms") }));
    if (operation === "claim_renew") return ok({ claim_id: requireString(args, "claim_id"), renewed: renewAdvisoryClaim(db, identity, requireString(args, "claim_id"), sessionId, optionalInteger(args, "ttl_ms") ?? 30_000) });
    if (operation === "claim_release") return ok({ claim_id: requireString(args, "claim_id"), released: releaseAdvisoryClaim(db, identity, requireString(args, "claim_id"), sessionId, optionalString(args, "reason")) });
    if (operation === "claim_inspect") return ok(inspectAdvisoryClaims(db, identity, sessionId, sessionId));
    if (operation === "claim_conflicts") return ok(advisoryConflicts(db, identity, sessionId, sessionId));
    if (operation === "handoff_offer") return ok(offerHandoff(db, identity, { from_session: sessionId, to_session: optionalString(args, "to_session"), task_id: optionalString(args, "task_id"), claim_id: optionalString(args, "claim_id"), summary: optionalString(args, "summary"), goal: optionalString(args, "goal"), criteria: coordinationArray(args, "criteria"), changed_files: coordinationArray(args, "changed_files"), investigation_ref: optionalString(args, "investigation_ref"), evidence_refs: coordinationArray(args, "evidence_refs"), skill_refs: coordinationArray(args, "skill_refs"), facts: coordinationArray(args, "facts"), hypotheses: coordinationArray(args, "hypotheses"), disproved: coordinationArray(args, "disproved"), checks: coordinationArray(args, "checks"), blockers: coordinationArray(args, "blockers"), next_step: optionalString(args, "next_step"), constraints: coordinationArray(args, "constraints"), ttl_ms: optionalInteger(args, "ttl_ms"), dedup_key: optionalString(args, "dedup_key") }));
    if (operation === "handoff_list") return ok(listHandoffs(db, identity, sessionId));
    const handoffId = requireString(args, "handoff_id");
    if (operation === "handoff_accept") return ok({ handoff_id: handoffId, accepted: acceptHandoff(db, identity, handoffId, sessionId) });
    if (operation === "handoff_decline") return ok({ handoff_id: handoffId, declined: declineHandoff(db, identity, handoffId, sessionId) });
    if (operation === "handoff_complete") return ok({ handoff_id: handoffId, completed: completeHandoff(db, identity, handoffId, sessionId) });
    return ok({ handoff_id: handoffId, returned: returnHandoff(db, identity, handoffId, sessionId) });
  } finally {
    if (owned) store.close();
  }
}

const COORDINATION_CORE_OPERATION_FIELDS: Readonly<Record<(typeof COORDINATION_TOOL_OPERATIONS)[number], readonly string[]>> = Object.freeze({
  register_session: ["operation", "declared_task", "metadata", "ttl_ms", "idempotency_key"],
  list_sessions: ["operation", "project_id", "project_root", "include_stale", "limit"],
  get_session: ["operation", "target_session_id", "project_id", "project_root"],
  set_status: ["operation", "status", "idempotency_key"],
  set_task: ["operation", "task_id", "declared_task", "idempotency_key"],
  set_blockers: ["operation", "blockers", "idempotency_key"],
  heartbeat: ["operation", "ttl_ms", "idempotency_key"],
  finish_session: ["operation", "status"],
  create_task: ["operation", "title", "description", "status", "dependencies", "affected_components", "declared_file_scope", "idempotency_key"],
  list_tasks: ["operation", "project_id", "project_root", "status", "limit"],
  get_task: ["operation", "task_id", "project_root", "project_id"],
  update_task: ["operation", "task_id", "title", "description", "status", "dependencies", "affected_components", "declared_file_scope", "idempotency_key"],
  events: ["operation", "project_id", "project_root", "after_cursor", "limit"],
  snapshot: ["operation", "project_id", "project_root", "limit", "max_bytes"],
  warning: ["operation", "task_id", "message", "idempotency_key"],
});

function coordinationClock(ctx: ToolContext): Date | undefined {
  return ctx.now?.();
}

function coordinationRequestKey(args: Record<string, unknown>, ctx: ToolContext, operation: string, sessionId: string): string | undefined {
  const supplied = optionalString(args, "idempotency_key");
  if (supplied !== undefined) return supplied;
  if (ctx.requestId === undefined || ctx.requestId === null) return undefined;
  const fingerprint = createHash("sha256").update(JSON.stringify(args)).digest("hex").slice(0, 32);
  return `rpc:${operation}:${sessionId}:${String(ctx.requestId)}:${fingerprint}`;
}

function coordinationReadScope(
  args: Record<string, unknown>,
  ctx: ToolContext,
): { project_id?: string; canonical_project_root?: string } {
  const requestedProjectId = optionalString(args, "project_id");
  const requestedRoot = optionalString(args, "project_root");
  if (requestedRoot !== undefined) {
    const identity = deriveCoordinationProjectIdentity(requestedRoot, ctx.defaultProject);
    if (requestedProjectId !== undefined && requestedProjectId !== identity.project_id) {
      fail("COORDINATION_PROJECT_FILTER_MISMATCH", "project_id does not match the canonical project root", {
        project_id: requestedProjectId,
        canonical_project_root: identity.canonical_project_root,
      });
    }
    return { project_id: identity.project_id, canonical_project_root: identity.canonical_project_root };
  }
  if (requestedProjectId !== undefined) {
    fail("COORDINATION_PROJECT_ROOT_REQUIRED", "project_id filters require a canonical project_root", {
      project_id: requestedProjectId,
    });
  }
  return {};
}

function coordinationLimit(args: Record<string, unknown>, defaultValue = 25): number {
  const value = optionalInteger(args, "limit") ?? defaultValue;
  if (value < 1 || value > 100) fail("ARG_INVALID", "limit must be between 1 and 100", { field: "limit" });
  return value;
}

function unattributedResult(operation: string): ToolResult {
  return ok({ status: "UNATTRIBUTED", registered: false, operation, reason: "no trusted coordination session identity is available" });
}

function richWorkspaceIdentity(ctx: ToolContext) {
  return deriveWorkspaceIdentity(ctx.root ?? process.cwd(), ctx.defaultProject);
}

function richPayload(row: Record<string, unknown>): Record<string, unknown> {
  try {
    const parsed = JSON.parse(String(row.payload_json ?? "{}")) as Record<string, unknown>;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function richSessionRow(row: Record<string, unknown>, identity: ReturnType<typeof richWorkspaceIdentity>): Record<string, unknown> {
  const payload = richPayload(row);
  // Presence stores supplied metadata directly in payload_json. Older bridge
  // rows may wrap it under `metadata`, so accept both representations.
  const metadata = payload.metadata !== null && typeof payload.metadata === "object" && !Array.isArray(payload.metadata)
    ? payload.metadata as Record<string, unknown>
    : payload;
  const status = String(row.status ?? "ACTIVE");
  const displayRoot = (value: string): string => value.replace(/\\/gu, "/");
  return {
    session_id: row.session_id,
    project_id: identity.project_id,
    declared_project: identity.project,
    canonical_project_root: displayRoot(typeof metadata.canonical_root === "string" ? metadata.canonical_root : identity.canonical_root),
    working_directory: displayRoot(typeof metadata.working_directory === "string" ? metadata.working_directory : identity.working_directory),
    root_key: row.root_key ?? null,
    branch: row.branch ?? metadata.branch ?? identity.branch ?? null,
    revision: row.revision ?? metadata.revision ?? identity.revision ?? null,
    repository_identity: null,
    declared_task: metadata.declared_task ?? null,
    current_task_id: metadata.current_task_id ?? null,
    status: status === "ENDED" ? "COMPLETED" : status === "IDLE" ? "ACTIVE" : status,
    blockers: Array.isArray(metadata.blockers) ? metadata.blockers : [],
    started_at: row.created_at ?? row.observed_at,
    last_heartbeat: row.observed_at ?? row.updated_at,
    expires_at: row.expires_at,
    generation: 1,
    metadata,
    updated_at: row.updated_at ?? row.observed_at,
    source: "workspace_presence",
  };
}

function richEventRow(row: Record<string, unknown>): Record<string, unknown> {
  const envelope = richPayload(row);
  const confidence = String(envelope.confidence ?? "UNMEASURED");
  const eventType = String(row.event_type ?? "DISCOVERY");
  const evidence = eventType === "TEST_RESULT"
    ? "TEST_RESULT"
    : confidence === "CONFIRMED" ? "INDEPENDENT_VERIFICATION"
      : confidence === "INTENT" ? "AGENT_CLAIM" : "OBSERVED";
  return {
    event_id: row.event_id,
    cursor: Number(row.sequence ?? 0),
    workspace_sequence: Number(row.sequence ?? 0),
    project_id: row.project_id,
    session_id: row.session_id,
    task_id: Array.isArray(envelope.task_ids) ? envelope.task_ids[0] ?? null : null,
    event_type: eventType,
    timestamp: row.created_at,
    payload: envelope.payload ?? envelope,
    deduplication_key: row.dedupe_key,
    evidence_classification: evidence,
    source: "workspace_blackboard",
  };
}

// Rich workspace events and the legacy coordination event table use different
// sequence allocators. Keep the legacy cursor contract intact by placing rich
// rows in a reserved numeric namespace and exposing their original sequence as
// metadata. This is used by the shared-primary server path while preserving
// the legacy cursor contract for coordination events.
const RICH_EVENT_CURSOR_OFFSET = 1_000_000_000;

function richEventsMerged(
  ctx: ToolContext,
  db: DatabaseSync,
  legacy: Record<string, unknown>[],
  afterCursor: number,
  limit: number,
): Record<string, unknown>[] {
  const identity = richWorkspaceIdentity(ctx);
  const sessionId = coordinationSession(ctx);
  const rich = listCoordinationEvents(db, identity, { session_id: sessionId ?? undefined, caller_session_id: sessionId ?? undefined, maxEvents: Math.min(500, Math.max(limit * 2, 32)) })
    .map((row) => {
      const projected = richEventRow(row);
      const sequence = Number(projected.workspace_sequence ?? 0);
      return { ...projected, cursor: RICH_EVENT_CURSOR_OFFSET + sequence };
    })
    .filter((row) => Number(row.cursor ?? 0) > afterCursor);
  const legacyRows = legacy.filter((row) => Number(row.cursor ?? 0) > afterCursor);
  const seen = new Set<string>();
  const merged: Record<string, unknown>[] = [];
  for (const row of [...legacyRows, ...rich]) {
    const key = String(row.deduplication_key ?? row.event_id ?? `${row.session_id ?? ""}:${row.event_type ?? ""}:${JSON.stringify(row.payload ?? {})}`);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(row);
  }
  merged.sort((left, right) => Number(left.cursor ?? 0) - Number(right.cursor ?? 0));
  return merged.slice(0, limit);
}

function richPresenceFor(ctx: ToolContext, db: DatabaseSync, sessionId?: string, requestedRoot?: string): Record<string, unknown>[] {
  try {
    const identity = richWorkspaceIdentity(requestedRoot === undefined ? ctx : { ...ctx, root: requestedRoot });
    // Legacy presence is project-shared and can span linked worktrees. The V1
    // root filter is explicit, so retain only rows from the requested
    // canonical worktree instead of treating the repository identity as the
    // concrete project root.
    const normalizeRoot = (value: string): string => {
      const normalized = value.replace(/\\/gu, "/").replace(/\/$/u, "");
      return process.platform === "win32" ? normalized.toLocaleLowerCase("en-US") : normalized;
    };
    return listPresence(db, identity, sessionId, sessionId)
      .filter((row) => {
        if (requestedRoot === undefined) return true;
        const payload = richPayload(row);
        const metadata = payload.metadata !== null && typeof payload.metadata === "object" && !Array.isArray(payload.metadata)
          ? payload.metadata as Record<string, unknown>
          : payload;
        const storedRoot = typeof metadata.canonical_root === "string" ? metadata.canonical_root : undefined;
        return storedRoot === undefined
          ? String(row.root_key ?? "") === identity.root_key
          : normalizeRoot(storedRoot) === normalizeRoot(identity.canonical_root);
      });
  } catch { return []; }
}

/**
 * Resolve the root used for the legacy rich bridge. A project_id without its
 * canonical root is deliberately not enough to select a legacy namespace:
 * falling back to ctx.root could merge another project's presence/events.
 */
function richScopeRoot(ctx: ToolContext, args: Record<string, unknown>): string | undefined {
  const requestedRoot = optionalString(args, "project_root");
  const requestedProject = optionalString(args, "project_id");
  if (requestedRoot === undefined && requestedProject !== undefined) return undefined;
  const root = requestedRoot ?? ctx.root ?? process.cwd();
  try {
    const identity = richWorkspaceIdentity({ ...ctx, root });
    if (requestedProject !== undefined) {
      const coordinationIdentity = deriveCoordinationProjectIdentity(root, ctx.defaultProject);
      if (requestedProject !== coordinationIdentity.project_id) return undefined;
    }
    return root;
  } catch {
    return undefined;
  }
}

function mirrorRichPresence(
  ctx: ToolContext,
  db: DatabaseSync,
  sessionId: string,
  patch: { status?: "ACTIVE" | "IDLE" | "STALE" | "ENDED"; ttl_ms?: number; metadata?: Record<string, unknown> },
): void {
  try {
    const identity = richWorkspaceIdentity(ctx);
    registerPresence(db, identity, {
      session_id: sessionId,
      status: patch.status,
      ttl_ms: patch.ttl_ms,
      metadata: {
        ...(patch.metadata ?? {}),
        canonical_root: identity.canonical_root,
        working_directory: identity.working_directory,
        ...(identity.branch === undefined ? {} : { branch: identity.branch }),
        ...(identity.revision === undefined ? {} : { revision: identity.revision }),
      },
    });
  } catch {
    // Legacy coordination remains available when an older store lacks V10 tables.
  }
}

function mirrorRichEvent(ctx: ToolContext, db: DatabaseSync, sessionId: string, eventType: "BLOCKER" | "DECISION", payload: Record<string, unknown>): void {
  try {
    publishCoordinationEvent(db, richWorkspaceIdentity(ctx), {
      session_id: sessionId,
      event_type: eventType,
      payload,
      source: "coordination-mcp",
      provenance: "coordination-warning",
      confidence: "UNMEASURED",
      dedup_key: `coordination:${sessionId}:${eventType}:${JSON.stringify(payload)}`,
    });
  } catch {
    // A redaction or compatibility failure must not change the legacy result.
  }
}

function richSessionsMerged(ctx: ToolContext, db: DatabaseSync, legacy: Record<string, unknown>[], limit: number, includeStale: boolean, requestedRoot?: string): Record<string, unknown>[] {
  const merged = [...legacy];
  const seen = new Set(legacy.map((row) => String(row.session_id ?? "")));
  const staleLegacy = includeStale ? new Set<string>() : new Set(
    (db.prepare("SELECT session_id FROM coordination_sessions WHERE status='STALE'").all() as Array<Record<string, unknown>>)
      .map((row) => String(row.session_id ?? "")),
  );
  const identity = richWorkspaceIdentity(requestedRoot === undefined ? ctx : { ...ctx, root: requestedRoot });
  for (const row of richPresenceFor(ctx, db, undefined, requestedRoot)) {
    const normalized = richSessionRow(row, identity);
    if (staleLegacy.has(String(normalized.session_id ?? ""))) continue;
    if (normalized.status === "ACTIVE" && typeof normalized.expires_at === "string") {
      const clock = coordinationClock(ctx)?.getTime() ?? Date.now();
      if (Date.parse(normalized.expires_at) <= clock) normalized.status = "STALE";
    }
    if (!includeStale && normalized.status === "STALE") continue;
    const sessionKey = String(normalized.session_id ?? "");
    if (!seen.has(sessionKey)) {
      merged.push(normalized);
    } else {
      // Legacy rows remain the compatibility contract, but enrich the same
      // session with the rich presence projection so working-directory case,
      // branch, revision, focus metadata, and root_key are not lost.
      const index = merged.findIndex((item) => String(item.session_id ?? "") === sessionKey);
      if (index >= 0) {
        const legacyRow = merged[index]!;
        merged[index] = {
          ...normalized,
          ...legacyRow,
          canonical_project_root: normalized.canonical_project_root,
          working_directory: normalized.working_directory,
          root_key: normalized.root_key,
          branch: normalized.branch,
          revision: normalized.revision,
          metadata: normalized.metadata,
        };
      }
    }
  }
  return merged.slice(0, limit);
}

function handleCoordinationCore(args: Record<string, unknown>, ctx: ToolContext): ToolResult {
  const operation = requireString(args, "operation");
  if (!(COORDINATION_TOOL_OPERATIONS as readonly string[]).includes(operation)) {
    fail("COORDINATION_OPERATION_INVALID", `unknown coordination operation; use ${COORDINATION_TOOL_OPERATIONS.join(", ")}`, {
      operation,
      allowed: [...COORDINATION_TOOL_OPERATIONS],
    });
  }
  const selected = operation as (typeof COORDINATION_TOOL_OPERATIONS)[number];
  const allowed = COORDINATION_CORE_OPERATION_FIELDS[selected];
  const ignored = Object.keys(args).filter((key) => !allowed.includes(key));
  if (ignored.length > 0) fail("ARG_NOT_APPLICABLE", `arguments ${ignored.join(", ")} are not applicable to coordination ${selected}`, { operation: selected, ignored, allowed });

  const sessionId = coordinationPlaneSession(ctx);
  const writes = new Set([
    "register_session", "set_status", "set_task", "set_blockers", "heartbeat", "finish_session",
    "create_task", "update_task", "warning",
  ]);
  if (writes.has(selected) && sessionId === null) return unattributedResult(selected);

  const { store, owned } = coordinationPlaneStoreFor(ctx);
  try {
    const db = store.db;
    const currentIdentity = deriveCoordinationProjectIdentity(ctx.root ?? process.cwd(), ctx.defaultProject);
    const now = coordinationClock(ctx);
    const idempotencyKey = sessionId === null ? undefined : coordinationRequestKey(args, ctx, selected, sessionId);

    if (selected === "register_session") {
      const metadata = coordinationPayload(args, "metadata");
      const result = registerCoordinationSession(db, currentIdentity, {
        session_id: sessionId!,
        ...(optionalString(args, "declared_task") === undefined ? {} : { declared_task: optionalString(args, "declared_task") }),
        ...(optionalInteger(args, "ttl_ms") === undefined ? {} : { ttl_ms: optionalInteger(args, "ttl_ms") }),
        ...(metadata === undefined ? {} : { metadata }),
        ...(idempotencyKey === undefined ? {} : { idempotency_key: idempotencyKey }),
      }, now);
      return ok({ status: result.session.status, ...result });
    }
    if (selected === "list_sessions") {
      const scope = coordinationReadScope(args, ctx);
      const limit = coordinationLimit(args);
      const includeStale = optionalBoolean(args, "include_stale") ?? true;
      const sessions = listCoordinationSessions(db, {
        ...scope,
        include_stale: includeStale,
        limit,
      }, now);
      return ok({ sessions });
    }
    if (selected === "get_session") {
      const target = requireString(args, "target_session_id");
      const scope = coordinationReadScope(args, ctx);
      const legacy = getCoordinationSession(db, target, now);
      if (legacy !== null) {
        if (scope.project_id !== undefined && legacy.project_id !== scope.project_id) {
          fail("COORDINATION_PROJECT_SCOPE_MISMATCH", "target session is outside the requested project scope", { target_session_id: target, project_id: scope.project_id });
        }
        if (scope.canonical_project_root !== undefined && String(legacy.canonical_project_root ?? "") !== scope.canonical_project_root) {
          fail("COORDINATION_PROJECT_SCOPE_MISMATCH", "target session is outside the requested project root", { target_session_id: target, canonical_project_root: scope.canonical_project_root });
        }
        return ok({ session: legacy });
      }
      return ok({ session: null });
    }
    if (selected === "set_status") {
      const status = requireString(args, "status");
      if (status !== "ACTIVE" && status !== "BLOCKED") fail("ARG_INVALID", "set_status accepts ACTIVE or BLOCKED", { field: "status" });
      const session = updateCoordinationSession(db, currentIdentity, sessionId!, { status, ...(idempotencyKey === undefined ? {} : { idempotency_key: idempotencyKey }) }, now);
      return ok({ session });
    }
    if (selected === "set_task") {
      const taskId = optionalString(args, "task_id");
      const declaredTask = optionalString(args, "declared_task");
      if (taskId === undefined && declaredTask === undefined) fail("ARG_REQUIRED", "task_id or declared_task is required", { fields: ["task_id", "declared_task"] });
      const session = updateCoordinationSession(db, currentIdentity, sessionId!, {
        ...(taskId === undefined ? {} : { current_task_id: taskId }),
        ...(declaredTask === undefined ? {} : { declared_task: declaredTask }),
        ...(idempotencyKey === undefined ? {} : { idempotency_key: idempotencyKey }),
      }, now);
      return ok({ session });
    }
    if (selected === "set_blockers") {
      const blockers = optionalStringArray(args, "blockers", 32) ?? [];
      const session = updateCoordinationSession(db, currentIdentity, sessionId!, {
        blockers,
        ...(idempotencyKey === undefined ? {} : { idempotency_key: idempotencyKey }),
      }, now);
      return ok({ session });
    }
    if (selected === "heartbeat") {
      const session = heartbeatCoordinationSession(db, currentIdentity, sessionId!, {
        ...(optionalInteger(args, "ttl_ms") === undefined ? {} : { ttl_ms: optionalInteger(args, "ttl_ms") }),
        ...(idempotencyKey === undefined ? {} : { idempotency_key: idempotencyKey }),
      }, now);
      return ok({ session });
    }
    if (selected === "finish_session") {
      const status = optionalString(args, "status") ?? "COMPLETED";
      if (status !== "COMPLETED" && status !== "FAILED") fail("ARG_INVALID", "finish_session accepts COMPLETED or FAILED", { field: "status" });
      const session = finishCoordinationSession(db, currentIdentity, sessionId!, status, now);
      return ok({ session });
    }
    if (selected === "create_task") {
      const result = createCoordinationTask(db, currentIdentity, sessionId!, {
        title: requireString(args, "title"),
        ...(optionalString(args, "description") === undefined ? {} : { description: optionalString(args, "description") }),
        ...(optionalString(args, "status") === undefined ? {} : { status: optionalString(args, "status") as "ACTIVE" | "BLOCKED" | "COMPLETED" | "FAILED" }),
        dependencies: optionalStringArray(args, "dependencies", 64),
        affected_components: optionalStringArray(args, "affected_components", 64),
        declared_file_scope: optionalStringArray(args, "declared_file_scope", 64),
        ...(idempotencyKey === undefined ? {} : { idempotency_key: idempotencyKey }),
      }, now);
      return ok(result);
    }
    if (selected === "list_tasks") {
      const scope = coordinationReadScope(args, ctx);
      return ok({ tasks: listCoordinationTasks(db, { ...scope, status: optionalString(args, "status"), limit: coordinationLimit(args) }) });
    }
    if (selected === "get_task") {
      const scope = coordinationReadScope(args, ctx);
      const task = getCoordinationTaskForScope(db, requireString(args, "task_id"), scope);
      return ok({ task });
    }
    if (selected === "update_task") {
      return ok(updateCoordinationTask(db, currentIdentity, sessionId!, requireString(args, "task_id"), {
        ...(optionalString(args, "title") === undefined ? {} : { title: optionalString(args, "title") }),
        ...(optionalString(args, "description") === undefined ? {} : { description: optionalString(args, "description") }),
        ...(optionalString(args, "status") === undefined ? {} : { status: optionalString(args, "status") as "ACTIVE" | "BLOCKED" | "COMPLETED" | "FAILED" }),
        ...(args["dependencies"] === undefined ? {} : { dependencies: optionalStringArray(args, "dependencies", 64) }),
        ...(args["affected_components"] === undefined ? {} : { affected_components: optionalStringArray(args, "affected_components", 64) }),
        ...(args["declared_file_scope"] === undefined ? {} : { declared_file_scope: optionalStringArray(args, "declared_file_scope", 64) }),
        ...(idempotencyKey === undefined ? {} : { idempotency_key: idempotencyKey }),
      }, now));
    }
    if (selected === "events") {
      const scope = coordinationReadScope(args, ctx);
      const afterCursor = optionalInteger(args, "after_cursor") ?? 0;
      const limit = coordinationLimit(args);
      const legacyEvents = readCoordinationEvents(db, {
        ...scope,
        after_cursor: afterCursor,
        limit,
        now,
      });
      return ok({ events: legacyEvents });
    }
    if (selected === "snapshot") {
      const scope = coordinationReadScope(args, ctx);
      const maxBytes = optionalInteger(args, "max_bytes") ?? 12_000;
      if (maxBytes < 1_024 || maxBytes > 32_000) fail("ARG_INVALID", "max_bytes must be between 1024 and 32000", { field: "max_bytes" });
      const limit = coordinationLimit(args);
      const snapshot = getCoordinationSnapshot(db, { ...scope, limit, max_bytes: maxBytes, now });
      return ok(snapshot);
    }
    const message = requireString(args, "message");
    const event = publishCoordinationWarning(db, currentIdentity, sessionId!, {
      message,
      ...(optionalString(args, "task_id") === undefined ? {} : { task_id: optionalString(args, "task_id") }),
      ...(idempotencyKey === undefined ? {} : { idempotency_key: idempotencyKey }),
    }, now);
    return ok({ event });
  } finally {
    if (owned) store.close();
  }
}

function handleAiPanic(args: Record<string, unknown>, ctx: ToolContext): ToolResult {
  const operation = requireString(args, "operation");
  if (!(AI_PANIC_OPERATIONS as readonly string[]).includes(operation)) {
    fail("AI_PANIC_OPERATION_INVALID", `unknown ai_panic operation; use ${AI_PANIC_OPERATIONS.join(", ")}`, { operation, allowed: [...AI_PANIC_OPERATIONS] });
  }
  const selected = operation as (typeof AI_PANIC_OPERATIONS)[number];
  const allowed = AI_PANIC_OPERATION_FIELDS[selected];
  const ignored = Object.keys(args).filter((key) => !allowed.includes(key));
  if (ignored.length > 0) fail("AI_PANIC_ARGUMENT_NOT_APPLICABLE", `arguments ${ignored.join(", ")} are not applicable to ai_panic ${selected}`, { operation: selected, ignored, allowed });
  if (COORDINATION_OPERATIONS.has(selected)) return handleCoordination(args, ctx, selected);
  const project = optionalString(args, "project") ?? ctx.defaultProject;
  if (selected === "get_agent_profile") return ok(getAgentProfile(requireString(args, "agent_id"), optionalString(args, "prompt_hash")));
  if (selected === "protocol") return ok(protocolInfo());
  if (selected === "validate_protocol") {
    const contract = args["contract"];
    if (!isPlainObject(contract)) fail("ARG_INVALID", "contract must be a JSON object", { field: "contract" });
    return ok(validateProtocol(requireString(args, "contract_type"), contract));
  }

  const { store, owned } = aiPanicStoreFor(ctx, project);
  const bridgeVerifiedTask = (result: Record<string, unknown>, taskId: string, planId: string): Record<string, unknown> => {
    const root = optionalString(args, "root") ?? ctx.root;
    const verificationId = typeof result.verification_id === "string" ? result.verification_id : "";
    if (root === undefined || result.state !== "VERIFIED" || verificationId === "") return { operation: "brain_evidence_bridge", status: "NOT_LINKED", reason: "verified task root or verification identity unavailable" };
    const rows = store.db.prepare(`SELECT evidence_id FROM ai_panic_evidence
      WHERE project=? AND task_id=? AND event_type='TASK_VERIFIED' AND source_revision=? AND status='ACTIVE'
      ORDER BY occurred_at DESC LIMIT 2`).all(project, taskId, verificationId) as Array<{ evidence_id?: unknown }>;
    if (rows.length !== 1 || typeof rows[0]?.evidence_id !== "string") return { operation: "brain_evidence_bridge", status: "NOT_LINKED", reason: rows.length === 0 ? "verified evidence row unavailable" : "verified evidence identity is ambiguous" };
    const experience = experienceStoreFor(ctx, root);
    try {
      const bridgeResult = bridgeExperienceBrainEvidence({
        policyDb: ctx.db(), evidenceDb: store.db, experienceStore: experience.store,
        project, root, task_id: taskId, plan_id: planId, evidence_ref: rows[0].evidence_id,
        source_event_id: rows[0].evidence_id, now: ctx.now?.(),
      });
      const outcome = isPlainObject(bridgeResult.outcome) ? bridgeResult.outcome : null;
      const outcomeId = typeof outcome?.["outcome_id"] === "string" ? outcome["outcome_id"] : undefined;
      if (bridgeResult.status === "LINKED" && outcome?.["accepted"] === true && outcomeId !== undefined) {
        try {
          const temporalDb = ctx.db();
          if (hasTemporalKnowledgeSchema(temporalDb)) {
            const observedAt = (ctx.now?.() ?? new Date()).toISOString();
            projectExperienceObservation(temporalDb, {
              project, root, session: ctx.trustedHostSessionId ?? ctx.coordinationSessionId ?? ctx.sessionId ?? "session:unattributed",
              eventId: outcomeId, outcome: String(outcome["outcome"] ?? "UNKNOWN"), outcomeId,
              evidenceState: "VERIFIED", evidenceRefs: [rows[0].evidence_id], observedAt,
              provenance: { source: "mcp", tool: "ai_panic.verify_task", evidence_ref: rows[0].evidence_id, verification_id: verificationId },
            });
          }
        } catch { /* temporal projection must not change the authoritative verification result */ }
      }
      const memoryExchange = publishLinkedExperienceMemory(ctx, project, root, bridgeResult, rows[0].evidence_id);
      return { ...bridgeResult, ...(memoryExchange === undefined ? {} : { memory_exchange: memoryExchange }) };
    } finally { if (experience.owned) experience.store.close(); }
  };
  try {
    if (selected === "analyze_prompt") {
      const prompt = requireString(args, "prompt");
      const suppliedConstraints = optionalStringArray(args, "constraints", 32) ?? [];
      const extractedConstraints = prompt.split(/\r?\n/u).map((line) => line.trim()).filter((line) => /(?:\b(?:must|shall|required|only|never|do not|without)\b|должн|обязател|требован|запрещ|только|нельзя|разреш|необходим|следует)/iu.test(line));
      const constraintsForChecks = [...new Set([...suppliedConstraints, ...extractedConstraints])];
      const root = optionalString(args, "root");
      const suppliedContextSources = args["context_sources"];
      if (suppliedContextSources !== undefined && !isPlainObject(suppliedContextSources)) fail("ARG_INVALID", "context_sources must be a JSON object", { field: "context_sources" });
      if (suppliedContextSources !== undefined) {
        let contextSourceBytes: number;
        try { contextSourceBytes = Buffer.byteLength(JSON.stringify(suppliedContextSources), "utf8"); }
        catch { fail("ARG_INVALID", "context_sources must be JSON serializable", { field: "context_sources" }); }
        if (contextSourceBytes > AI_PANIC_CONTEXT_SOURCES_MAX_BYTES) fail("ARG_INVALID", `context_sources must be no larger than ${AI_PANIC_CONTEXT_SOURCES_MAX_BYTES} bytes`, { field: "context_sources", max_bytes: AI_PANIC_CONTEXT_SOURCES_MAX_BYTES, actual_bytes: contextSourceBytes });
      }
      const contextSources: Record<string, unknown> = { ...(suppliedContextSources as Record<string, unknown> | undefined) };
      if (root !== undefined) contextSources.codebase_root = root;
      const invariants = listEngineeringInvariants(undefined, 20);
      const lowerPrompt = prompt.toLocaleLowerCase();
      const invariantMatches = invariants.filter((item) => item.statement.toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).some((term) => term.length >= 6 && lowerPrompt.includes(term)));
      contextSources.engineering_invariants = {
        catalog_version: ENGINEERING_INVARIANTS_VERSION,
        authority: ENGINEERING_INVARIANT_CONFLICT_POLICY,
        applicable: invariantMatches.map((item) => item.id),
        constraint_checks: constraintsForChecks.map((constraint) => ({
          constraint,
          matched_invariants: invariants.filter((item) => constraint.toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).some((term) => term.length >= 6 && item.statement.toLocaleLowerCase().includes(term))).map((item) => item.id),
        })),
      };
      if (root !== undefined) {
        const selectedRoot = resolveCodebaseMapRoot(root);
        try {
          const stats = getCodebaseMapStats(selectedRoot, { verifyFreshness: true });
          const search = searchCodebaseMap(selectedRoot, prompt.slice(0, 300), { limit: 8 });
          const searchRows = Array.isArray(search.results) ? search.results as Array<Record<string, unknown>> : [];
          const relatedTests = searchRows.filter((row) => typeof row.path === "string").slice(0, 8).flatMap((row) => {
            try { return (findCodebaseRelatedTests(selectedRoot, { path: String(row.path) }, { limit: 5 }).results as Array<Record<string, unknown>> | undefined) ?? []; }
            catch { return []; }
          });
          contextSources.codebase_map = { stats, search, changed_file_candidates: searchRows.map((row) => ({ path: row.path, type: row.type, score: row.score, match_basis: row.match_basis })), related_tests: relatedTests };
        }
        catch (error) { contextSources.codebase_map = { status: "UNAVAILABLE", reason: error instanceof Error ? error.message : String(error) }; }
      }
      try { contextSources.error_memory = searchErrorMemory(ctx.db(), { query: prompt, project, scope: "project", limit: 3, now: ctx.now?.() }); }
      catch (error) { contextSources.error_memory = { status: "UNAVAILABLE", reason: error instanceof Error ? error.message : String(error) }; }
      if (root !== undefined) {
        const experience = experienceStoreFor(ctx, root);
        try {
          const experienceStore = experience.store;
          const stats = getExperienceStats(experienceStore);
          const search = searchExperience({ db: ctx.db(), root: resolveCodebaseMapRoot(root), project, task: prompt.slice(0, 1200), requirements: suppliedConstraints.slice(0, 12), relatedErrors: [] }, experienceStore);
          const searchContext: Record<string, unknown> = { ...search };
          if (args["include_verified_skills"] === true) {
            let verifiedSkills: Record<string, unknown>;
            try { verifiedSkills = searchVerifiedExperienceSkills(experienceStore, { task: prompt.slice(0, 1200), project, root, limit: 2 }); }
            catch (error) { verifiedSkills = { status: "UNAVAILABLE", results: [], reason: error instanceof Error ? error.message : String(error) }; }
            searchContext.verified_skills = verifiedSkills;
          }
          contextSources.experience = { stats, search: searchContext };
        } catch (error) { contextSources.experience = { status: "UNAVAILABLE", reason: error instanceof Error ? error.message : String(error) }; }
        finally { if (experience.owned) experience.store.close(); }
      } else if (ctx.experienceStore !== undefined) {
        try { contextSources.experience = getExperienceStats(typeof ctx.experienceStore === "function" ? ctx.experienceStore(root) : ctx.experienceStore); }
        catch (error) { contextSources.experience = { status: "UNAVAILABLE", reason: error instanceof Error ? error.message : String(error) }; }
      } else {
        contextSources.experience = { status: "UNAVAILABLE", reason: "an explicit codebase root is required for precedent search" };
      }
      const analysisInput = {
        prompt,
        project,
        current_state: optionalString(args, "current_state"),
        deliverables: optionalStringArray(args, "deliverables", 32),
        acceptance_criteria: optionalStringArray(args, "acceptance_criteria", 32),
        constraints: suppliedConstraints,
        file_scope: optionalStringArray(args, "file_scope", 64),
        context_sources: contextSources,
      };
      const baseAnalysis = analyzePrompt(analysisInput);
      const evaluationSkillId = optionalString(args, "evaluation_skill_id");
      if (evaluationSkillId !== undefined) {
        if (!/^skill_[a-f0-9]{24}$/u.test(evaluationSkillId)) fail("ARG_INVALID", "evaluation_skill_id must identify a skill procedure", { field: "evaluation_skill_id" });
        if (root === undefined) fail("ARG_REQUIRED", "root is required when evaluation_skill_id is supplied", { field: "root" });
        const experience = experienceStoreFor(ctx, root);
        let evaluationRecommendation: Record<string, unknown>;
        try {
          const identity = currentCodebaseMapIdentity(root);
          const taskFingerprint = experienceTaskFingerprint({
            rootKey: identity.root_key,
            promptHash: baseAnalysis.prompt_hash,
            deliverables: baseAnalysis.deliverables,
            acceptanceCriteria: baseAnalysis.acceptance_criteria,
            constraints: baseAnalysis.constraints,
          });
           const taskClasses = experienceSkillTaskClassesFromAnalysis(baseAnalysis);
           const taskGraph = Array.isArray(baseAnalysis.task_graph) ? baseAnalysis.task_graph.filter((item): item is Record<string, unknown> => item !== null && typeof item === "object" && !Array.isArray(item)) : [];
           const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
           const taskBindings = taskGraph.map((task, index) => {
             const taskClass = taskClasses[index] ?? [];
             const acceptanceCriteria = experienceSkillAcceptanceText(baseAnalysis, task.acceptance_ids);
             const logicalTaskKey = experienceTaskLogicalKey({ rootKey: identity.root_key, taskClass, deliverables: strings(baseAnalysis.deliverables), acceptanceCriteria, constraints: strings(baseAnalysis.constraints) });
             return { taskFingerprint, logicalTaskKey, taskClass, taskId: typeof task.id === "string" ? task.id : typeof task.task_id === "string" ? task.task_id : undefined };
           });
           const logicalTaskKeys = taskBindings.map((binding) => binding.logicalTaskKey);
          evaluationRecommendation = getExperienceSkillForEvaluation(experience.store, {
            skillId: evaluationSkillId,
            project,
            root,
            taskFingerprint,
            taskClasses,
            logicalTaskKeys,
             taskBindings,
          });
        } catch (error) {
          evaluationRecommendation = { operation: "skill_evaluation_recommendation", status: "BLOCKED", evaluation_only: true, skill_id: evaluationSkillId, reason: error instanceof Error ? error.message : String(error) };
        } finally { if (experience.owned) experience.store.close(); }
        const experienceContext = isPlainObject(baseAnalysis.context_sources.experience) ? baseAnalysis.context_sources.experience : {};
        const analysisWithEvaluation = analyzePrompt({
          ...analysisInput,
          context_sources: { ...baseAnalysis.context_sources, experience: { ...experienceContext, evaluation_skill: evaluationRecommendation } },
        });
        return ok(saveAnalysis(store, analysisWithEvaluation));
      }
      const analysis = baseAnalysis;
      return ok(saveAnalysis(store, analysis));
    }
    if (selected === "create_plan") return ok(createPlan(store, { analysis_id: requireString(args, "analysis_id"), project, idempotency_key: optionalString(args, "idempotency_key") }));
    if (selected === "revise_plan") return ok(revisePlan(store, { plan_id: requireString(args, "plan_id"), analysis_id: requireString(args, "analysis_id"), project, reason: requireString(args, "reason"), idempotency_key: optionalString(args, "idempotency_key") }));
    if (selected === "get_plan") return ok(getPlan(store, requireString(args, "plan_id"), project));
    if (selected === "claim_task") return ok(claimTask(store, { plan_id: requireString(args, "plan_id"), agent_id: requireString(args, "agent_id"), task_id: optionalString(args, "task_id"), prompt_hash: optionalString(args, "prompt_hash"), lease_seconds: optionalInteger(args, "lease_seconds"), idempotency_key: optionalString(args, "idempotency_key") }, project));
    if (selected === "report_progress") return ok(reportProgress(store, { plan_id: requireString(args, "plan_id"), task_id: requireString(args, "task_id"), agent_id: requireString(args, "agent_id"), status: requireString(args, "status") as TaskStatus, message: optionalString(args, "message"), blocked_reason: optionalString(args, "blocked_reason"), expected_revision: optionalInteger(args, "expected_revision"), expected_task_revision: optionalInteger(args, "expected_task_revision"), idempotency_key: optionalString(args, "idempotency_key") }, project));
    if (selected === "submit_result") {
      const result = args["result"];
      if (!isPlainObject(result)) fail("ARG_INVALID", "result must be a JSON object", { field: "result" });
      return ok(submitResult(store, { plan_id: requireString(args, "plan_id"), task_id: requireString(args, "task_id"), agent_id: requireString(args, "agent_id"), result, checks: optionalStringArray(args, "checks", 32), changed_files: optionalStringArray(args, "changed_files", 32), expected_revision: optionalInteger(args, "expected_revision"), expected_task_revision: optionalInteger(args, "expected_task_revision"), idempotency_key: optionalString(args, "idempotency_key") }, project));
    }
    if (selected === "get_gate") return ok(getGate(store, requireString(args, "plan_id"), project));
    if (selected === "record_verdict") return ok(recordVerdict(store, { plan_id: requireString(args, "plan_id"), analyzer_id: requireString(args, "analyzer_id"), analyzer_version: requireString(args, "analyzer_version"), verdict: requireString(args, "verdict") as GateStatus, criteria: optionalStringArray(args, "criteria", 32) ?? [], tests: optionalStringArray(args, "tests", 32) ?? [], result_id: requireString(args, "result_id"), result_version: requireString(args, "result_version"), evidence: requireString(args, "evidence"), dispatch_id: optionalString(args, "dispatch_id"), remarks: optionalStringArray(args, "remarks", 32), idempotency_key: optionalString(args, "idempotency_key") }, project));
    if (selected === "finalize_task") return ok(finalizePlan(store, requireString(args, "plan_id"), project));
    if (selected === "compile_context") return ok(compilePlanContext(store, { plan_id: requireString(args, "plan_id"), task_id: requireString(args, "task_id"), project, root: optionalString(args, "root"), max_bytes: optionalInteger(args, "max_bytes"), observability: ctx.runtimeObservability }));
    if (selected === "get_context") return ok(readContext(store, { context_id: requireString(args, "context_id"), project, root: optionalString(args, "root"), plan_id: optionalString(args, "plan_id"), current_revision: optionalInteger(args, "current_revision"), observability: ctx.runtimeObservability }));
    if (selected === "context_stats") return ok(contextComponentStats(store, project, ctx.runtimeObservability));
    if (selected === "append_evidence") {
      const result = args["result"];
      if (result !== undefined && !isPlainObject(result)) fail("ARG_INVALID", "result must be a JSON object", { field: "result" });
      return ok(appendLedgerRecord(store, {
        project,
        plan_id: optionalString(args, "plan_id"),
        task_id: optionalString(args, "task_id"),
        revision: optionalInteger(args, "revision") ?? 1,
        event_type: requireString(args, "event_type"),
        category: requireString(args, "category") as never,
        source: requireString(args, "source"),
        source_revision: optionalString(args, "source_revision"),
        criteria: optionalStringArray(args, "criteria", 32),
        checks: optionalStringArray(args, "checks", 32),
        files: optionalStringArray(args, "changed_files", 32),
        symbols: optionalStringArray(args, "symbols", 32),
        command: optionalString(args, "command"),
        result: result as Record<string, unknown> | undefined,
        status: optionalString(args, "evidence_status") as EvidenceStatus | undefined,
        previous_id: optionalString(args, "previous_id"),
        dedupe_key: optionalString(args, "dedupe_key"),
        idempotency_key: optionalString(args, "idempotency_key"),
        actor_id: optionalString(args, "actor_id"),
        attempt: optionalInteger(args, "attempt"),
        correlation_id: optionalString(args, "correlation_id"),
      }));
    }
    if (selected === "get_evidence") return ok(readLedgerRecord(store, { evidence_id: requireString(args, "evidence_id"), project }));
    if (selected === "list_evidence") return ok(listLedgerRecords(store, { project, plan_id: optionalString(args, "plan_id"), task_id: optionalString(args, "task_id"), status: optionalString(args, "evidence_status") as EvidenceStatus | undefined, limit: optionalInteger(args, "limit") }));
    if (selected === "list_execution_events") return ok(listExecutionEventRecords(store, { project, plan_id: optionalString(args, "plan_id"), task_id: optionalString(args, "task_id"), event_type: optionalString(args, "event_type") as import("../core/evidence-ledger.ts").ExecutionEventType | undefined, limit: optionalInteger(args, "limit") }));
    if (selected === "verify_evidence_status") return ok(verifyLedgerRecord(store, { evidence_id: requireString(args, "evidence_id"), project, current_revision: optionalInteger(args, "current_revision") }));
    if (selected === "invalidate_evidence") return ok(invalidateLedgerRecord(store, { evidence_id: requireString(args, "evidence_id"), project, reason: requireString(args, "reason"), revision: optionalInteger(args, "current_revision") }));
    if (selected === "evidence_stats") return ok(evidenceComponentStats(store, project));
    if (selected === "outcome_stats") return ok(outcomeAnalytics(store, project, optionalString(args, "plan_id")));
    if (selected === "orchestrate") return ok(orchestrationForPlan(store, { plan_id: requireString(args, "plan_id"), project, available_parallelism: optionalInteger(args, "available_parallelism") }));
    if (selected === "dispatch_task") return ok(dispatchTask(store, { plan_id: requireString(args, "plan_id"), task_id: requireString(args, "task_id"), agent_id: optionalString(args, "agent_id"), prompt_hash: optionalString(args, "prompt_hash"), idempotency_key: optionalString(args, "idempotency_key"), root: optionalString(args, "root"), target_symbols: optionalStringArray(args, "target_symbols", 32) ?? undefined, target_paths: optionalStringArray(args, "target_paths", 32) ?? undefined }, project));
    if (selected === "verify_task") {
      const planId = requireString(args, "plan_id");
      const taskId = requireString(args, "task_id");
      const verification = verifyTask(store, { plan_id: planId, task_id: taskId, agent_id: optionalString(args, "agent_id"), idempotency_key: optionalString(args, "idempotency_key") }, project);
      return ok({ ...verification, brain_evidence_bridge: bridgeVerifiedTask(verification, taskId, planId) });
    }
    if (selected === "integrate_task") return ok(integrateTask(store, { plan_id: requireString(args, "plan_id"), task_id: requireString(args, "task_id"), agent_id: optionalString(args, "agent_id"), idempotency_key: optionalString(args, "idempotency_key") }, project));
    if (selected === "cancel_task") return ok(cancelTask(store, { plan_id: requireString(args, "plan_id"), task_id: requireString(args, "task_id"), revision: optionalInteger(args, "revision"), root: optionalString(args, "root"), idempotency_key: optionalString(args, "idempotency_key") }, project));
    if (selected === "reconcile_task") return ok(reconcileTask(store, { plan_id: requireString(args, "plan_id"), task_id: requireString(args, "task_id"), revision: optionalInteger(args, "revision"), root: optionalString(args, "root"), idempotency_key: optionalString(args, "idempotency_key") }, project));
    if (selected === "recover_tasks") return ok(recoverTasks(store, { plan_id: optionalString(args, "plan_id"), task_id: optionalString(args, "task_id"), limit: optionalInteger(args, "limit") }, project));
    return ok(aiPanicStats(store, project, ctx.runtimeObservability));
  } finally {
    if (owned) store.close();
  }
}

/* -------------------------------------------------------------------------- */
/* Dispatch                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Run one MCP tool call.
 *
 * The whole body is inside the try, so a refusal of any kind - unknown tool,
 * wrong argument type, storage rejection, crash inside the core - is returned as
 * a result with `isError: true`. Nothing here can produce a JSON-RPC error.
 */
export function callTool(name: unknown, args: unknown, ctx: ToolContext): ToolResult {
  const started = process.hrtime.bigint();
  const startedAt = new Date();
  let eventId = `mcp_${startedAt.getTime()}_${Math.random().toString(36).slice(2, 10)}`;
  if (ctx.requestId !== undefined) {
    try {
      // A request id is scoped with the session, tool and arguments so a
      // replayed JSON-RPC frame is deduplicated without collapsing distinct
      // calls that happen to reuse an id.
      const identity = JSON.stringify({ request_id: ctx.requestId, session_id: ctx.sessionId, tool: name, arguments: args });
      eventId = `mcp_rpc_${createHash("sha256").update(identity).digest("hex").slice(0, 48)}`;
    } catch {
      // Non-JSON direct unit calls keep the ordinary random event id.
    }
  }
  let runtimeTrace: RuntimeTraceRecorder | undefined;
  const runtimeSpan: SpanHandle | undefined = ctx.runtimeObservability?.startSpan("mcp.call", {
    trace_id: ctx.traceId ?? undefined,
    traceparent: ctx.traceparent ?? undefined,
    context: { request_id: ctx.requestId === undefined || ctx.requestId === null ? undefined : String(ctx.requestId), session_id: ctx.sessionId ?? undefined, project_id: ctx.defaultProject },
    attributes: { component: "integration.mcp", operation: typeof name === "string" ? `call:${name}` : "call:unknown" },
  });
  try {
    runtimeTrace = typeof ctx.runtimeTrace === "function" ? ctx.runtimeTrace() : ctx.runtimeTrace;
  } catch {
    runtimeTrace = undefined;
  }
  let runtimeStarted: { event_id: string; trace_id: string } | null = null;
  const provenanceFor = (sourceEventId: string): RuntimeProvenanceEnvelope | undefined => {
    if (ctx.provenance === null || ctx.provenance === undefined) return undefined;
    return {
      ...ctx.provenance,
      source_event_id: sourceEventId,
      captured_at: startedAt.toISOString(),
      database_identity: ctx.databaseIdentity?.() ?? ctx.provenance.database_identity,
    };
  };
  try {
    runtimeStarted = runtimeTrace?.start({
      eventId: `rt_${eventId}`,
      traceId: ctx.traceId ?? `trace_${eventId}`,
      componentId: "integration.mcp",
      operation: typeof name === "string" ? `call:${name}` : "call:unknown",
      sessionId: ctx.sessionId,
      turnId: ctx.turnId,
      toolUseId: ctx.toolUseId,
      projectScope: ctx.defaultProject,
      source: "mcp.callTool",
      inputCount: args !== null && typeof args === "object" && !Array.isArray(args) ? Object.keys(args as Record<string, unknown>).length : 0,
      sourceRefs: ["src/mcp/tools.ts:callTool"],
      provenance: provenanceFor(`rt_${eventId}`),
      safePreview: { tool: typeof name === "string" ? name : "unknown" },
      payload: { tool: typeof name === "string" ? name : "unknown" },
    }) ?? null;
  } catch {
    runtimeStarted = null;
  }
  let result: ToolResult;
  try {
    if (typeof name !== "string" || !(TOOL_NAMES as readonly string[]).includes(name)) {
      fail("TOOL_UNKNOWN", `unknown tool ${JSON.stringify(name ?? null)}; this server exposes exactly ${TOOL_NAMES.join(", ")}`, {
        tool: name,
        available: [...TOOL_NAMES],
      });
    }
    const argumentsObject = asArguments(args);
    // Before any handler: an undeclared argument is refused, never dropped.
    assertDeclaredProperties(name, argumentsObject);
    const invokeHandler = (): ToolResult => {
      switch (name) {
        case "memory_search":
          return handleSearch(argumentsObject, ctx);
        case "memory_get":
          return handleGet(argumentsObject, ctx);
        case "memory_save":
          return handleSave(argumentsObject, ctx);
        case "memory_snapshot":
          return handleSnapshot(argumentsObject, ctx);
        case "memory_lifecycle":
          return handleLifecycle(argumentsObject, ctx);
        case "codebase_map":
          return handleCodebaseMap(argumentsObject, ctx);
        case "error_memory":
          return handleErrorMemory(argumentsObject, ctx);
        case "engineering_invariants":
          return handleEngineeringInvariants(argumentsObject);
        case "codebase_experience":
          return handleCodebaseExperience(argumentsObject, ctx);
        case "ai_panic":
          return handleAiPanic(argumentsObject, ctx);
        case "coordination":
          return handleCoordinationCore(argumentsObject, ctx);
        default:
          return fail("TOOL_UNKNOWN", `tool ${name} has no handler`, { tool: name });
      }
    };
    result = runtimeSpan !== undefined && ctx.runtimeObservability !== undefined
      ? ctx.runtimeObservability.withContext(runtimeSpan.context, invokeHandler)
      : invokeHandler();
  } catch (error) {
    result = errorResult(error, ctx.log);
    runtimeSpan?.recordError(error, "MCP_TOOL_ERROR");
  }
  // Keep the MCP boundary event separate from the source-grounded Core
  // handler event.  This is still a local execution observation: it proves
  // that the selected handler returned, while the parent event records the
  // transport boundary.  Unknown tools have no Core component to attribute.
  const handlerComponent: Record<string, string> = {
    memory_search: "memory.retrieval",
    memory_get: "memory.records",
    memory_save: "memory.records",
    memory_snapshot: "core.snapshots",
    memory_lifecycle: "memory.records",
    codebase_map: "memory.codebase-map",
    error_memory: "memory.error-memory",
    engineering_invariants: "memory.invariants",
    codebase_experience: "memory.experience",
    ai_panic: "intelligence.ai-panic",
    coordination: "coordination.workspace",
  };
  const componentIdForInvocation = (toolName: string, toolArgs: unknown): string | undefined => {
    if (toolName !== "codebase_experience") return handlerComponent[toolName];
    const operation = toolArgs !== null && typeof toolArgs === "object" && !Array.isArray(toolArgs)
      ? String((toolArgs as Record<string, unknown>).operation ?? "")
      : "";
    if (operation.startsWith("brain_")) return "intelligence.experience-brain";
    if (operation.startsWith("collective_")) return "intelligence.collective";
    if (operation.startsWith("skill_")) return "intelligence.procedural-skills";
    if (operation.includes("causal") || operation.includes("investigation")) return "intelligence.causal";
    return handlerComponent[toolName];
  };
  try {
    const outcome = result.isError === true ? "error" : "ok";
    runtimeSpan?.addEvent("mcp.handler.completed", { outcome, result_items: result.content.length });
    runtimeSpan?.setAttributes({ outcome, result_items: result.content.length });
    runtimeSpan?.end(result.isError === true ? "ERROR" : "OK");
    ctx.runtimeObservability?.recordMetric("bbdb.mcp.calls", 1, "counter", { tool: typeof name === "string" ? name : "unknown", outcome });
    ctx.runtimeObservability?.recordMetric("bbdb.mcp.duration_ms", Number(process.hrtime.bigint() - started) / 1_000_000, "histogram", { tool: typeof name === "string" ? name : "unknown", outcome });
    if (result.isError === true) ctx.runtimeObservability?.log("error", "mcp.tool.failed", { component: "integration.mcp", operation: "tool", tool: typeof name === "string" ? name : "unknown", result: outcome, outcome });
  } catch { /* runtime telemetry is fail-open */ }
  try {
    // Every public tool is observed at this real execution boundary. The
    // recorder is separate, opt-in and best effort; its failure must never
    // change the MCP result. Only the scope hash crosses the observability
    // boundary, so project names and arguments remain out of the event store.
    ctx.observability?.record({
      eventId,
      tool: name,
      args,
      result,
      sessionId: ctx.sessionId,
      durationMs: Number(process.hrtime.bigint() - started) / 1_000_000,
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      project: typeof args === "object" && args !== null && !Array.isArray(args) && typeof (args as Record<string, unknown>).project === "string"
        ? String((args as Record<string, unknown>).project)
        : ctx.defaultProject,
      source: "mcp.callTool",
      measurementOrigin: "client_wall_clock",
    });
  } catch {
    // Observability is explicitly best effort and must never change MCP semantics.
  }
  try {
    if (runtimeTrace !== undefined && runtimeStarted !== null) {
      const structured = result.structuredContent;
      const finishedAt = new Date().toISOString();
      const durationMs = Number(process.hrtime.bigint() - started) / 1_000_000;
      const errorCode = structured !== null && typeof structured === "object" && !Array.isArray(structured)
        && "error" in structured && structured.error !== null && typeof structured.error === "object" && !Array.isArray(structured.error)
        && typeof (structured.error as Record<string, unknown>).code === "string"
        ? String((structured.error as Record<string, unknown>).code)
        : null;
      const status = result.isError === true
        ? errorCode === "TIMEOUT" || errorCode === "ETIMEDOUT" ? "TIMEOUT"
          : errorCode === "PERMISSION_DENIED" || errorCode === "BLOCKED_PERMISSIONS" ? "BLOCKED"
            : "FAILED"
        : "SUCCEEDED";
      const outputChars = result.content.reduce((sum, item) => sum + item.text.length, 0);
      const componentId = typeof name === "string" ? componentIdForInvocation(name, args) : undefined;
      if (componentId !== undefined) {
        runtimeTrace.record({
          eventId: `${runtimeStarted.event_id}:handler`,
          traceId: runtimeStarted.trace_id,
          parentEventId: runtimeStarted.event_id,
          componentId,
          operation: `handler:${name}`,
          sessionId: ctx.sessionId,
          turnId: ctx.turnId,
          toolUseId: ctx.toolUseId,
          projectScope: ctx.defaultProject,
          source: "mcp.handler",
          startedAt: startedAt.toISOString(),
          finishedAt,
          durationMs,
          inputCount: args !== null && typeof args === "object" && !Array.isArray(args) ? Object.keys(args as Record<string, unknown>).length : 0,
          outputCount: result.content.length,
          contextSize: outputChars,
          sourceRefs: [`src/mcp/tools.ts:${name}`],
          provenance: provenanceFor(`${runtimeStarted.event_id}:handler`),
          status,
          reason: errorCode,
          safePreview: { tool: name, error_code: errorCode },
          payload: { tool: name, error_code: errorCode },
        });
      }
      runtimeTrace.finish(runtimeStarted.event_id, {
        status,
        finishedAt,
        durationMs,
        outputCount: result.content.length,
        contextSize: outputChars,
        reason: errorCode,
        safePreview: { tool: typeof name === "string" ? name : "unknown", error_code: errorCode },
        payload: { tool: typeof name === "string" ? name : "unknown", error_code: errorCode },
      });
    }
  } catch {
    // Runtime trace is best effort and must never change the MCP result.
  }
  return result;
}
