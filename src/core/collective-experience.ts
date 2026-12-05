import type { DatabaseSync } from "node:sqlite";

import { fail, withTransaction } from "./store.ts";
import { canonicalJson, sha256Hex } from "./text.ts";
import type { ExperienceStore } from "./experience.ts";
import { invalidateCollectiveExperienceOutcomes, recordExperienceBrainOutcome } from "./experience-brain.ts";
import { searchProceduralSkills } from "./procedural-skills.ts";
import { normalizeQuery } from "./normalize.ts";
import { rankCandidates } from "./ranking.ts";

export const COLLECTIVE_EXPERIENCE_CATEGORIES = Object.freeze([
  "OBSERVATION", "DISCOVERY", "DECISION", "EXECUTION", "VERIFICATION",
  "SKILL_RESULT", "HANDOFF_RESULT", "CONFLICT",
] as const);
export type CollectiveExperienceCategory = (typeof COLLECTIVE_EXPERIENCE_CATEGORIES)[number];
export type CollectiveExperienceStatus = "ACTIVE" | "FUSED" | "CONTESTED" | "SUPERSEDED" | "EXPIRED" | "REVOKED";
export type CollectiveEvidenceConfidence = "CONFIRMED" | "HIGH" | "MEDIUM" | "LOW" | "HYPOTHESIS" | "INTENT" | "UNMEASURED";
export type CollectiveParticipantRole = "OBSERVER" | "EXECUTOR" | "VERIFIER" | "HANDOFF_SOURCE" | "HANDOFF_RECIPIENT" | "MESSENGER";
export type CollectiveExperienceScope = "SESSION" | "PROJECT" | "WORKSPACE" | "GLOBAL";

export interface CollectiveExperienceIdentity {
  workspace_id: string;
  project_id: string;
  root_key: string;
  canonical_root: string;
  project?: string;
  branch?: string;
  revision?: string;
}

export interface CollectiveIngestInput {
  identity: CollectiveExperienceIdentity;
  source_event_id: string;
  evidence_db?: DatabaseSync;
  now?: Date;
}

export interface CollectiveFusionInput {
  identity: CollectiveExperienceIdentity;
  collective_ids?: string[];
  fusion_key?: string;
  evidence_db?: DatabaseSync;
  now?: Date;
}

export interface CollectiveRetractionInput {
  identity: CollectiveExperienceIdentity;
  collective_id: string;
  reason: string;
  now?: Date;
}

export interface CollectiveInspectInput {
  identity: CollectiveExperienceIdentity;
  collective_id?: string;
  status?: CollectiveExperienceStatus;
  limit?: number;
  scope?: CollectiveExperienceScope;
  session_id?: string;
}

export interface CollectiveContextInput {
  identity: CollectiveExperienceIdentity;
  task_id?: string;
  investigation_id?: string;
  revision?: string;
  limit?: number;
  max_chars?: number;
  scope?: CollectiveExperienceScope;
  session_id?: string;
  task?: string;
  experienceStore?: ExperienceStore;
}

export interface CollectiveLearningInput {
  identity: CollectiveExperienceIdentity;
  revision?: string;
  limit?: number;
  evidence_db?: DatabaseSync;
  scope?: Exclude<CollectiveExperienceScope, "SESSION">;
}

export interface CollectiveBrainBridgeInput extends CollectiveLearningInput {
  policyDb: DatabaseSync;
  experienceStore: ExperienceStore;
  task: string;
  /** Select one fused signal; without it the bridge advances to the first unlinked signal. */
  collective_id?: string;
}

const STRATEGIES = new Set([
  "INVESTIGATE_FIRST", "SKILL_FIRST", "TEST_FIRST", "CODE_TRACE", "DEPENDENCY_ANALYSIS",
  "CONFIGURATION_ANALYSIS", "ERROR_REPRODUCTION", "CAUSAL_PROBE", "RECOVERY",
  "ALTERNATIVE_APPROACH", "ASK_FOR_MISSING_INFORMATION",
]);
const OUTCOMES = new Set(["SUCCESS", "FAILURE", "PARTIAL", "INCONCLUSIVE", "BLOCKED"]);
const ACTIVE_STATUSES = new Set(["ACTIVE", "FUSED"]);
const MAX_REFS = 32;
const MAX_PAYLOAD = 12_000;

function bounded(value: unknown, max = 256): string {
  if (typeof value !== "string") return "";
  return Array.from(value.replace(/[\u0000-\u001f\u007f]/gu, " ").trim()).slice(0, max).join("");
}

function list(value: unknown, max = MAX_REFS): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item): item is string => typeof item === "string" && item.length > 0).map((item) => bounded(item, 300)).filter(Boolean))].slice(0, max);
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function parse(value: unknown): Record<string, unknown> {
  if (typeof value !== "string" || value.length > MAX_PAYLOAD) return {};
  try { return object(JSON.parse(value)); } catch { return {}; }
}

function parseArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string" || value.length > MAX_PAYLOAD) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

function iso(now?: Date): string { return (now ?? new Date()).toISOString(); }

function validateIdentity(identity: CollectiveExperienceIdentity): void {
  for (const [name, value] of Object.entries(identity)) {
    if (value !== undefined && (typeof value !== "string" || value.length === 0 || value.length > 512 || value.includes("\0"))) {
      fail("COLLECTIVE_INVALID_INPUT", `${name} is invalid`);
    }
  }
  if (!identity.workspace_id || !identity.project_id || !identity.root_key || !identity.canonical_root) fail("COLLECTIVE_INVALID_INPUT", "workspace, project, root, and canonical root are required");
}

function ensureTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS experience_brain_collective_events (
      collective_id TEXT PRIMARY KEY,
      source_event_id TEXT NOT NULL,
      source_ref TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL,
      source_session_id TEXT NOT NULL,
      source_agent_id TEXT,
      executor_session_id TEXT,
      executor_agent_id TEXT,
      verifier_session_id TEXT,
      verifier_agent_id TEXT,
      participant_roles_json TEXT NOT NULL DEFAULT '[]',
      workspace_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      root_key TEXT NOT NULL,
      canonical_root TEXT NOT NULL,
      branch TEXT,
      revision TEXT,
      task_id TEXT,
      investigation_id TEXT,
      source_tool TEXT,
      evidence_refs_json TEXT NOT NULL DEFAULT '[]',
      confidence TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      visibility TEXT NOT NULL,
      strategy TEXT,
      outcome TEXT,
      attribution_method TEXT,
      attribution_confidence TEXT,
      fusion_key TEXT NOT NULL,
      payload_json TEXT NOT NULL DEFAULT '{}',
      provenance_json TEXT NOT NULL DEFAULT '{}',
      revoked_at TEXT,
      revocation_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(source_event_id, source_ref)
    );
    CREATE INDEX IF NOT EXISTS idx_collective_scope ON experience_brain_collective_events(workspace_id,project_id,root_key,status,updated_at);
    CREATE INDEX IF NOT EXISTS idx_collective_fusion ON experience_brain_collective_events(fusion_key,status);
  `);
}

export function ensureCollectiveExperienceSchema(db: DatabaseSync): boolean {
  const hasMigrations = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get() !== undefined;
  if (hasMigrations) {
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='experience_brain_collective_events'").get();
    if (table === undefined) fail("COLLECTIVE_SCHEMA_MISSING", "migration-created collective experience table is missing");
    const columns = new Set((db.prepare("PRAGMA table_info(experience_brain_collective_events)").all() as Array<{ name?: unknown }>).map((row) => String(row.name)));
    for (const required of ["source_event_id", "source_session_id", "workspace_id", "project_id", "root_key", "evidence_refs_json", "provenance_json", "status"]) {
      if (!columns.has(required)) fail("COLLECTIVE_SCHEMA_INVALID", `collective experience schema is missing ${required}`);
    }
  } else ensureTable(db);
  return true;
}

function eventRow(db: DatabaseSync, sourceEventId: string): Record<string, unknown> | undefined {
  return db.prepare("SELECT * FROM coordination_events WHERE event_id=? OR source_event_id=? ORDER BY cursor DESC LIMIT 1").get(sourceEventId, sourceEventId) as Record<string, unknown> | undefined;
}

function activeSource(db: DatabaseSync, identity: CollectiveExperienceIdentity, session: string, now: string): boolean {
  const row = db.prepare(`SELECT 1 FROM coordination_sessions
    WHERE workspace_id=? AND project_id=? AND root_key=? AND session_id=?
      AND presence_status IN ('ACTIVE','IDLE')
      AND (presence_expires_at IS NULL OR presence_expires_at>?) LIMIT 1`)
    .get(identity.workspace_id, identity.project_id, identity.root_key, session, now);
  return row !== undefined;
}

function acceptedHandoff(
  db: DatabaseSync,
  identity: CollectiveExperienceIdentity,
  sourceSession: string,
  recipientSession: string,
  taskId: string | null,
): boolean {
  if (!recipientSession || recipientSession === sourceSession) return recipientSession === sourceSession;
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='coordination_handoffs'").get() === undefined) return false;
  const rows = db.prepare(`SELECT to_session_id,payload_json FROM coordination_handoffs
    WHERE workspace_id=? AND project_id=? AND root_key=? AND from_session_id=? AND to_session_id=?
      AND status IN ('ACCEPTED','COMPLETED')`).all(
    identity.workspace_id, identity.project_id, identity.root_key, sourceSession, recipientSession,
  ) as Array<Record<string, unknown>>;
  for (const row of rows) {
    const payload = parse(row.payload_json);
    const handoffTask = bounded(payload.task_id, 240);
    if (taskId !== null && handoffTask !== taskId) continue;
    return true;
  }
  return false;
}

function activeRegisteredEvidence(db: DatabaseSync | undefined, project: string, refs: readonly string[]): string[] {
  if (db === undefined || refs.length === 0) return [];
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ai_panic_evidence'").get() === undefined) return [];
  const query = db.prepare("SELECT status FROM ai_panic_evidence WHERE evidence_id=? AND project=? LIMIT 1");
  const valid: string[] = [];
  for (const ref of refs) {
    const row = query.get(ref, project) as { status?: unknown } | undefined;
    if (row !== undefined && String(row.status ?? "ACTIVE") === "ACTIVE") valid.push(ref);
  }
  return valid;
}

function evidenceOrigins(db: DatabaseSync | undefined, project: string, refs: readonly string[]): Map<string, { origin: string; revision: string | null; taskId: string | null; actor: string | null }> {
  const result = new Map<string, { origin: string; revision: string | null; taskId: string | null; actor: string | null }>();
  if (db === undefined || refs.length === 0 || db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ai_panic_evidence'").get() === undefined) return result;
  const query = db.prepare("SELECT status,origin,source,source_revision,revision,task_id,actor_id,correlation_id,dedupe_key FROM ai_panic_evidence WHERE evidence_id=? AND project=? LIMIT 1");
  for (const ref of refs) {
    const row = query.get(ref, project) as Record<string, unknown> | undefined;
    if (row === undefined || String(row.status ?? "ACTIVE") !== "ACTIVE") continue;
    const origin = bounded(row.origin ?? row.source, 240);
    const lineage = bounded(row.correlation_id ?? row.dedupe_key ?? ref, 240);
    if (!origin || !lineage) continue;
    result.set(ref, { origin: `${origin}:${lineage}`, revision: bounded(row.source_revision ?? row.revision, 240) || null, taskId: bounded(row.task_id, 240) || null, actor: bounded(row.actor_id, 240) || null });
  }
  return result;
}

function payloadOf(row: Record<string, unknown>): Record<string, unknown> {
  const envelope = parse(row.payload_json);
  const nested = object(envelope.payload);
  return { ...envelope, ...nested };
}

function category(row: Record<string, unknown>, payload: Record<string, unknown>): CollectiveExperienceCategory {
  const explicit = bounded(payload.category, 40).toUpperCase();
  if ((COLLECTIVE_EXPERIENCE_CATEGORIES as readonly string[]).includes(explicit)) return explicit as CollectiveExperienceCategory;
  const type = String(row.event_type ?? "").toUpperCase();
  if (type === "DISCOVERY") return "DISCOVERY";
  if (type === "DECISION") return "DECISION";
  if (type === "TEST_RESULT" || type === "TASK_COMPLETED") return "VERIFICATION";
  if (type === "HANDOFF") return "HANDOFF_RESULT";
  if (type === "CONFLICT") return "CONFLICT";
  if (type === "FILE_TOUCHED" || type === "FOCUS_CHANGED") return "OBSERVATION";
  return "EXECUTION";
}

function safeJson(value: unknown, max = MAX_PAYLOAD): string {
  try {
    const serialized = canonicalJson(value);
    return serialized.length <= max ? serialized : canonicalJson({ truncated: true, digest: sha256Hex(serialized), preview: serialized.slice(0, max - 100) });
  } catch { return "{}"; }
}

function fusionKey(row: Record<string, unknown>, payload: Record<string, unknown>, identity: CollectiveExperienceIdentity): string {
  const task = bounded(row.task_id ?? payload.task_id, 200);
  const investigation = bounded(payload.investigation_id ?? payload.investigation_ref, 200);
  const revision = bounded(row.revision ?? identity.revision, 200);
  return sha256Hex(canonicalJson({ workspace: identity.workspace_id, project: identity.project_id, root: identity.root_key, task, investigation, revision }));
}

function evidenceRefs(row: Record<string, unknown>, payload: Record<string, unknown>): string[] {
  return list(payload.evidence_refs ?? payload.evidenceRefs ?? row.evidence_refs);
}

function storedEvidenceRefs(row: Record<string, unknown>): string[] {
  return list(parseArray(row.evidence_refs_json));
}

function rowPayload(row: Record<string, unknown>): Record<string, unknown> {
  const envelope = parse(row.payload_json);
  const nested = object(envelope.payload);
  // Source events wrap their bounded payload under `payload`; fused rows
  // store the normalized fields directly. Read both representations so the
  // Brain bridge keeps exact recommendation/trace linkage after fusion.
  return Object.keys(nested).length > 0 ? nested : envelope;
}

function collectiveScope(value: unknown): CollectiveExperienceScope {
  const normalized = bounded(value, 20).toUpperCase();
  return normalized === "SESSION" || normalized === "WORKSPACE" || normalized === "GLOBAL" ? normalized : "PROJECT";
}

function globalEligibleRows(rows: Array<Record<string, unknown>>, revision?: string): Array<Record<string, unknown>> {
  const candidates = rows.filter((row) => {
    const provenance = parse(row.provenance_json);
    const refs = storedEvidenceRefs(row);
    return String(row.status) === "FUSED" && String(row.visibility) === "PROJECT_SHARED"
      && row.revoked_at == null && provenance.evidence_registered === true && refs.length > 0
      && (!revision || String(row.revision ?? "") === revision);
  });
  const projects = new Set(candidates.map((row) => String(row.project_id ?? "")).filter(Boolean));
  if (projects.size < 2) return [];
  const independentProjects = new Set<string>();
  const origins = new Set<string>();
  for (const row of candidates) {
    const project = String(row.project_id ?? "");
    const source = `${project}:${String(row.source_session_id ?? row.source_event_id ?? "")}`;
    if (source !== `${project}:`) independentProjects.add(project);
    for (const ref of storedEvidenceRefs(row)) origins.add(ref);
  }
  return independentProjects.size >= 2 && origins.size >= 2 ? candidates : [];
}

function provenanceProject(row: Record<string, unknown>): string {
  return bounded(parse(row.provenance_json).project_name, 256);
}

function workspaceCompatible(
  row: Record<string, unknown>,
  identity: CollectiveExperienceIdentity,
  scope: CollectiveExperienceScope,
  sessionId?: string,
  revision?: string,
): boolean {
  if (scope === "GLOBAL") {
    const provenance = parse(row.provenance_json);
    return String(row.visibility ?? "") === "PROJECT_SHARED"
      && String(row.status ?? "") === "FUSED"
      && row.revoked_at == null
      && provenance.evidence_registered === true
      && storedEvidenceRefs(row).length > 0
      && (revision === undefined || String(row.revision ?? "") === revision);
  }
  if (scope === "PROJECT") return String(row.project_id ?? "") === identity.project_id && String(row.root_key ?? "") === identity.root_key;
  if (scope === "SESSION") return typeof sessionId === "string" && sessionId !== "" && String(row.source_session_id ?? "") === sessionId;
  // WORKSPACE reads are deliberately narrower than the workspace id alone:
  // only rows written by the same declared project and compatible branch/revision
  // are eligible. Older rows without project provenance remain project-local.
  if (!identity.project || provenanceProject(row) !== identity.project) return false;
  // Missing branch provenance is compatible with the caller's branch; a
  // concrete conflicting branch remains excluded.
  if (identity.branch !== undefined && String(row.branch ?? "") !== "" && String(row.branch ?? "") !== identity.branch) return false;
  if (revision !== undefined && String(row.revision ?? "") !== revision) return false;
  return true;
}

function rankedCollectiveRows(rows: Array<Record<string, unknown>>, task: string, now: string): Array<Record<string, unknown>> {
  if (typeof task !== "string" || !task.trim() || rows.length < 2) return rows;
  try {
    const categoryRank = new Map([["VERIFICATION", 1], ["SKILL_RESULT", 2], ["DISCOVERY", 3], ["DECISION", 4]]);
    const candidates = rows.map((row, index) => {
      const payload = rowPayload(row);
      const body = JSON.stringify({ task_id: row.task_id, investigation_id: row.investigation_id, strategy: row.strategy, outcome: row.outcome, category: row.category, ...boundedDimensions(payload) });
      return { id: String(row.collective_id ?? index), project: String(row.project_id ?? ""), kind: String(row.category ?? "collective"), status: String(row.status ?? "ACTIVE"), title: `${String(row.category ?? "collective")} ${String(row.strategy ?? "")}`, body, meta: { evidence: row.status === "FUSED" ? "registered collective evidence" : "", evidence_kind: row.status === "FUSED" ? "test_run" : "" }, updatedAt: String(row.updated_at ?? now), lexical: 0.5, isCurrentProject: true };
    });
    const ranked = rankCandidates(candidates, { query: normalizeQuery(task), now });
    const score = new Map(ranked.map((item) => [item.id, item.score]));
    return [...rows].sort((left, right) => (score.get(String(right.collective_id)) ?? 0) - (score.get(String(left.collective_id)) ?? 0) || (categoryRank.get(String(left.category)) ?? 5) - (categoryRank.get(String(right.category)) ?? 5) || String(right.updated_at ?? "").localeCompare(String(left.updated_at ?? "")));
  } catch {
    return rows;
  }
}

export function collectiveVerifiedSkills(input: { db: DatabaseSync; identity: CollectiveExperienceIdentity; experienceStore: ExperienceStore; task: string; collective_id?: string; limit?: number; now?: Date }): Record<string, unknown> {
  validateIdentity(input.identity);
  ensureTable(input.db);
  const id = bounded(input.collective_id, 120);
  const row = id ? input.db.prepare("SELECT * FROM experience_brain_collective_events WHERE collective_id=? AND workspace_id=? AND project_id=? AND root_key=? AND status='FUSED' AND revoked_at IS NULL LIMIT 1").get(id, input.identity.workspace_id, input.identity.project_id, input.identity.root_key) as Record<string, unknown> | undefined : undefined;
  if (row === undefined) return { status: "NO_MATCH", results: [], diagnostics: ["NO_VERIFIED_COLLECTIVE_SKILL"] };
  const payload = rowPayload(row);
  if (String(row.category) !== "VERIFICATION" && String(row.category) !== "SKILL_RESULT") return { status: "NO_MATCH", results: [], diagnostics: ["COLLECTIVE_ROW_NOT_SKILL_RESULT"] };
  if (String(row.outcome) !== "SUCCESS" || parse(row.provenance_json).evidence_registered !== true) return { status: "NO_MATCH", results: [], diagnostics: ["SKILL_RESULT_NOT_VERIFIED"] };
  const result = searchProceduralSkills(input.experienceStore, { task: input.task, project: input.identity.project_id, root: input.identity.canonical_root, limit: Math.max(1, Math.min(2, input.limit ?? 2)), now: input.now });
  return { status: result.status === "OK" ? "OK" : "NO_MATCH", collective_id: row.collective_id, results: result.results, diagnostics: result.status === "OK" ? ["EXISTING_VERIFIED_SKILL_RETRIEVAL"] : ["NO_VERIFIED_CURRENT_SKILL"] };
}

function strategy(payload: Record<string, unknown>): string | null {
  const value = bounded(payload.actual_strategy ?? payload.strategy ?? payload.strategy_id, 80);
  return STRATEGIES.has(value) ? value : null;
}

function strategyRoles(payload: Record<string, unknown>): Record<string, unknown> {
  const value = object(payload.strategy_roles ?? payload.strategyRoles);
  const result: Record<string, unknown> = {};
  for (const key of ["recommended", "initial_executor", "handoff_recipient", "verifier", "actual"]) {
    const item = bounded(value[key], 80);
    if (item && STRATEGIES.has(item)) result[key] = item;
  }
  return result;
}

function boundedDimensions(payload: Record<string, unknown>): Record<string, unknown> {
  return {
    problem_category: bounded(payload.problem_category ?? payload.problem_type ?? payload.category, 120) || null,
    components: list(payload.components ?? payload.component_ids, 12),
      problem_type: bounded(payload.problem_type ?? payload.problem, 160) || null,
    related_errors: list(payload.related_errors ?? payload.relatedErrors, 12),
    available_tools: list(payload.available_tools ?? payload.tools, 16),
  };
}

function outcome(payload: Record<string, unknown>): string | null {
  const value = bounded(payload.outcome ?? payload.result, 32).toUpperCase();
  return OUTCOMES.has(value) ? value : null;
}

function sourceStatus(row: Record<string, unknown>, now: string): { allowed: boolean; reason?: string } {
  const status = String(row.status ?? "ACTIVE").toUpperCase();
  const visibility = String(row.visibility ?? "").toUpperCase();
  if (visibility !== "PROJECT_SHARED") return { allowed: false, reason: "event is not project shared" };
  if (status !== "ACTIVE" && status !== "RESOLVED") return { allowed: false, reason: `event status ${status} is not active` };
  if (row.expires_at !== null && row.expires_at !== undefined && Date.parse(String(row.expires_at)) <= Date.parse(now)) return { allowed: false, reason: "event expired" };
  return { allowed: true };
}

export function ingestCollectiveCoordinationEvent(db: DatabaseSync, input: CollectiveIngestInput): Record<string, unknown> {
  validateIdentity(input.identity);
  const eventId = bounded(input.source_event_id, 300);
  if (!eventId) fail("COLLECTIVE_INVALID_INPUT", "source_event_id is required");
  ensureTable(db);
  const row = eventRow(db, eventId);
  if (row === undefined) return { operation: "collective_ingest", status: "NOT_FOUND", source_event_id: eventId };
  if (String(row.workspace_id ?? "") !== input.identity.workspace_id || String(row.project_id ?? "") !== input.identity.project_id || String(row.root_key ?? "") !== input.identity.root_key) {
    return { operation: "collective_ingest", status: "REJECTED", reason: "identity scope mismatch", source_event_id: eventId };
  }
  const now = iso(input.now);
  const source = sourceStatus(row, now);
  if (!source.allowed) return { operation: "collective_ingest", status: "REJECTED", reason: source.reason, source_event_id: eventId };
  const session = bounded(row.session_id, 240);
  if (!session || !activeSource(db, input.identity, session, now)) return { operation: "collective_ingest", status: "REJECTED", reason: "source session is not active and root-bound", source_event_id: eventId };
  const payload = payloadOf(row);
  const eventRevision = bounded(row.revision ?? payload.revision, 240) || null;
  const eventBranch = bounded(row.branch ?? payload.branch, 240) || null;
  const eventRoot = bounded(row.canonical_root, 512) || null;
  if ((input.identity.revision && eventRevision && input.identity.revision !== eventRevision)
    || (input.identity.branch && eventBranch && input.identity.branch !== eventBranch)
    || (eventRoot && eventRoot.replace(/\\/gu, "/").toLocaleLowerCase() !== input.identity.canonical_root.replace(/\\/gu, "/").toLocaleLowerCase())) {
    return { operation: "collective_ingest", status: "REJECTED", reason: "event root, branch, or revision does not match the supplied identity", source_event_id: eventId };
  }
  const refs = evidenceRefs(row, payload);
  const evidenceConfidence = bounded(payload.confidence, 40).toUpperCase();
  const confidence = evidenceConfidence === "HYPOTHESIS" || evidenceConfidence === "INTENT" ? evidenceConfidence : "UNMEASURED";
  const status: CollectiveExperienceStatus = "ACTIVE";
  const sourceRef = bounded(payload.source_ref ?? row.source_event_id ?? row.event_id, 300);
  const id = `cex_${sha256Hex(`${String(row.event_id)}:${sourceRef}`).slice(0, 24)}`;
  const eventCategory = category(row, payload);
  const genericStrategy = strategy(payload);
  const recommendedStrategy = strategy({ actual_strategy: payload.recommended_strategy ?? payload.brain_recommended_strategy ?? (payload.recommendation_id ? payload.strategy : null) });
  const explicitActual = strategy({ actual_strategy: payload.actual_strategy ?? payload.executed_strategy ?? payload.observed_strategy });
  const initialExecutorStrategy = strategy({ actual_strategy: payload.initial_strategy ?? payload.source_strategy ?? payload.executor_strategy ?? ((eventCategory === "EXECUTION" || eventCategory === "SKILL_RESULT") ? genericStrategy : null) });
  const handoffRecipientStrategy = strategy({ actual_strategy: payload.handoff_strategy ?? payload.recipient_strategy });
  const verifierStrategy = strategy({ actual_strategy: payload.verifier_strategy ?? payload.verification_strategy });
  const actualStrategy = explicitActual ?? ((eventCategory === "HANDOFF_RESULT" && payload.executor_session_id) ? handoffRecipientStrategy : null) ?? initialExecutorStrategy;
  const actionSequence = parseArray(payload.action_sequence ?? payload.actions).slice(0, 16).flatMap((item) => {
    const action = object(item);
    const actionName = bounded(action.action ?? action.name ?? action.tool, 160);
    if (!actionName) return [];
    return [{
      session_id: bounded(action.session_id, 240) || null,
      role: bounded(action.role, 40).toUpperCase() || null,
      strategy: strategy({ actual_strategy: action.strategy ?? action.actual_strategy }) ?? null,
      action: actionName,
      outcome: outcome(action) ?? null,
    }];
  });
  const eventPayload = {
    category: eventCategory,
    task_id: bounded(row.task_id ?? payload.task_id, 200) || null,
    investigation_id: bounded(payload.investigation_id ?? payload.investigation_ref, 200) || null,
    strategy: actualStrategy ?? genericStrategy, actual_strategy: actualStrategy, outcome: outcome(payload), evidence_refs: refs,
    recommendation_id: bounded(payload.recommendation_id ?? payload.recommendationId, 200) || null,
    trace_id: bounded(payload.trace_id ?? payload.traceId, 200) || null,
    strategy_roles: { recommended: recommendedStrategy, initial_executor: initialExecutorStrategy, handoff_recipient: handoffRecipientStrategy, verifier: verifierStrategy, actual: actualStrategy },
    action_sequence: actionSequence,
    ...boundedDimensions(payload),
    skill_id: bounded(payload.skill_id, 120) || null,
    skill_version: Number.isInteger(payload.skill_version) ? Number(payload.skill_version) : null,
  };
  const evidenceDb = input.evidence_db ?? db;
  const registeredRefs = activeRegisteredEvidence(evidenceDb, input.identity.project_id, refs);
  const trustedEvidence = registeredRefs.length === refs.length && refs.length > 0;
  const payloadExecutor = bounded(payload.executor_session_id, 240);
  const payloadVerifier = bounded(payload.verifier_session_id, 240);
  const taskId = eventPayload.task_id;
  const executorSession = eventPayload.category === "EXECUTION" || eventPayload.category === "SKILL_RESULT"
    ? session
    : eventPayload.category === "HANDOFF_RESULT" && payloadExecutor && activeSource(db, input.identity, payloadExecutor, now) && acceptedHandoff(db, input.identity, session, payloadExecutor, taskId) ? payloadExecutor : null;
  const verifierSession = eventPayload.category === "VERIFICATION"
    ? (trustedEvidence ? session : null)
    : eventPayload.category === "HANDOFF_RESULT" && payloadVerifier && activeSource(db, input.identity, payloadVerifier, now) && acceptedHandoff(db, input.identity, session, payloadVerifier, taskId) ? payloadVerifier : null;
  const participants = [{ session_id: session, role: executorSession === session ? "EXECUTOR" : verifierSession === session ? "VERIFIER" : eventPayload.category === "HANDOFF_RESULT" ? "HANDOFF_SOURCE" : "OBSERVER" },
    ...(executorSession && executorSession !== session ? [{ session_id: executorSession, role: "EXECUTOR" }] : []),
    ...(verifierSession && verifierSession !== session ? [{ session_id: verifierSession, role: "VERIFIER" }] : [])];
  return withTransaction(db, () => {
    const existing = db.prepare("SELECT collective_id FROM experience_brain_collective_events WHERE source_event_id=? AND source_ref=?").get(String(row.event_id), sourceRef) as { collective_id?: string } | undefined;
    if (existing !== undefined) return { operation: "collective_ingest", status: "DUPLICATE", collective_id: existing.collective_id, source_event_id: eventId, deduplicated: true };
    db.prepare(`INSERT INTO experience_brain_collective_events(
      collective_id,source_event_id,source_ref,category,source_session_id,source_agent_id,executor_session_id,executor_agent_id,verifier_session_id,verifier_agent_id,participant_roles_json,
      workspace_id,project_id,root_key,canonical_root,branch,revision,task_id,investigation_id,source_tool,evidence_refs_json,confidence,status,visibility,strategy,outcome,attribution_method,attribution_confidence,fusion_key,payload_json,provenance_json,created_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, String(row.event_id), sourceRef, eventPayload.category, session, null,
      executorSession, null,
      verifierSession, null,
      safeJson(participants, 2_000),
      input.identity.workspace_id, input.identity.project_id, input.identity.root_key, input.identity.canonical_root,
      eventBranch ?? input.identity.branch ?? null, eventRevision ?? input.identity.revision ?? null,
      eventPayload.task_id, eventPayload.investigation_id, bounded(payload.source_tool ?? payload.tool ?? row.source, 240) || null,
      canonicalJson(refs), confidence, status, "PROJECT_SHARED", eventPayload.strategy, eventPayload.outcome,
      executorSession || verifierSession ? "OBSERVED" : null, executorSession || verifierSession ? (trustedEvidence ? "HIGH" : "UNKNOWN") : null,
      fusionKey(row, payload, input.identity), safeJson({ event_type: row.event_type, payload: eventPayload }), safeJson({ source_event_id: row.event_id, source_session_id: session, project_name: input.identity.project ?? null, branch: eventBranch ?? input.identity.branch ?? null, revision: eventRevision ?? input.identity.revision ?? null, evidence_registered: trustedEvidence, registered_evidence_refs: registeredRefs, strategy_roles: eventPayload.strategy_roles, action_sequence: actionSequence }), now, now,
    );
    return { operation: "collective_ingest", status: "RECORDED", collective_id: id, source_event_id: eventId, category: eventPayload.category, evidence_refs: refs, learning_eligible: false, deduplicated: false };
  });
}

