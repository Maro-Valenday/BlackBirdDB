/** Outcome measurements derived from AI Panic state and execution events. */
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";

import {
  EXECUTION_EVENT_SCHEMA_VERSION,
  EXECUTION_EVENT_TYPES,
  type ExecutionEventType,
} from "./evidence-ledger.ts";
import { canonicalJson, sha256Hex } from "./text.ts";

export const OUTCOME_ANALYTICS_SCHEMA_VERSION = 2;

interface ExecutionRow {
  evidence_id: string;
  project: string;
  plan_id: string | null;
  task_id: string | null;
  revision: number;
  event_type: ExecutionEventType;
  category: string;
  origin: string;
  status: string;
  occurred_at: string;
  attempt: number | null;
  result: Record<string, unknown>;
}

interface PlanRow {
  plan_id: string;
  status: string;
  revision: number;
  created_at: string;
  updated_at: string;
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string") return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

function durationMs(start: string | undefined, end: string | undefined): number | null {
  if (start === undefined || end === undefined) return null;
  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  const value = endMs - startMs;
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  return Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(3));
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : Number((numerator / denominator).toFixed(4));
}

function scopedWhere(project?: string, planId?: string): { sql: string; args: unknown[] } {
  const conditions: string[] = [];
  const args: unknown[] = [];
  if (project !== undefined) { conditions.push("project=?"); args.push(project); }
  if (planId !== undefined) { conditions.push("plan_id=?"); args.push(planId); }
  return { sql: conditions.length === 0 ? "" : ` WHERE ${conditions.join(" AND ")}`, args };
}

function readPlans(db: DatabaseSyncType, project?: string, planId?: string): PlanRow[] {
  const scope = scopedWhere(project, planId);
  return db.prepare(`SELECT plan_id,status,revision,created_at,updated_at FROM ai_panic_plans${scope.sql} ORDER BY created_at,plan_id`).all(...scope.args) as PlanRow[];
}

function readExecutionEvents(db: DatabaseSyncType, project?: string, planId?: string): ExecutionRow[] {
  const scope = scopedWhere(project, planId);
  const conditions = ["event_schema_version=?", `event_type IN (${EXECUTION_EVENT_TYPES.map(() => "?").join(",")})`];
  const args: unknown[] = [EXECUTION_EVENT_SCHEMA_VERSION, ...EXECUTION_EVENT_TYPES];
  if (scope.sql !== "") {
    conditions.push(scope.sql.slice(" WHERE ".length));
    args.push(...scope.args);
  }
  const rows = db.prepare(`SELECT evidence_id,project,plan_id,task_id,revision,event_type,category,origin,status,occurred_at,attempt,result_json FROM ai_panic_evidence WHERE ${conditions.join(" AND ")} ORDER BY occurred_at,evidence_id`).all(...args) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    evidence_id: String(row.evidence_id),
    project: String(row.project),
    plan_id: row.plan_id === null ? null : String(row.plan_id),
    task_id: row.task_id === null ? null : String(row.task_id),
    revision: Number(row.revision),
    event_type: String(row.event_type) as ExecutionEventType,
    category: String(row.category),
    origin: String(row.origin),
    status: String(row.status),
    occurred_at: String(row.occurred_at),
    attempt: row.attempt === null || row.attempt === undefined ? null : Number(row.attempt),
    result: parseJson<Record<string, unknown>>(row.result_json, {}),
  }));
}

