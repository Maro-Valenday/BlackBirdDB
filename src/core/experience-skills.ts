import type { AiPanicStore } from "./ai-panic.ts";
import type { ExperienceStore } from "./experience.ts";
import { currentCodebaseMapIdentity } from "./context-compiler.ts";
import { ENGINEERING_INVARIANTS } from "./engineering-invariants.ts";
import { listExecutionEvents } from "./evidence-ledger.ts";
import { evaluateExperienceSkills, experienceSplitForFingerprint, EXPERIENCE_EVALUATION_ALGORITHM_VERSION, EXPERIENCE_SKILL_PROMOTION_THRESHOLDS, EXPERIENCE_SPLIT_ALGORITHM, EXPERIENCE_SPLIT_SEED, type ExperienceSkillCase } from "./evaluation.ts";
import {
  ingestExperienceEvent,
  ingestRegisteredExperienceEvent,
  listExperienceIngestEvents,
  supersedeExperienceLedgerProjection,
  type ExperienceIngestRecord,
} from "./experience-ingest.ts";
import { redactCredentials } from "./telemetry.ts";
import { canonicalJson, isoTimestamp, sha256Hex, tokenizeQuery } from "./text.ts";

export const EXPERIENCE_SKILL_SCHEMA_VERSION = 1;
export const EXPERIENCE_SKILL_STATUSES = ["OBSERVED", "CANDIDATE", "EVALUATING", "VERIFIED", "REJECTED", "DEPRECATED", "SUPERSEDED", "BLOCKED"] as const;
export const EXPERIENCE_SKILL_APPLICATIONS = ["APPLIED", "PARTIAL", "REJECTED", "NOT_APPLICABLE"] as const;
export const EXPERIENCE_SKILL_OUTCOMES = ["PASS", "FAIL", "UNVERIFIED", "NOT_APPLICABLE"] as const;
export const DEFAULT_SKILL_VERIFICATION_MAX_AGE_DAYS = 90;
export const MAX_SKILL_VERIFICATION_AGE_DAYS = DEFAULT_SKILL_VERIFICATION_MAX_AGE_DAYS;

type SkillStatus = (typeof EXPERIENCE_SKILL_STATUSES)[number];
type SkillApplication = (typeof EXPERIENCE_SKILL_APPLICATIONS)[number];
type SkillOutcome = (typeof EXPERIENCE_SKILL_OUTCOMES)[number];

interface SkillStep {
  action: string;
  tool: string;
  command_hash: string | null;
  position: number;
}

interface SkillEpisode {
  project: string;
  rootKey: string;
  planId: string;
  taskId: string;
  analysisId: string;
  analysisCreatedAt: string;
  runId: string;
  taskFingerprint: string;
  logicalTaskKey: string;
  taskClass: string[];
  recommendedSkills: SkillRecommendationReference[];
  steps: SkillStep[];
  outcome: "PASS" | "FAIL" | "UNVERIFIED";
  objectiveEvidence: boolean;
  evidenceRefs: string[];
  acceptance: string[];
  constraints: string[];
  retryCount: number;
  durationMs: number | null;
  observedAt: string;
  complete: boolean;
}

interface SkillRecommendationReference {
  skillId: string;
  version: number;
  source: "verified_retrieval" | "evaluation_only";
  verifiedAt: string | null;
  maxAgeDays: number | null;
  taskFingerprint?: string;
  logicalTaskKey?: string;
}

interface SkillRow extends Record<string, unknown> {
  skill_id: string;
  version: number;
  project: string;
  root_key: string;
  procedure_kind: "ATOMIC" | "COMPOSITE";
  task_class: string;
  status: SkillStatus;
  trigger_tokens_json: string;
  preconditions_json: string;
  steps_json: string;
  expected_results_json: string;
  stop_signals_json: string;
  expected_checks_json: string;
  constraints_json: string;
  source_refs_json: string;
  build_task_ids_json: string;
  build_fingerprints_json: string;
  map_revision: string;
  confidence_json: string;
  evaluation_json: string | null;
  verified_at: string | null;
  status_reason: string | null;
  supersedes_version: number | null;
  created_at: string;
  updated_at: string;
}

// Protocol labels and redaction placeholders are not task-class signals.
const HIGH_SIGNAL_STOP = new Set([
  "acceptance", "after", "also", "and", "because", "before", "check", "code", "coverage", "deliverables", "fixture", "from", "implementation", "independent", "into", "make", "marker", "more", "must", "only", "other", "passed", "passes", "preflight", "redacted", "requirement", "requirements", "review", "should", "some", "success", "synthetic", "that", "then", "this", "through", "unique", "using", "verification", "verify", "when", "with", "without", "work", "test", "tests", "task", "fix", "change", "update", "implement",
]);
const SKILL_LIMITS = Object.freeze({ procedures: 2048, evidence: 32768, evaluations: 4096, feedback: 8192, history: 16384 });
const MIN_INDEPENDENT_BUILD_TASKS = 2;
const MAX_SKILL_CONTEXT_BYTES = 6000;

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string") return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

function clean(value: unknown, max = 500): string {
  if (typeof value !== "string") return "";
  return Array.from(redactCredentials(value.trim())).slice(0, max).join("");
}

function rootCheck(store: ExperienceStore, project: string, root: string): { root_key: string; map_revision: string } {
  const identity = currentCodebaseMapIdentity(root);
  if (identity.freshness !== "CURRENT") throw new Error("Codebase Map freshness is not current; refresh it before extracting or retrieving skills");
  return { root_key: identity.root_key, map_revision: identity.revision };
}

export function ensureSkillSchema(store: ExperienceStore): void {
  store.db.exec("PRAGMA foreign_keys = ON");
  if (store.storage === "primary") {
    const expected = ["experience_skill_procedures", "experience_skill_evidence", "experience_skill_evaluations", "experience_skill_feedback", "experience_skill_feedback_corrections", "experience_skill_status_history"];
    const rows = store.db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name IN (${expected.map(() => "?").join(",")})`).all(...expected) as Array<{ name?: string }>;
    if (rows.length !== expected.length) throw new Error("EXPERIENCE_SKILL_PRIMARY_SCHEMA_REQUIRED");
    return;
  }
  if (store.readonly === true) {
    const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN (?,?,?,?,?,?)")
      .all("experience_skill_procedures", "experience_skill_evidence", "experience_skill_evaluations", "experience_skill_feedback", "experience_skill_feedback_corrections", "experience_skill_status_history") as Array<{ name: string }>;
    if (tables.length !== 6) throw new Error("EXPERIENCE_SKILL_SCHEMA_UNAVAILABLE");
    return;
  }
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS experience_skill_procedures (
      skill_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      project TEXT NOT NULL,
      root_key TEXT NOT NULL,
      procedure_kind TEXT NOT NULL CHECK(procedure_kind IN ('ATOMIC','COMPOSITE')),
      task_class TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('OBSERVED','CANDIDATE','EVALUATING','VERIFIED','REJECTED','DEPRECATED','SUPERSEDED','BLOCKED')),
      trigger_tokens_json TEXT NOT NULL,
      preconditions_json TEXT NOT NULL,
      steps_json TEXT NOT NULL,
      expected_results_json TEXT NOT NULL,
      stop_signals_json TEXT NOT NULL,
      expected_checks_json TEXT NOT NULL,
      constraints_json TEXT NOT NULL,
      source_refs_json TEXT NOT NULL,
      build_task_ids_json TEXT NOT NULL,
      build_fingerprints_json TEXT NOT NULL,
      map_revision TEXT NOT NULL,
      confidence_json TEXT NOT NULL,
      evaluation_json TEXT,
      status_reason TEXT,
      supersedes_version INTEGER,
      verified_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(skill_id,version)
    );
    CREATE INDEX IF NOT EXISTS experience_skill_lookup ON experience_skill_procedures(project,root_key,status,updated_at);
    CREATE TABLE IF NOT EXISTS experience_skill_evidence (
      skill_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      evidence_id TEXT NOT NULL,
      evidence_role TEXT NOT NULL CHECK(evidence_role IN ('BUILD','TUNING','HELD_OUT','COUNTEREXAMPLE','COMPOSITION_SOURCE')),
      project TEXT NOT NULL,
      root_key TEXT NOT NULL,
      plan_id TEXT,
      task_id TEXT,
      run_id TEXT,
      task_fingerprint TEXT,
      outcome TEXT NOT NULL,
      provenance_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(skill_id,version,evidence_id,evidence_role),
      FOREIGN KEY(skill_id,version) REFERENCES experience_skill_procedures(skill_id,version)
    );
    CREATE INDEX IF NOT EXISTS experience_skill_evidence_lookup ON experience_skill_evidence(skill_id,version,evidence_role);
    CREATE TABLE IF NOT EXISTS experience_skill_evaluations (
      evaluation_id TEXT PRIMARY KEY,
      skill_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      corpus_id TEXT NOT NULL,
      corpus_sha256 TEXT NOT NULL,
      status TEXT NOT NULL,
      report_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(skill_id,version,corpus_sha256),
      FOREIGN KEY(skill_id,version) REFERENCES experience_skill_procedures(skill_id,version)
    );
    CREATE TABLE IF NOT EXISTS experience_skill_feedback (
      feedback_id TEXT PRIMARY KEY,
      skill_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      project TEXT NOT NULL,
      root_key TEXT NOT NULL,
      task_id TEXT,
      run_id TEXT,
      application TEXT NOT NULL,
      outcome TEXT NOT NULL,
      evidence_level TEXT NOT NULL,
      source_type TEXT NOT NULL,
      source_ref TEXT NOT NULL,
      evidence_json TEXT NOT NULL,
      dedupe_key TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      FOREIGN KEY(skill_id,version) REFERENCES experience_skill_procedures(skill_id,version)
    );
    CREATE INDEX IF NOT EXISTS experience_skill_feedback_lookup ON experience_skill_feedback(skill_id,version,created_at);
    CREATE TABLE IF NOT EXISTS experience_skill_feedback_corrections (
      feedback_id TEXT PRIMARY KEY REFERENCES experience_skill_feedback(feedback_id),
      replacement_feedback_id TEXT NOT NULL UNIQUE REFERENCES experience_skill_feedback(feedback_id),
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL,
      CHECK(feedback_id<>replacement_feedback_id)
    );
    CREATE TABLE IF NOT EXISTS experience_skill_status_history (
      history_id TEXT PRIMARY KEY,
      skill_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      from_status TEXT NOT NULL,
      to_status TEXT NOT NULL,
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(skill_id,version) REFERENCES experience_skill_procedures(skill_id,version)
    );
  `);
}