function rowsForFusion(db: DatabaseSync, input: CollectiveFusionInput): Array<Record<string, unknown>> {
  let rows: Array<Record<string, unknown>> = [];
  if (input.collective_ids !== undefined && input.collective_ids.length > 0) {
    const ids = input.collective_ids.map((id) => bounded(id, 100)).filter(Boolean).slice(0, 64);
    rows = db.prepare(`SELECT * FROM experience_brain_collective_events WHERE workspace_id=? AND project_id=? AND root_key=? AND collective_id IN (${ids.map(() => "?").join(",")}) AND status='ACTIVE' ORDER BY created_at`).all(input.identity.workspace_id, input.identity.project_id, input.identity.root_key, ...ids) as Array<Record<string, unknown>>;
  } else if (input.fusion_key) {
    rows = db.prepare("SELECT * FROM experience_brain_collective_events WHERE workspace_id=? AND project_id=? AND root_key=? AND fusion_key=? AND status='ACTIVE' ORDER BY created_at").all(input.identity.workspace_id, input.identity.project_id, input.identity.root_key, bounded(input.fusion_key, 200)) as Array<Record<string, unknown>>;
  }
  // A caller's current branch/revision is part of applicability. Do not fuse
  // a historical row merely because it shares a task or fusion key.
  const canonical = input.identity.canonical_root.replace(/\\/gu, "/").toLocaleLowerCase();
  return rows.filter((row) => {
    const rowRoot = bounded(row.canonical_root, 512).replace(/\\/gu, "/").toLocaleLowerCase();
    return (!rowRoot || rowRoot === canonical)
      && (input.identity.branch === undefined || String(row.branch ?? "") === input.identity.branch)
      && (input.identity.revision === undefined || String(row.revision ?? "") === input.identity.revision);
  });
}