function finiteMetric(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function eventCount(events: ExecutionRow[], eventType: ExecutionEventType): number {
  return events.filter((event) => event.event_type === eventType).length;
}

function distinctTaskCount(events: ExecutionRow[], eventType: ExecutionEventType): number {
  return new Set(events.filter((event) => event.event_type === eventType && event.task_id !== null).map((event) => event.task_id as string)).size;
}

function queueWaits(events: ExecutionRow[]): number[] {
  const ready = new Map<string, ExecutionRow[]>();
  const waits: number[] = [];
  for (const event of events) {
    if (event.task_id === null) continue;
    if (event.event_type === "TASK_READY") {
      const entries = ready.get(event.task_id) ?? [];
      entries.push(event);
      ready.set(event.task_id, entries);
      continue;
    }
    if (event.event_type !== "TASK_CLAIMED") continue;
    const entries = ready.get(event.task_id) ?? [];
    const prior = entries.pop();
    if (prior !== undefined) {
      const wait = durationMs(prior.occurred_at, event.occurred_at);
      if (wait !== null) waits.push(wait);
    }
  }
  return waits;
}

function planLifecycleDurations(events: ExecutionRow[]): number[] {
  const starts = new Map<string, string>();
  const durations: number[] = [];
  for (const event of events) {
    if (event.plan_id === null) continue;
    if (event.event_type === "PLAN_CREATED" && !starts.has(event.plan_id)) starts.set(event.plan_id, event.occurred_at);
    if (event.event_type === "PLAN_FINALIZED") {
      const value = durationMs(starts.get(event.plan_id), event.occurred_at);
      if (value !== null) durations.push(value);
    }
  }
  return durations;
}

function currentIndependentPasses(events: ExecutionRow[], plans: PlanRow[]): { numerator: number; denominator: number } {
  const revisions = new Map(plans.map((plan) => [plan.plan_id, plan.revision]));
  const verdictPlans = new Set<string>();
  const passPlans = new Set<string>();
  for (const event of events) {
    if (event.event_type !== "VERDICT_RECORDED" || event.plan_id === null || event.status !== "ACTIVE") continue;
    if (revisions.get(event.plan_id) !== event.revision) continue;
    verdictPlans.add(event.plan_id);
    if (event.result.verdict === "PASS") passPlans.add(event.plan_id);
  }
  return { numerator: passPlans.size, denominator: verdictPlans.size };
}

/**
 * Build a reproducible report from rows that BBDB actually received. Receipt
 * timestamps measure BBDB control-plane transitions; external execution time
 * is reported only when the caller supplied a bounded duration metric, and is
 * never inferred from the gap between two client messages.
 */
export function outcomeStats(db: DatabaseSyncType, project?: string, planId?: string): Record<string, unknown> {
  const plans = readPlans(db, project, planId);
  const events = readExecutionEvents(db, project, planId);
  const planScope = scopedWhere(project, planId);
  const taskArgs = planScope.args;
  const planIds = `SELECT plan_id FROM ai_panic_plans${planScope.sql}`;
  const tasks = Number((db.prepare(`SELECT COUNT(*) AS n FROM ai_panic_tasks WHERE plan_id IN (${planIds})`).get(...taskArgs) as { n: number }).n);
  const contextScope = scopedWhere(project, planId);
  const contextPackages = Number((db.prepare(`SELECT COUNT(*) AS n FROM ai_panic_context_packages${contextScope.sql}`).get(...contextScope.args) as { n: number }).n);
  const contextBytes = contextPackages === 0 ? null : Number((db.prepare(`SELECT COALESCE(SUM(payload_bytes),0) AS n FROM ai_panic_context_packages${contextScope.sql}`).get(...contextScope.args) as { n: number }).n);
  const evidenceScope = scopedWhere(project, planId);
  const evidenceCount = Number((db.prepare(`SELECT COUNT(*) AS n FROM ai_panic_evidence${evidenceScope.sql}`).get(...evidenceScope.args) as { n: number }).n);
  const allEvidenceCategories = db.prepare(`SELECT category,COUNT(*) AS n FROM ai_panic_evidence${evidenceScope.sql} GROUP BY category`).all(...evidenceScope.args) as Array<{ category: string; n: number }>;
  const invalidationPredicate = evidenceScope.sql === "" ? " WHERE status IN ('SUPERSEDED','CONTESTED')" : `${evidenceScope.sql} AND status IN ('SUPERSEDED','CONTESTED')`;
  const invalidatedEvidence = Number((db.prepare(`SELECT COUNT(*) AS n FROM ai_panic_evidence${invalidationPredicate}`).get(...evidenceScope.args) as { n: number }).n);

  const completedTasks = distinctTaskCount(events, "TASK_COMPLETED");
  const blockedTasks = distinctTaskCount(events, "TASK_BLOCKED");
  const failedTasks = distinctTaskCount(events, "TASK_FAILED");
  const reworkedTasks = new Set(events.filter((event) => event.event_type === "TASK_STARTED" && event.result.rework === true && event.task_id !== null).map((event) => event.task_id as string)).size;
  const retryCount = eventCount(events, "TASK_RETRY_SCHEDULED");
  const queueWait = queueWaits(events);
  const planDurations = planLifecycleDurations(events);
  const callerDurations = events.map((event) => event.event_type === "RESULT_SUBMITTED" ? finiteMetric(event.result.duration_ms) : null).filter((value): value is number => value !== null);
  const registeredDurations = events.map((event) => event.event_type === "TEST_RUN_OBSERVED" ? finiteMetric(event.result.duration_ms) : null).filter((value): value is number => value !== null);
  const currentPass = currentIndependentPasses(events, plans);
  const eventByCategory = (category: string): number => events.filter((event) => event.category === category).length;
  const hasExecutionSample = events.length > 0;
  const hasTaskObservation = events.some((event) => ["TASK_CLAIMED", "TASK_STARTED", "TASK_PROGRESS", "TASK_BLOCKED", "TASK_FAILED", "TASK_RETRY_SCHEDULED", "TASK_COMPLETED", "RESULT_SUBMITTED"].includes(event.event_type));
  const acceptedPlans = plans.filter((plan) => plan.status === "ACCEPTED").length;
  const metrics = {
    plan_duration_ms_mean: mean(planDurations),
    plan_duration_sample: planDurations.length,
    queue_wait_ms_mean: mean(queueWait),
    queue_wait_sample: queueWait.length,
    dependency_wait_ms: mean(queueWait),
    caller_reported_execution_duration_ms_mean: mean(callerDurations),
    caller_reported_execution_duration_sample: callerDurations.length,
    registered_test_duration_ms_mean: mean(registeredDurations),
    registered_test_duration_sample: registeredDurations.length,
    bbdb_recording_latency_ms: null,
    executor_latency_ms: null,
    integration_time_ms: null,
    task_completion_rate: hasTaskObservation ? ratio(completedTasks, tasks) : null,
    blocked_task_rate: hasTaskObservation ? ratio(blockedTasks, tasks) : null,
    failed_task_rate: hasTaskObservation ? ratio(failedTasks, tasks) : null,
    rework_rate: hasTaskObservation ? ratio(reworkedTasks, tasks) : null,
    retry_count: hasExecutionSample ? retryCount : null,
    retry_rate: hasTaskObservation ? ratio(retryCount, tasks) : null,
    returned_for_rework_count: hasExecutionSample ? reworkedTasks : null,
    independent_pass_rate: ratio(currentPass.numerator, currentPass.denominator),
    current_independent_pass_plans: currentPass.numerator,
    current_independent_verdict_plans: currentPass.denominator,
    invalidated_evidence_count: evidenceCount === 0 ? null : invalidatedEvidence,
    revision_invalidation_count: hasExecutionSample ? eventCount(events, "REVISION_INVALIDATED") : null,
    resource_conflict_count: hasExecutionSample ? eventCount(events, "RESOURCE_CONFLICT") : null,
    context_package_bytes: contextBytes,
    context_package_count: contextPackages,
    evidence_count: evidenceCount,
    execution_event_count: events.length,
    claimed_event_count: eventByCategory("CLAIMED"),
    observed_event_count: eventByCategory("OBSERVED"),
    independent_event_count: eventByCategory("INDEPENDENT_VERDICT"),
    test_run_reported_count: eventCount(events, "TEST_RUN_REPORTED"),
    test_run_observed_count: eventCount(events, "TEST_RUN_OBSERVED"),
    observed_execution_duration_ms: null,
    provider_tokens: null,
    provider_cost: null,
  };
  const report = {
    schema_version: OUTCOME_ANALYTICS_SCHEMA_VERSION,
    status: plans.length === 0 && events.length === 0 ? "N/A" : "MEASURED",
    project: project ?? null,
    plan_id: planId ?? null,
    sample: {
      plans: plans.length,
      tasks,
      accepted_plans: acceptedPlans,
      execution_events: events.length,
      plans_with_completed_lifecycle: planDurations.length,
      time_window: events.length === 0 ? null : { from: events[0]?.occurred_at ?? null, to: events.at(-1)?.occurred_at ?? null },
    },
    metrics,
    evidence_categories: Object.fromEntries(allEvidenceCategories.map((row) => [row.category, Number(row.n)])),
    execution_categories: Object.fromEntries([...new Set(events.map((event) => event.category))].sort().map((category) => [category, eventByCategory(category)])),
    event_types: Object.fromEntries(EXECUTION_EVENT_TYPES.map((type) => [type, eventCount(events, type)])),
    strategy_inputs: { conflict_rate: eventCount(events, "TASK_CLAIMED") === 0 ? null : ratio(eventCount(events, "RESOURCE_CONFLICT"), eventCount(events, "TASK_CLAIMED")), parallelism: null, source: events.length === 0 ? "N/A without execution events" : "execution event ledger" },
    sources: ["ai_panic_plans", "ai_panic_tasks", "ai_panic_context_packages", "ai_panic_evidence.execution_events"],
    completeness: {
      task_transitions_observed: hasTaskObservation,
      plan_finalization_observed: planDurations.length > 0,
      independent_verdict_observed: currentPass.denominator > 0,
      test_runner_observed: registeredDurations.length > 0 || eventCount(events, "TEST_RUN_OBSERVED") > 0,
    },
    limitations: [
      "Null metrics are N/A because the required observation is absent; they are not zero.",
      "BBDB receipt timestamps measure control-plane transitions. External agent duration is reported only from bounded caller or registered-mechanism metadata.",
      "Caller-reported tests remain CLAIMED and do not count as TEST_RUN_OBSERVED or an independent verdict.",
      "The report is scoped to the selected project and plan; it does not measure provider billing, model tokens, human time or unobserved client actions.",
    ],
  };
  return { ...report, report_id: `outcome_${sha256Hex(canonicalJson({ project, planId, sample: report.sample, metrics, event_types: report.event_types })).slice(0, 24)}` };
}