function rowToSkill(row: SkillRow): Record<string, unknown> {
  return {
    skill_id: row.skill_id,
    version: Number(row.version),
    scope: { kind: "project", project: row.project, root_key: row.root_key },
    procedure_kind: row.procedure_kind,
    task_class: row.task_class,
    status: row.status,
    applicability: { trigger_tokens: parseJson(row.trigger_tokens_json, []), preconditions: parseJson(row.preconditions_json, []) },
    procedure: {
      steps: parseJson(row.steps_json, []),
      expected_results: parseJson(row.expected_results_json, []),
      expected_checks: parseJson(row.expected_checks_json, []),
      stop_signals: parseJson(row.stop_signals_json, []),
      constraints: parseJson(row.constraints_json, []),
    },
    evidence: {
      references: parseJson(row.source_refs_json, []),
      build_task_ids: parseJson(row.build_task_ids_json, []),
      build_fingerprints: parseJson(row.build_fingerprints_json, []),
      confidence: parseJson(row.confidence_json, {}),
    },
    map_revision: row.map_revision,
    evaluation: parseJson(row.evaluation_json, null),
    verified_at: row.verified_at,
    status_reason: row.status_reason,
    supersedes_version: row.supersedes_version,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function latestSkill(store: ExperienceStore, skillId: string, project: string, rootKey: string): SkillRow | undefined {
  return store.db.prepare("SELECT * FROM experience_skill_procedures WHERE skill_id=? AND project=? AND root_key=? ORDER BY version DESC LIMIT 1").get(skillId, project, rootKey) as SkillRow | undefined;
}

function addHistory(store: ExperienceStore, skillId: string, version: number, from: SkillStatus, to: SkillStatus, reason: string, now: string): void {
  const id = `sh_${sha256Hex(canonicalJson({ skillId, version, from, to, reason })).slice(0, 24)}`;
  store.db.prepare("INSERT OR IGNORE INTO experience_skill_status_history(history_id,skill_id,version,from_status,to_status,reason,created_at) VALUES(?,?,?,?,?,?,?)").run(id, skillId, version, from, to, clean(reason), now);
}

function updateStatus(store: ExperienceStore, row: SkillRow, status: SkillStatus, reason: string, now: string): void {
  if (row.status === status) return;
  const allowed: Record<SkillStatus, readonly SkillStatus[]> = {
    OBSERVED: ["CANDIDATE", "BLOCKED", "REJECTED", "DEPRECATED", "SUPERSEDED"],
    CANDIDATE: ["EVALUATING", "BLOCKED", "REJECTED", "DEPRECATED", "SUPERSEDED"],
    EVALUATING: ["CANDIDATE", "VERIFIED", "REJECTED", "BLOCKED", "DEPRECATED", "SUPERSEDED"],
    VERIFIED: ["EVALUATING", "BLOCKED", "DEPRECATED", "SUPERSEDED"],
    REJECTED: ["SUPERSEDED", "DEPRECATED"],
    DEPRECATED: ["SUPERSEDED"],
    SUPERSEDED: [],
    BLOCKED: ["CANDIDATE", "EVALUATING", "REJECTED", "DEPRECATED", "SUPERSEDED"],
  };
  if (!allowed[row.status].includes(status)) throw new Error(`invalid skill lifecycle transition ${row.status} -> ${status}`);
  store.db.prepare("UPDATE experience_skill_procedures SET status=?,status_reason=?,updated_at=?,verified_at=? WHERE skill_id=? AND version=?").run(status, clean(reason), now, status === "VERIFIED" ? now : null, row.skill_id, row.version);
  addHistory(store, row.skill_id, Number(row.version), row.status, status, reason, now);
}

function boundedCount(store: ExperienceStore, table: string, limit: number): void {
  const count = Number((store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
  if (count >= limit) throw new Error(`${table} retention limit reached (${limit})`);
}

function asArray(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter((item): item is Record<string, unknown> => item !== null && typeof item === "object" && !Array.isArray(item)) : [];
}

function asObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function experienceTaskFingerprint(input: { rootKey: string; promptHash: string; deliverables: string[]; acceptanceCriteria: string[]; constraints: string[] }): string {
  const normalize = (values: string[]): string[] => [...new Set(values.map((value) => clean(value, 4000).toLowerCase().replace(/\s+/gu, " ")).filter(Boolean))].sort();
  return sha256Hex(canonicalJson({
    rootKey: input.rootKey,
    promptHash: clean(input.promptHash, 128),
    deliverables: normalize(input.deliverables),
    acceptanceCriteria: normalize(input.acceptanceCriteria),
    constraints: normalize(input.constraints),
  }));
}

/**
 * Fingerprints identify a particular analysis. This key identifies the logical
 * task content used to decide whether two independently named episodes are
 * actually the same case.
 */
export function experienceTaskLogicalKey(input: { rootKey: string; taskClass: string[]; deliverables: string[]; acceptanceCriteria: string[]; constraints: string[] }): string {
  const normalize = (values: string[]): string[] => [...new Set(values.map((value) => clean(value, 4000).toLowerCase().replace(/\s+/gu, " ")).filter(Boolean))].sort();
  return sha256Hex(canonicalJson({
    rootKey: clean(input.rootKey, 128),
    taskClass: normalize(input.taskClass),
    deliverables: normalize(input.deliverables),
    acceptanceCriteria: normalize(input.acceptanceCriteria),
    constraints: normalize(input.constraints),
  }));
}

export function experienceSkillTaskClass(taskSummary: string, acceptance: string[]): string[] {
  const text = redactCredentials(`${clean(taskSummary, 3000)} ${acceptance.map((item) => clean(item, 500)).join(" ")}`);
  return [...new Set(tokenizeQuery(text).map((item) => item.toLowerCase()).filter((item) => item.length >= 4 && item.length <= 40
    && !HIGH_SIGNAL_STOP.has(item) && !/^[a-z0-9_-]{24,}$/u.test(item) && !/^(?:zz)?fixture[a-z0-9_-]*$/u.test(item)))].sort().slice(0, 6);
}

export function experienceSkillAcceptanceText(analysis: Record<string, unknown>, acceptanceIds: unknown): string[] {
  const byId = new Map<string, string>();
  for (const criterion of Array.isArray(analysis.acceptance_criteria) ? analysis.acceptance_criteria : []) {
    if (typeof criterion !== "string") continue;
    const separator = criterion.indexOf(":");
    if (separator <= 0) continue;
    byId.set(criterion.slice(0, separator).trim(), criterion.slice(separator + 1).trim());
  }
  return (Array.isArray(acceptanceIds) ? acceptanceIds : []).filter((item): item is string => typeof item === "string")
    .map((id) => byId.get(id) ?? id);
}

export function experienceSkillTaskClassesFromAnalysis(analysis: Record<string, unknown>): string[][] {
  return asArray(analysis.task_graph).map((task) => experienceSkillTaskClass(
    typeof task.description === "string" ? task.description : "",
    experienceSkillAcceptanceText(analysis, task.acceptance_ids),
  ));
}

function recommendationReferences(analysis: Record<string, unknown>, project: string, rootKey: string, pack: Record<string, unknown>): SkillRecommendationReference[] {
  const context = asObject(analysis.context_sources);
  const experience = asObject(context.experience);
  const search = asObject(experience.search);
  const verifiedPackage = asObject(asObject(search.verified_skills));
  const references: SkillRecommendationReference[] = [];
  if (verifiedPackage.status === "OK") {
    for (const item of asArray(verifiedPackage.results)) {
      const scope = asObject(item.scope);
      const applicability = asObject(item.applicability);
      const skillId = typeof item.skill_id === "string" ? item.skill_id : "";
      const version = Number(item.version);
      if (item.status !== "VERIFIED" || item.advisory_only !== true || scope.kind !== "project"
        || scope.project !== project || scope.root_key !== rootKey
        || applicability.freshness !== "CURRENT" || !/^skill_[a-f0-9]{24}$/u.test(skillId)
        || !Number.isInteger(version) || version < 1) continue;
      references.push({ skillId, version, source: "verified_retrieval", verifiedAt: typeof applicability.verified_at === "string" ? applicability.verified_at : null, maxAgeDays: Number.isInteger(applicability.verification_max_age_days) ? Number(applicability.verification_max_age_days) : null });
    }
  }
  const evaluation = asObject(experience.evaluation_skill);
  const candidate = asObject(evaluation.skill);
  const scope = asObject(candidate.scope);
  const applicability = asObject(candidate.applicability);
  const candidateId = typeof candidate.skill_id === "string" ? candidate.skill_id : "";
  const candidateVersion = Number(candidate.version);
  const packageBinding = { taskFingerprint: contextTaskFingerprint(pack, rootKey), logicalTaskKey: contextTaskLogicalKey(pack, rootKey) };
  const evaluationBindings = asArray(evaluation.evaluation_bindings)
    .map((item) => ({
      taskFingerprint: typeof item.task_fingerprint === "string" ? item.task_fingerprint : "",
      logicalTaskKey: typeof item.logical_task_key === "string" ? item.logical_task_key : "",
    }))
    .filter((item) => /^[a-f0-9]{64}$/u.test(item.taskFingerprint) && item.logicalTaskKey !== "");
  const legacyBinding = {
    taskFingerprint: typeof evaluation.task_fingerprint === "string" ? evaluation.task_fingerprint : "",
    logicalTaskKey: typeof evaluation.logical_task_key === "string" ? evaluation.logical_task_key : "",
  };
  const matchedBinding = evaluationBindings.find((item) => item.taskFingerprint === packageBinding.taskFingerprint && item.logicalTaskKey === packageBinding.logicalTaskKey)
    ?? (legacyBinding.taskFingerprint === packageBinding.taskFingerprint && legacyBinding.logicalTaskKey === packageBinding.logicalTaskKey ? legacyBinding : undefined);
  if (evaluation.status === "OK" && evaluation.evaluation_only === true && evaluation.advisory_only === true
    && scope.kind === "project" && scope.project === project && scope.root_key === rootKey && applicability.freshness === "CURRENT"
    && /^skill_[a-f0-9]{24}$/u.test(candidateId) && Number.isInteger(candidateVersion) && candidateVersion >= 1
    && matchedBinding !== undefined) {
    references.push({ skillId: candidateId, version: candidateVersion, source: "evaluation_only", verifiedAt: null, maxAgeDays: null, ...matchedBinding });
  }
  return [...new Map(references.map((item) => [`${item.skillId}:v${item.version}:${item.source}`, item])).values()];
}

function contextPackages(aiPanic: AiPanicStore, project: string, rootKey: string, mapRevision: string): Map<string, Record<string, unknown>> {
  const rows = aiPanic.db.prepare(`
    SELECT c.plan_id,c.task_id,c.package_json,c.source_revision,p.revision AS current_plan_revision,
      p.analysis_id,a.analysis_json,a.created_at AS analysis_created_at
    FROM ai_panic_context_packages c
    JOIN ai_panic_plans p ON p.plan_id=c.plan_id AND p.project=c.project
    JOIN ai_panic_analyses a ON a.analysis_id=p.analysis_id AND a.project=p.project
    WHERE c.project=? AND c.status='CURRENT' AND p.status<>'CANCELLED'
    ORDER BY c.updated_at DESC,c.context_id DESC
  `).all(project) as Array<Record<string, unknown>>;
  const result = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    const packageValue = parseJson<Record<string, unknown>>(row.package_json, {});
    const analysis = parseJson<Record<string, unknown>>(row.analysis_json, {});
    const pack: Record<string, unknown> = {
      ...packageValue,
      acceptance_criteria: experienceSkillAcceptanceText(analysis, packageValue.acceptance_criteria),
      analysis_id: row.analysis_id,
      analysis_prompt_hash: analysis.prompt_hash,
      analysis_created_at: row.analysis_created_at,
      analysis_deliverables: analysis.deliverables,
      analysis_acceptance_criteria: analysis.acceptance_criteria,
      analysis_constraints: analysis.constraints,
      recommended_skills: [],
    };
    pack.recommended_skills = recommendationReferences(analysis, project, rootKey, pack);
    const key = `${String(row.plan_id)}\u0000${String(row.task_id)}`;
    if (result.has(key)) continue;
    if (pack.root_key !== rootKey || pack.freshness !== "CURRENT") continue;
    if (Number(pack.plan_revision) !== Number(row.current_plan_revision)) continue;
    if (!String(row.source_revision ?? "").startsWith(`${mapRevision}:`)) continue;
    result.set(key, pack);
  }
  return result;
}

function eventProjection(store: ExperienceStore, aiPanic: AiPanicStore, project: string, root: string, limit: number): { events: ExperienceIngestRecord[]; truncated: boolean; scopedTasks: number } {
  const identity = rootCheck(store, project, root);
  const listed = listExecutionEvents(aiPanic.db, { project, limit: Math.min(500, limit) });
  const sourceEvents = asArray(listed.results);
  const max = Number((listed.limits as Record<string, unknown> | undefined)?.maximum ?? 500);
  const packages = contextPackages(aiPanic, project, identity.root_key, identity.map_revision);
  const projected: ExperienceIngestRecord[] = [];
  const scopedTasks = new Set<string>();
  const executionTypes = new Set(["TOOL_EXECUTION_STARTED", "TOOL_EXECUTION_COMPLETED", "TOOL_EXECUTION_FAILED", "TOOL_EXECUTION_CANCELLED"]);
  const verificationTypes = new Set(["TASK_VERIFIED", "TEST_RUN_OBSERVED", "TASK_VERIFICATION_FAILED"]);
  const runsByTask = new Map<string, Set<string>>();
  for (const event of sourceEvents) {
    const planId = typeof event.plan_id === "string" ? event.plan_id : "";
    const taskId = typeof event.task_id === "string" ? event.task_id : "";
    const key = `${planId}\u0000${taskId}`;
    const pack = packages.get(key);
    const revision = Number(event.revision);
    if (pack === undefined || !Number.isInteger(revision) || revision !== Number(pack.plan_revision)) continue;
    const result = event.result !== null && typeof event.result === "object" ? event.result as Record<string, unknown> : {};
    const type = clean(event.event_type, 100);
    const runId = clean(result.run_id, 160);
    if (event.status === "ACTIVE" && categoryOf(event) === "OBSERVED" && originOf(event) === "INTERNAL_TRANSITION" && executionTypes.has(type) && runId !== "") {
      const runs = runsByTask.get(key) ?? new Set<string>();
      runs.add(runId);
      runsByTask.set(key, runs);
    }
  }
  for (const event of sourceEvents) {
    const planId = typeof event.plan_id === "string" ? event.plan_id : "";
    const taskId = typeof event.task_id === "string" ? event.task_id : "";
    const taskKey = `${planId}\u0000${taskId}`;
    const pack = packages.get(taskKey);
    const revision = Number(event.revision);
    if (planId === "" || taskId === "" || pack === undefined || !Number.isInteger(revision) || revision !== Number(pack.plan_revision)) continue;
    scopedTasks.add(taskKey);
    const result = event.result !== null && typeof event.result === "object" ? event.result as Record<string, unknown> : {};
    const category = clean(event.category, 80);
    const origin = clean(event.origin, 80);
    const type = clean(event.event_type, 100);
    const trusted = event.status === "ACTIVE" && (
      (executionTypes.has(type) && category === "OBSERVED" && origin === "INTERNAL_TRANSITION")
      || (["TASK_VERIFIED", "TEST_RUN_OBSERVED"].includes(type) && category === "TEST_RESULT" && origin === "REGISTERED_MECHANISM")
      || (type === "TASK_VERIFICATION_FAILED" && category === "OBSERVED" && origin === "INTERNAL_TRANSITION")
    );
    const evidenceLevel = trusted ? "independently_observed" : "caller_reported";
    const eventId = typeof event.evidence_id === "string" ? event.evidence_id : "";
    if (!eventId.startsWith("evidence_")) continue;
    if (event.status !== "ACTIVE") {
      supersedeExperienceLedgerProjection(store, project, eventId, `Evidence Ledger status is ${clean(event.status, 40)}.`, true);
      continue;
    }
    let runId = clean(result.run_id, 160) || undefined;
    if (runId === undefined && verificationTypes.has(type)) {
      const matchingRuns = runsByTask.get(taskKey);
      if (matchingRuns?.size === 1) runId = [...matchingRuns][0];
    }
    const payload: Record<string, unknown> = {
      evidence_category: category,
      evidence_origin: origin,
      source_name: clean(event.source, 160),
      ...(event.source_revision == null ? {} : { source_revision: clean(event.source_revision, 160) }),
       ...(event.event_type == null ? {} : { event_status: type }),
      ...(result.status === undefined ? {} : { status: clean(result.status, 80) }),
      ...(result.state === undefined ? {} : { task_state: clean(result.state, 80) }),
      ...(result.verdict === undefined ? {} : { outcome: clean(result.verdict, 80) }),
      ...(result.tool_name === undefined ? {} : { tool_name: clean(result.tool_name, 160) }),
      ...(result.command_hash === undefined ? {} : { command_hash: clean(result.command_hash, 100) }),
      ...(result.exit_code === undefined ? {} : { exit_code: result.exit_code }),
      ...(result.duration_ms === undefined ? {} : { duration_ms: result.duration_ms }),
      ...(result.changed_file_count === undefined ? {} : { changed_file_count: result.changed_file_count }),
      ...(result.check_count === undefined ? {} : { check_count: result.check_count }),
      ...(result.test_count === undefined ? {} : { test_count: result.test_count }),
      ...(result.passed === undefined ? {} : { passed: result.passed }),
      ...(result.failed === undefined ? {} : { failed: result.failed }),
      ...(result.skipped === undefined ? {} : { skipped: result.skipped }),
      ...(event.attempt === null || event.attempt === undefined ? {} : { attempt: event.attempt }),
      ...(result.retry === undefined ? {} : { retry: result.retry }),
      ...(result.rework === undefined ? {} : { rework: result.rework }),
      ...(result.verification_id === undefined ? {} : { verification_id: clean(result.verification_id, 160) }),
       ...(result.terminal === undefined ? {} : { terminal: result.terminal }),
       ...(result.failure_attempt === undefined ? {} : { failure_attempt: result.failure_attempt }),
    };
    const input = {
      project,
      root,
      planId,
      taskId,
      ...(runId === undefined ? {} : { runId }),
      revision,
      attempt: Number.isInteger(event.attempt) && Number(event.attempt) >= 0 ? Number(event.attempt) : undefined,
      sourceType: String(event.event_type).includes("TEST") || String(event.event_type).includes("VERIFIED") ? "test" as const : "tool" as const,
      sourceRef: eventId,
      eventType: `ai_panic.${clean(event.event_type, 100)}`,
      observedAt: clean(event.occurred_at, 80),
      evidenceLevel: evidenceLevel as "independently_observed" | "caller_reported",
      payload,
      correlationId: typeof event.correlation_id === "string" ? event.correlation_id : undefined,
      dedupeKey: `ledger:${eventId}`,
    };
    if (!trusted) supersedeExperienceLedgerProjection(store, project, eventId, "Evidence provenance is not eligible for independent skill evidence.");
    if (trusted) {
      try { projected.push(ingestRegisteredExperienceEvent(store, aiPanic, input)); }
      catch {
        supersedeExperienceLedgerProjection(store, project, eventId, "Evidence Ledger validation failed during skill projection.");
        projected.push(ingestExperienceEvent(store, { ...input, evidenceLevel: "caller_reported" }));
      }
    } else projected.push(ingestExperienceEvent(store, input));
  }
  return { events: projected, truncated: sourceEvents.length >= max, scopedTasks: scopedTasks.size };
}

function contextTaskFingerprint(pack: Record<string, unknown>, rootKey: string): string {
  const promptHash = clean(pack.analysis_prompt_hash, 128);
  if (!/^[a-f0-9]{64}$/u.test(promptHash)) return "";
  const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  return experienceTaskFingerprint({
    rootKey,
    promptHash,
    deliverables: strings(pack.analysis_deliverables),
    acceptanceCriteria: strings(pack.analysis_acceptance_criteria),
    constraints: strings(pack.analysis_constraints),
  });
}

function contextTaskClass(pack: Record<string, unknown>): string[] {
  return experienceSkillTaskClass(clean(pack.task_summary, 3000), Array.isArray(pack.acceptance_criteria) ? pack.acceptance_criteria.filter((item): item is string => typeof item === "string") : []);
}

function contextTaskLogicalKey(pack: Record<string, unknown>, rootKey: string): string {
  const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  return experienceTaskLogicalKey({
    rootKey,
    taskClass: contextTaskClass(pack),
    deliverables: strings(pack.analysis_deliverables),
    acceptanceCriteria: strings(pack.acceptance_criteria),
    constraints: strings(pack.constraints),
  });
}

function trusted(record: ExperienceIngestRecord): boolean {
  return record.status === "CONFIRMED" && record.evidence_level === "independently_observed";
}

function categoryOf(event: Record<string, unknown>): string { return typeof event.category === "string" ? event.category : ""; }
function originOf(event: Record<string, unknown>): string { return typeof event.origin === "string" ? event.origin : ""; }

function stepsFor(events: ExperienceIngestRecord[]): { steps: SkillStep[]; complete: boolean } {
  const starts = new Map<string, ExperienceIngestRecord>();
  const terminals: ExperienceIngestRecord[] = [];
  let duplicateStarts = false;
  for (const event of events) {
    const type = event.event_type.replace(/^ai_panic\./u, "");
    if (type === "TOOL_EXECUTION_STARTED" && trusted(event) && event.provenance.source_ref.startsWith("evidence_") && event.correlation_id !== null) {
      const key = `${event.correlation_id}\u0000${event.attempt ?? 0}`;
      if (starts.has(key)) duplicateStarts = true;
      starts.set(key, event);
    }
    if ((type === "TOOL_EXECUTION_COMPLETED" || type === "TOOL_EXECUTION_FAILED") && trusted(event) && event.correlation_id !== null) terminals.push(event);
  }
  const steps: Array<{ at: string; evidence: string; step: SkillStep }> = [];
  const usedStarts = new Set<string>();
  const usedTerminals = new Set<string>();
  let complete = terminals.length > 0 && !duplicateStarts;
  for (const terminal of terminals) {
    const key = `${terminal.correlation_id}\u0000${terminal.attempt ?? 0}`;
    const start = starts.get(key);
    if (start === undefined || usedTerminals.has(key)) { complete = false; continue; }
    if (start.observed_at > terminal.observed_at) complete = false;
    usedStarts.add(key);
    usedTerminals.add(key);
    const startPayload = start.payload;
    const endPayload = terminal.payload;
    const tool = clean(endPayload.tool_name ?? startPayload.tool_name, 160);
    const startHash = clean(startPayload.command_hash, 100) || null;
    const endHash = clean(endPayload.command_hash, 100) || null;
    if (tool === "" || (startHash !== null && endHash !== null && startHash !== endHash)) { complete = false; continue; }
    steps.push({
      at: start.observed_at,
      evidence: terminal.event_id,
      step: { action: "tool_execution", tool, command_hash: endHash ?? startHash, position: 0 },
    });
  }
  if (usedStarts.size !== starts.size) complete = false;
  steps.sort((a, b) => a.at.localeCompare(b.at) || a.evidence.localeCompare(b.evidence));
  return { steps: steps.map((item, index) => ({ ...item.step, position: index })), complete };
}

function episodesFromIngest(store: ExperienceStore, aiPanic: AiPanicStore, project: string, root: string): { episodes: SkillEpisode[]; rootKey: string; mapRevision: string; blocked: string[]; truncated: boolean } {
  const identity = rootCheck(store, project, root);
  const projection = eventProjection(store, aiPanic, project, root, 500);
  const all = listExperienceIngestEvents(store, { project, root, limit: 500 });
  const truncated = projection.truncated || all.length >= 500;
  const contexts = contextPackages(aiPanic, project, identity.root_key, identity.map_revision);
  const provenanceGaps = all.filter((record) => record.status !== "SUPERSEDED" && (record.status === "UNCONFIRMED" || record.plan_id === null || record.task_id === null || record.revision === null || record.run_id === null))
    .map((record) => `${record.event_id}:${record.status === "UNCONFIRMED" ? "unconfirmed" : "missing_identity"}`);
  const groups = new Map<string, ExperienceIngestRecord[]>();
  for (const record of all) {
    if (record.plan_id === null || record.task_id === null || record.revision === null || record.run_id === null) continue;
    const pack = contexts.get(`${record.plan_id}\u0000${record.task_id}`);
    if (pack === undefined || Number(pack.plan_revision) !== record.revision) continue;
    const key = `${record.plan_id}\u0000${record.task_id}\u0000${record.revision}\u0000${record.run_id}`;
    const events = groups.get(key) ?? [];
    events.push(record);
    groups.set(key, events);
  }
  const episodes: SkillEpisode[] = [];
  for (const [key, events] of groups) {
    const [planId, taskId, revisionText, runId] = key.split("\u0000");
    if (!planId || !taskId || !runId) continue;
    const pack = contexts.get(`${planId}\u0000${taskId}`);
    if (pack === undefined) continue;
    const fingerprint = contextTaskFingerprint(pack, identity.root_key);
    const analysisId = clean(pack.analysis_id, 120);
    const analysisCreatedAt = clean(pack.analysis_created_at, 80);
    if (fingerprint === "" || analysisId === "" || !Number.isFinite(Date.parse(analysisCreatedAt))) continue;
    const action = stepsFor(events);
    const terminalTimes = events.filter((event) => ["TOOL_EXECUTION_COMPLETED", "TOOL_EXECUTION_FAILED"].includes(event.event_type.replace(/^ai_panic\./u, ""))).map((event) => event.observed_at);
    const lastTerminalTime = terminalTimes.length === 0 ? "" : [...terminalTimes].sort().at(-1)!;
    const verificationEvents = events.filter((event) => trusted(event)
      && ["TASK_VERIFIED", "TEST_RUN_OBSERVED", "TASK_VERIFICATION_FAILED"].includes(event.event_type.replace(/^ai_panic\./u, ""))
      && event.run_id === runId && event.observed_at >= lastTerminalTime);
    const pass = verificationEvents.some((event) => {
      const type = event.event_type.replace(/^ai_panic\./u, "");
      return (type === "TASK_VERIFIED" || type === "TEST_RUN_OBSERVED")
        && (event.payload.task_state === "VERIFIED" || event.payload.status === "PASS" || (Number(event.payload.failed ?? -1) === 0 && Number(event.payload.passed ?? 0) > 0));
    });
    const fail = verificationEvents.some((event) => {
      const type = event.event_type.replace(/^ai_panic\./u, "");
      return (type === "TASK_VERIFICATION_FAILED" && event.payload.terminal === true)
        || (type === "TEST_RUN_OBSERVED" && (event.payload.status === "FAIL" || Number(event.payload.failed ?? 0) > 0));
    });
    const objectiveEvidence = pass || fail;
    const orderedProof = lastTerminalTime !== "" && verificationEvents.length > 0;
    const complete = action.complete && action.steps.length >= 2 && objectiveEvidence && orderedProof && Number(revisionText) === Number(pack.plan_revision);
    const taskSummary = clean(pack.task_summary, 3000);
    const taskClass = contextTaskClass(pack);
    if (taskClass.length < 2) continue;
    const acceptance = (Array.isArray(pack.acceptance_criteria) ? pack.acceptance_criteria : []).map((item) => clean(item, 300)).filter(Boolean).slice(0, 12);
    const constraints = (Array.isArray(pack.constraints) ? pack.constraints : []).map((item) => clean(item, 300)).filter(Boolean).slice(0, 12);
    const deliverables = (Array.isArray(pack.analysis_deliverables) ? pack.analysis_deliverables : []).map((item) => clean(item, 300)).filter(Boolean).slice(0, 12);
    const terminalEvents = events.filter((event) => ["TOOL_EXECUTION_COMPLETED", "TOOL_EXECUTION_FAILED"].includes(event.event_type.replace(/^ai_panic\./u, "")));
    const durationValues = terminalEvents.map((event) => Number(event.payload.duration_ms)).filter((value) => Number.isFinite(value) && value >= 0);
    const retries = new Set(events.filter((event) => event.attempt !== null && event.attempt > 0).map((event) => `${event.correlation_id}:${event.attempt}`)).size;
    episodes.push({
      project, rootKey: identity.root_key, planId, taskId, analysisId, analysisCreatedAt, runId, taskFingerprint: fingerprint, taskClass,
       logicalTaskKey: contextTaskLogicalKey(pack, identity.root_key),
      recommendedSkills: Array.isArray(pack.recommended_skills) ? pack.recommended_skills as SkillRecommendationReference[] : [],
      steps: action.steps,
      outcome: fail ? "FAIL" : pass && complete ? "PASS" : "UNVERIFIED", objectiveEvidence, complete,
      evidenceRefs: [...new Set(events.filter(trusted).map((event) => event.provenance.source_ref))].sort(),
      acceptance, constraints, retryCount: retries, durationMs: terminalEvents.length > 0 && durationValues.length === terminalEvents.length ? durationValues.reduce((a, b) => a + b, 0) : null,
      observedAt: events.map((event) => event.observed_at).sort().at(-1) ?? "",
    });
  }
  const blocked = [
    ...(projection.scopedTasks === 0 ? ["no current root-bound task context packages were found"] : []),
    ...(truncated ? ["the event projection reached its bounded 500-record limit"] : []),
    ...(provenanceGaps.length > 0 ? [`incomplete or unconfirmed provenance was excluded (${provenanceGaps.length} records)`] : []),
    ...(episodes.length === 0 ? ["no complete task-keyed observed action sequence with registered verification was eligible"] : []),
  ];
  return { episodes, rootKey: identity.root_key, mapRevision: identity.map_revision, blocked, truncated };
}

function splitFor(fingerprint: string): "build" | "tuning" | "held_out" {
  return experienceSplitForFingerprint(fingerprint);
}

function stepSignature(steps: SkillStep[]): string {
  return canonicalJson(steps.map(({ action, tool, command_hash, position }) => ({ action, tool, command_hash, position })));
}

function evidenceId(skillId: string, version: number, sourceRef: string, role: string): string {
  return `sref_${sha256Hex(canonicalJson({ skillId, version, sourceRef, role })).slice(0, 24)}`;
}

function insertEvidence(store: ExperienceStore, row: SkillRow, episode: SkillEpisode, role: string, now: string): void {
  const sourceRefs = new Set(episode.evidenceRefs);
  for (const sourceRef of sourceRefs) {
    const id = evidenceId(row.skill_id, Number(row.version), sourceRef, role);
    store.db.prepare(`INSERT OR IGNORE INTO experience_skill_evidence(skill_id,version,evidence_id,evidence_role,project,root_key,plan_id,task_id,run_id,task_fingerprint,outcome,provenance_json,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.skill_id, row.version, id, role, episode.project, episode.rootKey, episode.planId, episode.taskId, episode.runId, episode.taskFingerprint, episode.outcome, canonicalJson({
        source: "ai_panic_evidence_ledger", source_ref: sourceRef, evidence_level: "independently_observed",
        analysis_id: episode.analysisId, logical_task_key: episode.logicalTaskKey,
      }), now);
  }
}

function comparableSkillFailure(row: SkillRow, episode: SkillEpisode): boolean {
  if (!episode.complete || episode.outcome !== "FAIL" || !episode.objectiveEvidence) return false;
  if (!episode.recommendedSkills.some((item) => item.skillId === row.skill_id && item.version === Number(row.version))) return false;
  const expected = parseJson<SkillStep[]>(row.steps_json, []).map(({ action, tool, command_hash, position }) => ({ action, tool, command_hash, position }));
  const observed = episode.steps.map(({ action, tool, command_hash, position }) => ({ action, tool, command_hash, position }));
  return canonicalJson(expected) === canonicalJson(observed);
}

function createCandidate(store: ExperienceStore, buildEpisodes: SkillEpisode[], relatedEpisodes: SkillEpisode[], mapRevision: string, now: string): SkillRow {
  const uniqueBuild = [...new Map(buildEpisodes.filter((episode) => episode.outcome === "PASS").map((episode) => [episode.logicalTaskKey, episode])).values()];
  if (uniqueBuild.length === 0) throw new Error("candidate construction requires at least one successful build episode");
  const first = uniqueBuild[0]!;
  const taskClass = first.taskClass;
  const taskClassKey = taskClass.join(" ");
  const toolShape = first.steps.map((step) => step.tool);
  const skillId = `skill_${sha256Hex(canonicalJson({ project: first.project, root: first.rootKey, taskClass, toolShape })).slice(0, 24)}`;
  const current = latestSkill(store, skillId, first.project, first.rootKey);
  const status: SkillStatus = uniqueBuild.length >= MIN_INDEPENDENT_BUILD_TASKS ? "CANDIDATE" : "OBSERVED";
  const stepJson = canonicalJson(first.steps);
  const constraints = [...new Set(uniqueBuild.flatMap((episode) => episode.constraints))].slice(0, 24);
  const expectedChecks = [...new Set(uniqueBuild.flatMap((episode) => episode.acceptance))].slice(0, 24);
  const sourceRefs = [...new Set(uniqueBuild.flatMap((episode) => episode.evidenceRefs))].sort();
  const buildIds = uniqueBuild.map((episode) => episode.taskId).sort();
  const fingerprints = uniqueBuild.map((episode) => episode.taskFingerprint).sort();
  const logicalTaskKeys = uniqueBuild.map((episode) => episode.logicalTaskKey).sort();
  const preconditions = [
    "Project and root scope must match exactly.",
    "The Codebase Map must be current and match the recorded map revision.",
    "The task must match every trigger token.",
  ];
  const stopSignals = [
    "A required tool call has no matching start or terminal event.",
    "The current Codebase Map or task context is stale or unbound to this root.",
    "A registered test or verification source is absent, fails, or refers to another run.",
    "The task, project, root, or tool constraints differ from the recorded scope.",
  ];
  const procedure = { steps: first.steps, preconditions, expected: ["Registered verification passes for the task."], stopSignals, checks: expectedChecks, constraints };
  // `task_class` is persisted as the canonical space-delimited key. Hash the
  // same representation here so re-extraction only versions a procedure when
  // its actual body or map revision changes.
  const bodyHash = sha256Hex(canonicalJson({ taskClass: taskClassKey, procedure, mapRevision }));
  if (current !== undefined && current.status !== "SUPERSEDED" && sha256Hex(canonicalJson({
    taskClass: current.task_class,
    procedure: {
      steps: parseJson(current.steps_json, []), preconditions: parseJson(current.preconditions_json, []),
      expected: parseJson(current.expected_results_json, []), stopSignals: parseJson(current.stop_signals_json, []),
      checks: parseJson(current.expected_checks_json, []), constraints: parseJson(current.constraints_json, []),
    }, mapRevision: current.map_revision,
  })) === bodyHash) {
    if (current.status !== "VERIFIED" && current.status !== "DEPRECATED" && current.status !== "REJECTED") {
      if (uniqueBuild.length >= MIN_INDEPENDENT_BUILD_TASKS && current.status !== "CANDIDATE") {
        updateStatus(store, current, "CANDIDATE", "Repeated independent build tasks support a candidate; evaluation is still required.", now);
      }
    }
    for (const episode of relatedEpisodes) {
      const role = splitFor(episode.taskFingerprint).toUpperCase();
      if (comparableSkillFailure(current, episode)) insertEvidence(store, current, episode, "COUNTEREXAMPLE", now);
      else if (episode.outcome === "FAIL") insertEvidence(store, current, episode, role, now);
      else if (episode.outcome === "PASS" && uniqueBuild.some((buildEpisode) => buildEpisode.taskFingerprint === episode.taskFingerprint)) insertEvidence(store, current, episode, "BUILD", now);
      else if (role !== "BUILD") insertEvidence(store, current, episode, role, now);
    }
    return current;
  }
  boundedCount(store, "experience_skill_procedures", SKILL_LIMITS.procedures);
  let version = 1;
  if (current !== undefined) {
    version = Number(current.version) + 1;
    updateStatus(store, current, "SUPERSEDED", `Procedure body changed; version ${version} requires independent evaluation.`, now);
  }
  const insert = store.db.prepare(`INSERT INTO experience_skill_procedures(
    skill_id,version,project,root_key,procedure_kind,task_class,status,trigger_tokens_json,preconditions_json,steps_json,
    expected_results_json,stop_signals_json,expected_checks_json,constraints_json,source_refs_json,build_task_ids_json,
    build_fingerprints_json,map_revision,confidence_json,evaluation_json,status_reason,supersedes_version,verified_at,created_at,updated_at
  ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  insert.run(
    skillId, version, first.project, first.rootKey, "ATOMIC", taskClassKey, status, canonicalJson(taskClass), canonicalJson(preconditions), stepJson,
    canonicalJson(procedure.expected), canonicalJson(stopSignals), canonicalJson(expectedChecks), canonicalJson(constraints), canonicalJson(sourceRefs),
     canonicalJson(buildIds), canonicalJson(fingerprints), mapRevision,
     canonicalJson({ independent_build_tasks: uniqueBuild.length, independent_fingerprints: fingerprints.length, build_logical_task_keys: logicalTaskKeys, explanation: "Counts are descriptive evidence, not a statistical guarantee of universal effectiveness." }),
    null, status === "OBSERVED" ? "One independently verified task shows an observed pattern only." : "Repeated independent task fingerprints form a candidate; extraction never promotes to VERIFIED.", current === undefined ? null : current.version, null, now, now,
  );
  const created = latestSkill(store, skillId, first.project, first.rootKey);
  if (created === undefined) throw new Error("skill procedure insert was not readable");
  addHistory(store, skillId, version, "OBSERVED", status, status === "CANDIDATE" ? "Repeated independent observations produced a candidate." : "One task produced an observed pattern.", now);
  for (const episode of relatedEpisodes) {
    const role = splitFor(episode.taskFingerprint).toUpperCase();
    if (comparableSkillFailure(created, episode)) insertEvidence(store, created, episode, "COUNTEREXAMPLE", now);
    else if (episode.outcome === "FAIL") insertEvidence(store, created, episode, role, now);
    else if (episode.outcome === "PASS" && uniqueBuild.some((buildEpisode) => buildEpisode.taskFingerprint === episode.taskFingerprint)) insertEvidence(store, created, episode, "BUILD", now);
    else if (role !== "BUILD") insertEvidence(store, created, episode, role, now);
  }
  return created;
}

export function extractExperienceSkillCandidates(store: ExperienceStore, aiPanic: AiPanicStore | undefined, input: { project: string; root: string; now?: Date }): Record<string, unknown> {
  ensureSkillSchema(store);
  if (aiPanic === undefined) return { operation: "skill_extract", status: "BLOCKED", candidates: [], limitations: ["The separate AI Panic evidence store is unavailable."] };
  const project = clean(input.project, 200);
  const now = isoTimestamp(input.now ?? new Date());
  let extracted: ReturnType<typeof episodesFromIngest>;
  try {
    extracted = episodesFromIngest(store, aiPanic, project, input.root);
  } catch (error) {
    return { operation: "skill_extract", status: "BLOCKED", candidates: [], limitations: [error instanceof Error ? error.message : String(error)] };
  }
  if (extracted.truncated) return { operation: "skill_extract", status: "BLOCKED", candidates: [], projected_events: 0, limitations: extracted.blocked };
  const eligible = extracted.episodes.filter((episode) => episode.complete && episode.steps.length >= 2 && episode.steps.length <= 32 && episode.taskClass.length >= 2);
  const groups = new Map<string, SkillEpisode[]>();
  for (const episode of eligible) {
    const key = `${episode.taskClass.join(" ")}\u0000${stepSignature(episode.steps)}`;
    const values = groups.get(key) ?? [];
    values.push(episode);
    groups.set(key, values);
  }
  const candidates: SkillRow[] = [];
  for (const values of groups.values()) {
    const buildSuccesses = [...new Map(values.filter((episode) => splitFor(episode.taskFingerprint) === "build" && episode.outcome === "PASS").map((episode) => [episode.taskFingerprint, episode])).values()];
    if (buildSuccesses.length === 0) continue;
    const taskClass = canonicalJson(buildSuccesses[0]!.taskClass);
    const related = eligible.filter((episode) => canonicalJson(episode.taskClass) === taskClass);
    const candidate = createCandidate(store, buildSuccesses, related, extracted.mapRevision, now);
    candidates.push(candidate);
  }
  const uniqueCandidates = [...new Map(candidates.map((row) => [`${row.skill_id}:${row.version}`, row])).values()];
  return {
    operation: "skill_extract",
    status: uniqueCandidates.length > 0 ? "OK" : extracted.blocked.length > 0 ? "BLOCKED" : "NO_CANDIDATE",
    source: "confirmed Experience Ingest projection of AI Panic evidence ledger",
    projected_events: extracted.episodes.reduce((sum, episode) => sum + episode.evidenceRefs.length, 0),
    eligible_episodes: eligible.length,
    independent_task_ids: new Set(eligible.map((episode) => episode.taskId)).size,
    candidates: uniqueCandidates.map(rowToSkill),
    limitations: [...new Set([
      "Only explicit project/root/task/run/correlation evidence and registered verification are eligible.",
      "Execution Bridge command bodies are not stored; procedures retain tool names and command hashes and must not replay commands.",
      "A candidate remains unverified until an independent held-out evaluation passes.",
      ...extracted.blocked,
    ])],
  };
}

function findSkill(store: ExperienceStore, skillId: string, project: string, rootKey: string, version?: number): SkillRow {
  const row = version === undefined
    ? latestSkill(store, skillId, project, rootKey)
    : store.db.prepare("SELECT * FROM experience_skill_procedures WHERE skill_id=? AND version=? AND project=? AND root_key=?").get(skillId, version, project, rootKey) as SkillRow | undefined;
  if (row === undefined) throw new Error("skill procedure was not found in the requested project/root scope");
  return row;
}

function compositeSourceLineageEligibility(store: ExperienceStore, row: SkillRow, lineageStack: Set<string>): { eligible: boolean; reason?: string } {
  const sourceRefs = parseJson<unknown[]>(row.source_refs_json, []);
  if (sourceRefs.length < 2 || sourceRefs.some((item) => {
    const ref = asObject(item);
    return typeof ref.skill_id !== "string" || !/^skill_[a-f0-9]{24}$/u.test(ref.skill_id)
      || typeof ref.version !== "number" || !Number.isInteger(ref.version) || ref.version < 1;
  })) return { eligible: false, reason: "composition_lineage_missing" };
  const rowKey = `${row.skill_id}:v${row.version}:${row.project}:${row.root_key}`;
  if (lineageStack.has(rowKey)) return { eligible: false, reason: "composition_lineage_cycle" };
  lineageStack.add(rowKey);
  try {
    for (const raw of sourceRefs) {
      const ref = asObject(raw);
      const sourceId = String(ref.skill_id);
      const sourceVersion = ref.version as number;
      const source = store.db.prepare("SELECT * FROM experience_skill_procedures WHERE skill_id=? AND version=? AND project=? AND root_key=?")
        .get(sourceId, sourceVersion, row.project, row.root_key) as SkillRow | undefined;
      if (source === undefined) return { eligible: false, reason: "composition_source_unavailable" };
      if (source.map_revision !== row.map_revision) return { eligible: false, reason: "composition_source_stale" };
      if (source.status !== "CANDIDATE" && source.status !== "VERIFIED") return { eligible: false, reason: "composition_source_lifecycle_invalid" };
      if (source.procedure_kind === "COMPOSITE") {
        const nested = source.status === "VERIFIED"
          ? verifiedProcedureEligibility(store, source, lineageStack)
          : compositeSourceLineageEligibility(store, source, lineageStack);
        if (!nested.eligible) return { eligible: false, reason: `composition_source_${nested.reason ?? "lineage_invalid"}` };
      } else if (source.status === "VERIFIED") {
        const sourceEligibility = verifiedProcedureEligibility(store, source, lineageStack);
        if (!sourceEligibility.eligible) return { eligible: false, reason: `composition_source_${sourceEligibility.reason ?? "verification_not_eligible"}` };
      }
    }
    return { eligible: true };
  } finally {
    lineageStack.delete(rowKey);
  }
}

function verifiedProcedureEligibility(store: ExperienceStore, row: SkillRow, lineageStack: Set<string> = new Set()): { eligible: boolean; reason?: string } {
  if (row.status !== "VERIFIED") return { eligible: false, reason: `status_${row.status.toLowerCase()}` };
  const report = parseJson<Record<string, unknown> | null>(row.evaluation_json, null);
  if (report === null || report.status !== "PASS" || report.promotion_eligible !== true) return { eligible: false, reason: "promotion_report_missing_or_not_eligible" };
  if (report.corpus_kind !== "real_world" || report.held_out !== true) return { eligible: false, reason: "evaluation_corpus_not_real_world_held_out" };
  if (report.evaluation_algorithm_version !== EXPERIENCE_EVALUATION_ALGORITHM_VERSION
    || report.split_algorithm !== EXPERIENCE_SPLIT_ALGORITHM
    || report.split_seed !== EXPERIENCE_SPLIT_SEED) return { eligible: false, reason: "evaluation_manifest_mismatch" };
  const splits = report.splits !== null && typeof report.splits === "object" ? report.splits as Record<string, unknown> : {};
  if (!Array.isArray(splits.leakage) || splits.leakage.some((item) => typeof item !== "string") || splits.leakage.length > 0) return { eligible: false, reason: "evaluation_leakage_detected" };
  if (typeof report.corpus_sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(report.corpus_sha256)) return { eligible: false, reason: "evaluation_corpus_identity_missing" };
  const metrics = report.metrics !== null && typeof report.metrics === "object" ? report.metrics as Record<string, unknown> : {};
  const thresholds = report.thresholds !== null && typeof report.thresholds === "object" ? report.thresholds as Record<string, unknown> : {};
  const finiteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
  const integerNumber = (value: unknown): value is number => finiteNumber(value) && Number.isInteger(value);
  const requiredMetricKeys = [
    "eligible_episodes", "independent_task_ids", "independent_task_bundles", "held_out_cases", "recommended_held_out_cases",
    "held_out_precision", "inapplicable_recommendation_rate", "stale_recommendation_rate", "wrong_scope_rate",
    "failed_verified_cases", "unverified_success_claims", "incomplete_held_out_cases", "unproven_recommendations",
  ];
  if (requiredMetricKeys.some((key) => !finiteNumber(metrics[key]))) return { eligible: false, reason: "evaluation_metrics_missing" };
  const integerMetricKeys = ["eligible_episodes", "independent_task_ids", "independent_task_bundles", "held_out_cases", "recommended_held_out_cases", "failed_verified_cases", "unverified_success_claims", "incomplete_held_out_cases", "unproven_recommendations"];
  if (integerMetricKeys.some((key) => !integerNumber(metrics[key]) || Number(metrics[key]) < 0)) return { eligible: false, reason: "evaluation_metrics_invalid" };
  const minimumCases = thresholds.minimum_held_out_cases;
  const minimumRecommended = thresholds.minimum_recommended_held_out_cases;
  const minimumPrecision = thresholds.minimum_held_out_precision;
  const maximumInapplicable = thresholds.maximum_inapplicable_rate;
  const maximumStale = thresholds.maximum_stale_rate;
  const maximumWrongScope = thresholds.maximum_wrong_scope_rate;
  if (!integerNumber(minimumCases) || minimumCases < EXPERIENCE_SKILL_PROMOTION_THRESHOLDS.minimum_held_out_cases
    || !integerNumber(minimumRecommended) || minimumRecommended < EXPERIENCE_SKILL_PROMOTION_THRESHOLDS.minimum_recommended_held_out_cases
    || !finiteNumber(minimumPrecision) || minimumPrecision !== EXPERIENCE_SKILL_PROMOTION_THRESHOLDS.minimum_held_out_precision
    || !finiteNumber(maximumInapplicable) || maximumInapplicable !== EXPERIENCE_SKILL_PROMOTION_THRESHOLDS.maximum_inapplicable_rate
    || !finiteNumber(maximumStale) || maximumStale !== EXPERIENCE_SKILL_PROMOTION_THRESHOLDS.maximum_stale_rate
    || !finiteNumber(maximumWrongScope) || maximumWrongScope !== EXPERIENCE_SKILL_PROMOTION_THRESHOLDS.maximum_wrong_scope_rate
    || Number(metrics.held_out_cases) < minimumCases || Number(metrics.recommended_held_out_cases) < minimumRecommended
    || Number(metrics.held_out_precision) < minimumPrecision
    || Number(metrics.inapplicable_recommendation_rate) > maximumInapplicable
    || Number(metrics.stale_recommendation_rate) > maximumStale
    || Number(metrics.wrong_scope_rate) > maximumWrongScope
    || Number(metrics.failed_verified_cases) > 0 || Number(metrics.unverified_success_claims) > 0
    || Number(metrics.incomplete_held_out_cases) > 0 || Number(metrics.unproven_recommendations) > 0) return { eligible: false, reason: "evaluation_metrics_do_not_satisfy_promotion" };
  if (Number(metrics.eligible_episodes) < minimumCases || Number(metrics.independent_task_ids) < minimumCases || Number(metrics.independent_task_bundles) < minimumCases
    || Number(metrics.held_out_precision) !== EXPERIENCE_SKILL_PROMOTION_THRESHOLDS.minimum_held_out_precision
    || Number(metrics.inapplicable_recommendation_rate) !== EXPERIENCE_SKILL_PROMOTION_THRESHOLDS.maximum_inapplicable_rate
    || Number(metrics.stale_recommendation_rate) !== EXPERIENCE_SKILL_PROMOTION_THRESHOLDS.maximum_stale_rate
    || Number(metrics.wrong_scope_rate) !== EXPERIENCE_SKILL_PROMOTION_THRESHOLDS.maximum_wrong_scope_rate
    || Number(metrics.failed_verified_cases) !== 0 || Number(metrics.unverified_success_claims) !== 0
    || Number(metrics.incomplete_held_out_cases) !== 0 || Number(metrics.unproven_recommendations) !== 0) return { eligible: false, reason: "evaluation_metrics_do_not_satisfy_promotion" };
  const splitHeldOut = splits.held_out;
  if (!integerNumber(splits.build) || !integerNumber(splits.tuning) || !integerNumber(splitHeldOut) || splitHeldOut !== metrics.held_out_cases) return { eligible: false, reason: "evaluation_split_metrics_mismatch" };
  if (!Array.isArray(report.cases)) return { eligible: false, reason: "evaluation_cases_missing" };
  const reportHeldOutCases = (report.cases as unknown[]).filter((item): item is Record<string, unknown> => item !== null && typeof item === "object" && (item as Record<string, unknown>).split === "held_out");
  if (reportHeldOutCases.length === 0) return { eligible: false, reason: "evaluation_cases_missing" };
  if (row.procedure_kind === "COMPOSITE") {
    const lineage = compositeSourceLineageEligibility(store, row, lineageStack);
    if (!lineage.eligible) return lineage;
  }
  const reportCorpusIdentity: Array<Record<string, unknown>> = [];
  for (const raw of report.cases as unknown[]) {
    const item = asObject(raw);
    const scope = asObject(item.scope);
    const actions = asObject(item.actions);
    const recommendation = asObject(item.recommendation);
    const taskClass = Array.isArray(item.task_class) ? item.task_class : [];
    const successCriteria = Array.isArray(item.success_criteria) ? item.success_criteria : [];
    const expected = Array.isArray(actions.expected) ? actions.expected : [];
    const observed = Array.isArray(actions.observed) ? actions.observed : [];
    const evidenceRefs = Array.isArray(item.evidence_refs) ? item.evidence_refs : [];
    const limitations = Array.isArray(item.limitations) ? item.limitations : [];
    if (typeof item.id !== "string" || typeof item.task_id !== "string" || typeof item.task_fingerprint !== "string"
      || typeof item.split !== "string" || typeof scope.project !== "string" || typeof scope.root_key !== "string"
      || !taskClass.every((value) => typeof value === "string") || !successCriteria.every((value) => typeof value === "string")
      || !expected.every((value) => typeof value === "string") || !observed.every((value) => typeof value === "string")
      || !evidenceRefs.every((value) => typeof value === "string") || !limitations.every((value) => typeof value === "string")
      || typeof item.outcome !== "string" || typeof item.objective_evidence !== "boolean" || typeof item.provenance_complete !== "boolean"
      || typeof item.eligible !== "boolean" || typeof item.source !== "string"
      || (recommendation.offered === true && recommendation.source !== "verified_retrieval" && recommendation.source !== "evaluation_only")) {
      return { eligible: false, reason: "evaluation_corpus_identity_missing" };
    }
    reportCorpusIdentity.push({
      id: item.id,
      task_id: item.task_id,
      plan_id: typeof item.plan_id === "string" ? item.plan_id : null,
      run_id: typeof item.run_id === "string" ? item.run_id : null,
      analysis_id: typeof item.analysis_id === "string" ? item.analysis_id : null,
      independence_key: typeof item.independence_key === "string" ? item.independence_key : null,
      logical_task_key: typeof item.logical_task_key === "string" ? item.logical_task_key : null,
      task_fingerprint: item.task_fingerprint,
      split: item.split,
      project: scope.project,
      root_key: scope.root_key,
      task_class: taskClass,
      success_criteria: successCriteria,
      limitations,
      evidence_refs: [...evidenceRefs].sort(),
      recommendation_source: recommendation.source ?? null,
      source: item.source,
    });
  }
  reportCorpusIdentity.sort((left, right) => canonicalJson(left).localeCompare(canonicalJson(right)));
  if (sha256Hex(canonicalJson({
    algorithm: EXPERIENCE_EVALUATION_ALGORITHM_VERSION,
    split_algorithm: EXPERIENCE_SPLIT_ALGORITHM,
    split_seed: EXPERIENCE_SPLIT_SEED,
    cases: reportCorpusIdentity,
  })) !== report.corpus_sha256) return { eligible: false, reason: "evaluation_corpus_hash_mismatch" };
  const sourceRefs = parseJson<unknown[]>(row.source_refs_json, []);
  if (sourceRefs.length === 0) return { eligible: false, reason: row.procedure_kind === "COMPOSITE" ? "composition_lineage_missing" : "build_provenance_missing" };
  if (row.procedure_kind === "COMPOSITE" && sourceRefs.some((ref) => ref === null || typeof ref !== "object" || typeof (ref as Record<string, unknown>).skill_id !== "string" || !/^skill_[a-f0-9]{24}$/u.test(String((ref as Record<string, unknown>).skill_id)) || !Number.isInteger(Number((ref as Record<string, unknown>).version)) || Number((ref as Record<string, unknown>).version) < 1)) {
    return { eligible: false, reason: "composition_lineage_missing" };
  }
  if (row.procedure_kind === "COMPOSITE") {
    const lineage = compositeSourceLineageEligibility(store, row, lineageStack);
    if (!lineage.eligible) return lineage;
  }
  if (row.procedure_kind !== "COMPOSITE" && sourceRefs.some((ref) => typeof ref !== "string" || !/^evidence_[a-z0-9_-]+$/u.test(ref))) return { eligible: false, reason: "build_provenance_missing" };
  const buildIds = new Set(parseJson<string[]>(row.build_task_ids_json, []));
  const buildFingerprints = new Set(parseJson<string[]>(row.build_fingerprints_json, []));
  const confidence = parseJson<Record<string, unknown>>(row.confidence_json, {});
  const buildLogicalKeys = new Set(parseJson<string[]>(confidence.build_logical_task_keys, []));
  const evidence = store.db.prepare(`SELECT evidence_role,project,root_key,plan_id,task_id,run_id,task_fingerprint,outcome,provenance_json
    FROM experience_skill_evidence WHERE skill_id=? AND version=?`).all(row.skill_id, row.version) as Array<Record<string, unknown>>;
  const heldOut = evidence.filter((item) => item.evidence_role === "HELD_OUT");
  const heldOutFingerprints = new Set<string>();
  const heldOutTaskIds = new Set<string>();
  const heldOutRunIds = new Set<string>();
  const heldOutAnalysisIds = new Set<string>();
  const heldOutLogicalKeys = new Set<string>();
  const heldOutEvidenceRefs = new Set<string>();
  const heldOutCaseKeys = new Set<string>();
  const heldOutCaseRecords = new Map<string, { outcome: string; evidenceRefs: Set<string> }>();
  const buildEvidenceRefs = new Set<string>();
  for (const item of evidence) {
    if (item.project !== row.project || item.root_key !== row.root_key) return { eligible: false, reason: "evidence_scope_mismatch" };
    const provenance = parseJson<Record<string, unknown>>(item.provenance_json, {});
    if (item.evidence_role !== "COMPOSITION_SOURCE") {
      const sourceRef = typeof provenance.source_ref === "string" ? provenance.source_ref : "";
      if (typeof item.plan_id !== "string" || item.plan_id === "" || typeof item.task_id !== "string" || item.task_id === ""
        || typeof item.run_id !== "string" || item.run_id === "" || !/^[a-f0-9]{64}$/u.test(String(item.task_fingerprint ?? ""))
        || typeof provenance.analysis_id !== "string" || provenance.analysis_id === ""
        || typeof provenance.logical_task_key !== "string" || provenance.logical_task_key === ""
        || !/^evidence_[a-z0-9_-]+$/u.test(sourceRef) || provenance.evidence_level !== "independently_observed") return { eligible: false, reason: "evidence_provenance_untrusted" };
      if (item.evidence_role === "BUILD") buildEvidenceRefs.add(sourceRef);
    }
    if (item.evidence_role === "HELD_OUT") {
      const taskId = typeof item.task_id === "string" ? item.task_id : "";
      const runId = typeof item.run_id === "string" ? item.run_id : "";
      const fingerprint = typeof item.task_fingerprint === "string" ? item.task_fingerprint : "";
      const planId = typeof item.plan_id === "string" ? item.plan_id : "";
      const analysisId = typeof provenance.analysis_id === "string" ? provenance.analysis_id : "";
      const logicalKey = typeof provenance.logical_task_key === "string" ? provenance.logical_task_key : "";
      const sourceRef = typeof provenance.source_ref === "string" ? provenance.source_ref : "";
      if (planId === "" || taskId === "" || runId === "" || !/^[a-f0-9]{64}$/u.test(fingerprint)
        || analysisId === "" || logicalKey === "" || !/^evidence_[a-z0-9_-]+$/u.test(sourceRef)
        || provenance.evidence_level !== "independently_observed") return { eligible: false, reason: "held_out_provenance_untrusted" };
      if (experienceSplitForFingerprint(fingerprint) !== "held_out") return { eligible: false, reason: "held_out_split_assignment_mismatch" };
      if (buildIds.has(taskId) || buildFingerprints.has(fingerprint) || buildLogicalKeys.has(logicalKey)) return { eligible: false, reason: "held_out_reuses_build_provenance" };
      const caseKey = [planId, taskId, runId, fingerprint, analysisId, logicalKey].join("\u0000");
      if (heldOutEvidenceRefs.has(sourceRef)) return { eligible: false, reason: "held_out_provenance_duplicate" };
      if (!heldOutCaseKeys.has(caseKey)) {
        if (heldOutTaskIds.has(taskId) || heldOutRunIds.has(runId) || heldOutFingerprints.has(fingerprint) || heldOutAnalysisIds.has(analysisId) || heldOutLogicalKeys.has(logicalKey)) return { eligible: false, reason: "held_out_provenance_duplicate" };
        heldOutCaseKeys.add(caseKey);
        heldOutTaskIds.add(taskId);
        heldOutRunIds.add(runId);
        heldOutFingerprints.add(fingerprint);
        heldOutAnalysisIds.add(analysisId);
        heldOutLogicalKeys.add(logicalKey);
        heldOutCaseRecords.set(caseKey, { outcome: String(item.outcome ?? ""), evidenceRefs: new Set([sourceRef]) });
      } else {
        const prior = heldOutCaseRecords.get(caseKey);
        if (prior === undefined || prior.outcome !== String(item.outcome ?? "")) return { eligible: false, reason: "held_out_provenance_duplicate" };
        prior.evidenceRefs.add(sourceRef);
      }
      heldOutEvidenceRefs.add(sourceRef);
    }
    if (item.evidence_role === "COUNTEREXAMPLE" && item.outcome === "FAIL") return { eligible: false, reason: "critical_counterexample_present" };
  }
  if (row.procedure_kind !== "COMPOSITE" && sourceRefs.some((ref) => !buildEvidenceRefs.has(String(ref)))) return { eligible: false, reason: "build_provenance_missing" };
  if (heldOutLogicalKeys.size < minimumCases) return { eligible: false, reason: "held_out_provenance_missing" };
  const reportCaseKeys = new Set<string>();
  for (const item of reportHeldOutCases) {
    const planId = typeof item.plan_id === "string" ? item.plan_id : "";
    const taskId = typeof item.task_id === "string" ? item.task_id : "";
    const runId = typeof item.run_id === "string" ? item.run_id : "";
    const fingerprint = typeof item.task_fingerprint === "string" ? item.task_fingerprint : "";
    const analysisId = typeof item.analysis_id === "string" ? item.analysis_id : "";
    const logicalKey = typeof item.logical_task_key === "string" ? item.logical_task_key : "";
    const recommendation = item.recommendation !== null && typeof item.recommendation === "object" ? item.recommendation as Record<string, unknown> : {};
    const actions = item.actions !== null && typeof item.actions === "object" ? item.actions as Record<string, unknown> : {};
    const evidenceRefs = Array.isArray(item.evidence_refs) ? item.evidence_refs.filter((ref): ref is string => typeof ref === "string") : [];
    const caseKey = [planId, taskId, runId, fingerprint, analysisId, logicalKey].join("\u0000");
    const offered = recommendation.offered === true;
    if (planId === "" || taskId === "" || runId === "" || !/^[a-f0-9]{64}$/u.test(fingerprint) || analysisId === "" || logicalKey === ""
      || item.provenance_complete !== true || item.eligible !== true || (recommendation.offered !== true && recommendation.offered !== false)
      || (offered && (actions.match !== true || (recommendation.source !== "verified_retrieval" && recommendation.source !== "evaluation_only") || item.objective_evidence !== true || item.outcome !== "PASS"))
      || evidenceRefs.length === 0
      || evidenceRefs.some((ref) => !/^evidence_[a-z0-9_-]+$/u.test(ref)) || reportCaseKeys.has(caseKey)) {
      return { eligible: false, reason: "evaluation_case_provenance_mismatch" };
    }
    const evidenceCase = heldOutCaseRecords.get(caseKey);
    if (evidenceCase === undefined || (offered && evidenceCase.outcome !== "PASS") || evidenceCase.outcome !== String(item.outcome ?? "") || evidenceRefs.some((ref) => !evidenceCase.evidenceRefs.has(ref))) {
      return { eligible: false, reason: "evaluation_case_provenance_mismatch" };
    }
    reportCaseKeys.add(caseKey);
  }
  if (reportCaseKeys.size !== heldOutCaseRecords.size || reportCaseKeys.size !== Number(metrics.held_out_cases)) return { eligible: false, reason: "evaluation_case_provenance_mismatch" };
  return { eligible: true };
}

export function getExperienceSkill(store: ExperienceStore, input: { skillId: string; project: string; root: string; version?: number }): Record<string, unknown> {
  ensureSkillSchema(store);
  const identity = rootCheck(store, input.project, input.root);
  const row = findSkill(store, input.skillId, input.project, identity.root_key, input.version);
  const evidence = store.db.prepare("SELECT evidence_id,evidence_role,task_id,run_id,task_fingerprint,outcome,provenance_json FROM experience_skill_evidence WHERE skill_id=? AND version=? ORDER BY evidence_role,evidence_id").all(row.skill_id, row.version) as Array<Record<string, unknown>>;
  const feedback = store.db.prepare(`SELECT f.feedback_id,f.application,f.outcome,f.evidence_level,f.source_type,f.source_ref,f.created_at,
      c.replacement_feedback_id AS corrected_by,c.reason AS correction_reason
    FROM experience_skill_feedback f LEFT JOIN experience_skill_feedback_corrections c ON c.feedback_id=f.feedback_id
    WHERE f.skill_id=? AND f.version=? ORDER BY f.created_at,f.feedback_id`).all(row.skill_id, row.version) as Array<Record<string, unknown>>;
  const history = store.db.prepare("SELECT from_status,to_status,reason,created_at FROM experience_skill_status_history WHERE skill_id=? AND version=? ORDER BY created_at,history_id").all(row.skill_id, row.version) as Array<Record<string, unknown>>;
  const freshness = row.map_revision === identity.map_revision ? "CURRENT" : "STALE";
  const verifiedAt = typeof row.verified_at === "string" ? Date.parse(row.verified_at) : Number.NaN;
  const now = Date.now();
  const verificationFreshness = Number.isFinite(verifiedAt) && verifiedAt <= now && now - verifiedAt <= DEFAULT_SKILL_VERIFICATION_MAX_AGE_DAYS * 24 * 60 * 60 * 1000 ? "CURRENT" : "STALE";
  const verification = verifiedProcedureEligibility(store, row);
  const persistedStatus = row.status;
  const skill = rowToSkill(row);
  if (persistedStatus === "VERIFIED" && !verification.eligible) {
    skill.status = "BLOCKED";
    skill.status_reason = `Persisted VERIFIED status is not currently eligible: ${verification.reason ?? "verification requirements are not satisfied"}`;
  }
  return { operation: "skill_get", skill, persisted_status: persistedStatus, effective_status: skill.status, freshness, verification_freshness: verificationFreshness, verification_eligibility: verification, evidence, feedback, lifecycle: history, limitations: ["A persisted VERIFIED row is exposed as effective BLOCKED when its evidence no longer satisfies verification eligibility; persisted_status preserves the stored lifecycle value.", "Evidence rows contain source references and minimal derived data; the Evidence Ledger remains authoritative."] };
}

export function searchVerifiedExperienceSkills(store: ExperienceStore, input: { task: string; project: string; root: string; limit?: number; maxVerificationAgeDays?: number; now?: Date }): Record<string, unknown> {
  ensureSkillSchema(store);
  const identity = rootCheck(store, input.project, input.root);
  const limit = input.limit ?? 3;
  if (!Number.isInteger(limit) || limit < 1 || limit > 5) throw new Error("skill limit must be between 1 and 5");
  const maxAgeDays = input.maxVerificationAgeDays ?? DEFAULT_SKILL_VERIFICATION_MAX_AGE_DAYS;
  if (!Number.isInteger(maxAgeDays) || maxAgeDays < 1 || maxAgeDays > MAX_SKILL_VERIFICATION_AGE_DAYS) throw new Error(`skill verification age must be between 1 and ${MAX_SKILL_VERIFICATION_AGE_DAYS} days`);
  const now = (input.now ?? new Date()).getTime();
  if (!Number.isFinite(now)) throw new Error("skill retrieval time must be valid");
  const queryTokens = new Set(tokenizeQuery(redactCredentials(input.task)).map((item) => item.toLowerCase()));
  const rows = store.db.prepare("SELECT * FROM experience_skill_procedures WHERE project=? AND root_key=? AND status='VERIFIED'").all(input.project, identity.root_key) as SkillRow[];
  const hits: Array<Record<string, unknown>> = [];
  const suppressed: Array<Record<string, unknown>> = [];
  for (const row of rows) {
    const verification = verifiedProcedureEligibility(store, row);
    if (!verification.eligible) {
      suppressed.push({ skill_id: row.skill_id, reason: verification.reason ?? "verification_not_eligible" });
      continue;
    }
    const triggers = parseJson<string[]>(row.trigger_tokens_json, []);
    const preconditions = parseJson<string[]>(row.preconditions_json, []);
    const feedbackCounts = store.db.prepare(`SELECT f.application,f.outcome,f.evidence_level,COUNT(*) AS n
      FROM experience_skill_feedback f LEFT JOIN experience_skill_feedback_corrections c ON c.feedback_id=f.feedback_id
      WHERE f.skill_id=? AND f.version=? AND c.feedback_id IS NULL GROUP BY f.application,f.outcome,f.evidence_level`).all(row.skill_id, row.version) as Array<Record<string, unknown>>;
    if (row.map_revision !== identity.map_revision) {
      suppressed.push({ skill_id: row.skill_id, reason: "stale_codebase_map_revision" });
      continue;
    }
    const verifiedAt = typeof row.verified_at === "string" ? Date.parse(row.verified_at) : Number.NaN;
    if (!Number.isFinite(verifiedAt) || verifiedAt > now || now - verifiedAt > maxAgeDays * 24 * 60 * 60 * 1000) {
      suppressed.push({ skill_id: row.skill_id, reason: "stale_verification", verified_at: row.verified_at, max_age_days: maxAgeDays });
      continue;
    }
    if (triggers.length === 0 || !triggers.every((token) => queryTokens.has(token))) continue;
    const satisfiedPreconditions = new Set([
      "Project and root scope must match exactly.",
      "The Codebase Map must be current and match the recorded map revision.",
      "The task must match every trigger token.",
    ]);
    const unknownPreconditions = preconditions.filter((item) => !satisfiedPreconditions.has(item));
    const requiredPreconditions = [...satisfiedPreconditions];
    const missingPreconditions = requiredPreconditions.filter((item) => !preconditions.includes(item));
    if (unknownPreconditions.length > 0 || missingPreconditions.length > 0) {
      suppressed.push({ skill_id: row.skill_id, reason: unknownPreconditions.length > 0 ? "precondition_not_machine_checkable" : "required_precondition_missing", preconditions: [...unknownPreconditions, ...missingPreconditions] });
      continue;
    }
    const counterexamples = store.db.prepare(`SELECT task_id,task_fingerprint,outcome,MIN(provenance_json) AS provenance_json,MAX(created_at) AS last_seen
      FROM experience_skill_evidence WHERE skill_id=? AND version=? AND evidence_role='COUNTEREXAMPLE'
      GROUP BY task_id,task_fingerprint,outcome ORDER BY last_seen DESC,task_fingerprint LIMIT 3`).all(row.skill_id, row.version) as Array<Record<string, unknown>>;
    const sourceRefs = parseJson<string[]>(row.source_refs_json, []).slice(0, 3);
    const fullEvaluation = parseJson<Record<string, unknown> | null>(row.evaluation_json, null);
    const fullMetrics = fullEvaluation?.metrics !== null && typeof fullEvaluation?.metrics === "object" ? fullEvaluation.metrics as Record<string, unknown> : {};
    const procedure = {
      steps: parseJson<SkillStep[]>(row.steps_json, []).slice(0, 32),
      expected_results: parseJson(row.expected_results_json, []),
      checks: parseJson(row.expected_checks_json, []),
      limitations: parseJson(row.constraints_json, []),
      stop_signals: parseJson(row.stop_signals_json, []),
    };
    const contextBytes = new TextEncoder().encode(canonicalJson(procedure)).byteLength;
    if (contextBytes > MAX_SKILL_CONTEXT_BYTES) {
      suppressed.push({ skill_id: row.skill_id, reason: "skill_context_budget_exceeded", context_bytes: contextBytes, max_context_bytes: MAX_SKILL_CONTEXT_BYTES });
      continue;
    }
    const evaluationMetrics = fullMetrics;
    const finiteMetric = (key: string, fallback: number): number => {
      const value = Number(evaluationMetrics[key]);
      return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : fallback;
    };
    const heldOutCases = Math.max(0, Number(evaluationMetrics.held_out_cases) || 0);
    const independentTasks = Math.max(0, Number(evaluationMetrics.independent_task_ids) || 0);
    const evidenceQuality = Math.min(1, 0.6 * independentTasks / 3 + 0.4 * heldOutCases / 3);
    const negativeCount = counterexamples.length + Math.max(0, Number(evaluationMetrics.failed_verified_cases) || 0);
    const negativeRate = Math.min(1, negativeCount / Math.max(1, heldOutCases));
    const retrievalScore = Number((0.45 * finiteMetric("held_out_precision", 0.5)
      + 0.25 * finiteMetric("recall_at_k", 0.5)
      + 0.30 * evidenceQuality
      - 0.50 * negativeRate
      - Math.min(0.10, contextBytes / 60000)).toFixed(6));
    hits.push({
      skill_id: row.skill_id,
      version: Number(row.version),
      status: row.status,
      task_class: row.task_class,
      scope: { kind: "project", project: row.project, root_key: row.root_key },
      applicability: { matched_trigger_tokens: triggers, preconditions, scope_match: true, preconditions_match: true, freshness: "CURRENT", verified_at: row.verified_at, verification_max_age_days: maxAgeDays },
      procedure,
      evidence: {
        independent_evaluation: fullEvaluation === null ? null : {
          status: fullEvaluation.status,
          corpus_id: fullEvaluation.corpus_id,
          corpus_sha256: fullEvaluation.corpus_sha256,
          metrics: Object.fromEntries(["held_out_cases", "held_out_precision", "recall_at_k", "failed_verified_cases", "independent_task_ids"].filter((key) => fullMetrics[key] !== undefined).map((key) => [key, fullMetrics[key]])),
          thresholds: fullEvaluation.thresholds,
          baseline_comparison: fullEvaluation.baseline_comparison,
        },
        source_references: sourceRefs,
        source_reference_count: parseJson<string[]>(row.source_refs_json, []).length,
        additional_step_count: Math.max(0, parseJson<SkillStep[]>(row.steps_json, []).length - 32),
      },
      relevance: { matched_trigger_tokens: triggers, scope_match: true, preconditions_match: true, freshness: "CURRENT", verified_at: row.verified_at, retrieval_score: retrievalScore, evidence_quality: evidenceQuality, negative_rate: negativeRate, context_bytes: contextBytes },
      feedback_summary: feedbackCounts,
      counterexamples,
      why: ["exact project and root scope", "all trigger tokens matched", "current Codebase Map revision", `verified within ${maxAgeDays} days`, "independent evaluation status VERIFIED", `deterministic evidence quality ${evidenceQuality.toFixed(3)}`, `negative outcome rate ${negativeRate.toFixed(3)}`, `context budget ${contextBytes} bytes`],
      advisory_only: true,
    });
  }
  hits.sort((left, right) => {
    const leftScore = Number((left.relevance as Record<string, unknown>).retrieval_score ?? 0);
    const rightScore = Number((right.relevance as Record<string, unknown>).retrieval_score ?? 0);
    if (rightScore !== leftScore) return rightScore - leftScore;
    const leftVerified = Date.parse(String((left.relevance as Record<string, unknown>).verified_at ?? ""));
    const rightVerified = Date.parse(String((right.relevance as Record<string, unknown>).verified_at ?? ""));
    if (rightVerified !== leftVerified) return rightVerified - leftVerified;
    return String(left.skill_id).localeCompare(String(right.skill_id)) || Number(right.version) - Number(left.version);
  });
  return { status: hits.length > 0 ? "OK" : "NO_VERIFIED_MATCH", project: input.project, root_key: identity.root_key, results: hits.slice(0, limit), suppressed, limitations: ["Only VERIFIED, fresh, exact-scope procedures are returned.", "Ordering uses a bounded deterministic evidence/negative-outcome/context score; caller feedback is not used as proof.", "Stored commands are hashes only and are never executable instructions."] };
}

export function getExperienceSkillForEvaluation(store: ExperienceStore, input: { skillId: string; project: string; root: string; taskFingerprint: string; taskClasses: string[][]; logicalTaskKey?: string; logicalTaskKeys?: string[]; taskBindings?: Array<{ taskFingerprint: string; logicalTaskKey: string; taskClass: string[]; taskId?: string; runId?: string; analysisId?: string }>; taskId?: string; runId?: string; analysisId?: string; evidenceRefs?: string[] }): Record<string, unknown> {
  ensureSkillSchema(store);
  const identity = rootCheck(store, input.project, input.root);
  const row = findSkill(store, input.skillId, input.project, identity.root_key);
  const blocked = (reason: string): Record<string, unknown> => ({
    operation: "skill_evaluation_recommendation", status: "BLOCKED", evaluation_only: true,
    skill_id: row.skill_id, version: Number(row.version), reason,
  });
  if (!["CANDIDATE", "BLOCKED", "EVALUATING"].includes(row.status)) return blocked(`status ${row.status} is not eligible for evaluation-only retrieval`);
  if (row.map_revision !== identity.map_revision) return blocked("procedure Codebase Map revision is stale");
  const confidence = parseJson<Record<string, unknown>>(row.confidence_json, {});
  const buildFingerprints = new Set(parseJson<string[]>(row.build_fingerprints_json, []));
  const buildLogicalTaskKeys = new Set(parseJson<string[]>(confidence.build_logical_task_keys, []));
  const requestedBindings = (input.taskBindings ?? []).filter((item) => item !== null && typeof item === "object");
  const logicalTaskKeys = [...new Set([...(input.logicalTaskKeys ?? []), ...(typeof input.logicalTaskKey === "string" ? [input.logicalTaskKey] : [])].map((item) => item.trim()).filter(Boolean))];
  if (requestedBindings.length === 0 && (!/^[a-f0-9]{64}$/u.test(input.taskFingerprint) || logicalTaskKeys.length === 0)) return blocked("logical task provenance is unavailable");
  const sourceEvidence = store.db.prepare(`SELECT task_id,run_id,task_fingerprint,provenance_json FROM experience_skill_evidence
    WHERE skill_id=? AND version=? AND evidence_role='BUILD'`).all(row.skill_id, row.version) as Array<Record<string, unknown>>;
  const overlapsBuild = (fingerprint: string, logicalKey: string, binding?: { taskId?: string; runId?: string; analysisId?: string }): boolean => buildFingerprints.has(fingerprint)
    || buildLogicalTaskKeys.has(logicalKey)
    || sourceEvidence.some((item) => item.task_fingerprint === fingerprint
      || parseJson<Record<string, unknown>>(item.provenance_json, {}).logical_task_key === logicalKey
      || (binding?.taskId !== undefined && item.task_id === binding.taskId)
      || (binding?.runId !== undefined && item.run_id === binding.runId)
      || (binding?.analysisId !== undefined && parseJson<Record<string, unknown>>(item.provenance_json, {}).analysis_id === binding.analysisId)
      || (input.taskId !== undefined && item.task_id === input.taskId)
      || (input.runId !== undefined && item.run_id === input.runId)
      || (input.analysisId !== undefined && parseJson<Record<string, unknown>>(item.provenance_json, {}).analysis_id === input.analysisId)
      || (input.evidenceRefs ?? []).some((ref) => parseJson<Record<string, unknown>>(item.provenance_json, {}).source_ref === ref));
  const triggers = parseJson<string[]>(row.trigger_tokens_json, []);
  const matchesClass = (taskClass: string[]): boolean => canonicalJson(taskClass) === canonicalJson(triggers);
  const evaluationBindings = requestedBindings.length > 0
    ? requestedBindings.filter((binding) => /^[a-f0-9]{64}$/u.test(binding.taskFingerprint) && binding.logicalTaskKey.trim() !== ""
      && matchesClass(binding.taskClass) && splitFor(binding.taskFingerprint) === "held_out" && !overlapsBuild(binding.taskFingerprint, binding.logicalTaskKey, binding))
    : [{ taskFingerprint: input.taskFingerprint, logicalTaskKey: logicalTaskKeys[0] ?? "", taskClass: input.taskClasses.find(matchesClass) ?? [] }]
      .filter((binding) => /^[a-f0-9]{64}$/u.test(binding.taskFingerprint) && binding.logicalTaskKey !== "" && matchesClass(binding.taskClass)
        && splitFor(binding.taskFingerprint) === "held_out" && !overlapsBuild(binding.taskFingerprint, binding.logicalTaskKey));
  if (evaluationBindings.length === 0) return blocked("no independent held-out task binding matches the candidate conditions");
  const selectedLogicalTaskKeys = [...new Set(evaluationBindings.map((binding) => binding.logicalTaskKey))];
  if (selectedLogicalTaskKeys.some((key) => buildLogicalTaskKeys.has(key))) return blocked("logical task content was used to build this procedure");
  const preconditions = parseJson<string[]>(row.preconditions_json, []);
  const machineCheckable = new Set([
    "Project and root scope must match exactly.",
    "The Codebase Map must be current and match the recorded map revision.",
    "The task must match every trigger token.",
  ]);
  if (preconditions.some((item) => !machineCheckable.has(item)) || [...machineCheckable].some((item) => !preconditions.includes(item))) {
    return blocked("candidate contains preconditions that cannot be verified by this evaluation route");
  }
  return {
    operation: "skill_evaluation_recommendation",
    status: "OK",
    evaluation_only: true,
    advisory_only: true,
     task_fingerprint: evaluationBindings[0]!.taskFingerprint,
     logical_task_key: evaluationBindings[0]!.logicalTaskKey,
     logical_task_keys: selectedLogicalTaskKeys,
     evaluation_bindings: evaluationBindings.map((binding) => ({ task_fingerprint: binding.taskFingerprint, logical_task_key: binding.logicalTaskKey })),
    skill: {
      skill_id: row.skill_id,
      version: Number(row.version),
      status: row.status,
      task_class: row.task_class,
      scope: { kind: "project", project: row.project, root_key: row.root_key },
      applicability: { matched_trigger_tokens: triggers, preconditions, scope_match: true, preconditions_match: true, freshness: "CURRENT" },
      procedure: {
        steps: parseJson<SkillStep[]>(row.steps_json, []).slice(0, 32),
        expected_results: parseJson(row.expected_results_json, []),
        checks: parseJson(row.expected_checks_json, []),
        limitations: parseJson(row.constraints_json, []),
        stop_signals: parseJson(row.stop_signals_json, []),
      },
      evidence: {
        source_references: parseJson<string[]>(row.source_refs_json, []).slice(0, 3),
        build_task_ids: parseJson<string[]>(row.build_task_ids_json, []),
        build_fingerprints: parseJson<string[]>(row.build_fingerprints_json, []),
        confidence: parseJson(row.confidence_json, {}),
      },
    },
    why: ["explicit evaluation-only request", "exact project/root scope", "current Codebase Map revision", "exact task class", "held-out fingerprint not used for procedure construction"],
    limitations: ["The procedure is not VERIFIED and is exposed only for independent held-out evaluation.", "This route does not execute stored commands; the caller must use its ordinary isolated execution and verification boundary."],
  };
}

interface SkillCaseExclusions {
  taskIds: Set<string>;
  runIds: Set<string>;
  fingerprints: Set<string>;
  analysisIds: Set<string>;
  logicalTaskKeys: Set<string>;
  evidenceRefs: Set<string>;
}

function compositionCaseExclusions(store: ExperienceStore, row: SkillRow): { exclusions: SkillCaseExclusions; blocked: string[] } {
  const exclusions: SkillCaseExclusions = { taskIds: new Set(), runIds: new Set(), fingerprints: new Set(), analysisIds: new Set(), logicalTaskKeys: new Set(), evidenceRefs: new Set() };
  const roots = parseJson<Array<{ skill_id?: unknown; version?: unknown }>>(row.source_refs_json, []);
  if (roots.length < 2) return { exclusions, blocked: ["composition source procedure references are missing"] };
  const pending = roots.map((item) => ({ skillId: String(item.skill_id ?? ""), version: Number(item.version) }));
  const visited = new Set<string>();
  let leafEvidence = 0;
  while (pending.length > 0) {
    const ref = pending.pop()!;
    if (!/^skill_[a-f0-9]{24}$/u.test(ref.skillId) || !Number.isInteger(ref.version) || ref.version < 1) {
      return { exclusions, blocked: ["composition contains an invalid source procedure reference"] };
    }
    const key = `${ref.skillId}:v${ref.version}`;
    if (visited.has(key)) continue;
    visited.add(key);
    const source = store.db.prepare(`SELECT procedure_kind,status,source_refs_json,map_revision FROM experience_skill_procedures
      WHERE skill_id=? AND version=? AND project=? AND root_key=?`).get(ref.skillId, ref.version, row.project, row.root_key) as { procedure_kind?: unknown; status?: unknown; source_refs_json?: unknown; map_revision?: unknown } | undefined;
    if (source === undefined) return { exclusions, blocked: [`composition source ${key} is unavailable in the exact project/root scope`] };
    if (source.map_revision !== row.map_revision) return { exclusions, blocked: [`composition source ${key} has a different Codebase Map revision`] };
    if (source.status !== "CANDIDATE" && source.status !== "VERIFIED") return { exclusions, blocked: [`composition source ${key} has lifecycle status ${String(source.status ?? "unknown")}`] };
    if (source.procedure_kind === "COMPOSITE") {
      const nested = parseJson<Array<{ skill_id?: unknown; version?: unknown }>>(source.source_refs_json, []);
      if (nested.length < 2) return { exclusions, blocked: [`nested composition ${key} has no source references`] };
      pending.push(...nested.map((item) => ({ skillId: String(item.skill_id ?? ""), version: Number(item.version) })));
      continue;
    }
    const evidence = store.db.prepare(`SELECT plan_id,task_id,run_id,task_fingerprint,provenance_json FROM experience_skill_evidence
      WHERE skill_id=? AND version=? AND project=? AND root_key=? AND evidence_role<>'COMPOSITION_SOURCE'`)
      .all(ref.skillId, ref.version, row.project, row.root_key) as Array<Record<string, unknown>>;
    if (evidence.length === 0) return { exclusions, blocked: [`composition leaf ${key} has no task-keyed evidence to exclude`] };
    leafEvidence += evidence.length;
    for (const item of evidence) {
      const provenance = parseJson<Record<string, unknown>>(item.provenance_json, {});
      if (typeof item.plan_id !== "string" || item.plan_id === "" || typeof item.task_id !== "string" || item.task_id === ""
        || typeof item.run_id !== "string" || item.run_id === "" || typeof item.task_fingerprint !== "string" || !/^[a-f0-9]{64}$/u.test(item.task_fingerprint)
        || typeof provenance.analysis_id !== "string" || provenance.analysis_id === ""
        || typeof provenance.logical_task_key !== "string" || provenance.logical_task_key === ""
        || typeof provenance.source_ref !== "string" || !/^evidence_[a-z0-9_-]+$/u.test(provenance.source_ref)
        || provenance.evidence_level !== "independently_observed") return { exclusions, blocked: [`composition leaf ${key} has incomplete independent provenance`] };
      exclusions.taskIds.add(item.task_id);
      exclusions.runIds.add(item.run_id);
      exclusions.fingerprints.add(item.task_fingerprint);
      exclusions.analysisIds.add(provenance.analysis_id);
      exclusions.logicalTaskKeys.add(provenance.logical_task_key);
      exclusions.evidenceRefs.add(provenance.source_ref);
    }
  }
  if (leafEvidence === 0 || exclusions.fingerprints.size === 0) return { exclusions, blocked: ["composition sources do not provide independent task fingerprints"] };
  return { exclusions, blocked: [] };
}

function casesForSkill(store: ExperienceStore, row: SkillRow, episodes: SkillEpisode[], exclusions: SkillCaseExclusions = { taskIds: new Set(), runIds: new Set(), fingerprints: new Set(), analysisIds: new Set(), logicalTaskKeys: new Set(), evidenceRefs: new Set() }): ExperienceSkillCase[] {
  const triggers = parseJson<string[]>(row.trigger_tokens_json, []);
  const expectedSteps = parseJson<SkillStep[]>(row.steps_json, []).map((step) => `${step.action}|${step.tool}|${step.command_hash ?? ""}|${step.position}`);
  const buildIds = new Set(parseJson<string[]>(row.build_task_ids_json, []));
  const buildFingerprints = new Set(parseJson<string[]>(row.build_fingerprints_json, []));
  const confidence = parseJson<Record<string, unknown>>(row.confidence_json, {});
  const buildLogicalTaskKeys = new Set(parseJson<string[]>(confidence.build_logical_task_keys, []));
  // Keep repeated fingerprints/runs as separate cases. The evaluator must see
  // them and mark the corpus inconclusive; silently selecting the newest run
  // would let a later success hide an earlier failure.
  return episodes.filter((item) => canonicalJson(item.taskClass) === canonicalJson(triggers)
    && !exclusions.taskIds.has(item.taskId) && !exclusions.runIds.has(item.runId) && !exclusions.fingerprints.has(item.taskFingerprint)
    && !exclusions.analysisIds.has(item.analysisId) && !exclusions.logicalTaskKeys.has(item.logicalTaskKey)
    && !item.evidenceRefs.some((ref) => exclusions.evidenceRefs.has(ref)))
    .sort((left, right) => left.observedAt.localeCompare(right.observedAt) || left.runId.localeCompare(right.runId))
    .map((episode) => {
    let split: "build" | "tuning" | "held_out" = splitFor(episode.taskFingerprint);
    if (buildIds.has(episode.taskId) || buildFingerprints.has(episode.taskFingerprint)) split = "build";
    const observedSteps = episode.steps.map((step) => `${step.action}|${step.tool}|${step.command_hash ?? ""}|${step.position}`);
    const recommendation = episode.recommendedSkills.find((item) => item.skillId === row.skill_id && item.version === Number(row.version)
      && (item.source !== "evaluation_only" || (item.taskFingerprint === episode.taskFingerprint && item.logicalTaskKey === episode.logicalTaskKey)));
    const verifiedAt = recommendation?.verifiedAt === null || recommendation === undefined ? Number.NaN : Date.parse(recommendation.verifiedAt);
    const analysisAt = Date.parse(episode.analysisCreatedAt);
    const observedAt = Date.parse(episode.observedAt);
    const verificationWindowMs = (recommendation?.maxAgeDays ?? 0) * 24 * 60 * 60 * 1000;
    const recommendationFresh = recommendation?.source === "evaluation_only"
      || (recommendation?.source === "verified_retrieval" && Number.isFinite(verifiedAt) && Number.isFinite(analysisAt) && Number.isFinite(observedAt)
        && verifiedAt <= analysisAt && analysisAt <= observedAt && recommendation.maxAgeDays !== null
        && recommendation.maxAgeDays >= 1 && recommendation.maxAgeDays <= MAX_SKILL_VERIFICATION_AGE_DAYS
        && observedAt - verifiedAt <= verificationWindowMs);
    return {
      id: `${episode.planId}:${episode.taskId}:${episode.runId}`,
       taskId: episode.taskId,
       planId: episode.planId,
       runId: episode.runId,
      analysisId: episode.analysisId,
       logicalTaskKey: episode.logicalTaskKey,
      independenceKey: episode.taskFingerprint,
      taskFingerprint: episode.taskFingerprint,
      split,
      project: episode.project,
      rootKey: episode.rootKey,
      taskClass: episode.taskClass,
      successCriteria: episode.acceptance,
      limitations: episode.constraints,
      evidenceRefs: episode.evidenceRefs,
      applicable: true,
      recommended: recommendation !== undefined,
      ...(recommendation === undefined ? {} : { recommendationSource: recommendation.source }),
      scopeMatched: episode.project === row.project && episode.rootKey === row.root_key,
      fresh: episode.complete && recommendationFresh,
      preconditionsMet: episode.complete,
      expectedSteps,
      observedSteps,
      outcome: episode.outcome,
      objectiveEvidence: episode.objectiveEvidence,
      applied: canonicalJson(expectedSteps) === canonicalJson(observedSteps),
       independent: !buildIds.has(episode.taskId) && !buildFingerprints.has(episode.taskFingerprint) && !buildLogicalTaskKeys.has(episode.logicalTaskKey),
      source: "registered" as const,
      attempts: episode.retryCount,
       provenanceComplete: episode.planId !== "" && episode.taskId !== "" && episode.runId !== "" && episode.analysisId !== "" && episode.evidenceRefs.length > 0 && episode.evidenceRefs.every((ref) => /^evidence_[a-z0-9_-]+$/u.test(ref)),
      ...(episode.durationMs === null ? {} : { durationMs: episode.durationMs }),
    };
    });
}

export function evaluateExperienceSkill(store: ExperienceStore, aiPanic: AiPanicStore | undefined, input: { skillId: string; version?: number; project: string; root: string; corpusId?: string; minimumHeldOutCases?: number; minimumPrecision?: number; now?: Date }): Record<string, unknown> {
  ensureSkillSchema(store);
  if (aiPanic === undefined) return { operation: "skill_evaluate", status: "BLOCKED", promotion_eligible: false, reason: "The separate AI Panic evidence store is unavailable." };
  const identity = rootCheck(store, input.project, input.root);
  const row = findSkill(store, input.skillId, input.project, identity.root_key, input.version);
  if (!["CANDIDATE", "BLOCKED", "VERIFIED", "EVALUATING"].includes(row.status)) {
    return { operation: "skill_evaluate", status: "BLOCKED", promotion_eligible: false, skill_id: row.skill_id, version: row.version, reason: `status ${row.status} is not eligible for independent evaluation` };
  }
  const now = isoTimestamp(input.now ?? new Date());
  if (row.map_revision !== identity.map_revision) {
    updateStatus(store, row, "BLOCKED", "The procedure was built against a stale Codebase Map revision and must be re-extracted before evaluation.", now);
    return { operation: "skill_evaluate", status: "BLOCKED", promotion_eligible: false, skill_id: row.skill_id, version: row.version, reason: "procedure Codebase Map revision is stale" };
  }
  const composition = row.procedure_kind === "COMPOSITE" ? compositionCaseExclusions(store, row) : null;
  if (composition !== null && composition.blocked.length > 0) {
    updateStatus(store, row, "BLOCKED", composition.blocked.join("; "), now);
    return { operation: "skill_evaluate", status: "BLOCKED", promotion_eligible: false, skill_id: row.skill_id, version: row.version, reason: composition.blocked.join("; ") };
  }
  updateStatus(store, row, "EVALUATING", "Independent task episodes are being evaluated against a fixed procedure version.", now);
  let extracted: ReturnType<typeof episodesFromIngest>;
  try { extracted = episodesFromIngest(store, aiPanic, input.project, input.root); }
  catch (error) {
    const current = findSkill(store, row.skill_id, input.project, identity.root_key, Number(row.version));
    updateStatus(store, current, "BLOCKED", error instanceof Error ? error.message : String(error), now);
    return { operation: "skill_evaluate", status: "BLOCKED", promotion_eligible: false, reason: error instanceof Error ? error.message : String(error) };
  }
  if (extracted.truncated) {
    const current = findSkill(store, row.skill_id, input.project, identity.root_key, Number(row.version));
    updateStatus(store, current, "BLOCKED", "The bounded source projection was truncated; no partial corpus may promote this procedure.", now);
    return { operation: "skill_evaluate", status: "BLOCKED", promotion_eligible: false, reason: "the bounded source projection was truncated", limitations: extracted.blocked };
  }
  const provenanceBlock = extracted.blocked.find((reason) => reason.startsWith("incomplete or unconfirmed provenance"));
  if (provenanceBlock !== undefined) {
    const current = findSkill(store, row.skill_id, input.project, identity.root_key, Number(row.version));
    updateStatus(store, current, "BLOCKED", provenanceBlock, now);
    return { operation: "skill_evaluate", status: "BLOCKED", promotion_eligible: false, skill_id: row.skill_id, version: row.version, reason: provenanceBlock, limitations: extracted.blocked };
  }
  try {
    const cases = casesForSkill(store, row, extracted.episodes, composition?.exclusions);
    const report = evaluateExperienceSkills(cases, {
    corpusId: input.corpusId ?? `verified-experience:${row.skill_id}:v${row.version}`,
    corpusKind: "real_world",
    candidateCount: 1,
    thresholds: { minimumHeldOutCases: input.minimumHeldOutCases ?? 3, minimumHeldOutPrecision: input.minimumPrecision ?? 1 },
    });
    const evaluationId = `seval_${sha256Hex(canonicalJson({ skillId: row.skill_id, version: row.version, corpus: report.corpus_sha256 })).slice(0, 24)}`;
    boundedCount(store, "experience_skill_evaluations", SKILL_LIMITS.evaluations);
    store.db.prepare("INSERT OR IGNORE INTO experience_skill_evaluations(evaluation_id,skill_id,version,corpus_id,corpus_sha256,status,report_json,created_at) VALUES(?,?,?,?,?,?,?,?)").run(evaluationId, row.skill_id, row.version, report.corpus_id, report.corpus_sha256, report.status, canonicalJson(report), now);
    const latest = findSkill(store, row.skill_id, input.project, identity.root_key, Number(row.version));
    store.db.prepare("UPDATE experience_skill_procedures SET evaluation_json=?,updated_at=? WHERE skill_id=? AND version=?").run(canonicalJson(report), now, row.skill_id, row.version);
    const rejected = report.status === "FAIL" && report.metrics.held_out_cases >= (input.minimumHeldOutCases ?? 3) && report.metrics.failed_verified_cases >= 2;
    if (report.promotion_eligible) updateStatus(store, latest, "VERIFIED", "Independent held-out task runs matched the procedure and passed registered verification.", now);
    else if (rejected) updateStatus(store, latest, "REJECTED", "At least two independent held-out tasks failed after matching this procedure's observed actions.", now);
    else updateStatus(store, latest, "BLOCKED", report.status === "FAIL" ? "Evaluation found a failure or unsafe recommendation; one counterexample is retained for review and does not by itself reject the procedure." : extracted.blocked.join("; ") || "Held-out evidence is insufficient for promotion.", now);
    for (const episode of extracted.episodes) {
      const testCase = cases.find((item) => item.taskId === episode.taskId && item.taskFingerprint === episode.taskFingerprint);
      const role = testCase?.split === "held_out" ? "HELD_OUT" : testCase?.split === "tuning" ? "TUNING" : "BUILD";
      insertEvidence(store, latest, episode, comparableSkillFailure(latest, episode) ? "COUNTEREXAMPLE" : role, now);
    }
    return {
      operation: "skill_evaluate", status: report.promotion_eligible ? "VERIFIED" : rejected ? "REJECTED" : "BLOCKED",
      skill_id: row.skill_id, version: row.version, promotion_eligible: report.promotion_eligible, report,
      ...(composition === null ? {} : { composition_exclusions: {
        source_task_ids: composition.exclusions.taskIds.size,
        source_run_ids: composition.exclusions.runIds.size,
        source_task_fingerprints: composition.exclusions.fingerprints.size,
      } }),
      limitations: [...report.limitations, "Baseline versus candidate causal improvement is NOT_MEASURED; no saved command is executed by evaluation."],
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    try {
      const current = findSkill(store, row.skill_id, input.project, identity.root_key, Number(row.version));
      updateStatus(store, current, "BLOCKED", `evaluation failed before a verdict was recorded: ${reason}`, now);
    } catch {
      // Preserve the original error in the returned blocked result.
    }
    return { operation: "skill_evaluate", status: "BLOCKED", promotion_eligible: false, skill_id: row.skill_id, version: row.version, reason: `evaluation failed before a verdict was recorded: ${reason}` };
  }
}

export function recordExperienceSkillFeedback(store: ExperienceStore, input: { skillId: string; version: number; project: string; root: string; taskId?: string; runId?: string; application: unknown; outcome: unknown; sourceType: unknown; sourceRef: string; evidence?: string }): Record<string, unknown> {
  ensureSkillSchema(store);
  const identity = rootCheck(store, input.project, input.root);
  const row = findSkill(store, input.skillId, input.project, identity.root_key, input.version);
  if (!(EXPERIENCE_SKILL_APPLICATIONS as readonly unknown[]).includes(input.application)) throw new Error("application must be APPLIED, PARTIAL, REJECTED, or NOT_APPLICABLE");
  if (!(EXPERIENCE_SKILL_OUTCOMES as readonly unknown[]).includes(input.outcome)) throw new Error("outcome must be PASS, FAIL, UNVERIFIED, or NOT_APPLICABLE");
  if (!["user", "tool", "test", "model", "system"].includes(String(input.sourceType))) throw new Error("source type is not supported");
  const sourceRef = clean(input.sourceRef, 300);
  if (sourceRef === "") throw new Error("source_ref is required for idempotent feedback");
  const body = { skill_id: row.skill_id, version: row.version, project: input.project, root_key: identity.root_key, task_id: input.taskId ?? null, run_id: input.runId ?? null, application: input.application, outcome: input.outcome, source_type: input.sourceType, source_ref: sourceRef, evidence: clean(input.evidence, 1000) };
  const dedupe = sha256Hex(canonicalJson(body));
  const prior = store.db.prepare("SELECT feedback_id FROM experience_skill_feedback WHERE dedupe_key=?").get(dedupe) as { feedback_id?: unknown } | undefined;
  if (prior !== undefined) return { operation: "skill_feedback", status: "DUPLICATE", feedback_id: prior.feedback_id, deduplicated: true, evidence_level: "caller_reported", affects_verification: false };
  boundedCount(store, "experience_skill_feedback", SKILL_LIMITS.feedback);
  const feedbackId = `sfb_${sha256Hex(dedupe).slice(0, 24)}`;
  store.db.prepare("INSERT INTO experience_skill_feedback(feedback_id,skill_id,version,project,root_key,task_id,run_id,application,outcome,evidence_level,source_type,source_ref,evidence_json,dedupe_key,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(feedbackId, row.skill_id, row.version, input.project, identity.root_key, input.taskId ?? null, input.runId ?? null, input.application, input.outcome, "caller_reported", input.sourceType, sourceRef, canonicalJson({ evidence: body.evidence }), dedupe, isoTimestamp());
  return { operation: "skill_feedback", status: "RECORDED", feedback_id: feedbackId, deduplicated: false, evidence_level: "caller_reported", affects_verification: false, limitations: ["Caller feedback is retained as a claim; one report cannot promote or demote a VERIFIED procedure."] };
}

export function correctExperienceSkillFeedback(store: ExperienceStore, input: { skillId: string; version: number; project: string; root: string; taskId?: string; runId?: string; feedbackId: string; application: unknown; outcome: unknown; sourceType: unknown; sourceRef: string; reason: string; evidence?: string }): Record<string, unknown> {
  ensureSkillSchema(store);
  const identity = rootCheck(store, input.project, input.root);
  const row = findSkill(store, input.skillId, input.project, identity.root_key, input.version);
  const originalId = clean(input.feedbackId, 100);
  const reason = clean(input.reason, 500);
  if (originalId === "" || reason === "") throw new Error("feedback_id and correction reason are required");
  const original = store.db.prepare("SELECT feedback_id,skill_id,version FROM experience_skill_feedback WHERE feedback_id=? AND skill_id=? AND version=?").get(originalId, row.skill_id, row.version) as { feedback_id?: unknown } | undefined;
  if (original === undefined) throw new Error("feedback to correct was not found for this skill version");
  const prior = store.db.prepare("SELECT replacement_feedback_id,reason FROM experience_skill_feedback_corrections WHERE feedback_id=?").get(originalId) as { replacement_feedback_id?: unknown; reason?: unknown } | undefined;
  if (prior !== undefined) return { operation: "skill_feedback_correct", status: "DUPLICATE", feedback_id: originalId, replacement_feedback_id: prior.replacement_feedback_id, reason: prior.reason, deduplicated: true };

  store.db.exec("BEGIN IMMEDIATE");
  try {
    const replacement = recordExperienceSkillFeedback(store, {
      skillId: row.skill_id, version: Number(row.version), project: input.project, root: input.root,
      taskId: input.taskId, runId: input.runId,
      application: input.application, outcome: input.outcome, sourceType: input.sourceType,
      sourceRef: input.sourceRef, evidence: input.evidence,
    });
    const replacementId = String(replacement.feedback_id ?? "");
    if (replacementId === "" || replacementId === originalId) throw new Error("feedback correction did not create a distinct replacement event");
    store.db.prepare("INSERT INTO experience_skill_feedback_corrections(feedback_id,replacement_feedback_id,reason,created_at) VALUES(?,?,?,?)")
      .run(originalId, replacementId, reason, isoTimestamp());
    store.db.exec("COMMIT");
    return { operation: "skill_feedback_correct", status: "CORRECTED", feedback_id: originalId, replacement_feedback_id: replacementId, reason, original_preserved: true };
  } catch (error) {
    try { store.db.exec("ROLLBACK"); } catch { /* preserve original */ }
    throw error;
  }
}

function conflictConstraints(left: string[], right: string[]): string[] {
  const normalize = (value: string): string => value.trim().toLowerCase().replace(/^not\s+/u, "!").replace(/\s+/gu, " ");
  const a = new Set(left.map(normalize));
  const b = new Set(right.map(normalize));
  const conflicts: string[] = [];
  for (const item of a) {
    const positive = item.startsWith("!") ? item.slice(1) : item;
    const negative = item.startsWith("!") ? item : `!${item}`;
    if (b.has(positive) || b.has(negative)) conflicts.push(item);
  }
  return conflicts;
}

function compositionInvariantCheck(parts: SkillRow[]): { checked: string[]; conflicts: string[] } {
  // Composition itself is advisory and does not execute a procedure. Still consult
  // the current confirmed catalog and fail closed on explicit invariant violations
  // or references that cannot be resolved in this checkout.
  const checked = ENGINEERING_INVARIANTS.filter((item) => item.status === "CONFIRMED").map((item) => item.id);
  const text = parts.flatMap((part) => [
    part.task_class,
    ...parseJson<string[]>(part.trigger_tokens_json, []),
    ...parseJson<string[]>(part.preconditions_json, []),
    ...parseJson<string[]>(part.expected_results_json, []),
    ...parseJson<string[]>(part.stop_signals_json, []),
    ...parseJson<string[]>(part.expected_checks_json, []),
    ...parseJson<string[]>(part.constraints_json, []),
    ...parseJson<SkillStep[]>(part.steps_json, []).flatMap((step) => [step.action, step.tool]),
  ]).join(" ");
  const normalized = text.toLowerCase();
  const conflicts: string[] = [];
  for (const match of text.matchAll(/\bBBDB-[A-Z0-9-]+\b/gu)) {
    const id = match[0];
    const invariant = ENGINEERING_INVARIANTS.find((item) => item.id === id);
    const start = Math.max(0, (match.index ?? 0) - 48);
    const context = normalized.slice(start, (match.index ?? 0) + id.length + 48);
    if (invariant === undefined) conflicts.push(`${id}:unknown_confirmed_invariant`);
    else if (/\b(?:violate|violates|violating|bypass|bypasses|ignore|ignores|disable|disables|skip|skips|break|breaks|conflict(?:s|ing)?|without)\b/u.test(context)) conflicts.push(`${id}:explicit_violation`);
  }
  return { checked, conflicts: [...new Set(conflicts)] };
}

export function composeExperienceSkills(store: ExperienceStore, input: { skillIds: string[]; project: string; root: string; now?: Date }): Record<string, unknown> {
  ensureSkillSchema(store);
  const identity = rootCheck(store, input.project, input.root);
  const ids = [...new Set(input.skillIds)];
  if (ids.length < 2 || ids.length > 4) throw new Error("composition requires two through four distinct skill ids");
  const parts = ids.map((skillId) => findSkill(store, skillId, input.project, identity.root_key));
  if (parts.some((part) => !["CANDIDATE", "VERIFIED"].includes(part.status))) throw new Error("only current candidate or verified procedures can be composed");
  const invalidVerified = parts.map((part) => part.status === "VERIFIED" ? verifiedProcedureEligibility(store, part) : { eligible: true }).find((item) => !item.eligible);
  if (invalidVerified !== undefined) return { operation: "skill_compose", status: "BLOCKED", reason: invalidVerified.reason ?? "verified source procedure is not eligible" };
  if (parts.some((part) => part.map_revision !== identity.map_revision)) throw new Error("composition source procedure is stale for the current Codebase Map");
  const constraints = parts.flatMap((part) => parseJson<string[]>(part.constraints_json, []));
  const conflicts: string[] = [];
  for (let i = 0; i < constraints.length; i += 1) {
    for (let j = i + 1; j < constraints.length; j += 1) conflicts.push(...conflictConstraints([constraints[i]!], [constraints[j]!]).map((item) => `${item}:${j}`));
  }
  if (conflicts.length > 0) return { operation: "skill_compose", status: "BLOCKED", reason: "source constraints conflict", conflicts: [...new Set(conflicts)] };
  const invariantCheck = compositionInvariantCheck(parts);
  if (invariantCheck.conflicts.length > 0) return {
    operation: "skill_compose", status: "BLOCKED", reason: "composition conflicts with the current Engineering Invariants catalog",
    conflicts: invariantCheck.conflicts, checked_invariants: invariantCheck.checked,
  };
  const globalPreconditions = new Set([
    "Project and root scope must match exactly.",
    "The Codebase Map must be current and match the recorded map revision.",
    "The task must match every trigger token.",
  ]);
  const normalize = (value: string): string => value.trim().toLowerCase().replace(/\s+/gu, " ");
  for (let index = 1; index < parts.length; index += 1) {
    const prerequisites = parseJson<string[]>(parts[index]!.preconditions_json, []).filter((item) => !globalPreconditions.has(item));
    if (prerequisites.length === 0) return { operation: "skill_compose", status: "BLOCKED", reason: "the ordered procedures have no explicit result-to-precondition dependency", step: index };
    const priorResults = new Set(parts.slice(0, index).flatMap((part) => parseJson<string[]>(part.expected_results_json, []).map(normalize)));
    const unmatched = prerequisites.filter((item) => !priorResults.has(normalize(item)));
    if (unmatched.length > 0) return { operation: "skill_compose", status: "BLOCKED", reason: "a later procedure precondition is not produced by an earlier procedure", step: index, unmatched_preconditions: unmatched };
  }
  const triggers = [...new Set(parts.flatMap((part) => parseJson<string[]>(part.trigger_tokens_json, [])))].sort();
  if (parts.some((part) => parseJson<string[]>(part.trigger_tokens_json, []).length === 0)) return { operation: "skill_compose", status: "BLOCKED", reason: "every source procedure must have explicit task conditions" };
  let position = 0;
  const steps = parts.flatMap((part) => parseJson<SkillStep[]>(part.steps_json, []).map((step) => ({ ...step, position: position++, source_skill_id: part.skill_id, source_version: part.version })));
  const sourceRefs = parts.map((part) => ({ skill_id: part.skill_id, version: Number(part.version), status: part.status }));
  const compositionIdentity = sourceRefs.map(({ skill_id, version }) => ({ skill_id, version }));
  const skillId = `skill_${sha256Hex(canonicalJson({ project: input.project, root: identity.root_key, composition: compositionIdentity })).slice(0, 24)}`;
  const current = latestSkill(store, skillId, input.project, identity.root_key);
  if (current !== undefined) return { operation: "skill_compose", status: "DUPLICATE", skill: rowToSkill(current), deduplicated: true };
  boundedCount(store, "experience_skill_procedures", SKILL_LIMITS.procedures);
  const now = isoTimestamp(input.now ?? new Date());
  const preconditions = [...new Set(parts.flatMap((part) => parseJson<string[]>(part.preconditions_json, [])))];
  const expected = [...new Set(parts.flatMap((part) => parseJson<string[]>(part.expected_results_json, [])))];
  const stops = [...new Set(parts.flatMap((part) => parseJson<string[]>(part.stop_signals_json, [])))];
  const checks = [...new Set(parts.flatMap((part) => parseJson<string[]>(part.expected_checks_json, [])))];
  store.db.prepare(`INSERT INTO experience_skill_procedures(
    skill_id,version,project,root_key,procedure_kind,task_class,status,trigger_tokens_json,preconditions_json,steps_json,
    expected_results_json,stop_signals_json,expected_checks_json,constraints_json,source_refs_json,build_task_ids_json,
    build_fingerprints_json,map_revision,confidence_json,evaluation_json,status_reason,supersedes_version,verified_at,created_at,updated_at
  ) VALUES(?,1,?,?, 'COMPOSITE',?,'CANDIDATE',?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,NULL,NULL,?,?)`).run(
    skillId, input.project, identity.root_key, triggers.join(" "), canonicalJson(triggers), canonicalJson(preconditions), canonicalJson(steps), canonicalJson(expected), canonicalJson(stops), canonicalJson(checks), canonicalJson(constraints), canonicalJson(sourceRefs), canonicalJson([]), canonicalJson([]), identity.map_revision, canonicalJson({ inherited_verification: false, sources: sourceRefs, checked_invariants: invariantCheck.checked, explanation: "Composition is a new procedure with no inherited held-out evidence." }), now, now,
  );
  const created = latestSkill(store, skillId, input.project, identity.root_key);
  if (created === undefined) throw new Error("composed procedure was not readable");
  addHistory(store, skillId, 1, "OBSERVED", "CANDIDATE", "Composition requires independent evidence and evaluation.", now);
  for (const part of parts) {
    const ref = `composition:${part.skill_id}:v${part.version}`;
    const id = evidenceId(skillId, 1, ref, "COMPOSITION_SOURCE");
    store.db.prepare("INSERT OR IGNORE INTO experience_skill_evidence(skill_id,version,evidence_id,evidence_role,project,root_key,task_id,task_fingerprint,outcome,provenance_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(skillId, 1, id, "COMPOSITION_SOURCE", input.project, identity.root_key, null, null, "NOT_APPLICABLE", canonicalJson({ source_skill_id: part.skill_id, source_version: Number(part.version), inherited_evidence: false }), now);
  }
  return { operation: "skill_compose", status: "CANDIDATE", skill: rowToSkill(created), parts: sourceRefs, checked_invariants: invariantCheck.checked, assumptions: ["Parts use the same current project/root Codebase Map.", "Execution order follows the supplied skill_ids order.", "The current confirmed Engineering Invariants catalog was checked; explicit violation markers block composition.", "No verification status or effectiveness evidence was inherited."], conflicts: [] };
}

export function deprecateExperienceSkill(store: ExperienceStore, input: { skillId: string; version?: number; project: string; root: string; reason: string; now?: Date }): Record<string, unknown> {
  ensureSkillSchema(store);
  const identity = rootCheck(store, input.project, input.root);
  const row = findSkill(store, input.skillId, input.project, identity.root_key, input.version);
  const reason = clean(input.reason, 500);
  if (reason === "") throw new Error("reason is required");
  updateStatus(store, row, "DEPRECATED", reason, isoTimestamp(input.now ?? new Date()));
  return { operation: "skill_deprecate", status: "DEPRECATED", skill_id: row.skill_id, version: row.version, reason };
}

export function experienceSkillStats(store: ExperienceStore, project?: string): Record<string, unknown> {
  ensureSkillSchema(store);
  const where = project === undefined ? "" : " WHERE project=?";
  const args = project === undefined ? [] : [project];
  const counts = store.db.prepare(`SELECT status,COUNT(*) AS n FROM experience_skill_procedures${where} GROUP BY status ORDER BY status`).all(...args) as Array<{ status: string; n: number }>;
  const evidence = Number((store.db.prepare(`SELECT COUNT(*) AS n FROM experience_skill_evidence${project === undefined ? "" : " WHERE project=?"}`).get(...args) as { n: number }).n);
  const feedbackSql = project === undefined
    ? "SELECT COUNT(*) AS n FROM experience_skill_feedback f LEFT JOIN experience_skill_feedback_corrections c ON c.feedback_id=f.feedback_id WHERE c.feedback_id IS NULL"
    : "SELECT COUNT(*) AS n FROM experience_skill_feedback f LEFT JOIN experience_skill_feedback_corrections c ON c.feedback_id=f.feedback_id WHERE f.project=? AND c.feedback_id IS NULL";
  const feedback = Number((store.db.prepare(feedbackSql).get(...args) as { n: number }).n);
  const evaluations = Number((store.db.prepare(`SELECT COUNT(*) AS n FROM experience_skill_evaluations${project === undefined ? "" : " WHERE skill_id IN (SELECT skill_id FROM experience_skill_procedures WHERE project=?)"}`).get(...args) as { n: number }).n);
  return { schema_version: EXPERIENCE_SKILL_SCHEMA_VERSION, project: project ?? null, procedures_by_status: Object.fromEntries(counts.map((row) => [row.status, Number(row.n)])), evidence_refs: evidence, feedback: feedback, evaluations, row_limits: SKILL_LIMITS, limitations: ["Counters use the separate Experience Store; they do not measure model tokens, provider cost, or causal time savings."] };
}