export function fuseCollectiveEvidence(db: DatabaseSync, input: CollectiveFusionInput): Record<string, unknown> {
  validateIdentity(input.identity); ensureTable(db);
  const now = iso(input.now);
  return withTransaction(db, () => {
    const rows = rowsForFusion(db, input);
    if (rows.length < 2) return { operation: "collective_fusion", status: "INSUFFICIENT_EVIDENCE", reason: "at least two active records are required", count: rows.length };
    const identities = new Set(rows.map((row) => String(row.source_session_id ?? "").trim()).filter(Boolean));
    const refs = new Set(rows.flatMap((row) => storedEvidenceRefs(row)));
    const evidenceDb = input.evidence_db ?? db;
    const evidence = evidenceOrigins(evidenceDb, input.identity.project_id, [...refs]);
    const origins = new Set([...evidence.values()].map((item) => item.origin));
    const originsBySession = new Map<string, Set<string>>();
    for (const row of rows) {
      const session = String(row.source_session_id ?? "");
      const sessionOrigins = originsBySession.get(session) ?? new Set<string>();
      for (const ref of storedEvidenceRefs(row)) {
        const origin = evidence.get(ref)?.origin;
        if (origin !== undefined) sessionOrigins.add(origin);
      }
      originsBySession.set(session, sessionOrigins);
    }
    const originOwners = new Map<string, Set<string>>();
    for (const [session, sessionOrigins] of originsBySession) {
      for (const origin of sessionOrigins) {
        const owners = originOwners.get(origin) ?? new Set<string>();
        owners.add(session);
        originOwners.set(origin, owners);
      }
    }
    const eachSessionHasEvidence = [...originsBySession.values()].every((sessionOrigins) => sessionOrigins.size > 0);
    const eachSessionHasIndependentOrigin = [...originsBySession.entries()].every(([session, sessionOrigins]) =>
      [...sessionOrigins].some((origin) => (originOwners.get(origin)?.size ?? 0) === 1 && originOwners.get(origin)?.has(session)));
    const revisionKeys = new Set(rows.map((row) => String(row.revision ?? "")));
    const branchKeys = new Set(rows.map((row) => String(row.branch ?? "")));
    const rootKeys = new Set(rows.map((row) => `${row.canonical_root ?? ""}:${row.root_key ?? ""}`));
    const taskKeys = new Set(rows.map((row) => `${row.task_id ?? ""}:${row.investigation_id ?? ""}`));
    const strategies = new Set(rows.map((row) => String(row.strategy ?? "")).filter(Boolean));
    const outcomes = new Set(rows.map((row) => String(row.outcome ?? "")).filter(Boolean));
    const conflict = strategies.size > 1 || outcomes.size > 1 || revisionKeys.size > 1 || branchKeys.size > 1 || rootKeys.size > 1 || taskKeys.size > 1;
    const sameScope = revisionKeys.size === 1 && branchKeys.size === 1 && rootKeys.size === 1 && taskKeys.size === 1;
    const evidenceApplicable = rows.every((row) => {
      const rowRevision = bounded(row.revision, 240);
      const rowTask = bounded(row.task_id, 240);
      return storedEvidenceRefs(row).every((ref) => {
        const item = evidence.get(ref);
        if (item === undefined) return false;
        // A claimed revision/task is only applicable when the registered
        // evidence carries the same identity. Missing identity is not proof
        // that the evidence belongs to this collective event.
        if (rowRevision && item.revision !== rowRevision) return false;
        if (rowTask && item.taskId !== rowTask) return false;
        return true;
      });
    });
    const independentlyRegistered = evidence.size === refs.size && refs.size >= 2 && origins.size >= 2 && evidenceApplicable && eachSessionHasEvidence && eachSessionHasIndependentOrigin;
    const independent = identities.size >= 2 && independentlyRegistered && sameScope;
    if (conflict) {
      const conflictId = `cex_conflict_${sha256Hex(rows.map((row) => String(row.collective_id)).sort().join(":")).slice(0, 24)}`;
      const existing = db.prepare("SELECT collective_id FROM experience_brain_collective_events WHERE collective_id=?").get(conflictId);
      if (existing === undefined) {
      const first = rows[0]!;
        db.prepare(`INSERT INTO experience_brain_collective_events(collective_id,source_event_id,source_ref,category,source_session_id,participant_roles_json,workspace_id,project_id,root_key,canonical_root,branch,revision,task_id,investigation_id,evidence_refs_json,confidence,status,visibility,fusion_key,payload_json,provenance_json,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          conflictId, `conflict:${conflictId}`, "conflict", "CONFLICT", String(first.source_session_id), "[]", input.identity.workspace_id, input.identity.project_id, input.identity.root_key, input.identity.canonical_root, first.branch ?? null, first.revision ?? null, first.task_id ?? null, first.investigation_id ?? null, canonicalJson([...refs]), "UNMEASURED", "CONTESTED", "PROJECT_SHARED", String(first.fusion_key), safeJson({ conflicting_collective_ids: rows.map((row) => row.collective_id), strategies: [...strategies], outcomes: [...outcomes] }), safeJson({ conflict: true, source_event_ids: rows.map((row) => row.source_event_id) }), now, now,
        );
      }
      db.prepare(`UPDATE experience_brain_collective_events SET status='CONTESTED',updated_at=? WHERE collective_id IN (${rows.map(() => "?").join(",")}) AND status IN ('ACTIVE','FUSED')`).run(now, ...rows.map((row) => row.collective_id));
      return { operation: "collective_fusion", status: "CONFLICT", collective_ids: rows.map((row) => row.collective_id), conflict_id: conflictId, independent, diagnostics: ["CONFLICT", "POLICY_NOT_UPDATED"] };
    }
    if (!sameScope) return { operation: "collective_fusion", status: "UNMEASURED", reason: "evidence rows have incompatible root, branch, revision, task, or investigation", collective_ids: rows.map((row) => row.collective_id), diagnostics: ["INCOMPATIBLE_REVISION", "POLICY_NOT_UPDATED"] };
    if (!independent) return { operation: "collective_fusion", status: "UNMEASURED", reason: "evidence is missing, inactive, copied, or source sessions are not independent", collective_ids: rows.map((row) => row.collective_id), diagnostics: ["INSUFFICIENT_EVIDENCE", "POLICY_NOT_UPDATED"] };
    const first = rows[0]!;
    const outcomeRow = rows.find((row) => row.outcome !== null && row.outcome !== undefined && String(row.outcome) !== "") ?? first;
    const rolePayloads = rows.map((row) => rowPayload(row));
    const roleStrategies = rolePayloads.map((payload) => ({
      recommended: strategyRoles(payload).recommended ?? null,
      initial_executor: strategyRoles(payload).initial_executor ?? null,
      handoff_recipient: strategyRoles(payload).handoff_recipient ?? null,
      verifier: strategyRoles(payload).verifier ?? null,
      actual: strategyRoles(payload).actual ?? (typeof payload.actual_strategy === "string" ? payload.actual_strategy : null),
    }));
    const actualStrategies = new Set(roleStrategies.map((item) => String(item.actual ?? "")).filter(Boolean));
    const recommendationStrategies = new Set(roleStrategies.map((item) => String(item.recommended ?? "")).filter(Boolean));
    const strategyRow = rows.find((row) => row.strategy !== null && row.strategy !== undefined && String(row.strategy) !== "") ?? first;
    const aggregateId = `cex_fused_${sha256Hex(rows.map((row) => String(row.collective_id)).sort().join(":")).slice(0, 24)}`;
    const existing = db.prepare("SELECT collective_id FROM experience_brain_collective_events WHERE collective_id=?").get(aggregateId);
    if (existing !== undefined) return { operation: "collective_fusion", status: "DUPLICATE", collective_id: aggregateId, collective_ids: rows.map((row) => row.collective_id), deduplicated: true, diagnostics: ["DUPLICATE_SOURCE", "POLICY_NOT_UPDATED"] };
    // Only an explicitly resolved executor identity can receive execution
    // attribution. Decisions, discoveries, and observations are evidence or
    // context even when they mention a strategy; they do not prove that the
    // session performed the action.
    const executorRows = rows.filter((row) => row.executor_session_id || row.category === "EXECUTION" || row.category === "SKILL_RESULT");
    const verifierRows = rows.filter((row) => row.verifier_session_id || row.category === "VERIFICATION");
    const executorSessions = new Set(executorRows.map((row) => String(row.executor_session_id ?? row.source_session_id ?? "")).filter(Boolean));
    const verifierSessions = new Set(verifierRows.map((row) => String(row.verifier_session_id ?? row.source_session_id ?? "")).filter(Boolean));
    const executor = executorSessions.size === 1 ? executorRows[0] : undefined;
    const verifier = verifierSessions.size === 1 ? verifierRows[0] : undefined;
    const executorSession = executor === undefined ? "" : String(executor.executor_session_id ?? executor.source_session_id ?? "");
    const attributionMethod = executorSessions.size === 1 ? "OBSERVED" : executorSessions.size > 1 ? "MIXED" : "UNKNOWN";
    const attributionConfidence = executorSessions.size === 1 ? "MEDIUM" : "UNKNOWN";
    const participantRows = rows.flatMap((row) => parseArray(row.participant_roles_json));
    const provenPayload = rowPayload(outcomeRow);
    const actualStrategy = executorSessions.size === 1 && actualStrategies.size === 1 ? [...actualStrategies][0] : null;
    const linkagePayload = rolePayloads.find((payload) => bounded(payload.recommendation_id, 200) || bounded(payload.trace_id, 200)) ?? provenPayload;
    const dimensionsPayload = rolePayloads.find((payload) => list(payload.components ?? payload.component_ids, 12).length > 0 || bounded(payload.problem_type ?? payload.problem_category, 160) || list(payload.related_errors ?? payload.relatedErrors, 12).length > 0) ?? provenPayload;
    const mergedDimensions = boundedDimensions(dimensionsPayload);
    const mergedPayload = {
      fused_collective_ids: rows.map((row) => row.collective_id), source_event_ids: rows.map((row) => row.source_event_id),
      task_id: first.task_id ?? null, investigation_id: first.investigation_id ?? null,
      strategy: actualStrategy, actual_strategy: actualStrategy, outcome: outcomeRow.outcome ?? null,
      recommendation_id: linkagePayload.recommendation_id ?? null, trace_id: linkagePayload.trace_id ?? null, evidence_refs: [...refs],
      strategy_roles: { recommended: recommendationStrategies.size === 1 ? [...recommendationStrategies][0] : null, actual: actualStrategy, participants: roleStrategies },
      action_sequence: rolePayloads.flatMap((payload) => parseArray(payload.action_sequence)).slice(0, 32),
      ...mergedDimensions,
      skill_id: bounded(provenPayload.skill_id, 120) || null,
      skill_version: Number.isInteger(provenPayload.skill_version) ? Number(provenPayload.skill_version) : null,
    };
    const aggregateStrategy = actualStrategy;
    const aggregateCategory = rows.some((row) => String(row.category) === "SKILL_RESULT") ? "SKILL_RESULT" : "VERIFICATION";
    db.prepare(`INSERT INTO experience_brain_collective_events(
      collective_id,source_event_id,source_ref,category,source_session_id,source_agent_id,executor_session_id,executor_agent_id,verifier_session_id,verifier_agent_id,participant_roles_json,
      workspace_id,project_id,root_key,canonical_root,branch,revision,task_id,investigation_id,source_tool,evidence_refs_json,confidence,status,visibility,strategy,outcome,attribution_method,attribution_confidence,fusion_key,payload_json,provenance_json,created_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
       aggregateId, `fusion:${aggregateId}`, "fusion", aggregateCategory, String(first.source_session_id), first.source_agent_id ?? null,
      executorSession || null, null,
      verifier === undefined ? null : String(verifier.verifier_session_id ?? verifier.source_session_id ?? "") || null, null, safeJson(participantRows, 4_000),
      input.identity.workspace_id, input.identity.project_id, input.identity.root_key, input.identity.canonical_root, first.branch ?? null, first.revision ?? null, first.task_id ?? null, first.investigation_id ?? null, "collective-fusion", canonicalJson([...refs]), "HIGH", "FUSED", "PROJECT_SHARED", aggregateStrategy, outcomeRow.outcome ?? null, aggregateStrategy ? attributionMethod : "UNKNOWN", aggregateStrategy ? attributionConfidence : "UNKNOWN", String(first.fusion_key), safeJson(mergedPayload), safeJson({ fusion: "independent_evidence", project_name: (input.identity.project ?? provenanceProject(first)) || null, source_collective_ids: rows.map((row) => row.collective_id), source_event_ids: rows.map((row) => row.source_event_id), evidence_registered: true, registered_evidence_refs: [...refs], strategy_roles: mergedPayload.strategy_roles, action_sequence: mergedPayload.action_sequence }), now, now,
    );
    const supersede = db.prepare("UPDATE experience_brain_collective_events SET status='SUPERSEDED',updated_at=?,provenance_json=? WHERE collective_id=? AND status='ACTIVE'");
    let claimed = 0;
    for (const row of rows) claimed += Number(supersede.run(now, safeJson({ ...parse(row.provenance_json), superseded_by: aggregateId }), row.collective_id).changes);
    if (claimed !== rows.length) fail("COLLECTIVE_FUSION_RACE", "one or more source records were consumed by another fusion");
    return { operation: "collective_fusion", status: "FUSED", collective_id: aggregateId, collective_ids: rows.map((row) => row.collective_id), independent_sessions: identities.size, independent_evidence: refs.size, diagnostics: ["OUTCOME_ATTRIBUTED"] };
  });
}

export function retractCollectiveExperience(db: DatabaseSync, input: CollectiveRetractionInput): Record<string, unknown> {
  validateIdentity(input.identity); ensureTable(db);
  const id = bounded(input.collective_id, 100); const reason = bounded(input.reason, 1_000);
  if (!id || !reason) fail("COLLECTIVE_INVALID_INPUT", "collective_id and reason are required");
  const now = iso(input.now);
  return withTransaction(db, () => {
    const sourceIds = [id];
    const visit = db.prepare("SELECT collective_id,payload_json,provenance_json FROM experience_brain_collective_events WHERE collective_id=? AND workspace_id=? AND project_id=? AND root_key=?");
    const allRows = db.prepare("SELECT collective_id,payload_json,provenance_json FROM experience_brain_collective_events WHERE workspace_id=? AND project_id=? AND root_key=?").all(input.identity.workspace_id, input.identity.project_id, input.identity.root_key) as Array<Record<string, unknown>>;
    for (let i = 0; i < sourceIds.length; i++) {
      const row = visit.get(sourceIds[i], input.identity.workspace_id, input.identity.project_id, input.identity.root_key) as Record<string, unknown> | undefined;
      if (row === undefined) continue;
      const payload = parse(row.payload_json);
      const provenance = parse(row.provenance_json);
      // Walk provenance as parsed data; SQL substring matching can miss arrays
      // encoded by older writers and can also match an unrelated ID prefix.
      for (const candidate of allRows) {
        const candidateProvenance = parse(candidate.provenance_json);
        const candidatePayload = parse(candidate.payload_json);
        const parents = list(candidateProvenance.source_collective_ids ?? candidatePayload.fused_collective_ids, 64);
        if (parents.includes(sourceIds[i]) && !sourceIds.includes(String(candidate.collective_id))) sourceIds.push(String(candidate.collective_id));
      }
    }
    const update = db.prepare("UPDATE experience_brain_collective_events SET status='REVOKED',revoked_at=?,revocation_reason=?,updated_at=? WHERE collective_id=? AND workspace_id=? AND project_id=? AND root_key=? AND status<>'REVOKED'");
    let changed = 0;
    for (const target of sourceIds) changed += Number(update.run(now, reason, now, target, input.identity.workspace_id, input.identity.project_id, input.identity.root_key).changes);
    const invalidation = changed > 0 ? invalidateCollectiveExperienceOutcomes(db, sourceIds, reason, input.now ?? new Date(), true) : { invalidated: 0, compensated: false };
    return { operation: "collective_retract", status: changed > 0 ? "REVOKED" : "NOT_FOUND", collective_id: id, affected_collective_ids: sourceIds, reason, invalidation, diagnostics: changed > 0 ? ["COLLECTIVE_REVOKED", ...(invalidation.compensated ? ["POLICY_COMPENSATED"] : ["POLICY_NOT_UPDATED"])] : ["DUPLICATE_SOURCE"] };
  });
}

export function inspectCollectiveExperience(db: DatabaseSync, input: CollectiveInspectInput): Array<Record<string, unknown>> {
  validateIdentity(input.identity); ensureTable(db);
  const limit = Math.max(1, Math.min(200, Math.trunc(input.limit ?? 50)));
  const scope = collectiveScope(input.scope);
  if (scope === "WORKSPACE" && !input.identity.project) fail("COLLECTIVE_INVALID_INPUT", "workspace scope requires the declared project name");
  const args: Array<string | number> = scope === "WORKSPACE" ? [input.identity.workspace_id] : scope === "GLOBAL" ? [] : [input.identity.workspace_id, input.identity.project_id, input.identity.root_key];
  let where = scope === "WORKSPACE" ? "workspace_id=?" : scope === "GLOBAL" ? "status='FUSED' AND visibility='PROJECT_SHARED' AND revoked_at IS NULL" : "workspace_id=? AND project_id=? AND root_key=?";
  if (scope === "SESSION") {
    if (!input.session_id) fail("COLLECTIVE_INVALID_INPUT", "session scope requires a trusted session identity");
    where += " AND source_session_id=?";
    args.push(input.session_id);
  }
  if (input.collective_id) { where += " AND collective_id=?"; args.push(bounded(input.collective_id, 100)); }
  if (input.status) { where += " AND status=?"; args.push(input.status); }
  const rows = db.prepare(`SELECT * FROM experience_brain_collective_events WHERE ${where} ORDER BY updated_at DESC LIMIT ?`).all(...args, limit * (scope === "WORKSPACE" || scope === "GLOBAL" ? 12 : 1)) as Array<Record<string, unknown>>;
  const scoped = scope === "GLOBAL" ? globalEligibleRows(rows, input.identity.revision) : rows;
  return scoped.filter((row) => workspaceCompatible(row, input.identity, scope, input.session_id, input.identity.revision)).slice(0, limit);
}

export function collectiveExperienceContext(db: DatabaseSync, input: CollectiveContextInput): Record<string, unknown> {
  validateIdentity(input.identity); ensureTable(db);
  const limit = Math.max(1, Math.min(32, Math.trunc(input.limit ?? 8)));
  const maxChars = Math.max(512, Math.min(8_000, Math.trunc(input.max_chars ?? 3_200)));
  const scope = collectiveScope(input.scope);
  if (scope === "WORKSPACE" && !input.identity.project) fail("COLLECTIVE_INVALID_INPUT", "workspace scope requires the declared project name");
  if (scope === "SESSION" && !input.session_id) fail("COLLECTIVE_INVALID_INPUT", "session scope requires a trusted session identity");
  const where = scope === "WORKSPACE" ? "workspace_id=?" : scope === "GLOBAL" ? "status='FUSED' AND visibility='PROJECT_SHARED'" : "workspace_id=? AND project_id=? AND root_key=?";
  const args: Array<string | number> = scope === "WORKSPACE" ? [input.identity.workspace_id] : scope === "GLOBAL" ? [] : [input.identity.workspace_id, input.identity.project_id, input.identity.root_key];
  const rows = db.prepare(`SELECT * FROM experience_brain_collective_events WHERE ${where} AND status IN ('ACTIVE','FUSED') AND (revoked_at IS NULL) ORDER BY updated_at DESC LIMIT ?`).all(...args, limit * (scope === "WORKSPACE" || scope === "GLOBAL" ? 12 : 3)) as Array<Record<string, unknown>>;
  const scopedRows = scope === "GLOBAL" ? globalEligibleRows(rows, input.revision ?? input.identity.revision) : rows;
  const eligibleRows = scopedRows.filter((row) => workspaceCompatible(row, input.identity, scope, input.session_id, input.revision ?? input.identity.revision)
    && (!input.task_id || String(row.task_id ?? "") === input.task_id)
    && (!input.investigation_id || String(row.investigation_id ?? "") === input.investigation_id)
    && (!input.revision || String(row.revision ?? "") === input.revision));
  const filtered = rankedCollectiveRows(eligibleRows, input.task ?? input.task_id ?? "", iso()).slice(0, limit);
  const records = filtered.map((row) => {
    const provenance = parse(row.provenance_json);
    const verified = row.status === "FUSED" && provenance.evidence_registered === true && storedEvidenceRefs(row).length > 0;
    const payload = rowPayload(row);
    return { collective_id: row.collective_id, category: row.category, status: row.status, confidence: row.confidence, evidence_status: verified ? "VERIFIED" : "UNVERIFIED", strategy: row.strategy ?? null, actual_strategy: payload.actual_strategy ?? null, strategy_roles: payload.strategy_roles ?? null, outcome: row.outcome ?? null, task_id: row.task_id ?? null, investigation_id: row.investigation_id ?? null, revision: row.revision ?? null, source_event_id: row.source_event_id, source_session_id: row.source_session_id, executor_session_id: row.executor_session_id ?? null, verifier_session_id: row.verifier_session_id ?? null, components: payload.components ?? [], problem_category: payload.problem_category ?? null, problem_type: payload.problem_type ?? null, related_errors: payload.related_errors ?? [], available_tools: payload.available_tools ?? [], evidence_refs: storedEvidenceRefs(row), provenance };
  });
  const skillIds = new Set(records.filter((record) => record.evidence_status === "VERIFIED" && record.category === "SKILL_RESULT").map((record) => bounded(rowPayload(filtered.find((row) => row.collective_id === record.collective_id) ?? {}).skill_id, 120)).filter(Boolean));
  let verifiedSkills: unknown[] = [];
  if (input.experienceStore !== undefined && input.task !== undefined && skillIds.size > 0) {
    try {
      const skillResult = searchProceduralSkills(input.experienceStore, { task: input.task, project: input.identity.project_id, root: input.identity.canonical_root, limit: 2 });
      verifiedSkills = Array.isArray(skillResult.results) ? skillResult.results.filter((skill) => skillIds.has(bounded(object(skill).skill_id, 120))) : [];
    } catch { verifiedSkills = []; }
  }
  let context = "[COLLECTIVE EXPERIENCE]\n";
  for (const record of records) {
    const line = `- ${JSON.stringify(record)}\n`;
    if ((context + line + "[/COLLECTIVE EXPERIENCE]").length > maxChars) break;
    context += line;
  }
  context += "[/COLLECTIVE EXPERIENCE]";
  if (verifiedSkills.length > 0) {
    const skillLine = `- ${JSON.stringify({ verified_skills: verifiedSkills, source: "collective_skill_result" })}\n`;
    if ((context + skillLine + "[/COLLECTIVE EXPERIENCE]").length <= maxChars) context += skillLine;
  }
  const diagnostics = records.length === 0 ? ["INSUFFICIENT_EVIDENCE"] : records.some((record) => record.evidence_status === "VERIFIED") ? ["VERIFIED_COLLECTIVE_EXPERIENCE", ...(verifiedSkills.length > 0 ? ["EXISTING_VERIFIED_SKILL_RETRIEVAL"] : [])] : ["UNVERIFIED_COLLECTIVE_EXPERIENCE", "POLICY_NOT_UPDATED"];
  return { status: records.length > 0 ? "OK" : "NO_MATCH", records, verified_skills: verifiedSkills, context, diagnostics };
}

export function collectiveExperienceLearningSignals(db: DatabaseSync, input: CollectiveLearningInput): Array<Record<string, unknown>> {
  validateIdentity(input.identity); ensureTable(db);
  const limit = Math.max(1, Math.min(64, Math.trunc(input.limit ?? 32)));
  const scope = input.scope ?? "PROJECT";
  if (scope === "WORKSPACE" && !input.identity.project) fail("COLLECTIVE_INVALID_INPUT", "workspace scope requires the declared project name");
  const where = scope === "WORKSPACE" ? "workspace_id=?" : scope === "GLOBAL" ? "visibility='PROJECT_SHARED'" : "workspace_id=? AND project_id=? AND root_key=?";
  const args: Array<string | number> = scope === "WORKSPACE" ? [input.identity.workspace_id] : scope === "GLOBAL" ? [] : [input.identity.workspace_id, input.identity.project_id, input.identity.root_key];
  const revisionClause = input.revision ? " AND revision=?" : "";
  if (input.revision) args.push(bounded(input.revision, 240));
  args.push(limit * (scope === "WORKSPACE" ? 8 : 2));
  const rows = db.prepare(`SELECT * FROM experience_brain_collective_events WHERE ${where} AND status='FUSED' AND revoked_at IS NULL AND outcome IN ('SUCCESS','FAILURE') AND strategy IS NOT NULL AND strategy<>'' AND attribution_method IN ('EXPLICIT','OBSERVED') AND attribution_confidence IN ('HIGH','MEDIUM')${revisionClause} ORDER BY updated_at DESC LIMIT ?`).all(...args) as Array<Record<string, unknown>>;
  const scopedRows = scope === "GLOBAL" ? globalEligibleRows(rows, input.revision ?? input.identity.revision) : rows;
  const seen = new Set<string>(); const signals: Array<Record<string, unknown>> = [];
  for (const row of scopedRows) {
    if (!workspaceCompatible(row, input.identity, scope, undefined, input.revision ?? input.identity.revision)) continue;
    const refs = storedEvidenceRefs(row);
    if (parse(row.provenance_json).evidence_registered !== true || refs.length === 0) continue;
    // GLOBAL signals span projects; evidence ownership must follow the row's
    // project rather than the caller's current project.
    const evidenceProject = scope === "GLOBAL" ? String(row.project_id ?? "") : input.identity.project_id;
    const liveEvidence = evidenceOrigins(input.evidence_db ?? db, evidenceProject, refs);
    const provenance = parse(row.provenance_json);
    const expectedRefs = list(provenance.registered_evidence_refs);
    if (liveEvidence.size !== refs.length || expectedRefs.length !== refs.length) continue;
    const sourceKey = `${row.source_event_id}:${row.source_ref}`;
    if (seen.has(sourceKey)) continue;
    seen.add(sourceKey);
    const payload = rowPayload(row);
     signals.push({ signal_id: row.collective_id, strategy: row.strategy, actual_strategy: payload.actual_strategy ?? row.strategy, recommendation_strategy: object(payload.strategy_roles).recommended ?? null, strategy_roles: payload.strategy_roles ?? null, action_sequence: payload.action_sequence ?? [], outcome: row.outcome, task_id: row.task_id ?? null, investigation_id: row.investigation_id ?? null, revision: row.revision ?? null, source_event_id: row.source_event_id, source_session_id: row.source_session_id, executor_session_id: row.executor_session_id ?? null, executor_agent_id: row.executor_agent_id ?? null, verifier_session_id: row.verifier_session_id ?? null, verifier_agent_id: row.verifier_agent_id ?? null, participant_roles: parseArray(row.participant_roles_json), recommendation_id: payload.recommendation_id ?? null, trace_id: payload.trace_id ?? null, components: payload.components ?? [], problem_type: payload.problem_type ?? null, problem_category: payload.problem_category ?? null, related_errors: payload.related_errors ?? [], available_tools: payload.available_tools ?? [], skill_id: payload.skill_id ?? null, skill_version: payload.skill_version ?? null, attribution_method: row.attribution_method, attribution_confidence: row.attribution_confidence, evidence_refs: refs, provenance: parse(row.provenance_json), diagnostics: ["VERIFIED_COLLECTIVE_EXPERIENCE"] });
    if (signals.length >= limit) break;
  }
  return signals;
}

/**
 * Bridge one collective signal into the existing Brain outcome path.  The
 * collective layer supplies provenance and participant identity; Brain still
 * owns trace matching, evidence validation, deduplication and bounded policy
 * updates.  A shared event without an exact trace or registered evidence is
 * therefore retained as context but cannot train Policy.
 */
export function bridgeCollectiveExperienceLearning(db: DatabaseSync, input: CollectiveBrainBridgeInput): Record<string, unknown> {
  validateIdentity(input.identity);
  if (input.scope === "GLOBAL" || input.scope === "SESSION") {
    return { operation: "collective_brain_bridge", status: "NOT_LINKED", reason: "collective bridge is project/workspace scoped; global promotion remains Brain-governed", diagnostics: ["SCOPE_NOT_TRAINABLE", "POLICY_NOT_UPDATED"] };
  }
  const signals = collectiveExperienceLearningSignals(db, input);
  const requestedSignalId = bounded(input.collective_id, 120);
  const candidates = requestedSignalId === ""
    ? signals
    : signals.filter((candidate) => bounded(candidate.signal_id, 120) === requestedSignalId);
  // A bridge call is also the cursor for collective learning.  Once a signal
  // has produced a Brain outcome, advance to the next fused signal so a
  // verified batch can reach the existing Policy Brain min-batch gate.  Keep
  // the first candidate as a fallback for concurrent callers: both processes
  // may observe it before either outcome commits, and Brain deduplication then
  // returns the expected DUPLICATE result.
  const signal = requestedSignalId !== ""
    ? candidates[0]
    : candidates.find((candidate) => {
      const signalId = bounded(candidate.signal_id, 120);
      if (signalId === "") return false;
      return input.policyDb.prepare("SELECT 1 FROM experience_brain_outcomes WHERE scope='PROJECT' AND project=? AND root_key=? AND source_ref=? LIMIT 1")
        .get(input.identity.project_id, input.identity.root_key, signalId) === undefined;
    }) ?? candidates[0];
  if (signal === undefined) return { operation: "collective_brain_bridge", status: "NOT_LINKED", reason: "no current fused verified collective signal", diagnostics: ["INSUFFICIENT_EVIDENCE", "POLICY_NOT_UPDATED"] };
  const recommendationId = bounded(signal.recommendation_id, 200);
  const traceId = bounded(signal.trace_id, 200);
  const refs = list(signal.evidence_refs);
  if (!recommendationId || !traceId || refs.length === 0) return { operation: "collective_brain_bridge", status: "NOT_LINKED", signal_id: signal.signal_id, reason: "collective signal lacks exact Brain trace or registered evidence identity", diagnostics: ["INSUFFICIENT_EVIDENCE", "POLICY_NOT_UPDATED"] };
  const executorSession = bounded(signal.executor_session_id, 240);
  const participants = Array.isArray(signal.participant_roles) ? signal.participant_roles : [];
  const participantSessions = new Set(participants.flatMap((participant) => {
    const row = object(participant);
    return typeof row.session_id === "string" ? [row.session_id] : [];
  }));
  if (!executorSession || !participantSessions.has(executorSession)) return { operation: "collective_brain_bridge", status: "NOT_LINKED", signal_id: signal.signal_id, reason: "fused signal has no executor participant identity", diagnostics: ["UNKNOWN_ATTRIBUTION", "POLICY_NOT_UPDATED"] };
  const registeredProvenance = object(signal.provenance);
  const recommendedStrategy = bounded(signal.recommendation_strategy, 80);
  const actualStrategy = bounded(signal.actual_strategy, 80);
  if (!actualStrategy || !STRATEGIES.has(actualStrategy) || String(signal.attribution_method) === "UNKNOWN") {
    return { operation: "collective_brain_bridge", status: "NOT_LINKED", signal_id: signal.signal_id, reason: "collective signal does not establish an attributable executed strategy", diagnostics: ["UNKNOWN_ATTRIBUTION", "POLICY_NOT_UPDATED"] };
  }
  const traceRow = input.policyDb.prepare(`SELECT task_id,investigation_id FROM experience_brain_decision_traces
    WHERE trace_id=? AND scope='PROJECT' AND project=? AND root_key=? LIMIT 1`)
    .get(traceId, input.identity.project_id, input.identity.root_key) as { task_id?: unknown; investigation_id?: unknown } | undefined;
  const traceTaskId = bounded(traceRow?.task_id, 240) || undefined;
  const traceInvestigationId = bounded(traceRow?.investigation_id, 240) || undefined;
  const result = recordExperienceBrainOutcome({
    task: input.task,
    project: input.identity.project_id,
    root: input.identity.canonical_root,
    scope: "PROJECT",
    task_id: typeof signal.task_id === "string" ? signal.task_id : traceTaskId,
    investigation_id: typeof signal.investigation_id === "string" ? signal.investigation_id : traceInvestigationId,
    recommendation_id: recommendationId,
    trace_id: traceId,
     strategy: recommendedStrategy && STRATEGIES.has(recommendedStrategy) ? recommendedStrategy : actualStrategy,
     actual_strategy: actualStrategy,
    attribution_method: String(signal.attribution_method),
    attribution_confidence: String(signal.attribution_confidence),
    outcome: String(signal.outcome),
    evidence_ref: refs[0],
    evidence_refs: refs,
     // The collective row retains the coordination source event. Brain's
     // evidence validator accepts a source_event_id only when that exact
     // identifier is present in the registered evidence row; a coordination
     // event id is usually linked through the collective signal instead.
    source_ref: String(signal.signal_id),
    session_id: executorSession,
    current_revision: typeof signal.revision === "string" ? signal.revision : input.revision,
    confirmed: true,
      components: Array.isArray(signal.components) ? signal.components : [],
      relatedErrors: Array.isArray(signal.related_errors) ? signal.related_errors : [],
      availableTools: Array.isArray(signal.available_tools) ? signal.available_tools : [],
      category: typeof signal.problem_category === "string" ? signal.problem_category : undefined,
      provenance: { ...registeredProvenance, source: "collective-experience", collective_signal_id: signal.signal_id, source_event_id: signal.source_event_id, executor_session_id: executorSession, verifier_session_id: signal.verifier_session_id ?? null, recommendation_strategy: recommendedStrategy || null, actual_strategy: actualStrategy },
    policyDb: input.policyDb,
    db,
    experienceStore: input.experienceStore,
  }, input.experienceStore);
  return { operation: "collective_brain_bridge", status: result.accepted === true ? "LINKED" : "NOT_LINKED", signal_id: signal.signal_id, outcome: result, diagnostics: result.diagnostics ?? ["POLICY_NOT_UPDATED"] };
}

