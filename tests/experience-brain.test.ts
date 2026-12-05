import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import test from "node:test";

import { ensureEvidenceSchema } from "../src/core/evidence-ledger.ts";
import {
  EXPERIENCE_BRAIN_MAX_UPDATE_DELTA,
  EXPERIENCE_BRAIN_STRATEGIES,
  ensureExperienceBrainSchema,
  extractExperienceBrainFeatures,
  formatExperienceBrainContext,
  inspectExperienceBrainPolicy as inspectBrainPolicy,
  recommendExperienceStrategy as recommendBrainStrategy,
  recordExperienceBrainObservation,
  recordExperienceBrainOutcome as recordBrainOutcome,
  resetExperienceBrainOutcomeCandidate as resetBrainCandidate,
  rollbackExperienceBrainPolicy as rollbackBrainPolicy,
} from "../src/core/experience-brain.ts";
import { openExperienceStore } from "../src/core/experience.ts";
import { migrate, openStore } from "../src/core/store.ts";

const T0 = new Date("2025-01-01T00:00:00.000Z");
const REVISION = "17";
const policyStores = new WeakMap<ReturnType<typeof openExperienceStore>, ReturnType<typeof openStore>>();

function withPolicyDb<T extends { db?: ReturnType<typeof openStore>["db"]; policyDb?: ReturnType<typeof openStore>["db"] }>(input: T, store?: ReturnType<typeof openExperienceStore>): T {
  const policyStore = store === undefined ? undefined : policyStores.get(store);
  const db = input.policyDb ?? input.db ?? policyStore?.db;
  return { ...input, ...(input.db === undefined && db !== undefined ? { db } : {}), ...(input.policyDb === undefined && db !== undefined ? { policyDb: db } : {}) };
}

function recommendExperienceStrategy(input: Parameters<typeof recommendBrainStrategy>[0], store?: Parameters<typeof recommendBrainStrategy>[1]) {
  return recommendBrainStrategy(withPolicyDb(input, store), store);
}

function recordExperienceBrainOutcome(input: Parameters<typeof recordBrainOutcome>[0], store?: Parameters<typeof recordBrainOutcome>[1]) {
  return recordBrainOutcome(withPolicyDb(input, store), store);
}

function inspectExperienceBrainPolicy(input: Parameters<typeof inspectBrainPolicy>[0], store?: Parameters<typeof inspectBrainPolicy>[1]) {
  return inspectBrainPolicy(withPolicyDb(input, store), store);
}

function rollbackExperienceBrainPolicy(input: Parameters<typeof rollbackBrainPolicy>[0], store?: Parameters<typeof rollbackBrainPolicy>[1]) {
  return rollbackBrainPolicy(withPolicyDb(input, store), store);
}

function fixture(label: string) {
  const base = mkdtempSync(join(tmpdir(), `bbdb-brain-${label}-`));
  const root = join(base, "project");
  const store = openExperienceStore({ root, path: join(base, "experience.sqlite") });
  const policyStore = openStore({ path: join(base, "blackbird.db"), schemaCheck: "skip" });
  migrate(policyStore.db);
  policyStores.set(store, policyStore);
  ensureEvidenceSchema(store.db);
  return { base, root, store, policyStore, project: `brain-${label}` };
}

function close(fx: ReturnType<typeof fixture>): void {
  fx.store.close();
  fx.policyStore.close();
  rmSync(fx.base, { recursive: true, force: true });
}

function seedTrustedEvidence(
  fx: ReturnType<typeof fixture>,
  input: { id: string; outcome: "PASS" | "FAIL"; project?: string; revision?: number; sourceRevision?: string | null; at?: Date; taskId?: string; planId?: string; correlationId?: string | null; actionRef?: string },
): string {
  const project = input.project ?? fx.project;
  const revision = input.revision ?? Number(REVISION);
  const at = (input.at ?? T0).toISOString();
  const hash = `hash-${input.id}`;
  fx.store.db.prepare(`INSERT INTO ai_panic_evidence(
    evidence_id,project,plan_id,task_id,revision,event_schema_version,event_type,category,source,source_revision,occurred_at,
    criteria_json,checks_json,files_json,symbols_json,command,result_json,status,previous_id,invalidation_reason,evidence_hash,
    dedupe_key,origin,actor_id,attempt,correlation_id
  ) VALUES(?,?,?,?,?,1,'TEST_RUN_OBSERVED','TEST_RESULT','synthetic-registered-test',?,?, '[]','[]','[]','[]',NULL,?,'ACTIVE',NULL,NULL,?,?, 'REGISTERED_MECHANISM',NULL,NULL,?)`)
    .run(input.id, project, input.planId ?? null, input.taskId ?? null, revision, input.sourceRevision === undefined ? REVISION : input.sourceRevision, at, JSON.stringify({ status: input.outcome, tool_use_id: input.actionRef ?? `tool-${input.id}` }), hash, `dedupe-${input.id}`, input.correlationId ?? null);
  return input.id;
}

function seedAiPanicPlanEvidence(
  fx: ReturnType<typeof fixture>,
  input: { id: string; planId: string; taskId: string; eventType: "TASK_VERIFIED" | "TASK_VERIFICATION_FAILED" | "VERDICT_RECORDED"; category: string; origin: string; sourceRevision: string; result: Record<string, unknown>; evidenceRevision?: number; planRevision?: number },
): string {
  const revision = input.evidenceRevision ?? Number(REVISION);
  fx.store.db.exec("CREATE TABLE IF NOT EXISTS ai_panic_plans (plan_id TEXT PRIMARY KEY, project TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL)");
  fx.store.db.exec("CREATE TABLE IF NOT EXISTS ai_panic_gates (plan_id TEXT PRIMARY KEY, status TEXT NOT NULL, plan_revision INTEGER NOT NULL, result_version TEXT NOT NULL)");
  fx.store.db.prepare("INSERT OR REPLACE INTO ai_panic_plans(plan_id,project,status,revision) VALUES(?,?,?,?)").run(input.planId, fx.project, "ACTIVE", input.planRevision ?? revision);
  if (input.eventType === "VERDICT_RECORDED") {
    const verdict = String(input.result.verdict ?? "");
    const resultVersion = String(input.result.result_version ?? "");
    fx.store.db.prepare("INSERT OR REPLACE INTO ai_panic_gates(plan_id,status,plan_revision,result_version) VALUES(?,?,?,?)")
      .run(input.planId, verdict, revision, resultVersion);
  }
  const at = T0.toISOString();
  fx.store.db.prepare(`INSERT INTO ai_panic_evidence(
    evidence_id,project,plan_id,task_id,revision,event_schema_version,event_type,category,source,source_revision,occurred_at,
    criteria_json,checks_json,files_json,symbols_json,command,result_json,status,previous_id,invalidation_reason,evidence_hash,
    dedupe_key,origin,actor_id,attempt,correlation_id
  ) VALUES(?,?,?,?,?,1,?,?,?,?,?,'[]','[]','[]','[]',NULL,?,'ACTIVE',NULL,NULL,?,?,?,NULL,0,?)`)
    .run(input.id, fx.project, input.planId, input.taskId, revision, input.eventType, input.category, "synthetic-ai-panic", input.sourceRevision, at, JSON.stringify({ ...input.result, dispatch_id: input.result.dispatch_id ?? `dispatch-${input.taskId}` }), `hash-${input.id}`, `dedupe-${input.id}`, input.origin, `task:${input.taskId}`);
  return input.id;
}

function issueRecommendation(
  fx: ReturnType<typeof fixture>,
  input: { task: string; project?: string; root?: string; scope?: "GLOBAL" | "PROJECT"; revision?: string; at?: Date; task_id?: string; plan_id?: string; investigation_id?: string; agent_id?: string },
) {
  return recommendExperienceStrategy({
    task: input.task,
    project: input.project ?? fx.project,
    root: input.root ?? fx.root,
    scope: input.scope ?? "PROJECT",
    currentRevision: input.revision ?? REVISION,
    task_id: input.task_id,
    plan_id: input.plan_id,
    investigation_id: input.investigation_id,
    agent_id: input.agent_id,
    now: input.at ?? T0,
    db: fx.policyStore.db,
    policyDb: fx.policyStore.db,
  }, fx.store);
}

function recordStructuredAction(
  fx: ReturnType<typeof fixture>,
  input: { id: string; task: string; project: string; root: string; task_id: string; plan_id?: string; investigation_id?: string; scope?: "GLOBAL" | "PROJECT"; strategy: string; recommendation_id: string; revision?: string; executionRefs?: string[] },
): string {
  const result = recordExperienceBrainObservation({
    task: input.task,
    project: input.project,
    root: input.root,
    scope: input.scope ?? "PROJECT",
    task_id: input.task_id,
    ...(input.plan_id === undefined ? {} : { plan_id: input.plan_id }),
    investigation_id: input.investigation_id ?? `investigation-${input.id.replace(/-action$/u, "")}`,
    recommendation_id: input.recommendation_id,
    currentRevision: input.revision ?? REVISION,
    actions: [{ kind: "STRUCTURED_EXECUTION", strategy: input.strategy, tool_use_id: `tool-${input.id}`, ...(input.executionRefs === undefined ? {} : { execution_refs: input.executionRefs }), source_event_id: `event-${input.id}`, provenance: { source: "execution_bridge", trusted_interface: true } }],
    provenance: { source: "execution_bridge", trusted_interface: true },
    db: fx.policyStore.db,
    policyDb: fx.policyStore.db,
  });
  const storedTrace = fx.policyStore.db.prepare("SELECT recommendation_id,scope,project,root_key,session_id,turn_id,task_id,plan_id,investigation_id,agent_id FROM experience_brain_decision_traces WHERE recommendation_id=?")
    .get(input.recommendation_id) as Record<string, unknown> | undefined;
  assert.ok(["RECORDED", "DUPLICATE"].includes(String(result.status)), `unexpected action trace result: ${JSON.stringify({ result, input, storedTrace })}`);
  assert.ok(storedTrace);
  const trace = fx.policyStore.db.prepare("SELECT trace_id FROM experience_brain_decision_traces WHERE recommendation_id=?")
    .get(input.recommendation_id) as { trace_id?: unknown } | undefined;
  assert.ok(trace?.trace_id);
  return String(trace.trace_id);
}

function recordVerified(
  fx: ReturnType<typeof fixture>,
  input: {
    id: string;
    task: string;
    outcome: "PASS" | "FAIL";
    investigation_id?: string;
    strategy?: string;
    project?: string;
    root?: string;
    scope?: "GLOBAL" | "PROJECT";
    revision?: string;
    sourceRevision?: string | null;
    at?: Date;
    recommendation?: ReturnType<typeof issueRecommendation>;
    evidenceRef?: string;
    task_id?: string;
    plan_id?: string;
    recordAction?: boolean;
  },
) {
  const project = input.project ?? fx.project;
  const root = input.root ?? fx.root;
  const at = input.at ?? T0;
  const taskId = input.task_id ?? `task-${input.id}`;
  const investigationId = input.investigation_id ?? `investigation-${input.id}`;
  const recommendation = input.recommendation ?? issueRecommendation(fx, {
    task: input.task,
    project,
    root,
    scope: input.scope,
    revision: input.revision,
    at,
    task_id: taskId,
    plan_id: input.plan_id,
    investigation_id: investigationId,
  });
  const evidenceRef = input.evidenceRef ?? seedTrustedEvidence(fx, { id: input.id, outcome: input.outcome, project, revision: Number(input.revision ?? REVISION), sourceRevision: input.sourceRevision, at, taskId, planId: input.plan_id });
  const traceId = input.recordAction === false ? undefined : recordStructuredAction(fx, {
    id: input.id,
    task: input.task,
    project,
    root,
    task_id: taskId,
    plan_id: input.plan_id,
    scope: input.scope ?? "PROJECT",
    strategy: input.strategy ?? recommendation.recommended_strategy,
    recommendation_id: recommendation.recommendation_id,
    investigation_id: investigationId,
    revision: input.revision,
  });
  return recordExperienceBrainOutcome({
    task: input.task,
    project,
    root,
    scope: input.scope ?? "PROJECT",
    currentRevision: input.revision ?? REVISION,
    task_id: taskId,
    plan_id: input.plan_id,
    investigation_id: investigationId,
    recommendation_id: recommendation.recommendation_id,
    ...(traceId === undefined ? {} : { trace_id: traceId }),
    strategy: input.strategy ?? recommendation.recommended_strategy,
    outcome: input.outcome,
    source_event_id: input.id,
    evidence_ref: evidenceRef,
    evidence_kind: "TEST_RUN_OBSERVED",
    now: at,
    occurred_at: at,
    db: fx.policyStore.db,
    policyDb: fx.policyStore.db,
  }, fx.store);
}

function policy(fx: ReturnType<typeof fixture>, scope: "GLOBAL" | "PROJECT" = "PROJECT", project = fx.project, root = fx.root, now?: Date) {
  return inspectExperienceBrainPolicy({ task: "policy inspection", project, root, scope, now, db: fx.policyStore.db, policyDb: fx.policyStore.db }, fx.store);
}

function weight(value: Record<string, unknown>, strategy: string, feature: string): number {
  const weights = value.weights as Record<string, Record<string, number>>;
  return weights[strategy]![feature] ?? 0;
}

function score(recommendation: ReturnType<typeof issueRecommendation>, strategy: string): number {
  const row = recommendation.strategies.find((item) => item.strategy === strategy);
  assert.ok(row, `strategy ${strategy} missing from prediction`);
  return Number(row.expected_utility);
}

function spawnNode(source: string) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
  return { child, done };
}

test("feature extraction is bounded and distinguishes structured contexts", () => {
  const configuration = extractExperienceBrainFeatures({ task: "Investigate environment configuration and YAML settings", project: "p", root: "C:/p", constraints: ["preserve permissions"], blockers: [], availableTools: ["read"], newProblem: true });
  const dependency = extractExperienceBrainFeatures({ task: "Trace the dependency import graph and lockfile regression", project: "p", root: "C:/p", relatedErrors: ["import failed"] });
  assert.equal(configuration.category, "configuration");
  assert.equal(dependency.category, "dependency");
  assert.ok(configuration.dimensions.configuration > dependency.dimensions.configuration);
  assert.ok(dependency.dimensions.dependency > configuration.dimensions.dependency);
  const sameWordsConfiguration = extractExperienceBrainFeatures({ task: "inspect the shared project area", project: "p", category: "configuration" });
  const sameWordsDependency = extractExperienceBrainFeatures({ task: "inspect the shared project area", project: "p", category: "dependency" });
  const sharedBoard = extractExperienceBrainFeatures({ task: "inspect a shared project decision", project: "p", coordination: [{ event_type: "DECISION" }, { event_type: "DISCOVERY" }] });
  const confirmedDecision = extractExperienceBrainFeatures({ task: "inspect a shared project decision", project: "p", coordination: [
    { event_type: "DECISION", confidence: "CONFIRMED", evidence_refs: ["bbdb:evidence:decision"] },
    { event_type: "DECISION", confidence: "UNMEASURED", evidence_refs: [] },
  ] });
  const rankedDecisions = extractExperienceBrainFeatures({ task: "inspect a ranked project decision", project: "p", rankingHits: [
    { id: "proven-decision", kind: "decision", status: "PROVEN" },
    { id: "unproven-decision", kind: "decision", status: "UNPROVEN" },
  ] });
  assert.notEqual(sameWordsConfiguration.dimensions.category_investigation, sameWordsDependency.dimensions.category_investigation);
  assert.equal(sharedBoard.counts.shared_signals, 2);
  assert.equal(sharedBoard.counts.project_decision_signals, 0);
  assert.equal(sharedBoard.dimensions.shared_signal, 0.5);
  assert.equal(sharedBoard.dimensions.project_decision_signal, 0);
  assert.equal(confirmedDecision.counts.project_decision_signals, 1);
  assert.equal(confirmedDecision.dimensions.project_decision_signal, 1 / 3);
  assert.equal(rankedDecisions.counts.project_decisions, 1);
  assert.equal(rankedDecisions.dimensions.project_decision, 1 / 3);
  assert.ok(configuration.task_preview.length <= 240);
  assert.ok(Object.keys(configuration.dimensions).length <= 64);
});

test("recommendations are bounded, contextual, and advisory", () => {
  const fx = fixture("recommend");
  try {
    assert.equal(ensureExperienceBrainSchema(fx.policyStore.db), true);
    const configuration = issueRecommendation(fx, { task: "Fix the runtime configuration environment setting" });
    const dependency = issueRecommendation(fx, { task: "Trace the dependency import graph" });
    assert.equal(configuration.status, "OK");
    assert.ok(EXPERIENCE_BRAIN_STRATEGIES.includes(configuration.recommended_strategy));
    assert.equal(configuration.alternatives.length, 3);
    assert.notEqual(configuration.recommended_strategy, dependency.recommended_strategy);
    const context = formatExperienceBrainContext(configuration, 1500);
    assert.match(context, /BBDB EXPERIENCE BRAIN/u);
    assert.match(context, /advisory/u);
    assert.ok(context.length <= 1500);
    assert.ok(configuration.current_uncertainty >= 0 && configuration.current_uncertainty <= 1);
    assert.ok(configuration.strategies.every((row) => typeof row.expected_utility === "number" && typeof row.uncertainty === "number"));
    assert.ok(["LOW", "MEDIUM", "HIGH"].includes(configuration.forecast_confidence));
    assert.ok(configuration.forecast_confidence_basis.some((item) => item.includes("not a calibrated probability")));
    assert.ok(configuration.strategies.every((row) => ["LOW", "MEDIUM", "HIGH"].includes(String(row.forecast_confidence))));
    assert.match(context, /Forecast confidence: [A-Z]+ \(ordinal heuristic, not calibrated\)/u);
  } finally { close(fx); }
});

test("caller claims and fake evidence cannot train policy", () => {
  const fx = fixture("fake-evidence");
  try {
    const recommendation = issueRecommendation(fx, { task: "Run the focused configuration tests" });
    const result = recordExperienceBrainOutcome({
      task: "Run the focused configuration tests",
      project: fx.project,
      root: fx.root,
      currentRevision: REVISION,
      recommendation_id: recommendation.recommendation_id,
      strategy: recommendation.recommended_strategy,
      outcome: "PASS",
      confirmed: true,
      evidence_ref: "missing-evidence-row",
      evidence_kind: "TEST_RUN_OBSERVED",
      now: T0,
    }, fx.store);
    assert.equal(result.updated, false);
    assert.equal(result.status, "IGNORED");
    assert.equal(Number(policy(fx).policy_version), 0);
  } finally { close(fx); }
});

test("verified evidence registered for another task cannot train this recommendation", () => {
  const fx = fixture("task-link");
  try {
    const task = "Verify the service configuration path";
    const taskId = "task-target";
    const investigationId = "investigation-task-link";
    const recommendation = issueRecommendation(fx, { task, task_id: taskId, investigation_id: investigationId });
    const evidenceRef = seedTrustedEvidence(fx, { id: "other-task-evidence", outcome: "PASS", taskId: "task-other", actionRef: "tool-task-link-action" });
    const traceId = recordStructuredAction(fx, {
      id: "task-link-action", task, project: fx.project, root: fx.root, task_id: taskId,
      investigation_id: investigationId,
      strategy: recommendation.recommended_strategy, recommendation_id: recommendation.recommendation_id,
    });
    const result = recordExperienceBrainOutcome({
      task, project: fx.project, root: fx.root, currentRevision: REVISION, task_id: taskId, investigation_id: investigationId, trace_id: traceId,
      recommendation_id: recommendation.recommendation_id, strategy: recommendation.recommended_strategy,
      outcome: "PASS", source_event_id: "other-task-evidence", evidence_ref: evidenceRef, now: T0,
    }, fx.store);
    assert.equal(result.status, "IGNORED");
    assert.match(String(result.reason), /task or plan/u);
    assert.equal(Number(policy(fx).policy_version), 0);
  } finally { close(fx); }
});

test("a caller strategy claim cannot train an unobserved alternative", () => {
  const fx = fixture("strategy-link");
  try {
    const task = "Review the service configuration path";
    const taskId = "task-strategy-link";
    const recommendation = issueRecommendation(fx, { task, task_id: taskId });
    const alternative = String(recommendation.alternatives[0]?.strategy ?? "");
    assert.ok(alternative);
    assert.notEqual(alternative, recommendation.recommended_strategy);
    const result = recordVerified(fx, {
      id: "strategy-link-evidence",
      task,
      outcome: "PASS",
      strategy: alternative,
      recommendation,
      task_id: taskId,
      recordAction: false,
    });

    assert.equal(result.status, "IGNORED");
    assert.equal(result.actual_strategy, null);
    assert.equal(result.attribution_method, "UNKNOWN");
    assert.match(String(result.reason), /unknown strategy/u);
    assert.equal(Number(policy(fx).policy_version), 0);
  } finally { close(fx); }
});

test("AI Panic proof identifiers are not mistaken for code revisions and NO_PASS is a verified failure", () => {
  const fx = fixture("ai-panic-linkage");
  try {
    const planId = "plan-ai-panic";
    const revision = "git-revision-current";
    const verifiedTask = "task-ai-panic-verified";
    const verifiedInvestigation = "investigation-ai-panic-verified";
    const verifiedRecommendation = issueRecommendation(fx, { task: "Verify the linked dependency repair", revision, task_id: verifiedTask, plan_id: planId, investigation_id: verifiedInvestigation, agent_id: "ai-panic-verifier" });
    const verifiedEvidence = seedAiPanicPlanEvidence(fx, {
      id: "ai-panic-task-verified", planId, taskId: verifiedTask, eventType: "TASK_VERIFIED", category: "TEST_RESULT",
      origin: "REGISTERED_MECHANISM", sourceRevision: "verification-id-opaque", result: { state: "VERIFIED" },
    });
    fx.store.db.prepare("UPDATE ai_panic_evidence SET actor_id=? WHERE evidence_id=?").run("ai-panic-verifier", verifiedEvidence);
    const verifiedTraceId = recordStructuredAction(fx, {
      id: "ai-panic-verified-action", task: "Verify the linked dependency repair", project: fx.project, root: fx.root,
      task_id: verifiedTask, plan_id: planId, investigation_id: verifiedInvestigation, strategy: verifiedRecommendation.recommended_strategy,
      recommendation_id: verifiedRecommendation.recommendation_id,
      executionRefs: [`dispatch-${verifiedTask}`],
    });
    const verified = recordExperienceBrainOutcome({
      task: "Verify the linked dependency repair", project: fx.project, root: fx.root, currentRevision: revision,
      task_id: verifiedTask, plan_id: planId, investigation_id: verifiedInvestigation, trace_id: verifiedTraceId, recommendation_id: verifiedRecommendation.recommendation_id,
      strategy: verifiedRecommendation.recommended_strategy, outcome: "PASS", source_event_id: verifiedEvidence,
      evidence_ref: verifiedEvidence, evidence_kind: "TASK_VERIFIED", now: new Date(T0.getTime() + 1_000),
    }, fx.store);
    assert.equal(verified.status, "QUEUED");
    assert.equal(verified.accepted, true);

    const actorlessTask = "task-ai-panic-actorless";
    const actorlessText = "Verify an action trace without executor identity";
    const actorlessInvestigation = "investigation-ai-panic-actorless";
    const actorlessRecommendation = issueRecommendation(fx, { task: actorlessText, revision, task_id: actorlessTask, plan_id: planId, investigation_id: actorlessInvestigation });
    const actorlessEvidence = seedAiPanicPlanEvidence(fx, {
      id: "ai-panic-actorless", planId, taskId: actorlessTask, eventType: "TASK_VERIFIED", category: "TEST_RESULT",
      origin: "REGISTERED_MECHANISM", sourceRevision: "verification-id-actorless", result: { state: "VERIFIED" },
    });
    const actorlessTraceId = recordStructuredAction(fx, {
      id: "ai-panic-actorless-action", task: actorlessText, project: fx.project, root: fx.root,
      task_id: actorlessTask, plan_id: planId, investigation_id: actorlessInvestigation, strategy: actorlessRecommendation.recommended_strategy,
      recommendation_id: actorlessRecommendation.recommendation_id,
    });
    const actorless = recordExperienceBrainOutcome({
      task: actorlessText, project: fx.project, root: fx.root, currentRevision: revision,
      task_id: actorlessTask, plan_id: planId, investigation_id: actorlessInvestigation, trace_id: actorlessTraceId, recommendation_id: actorlessRecommendation.recommendation_id,
      strategy: actorlessRecommendation.recommended_strategy, outcome: "PASS", source_event_id: actorlessEvidence,
      evidence_ref: actorlessEvidence, evidence_kind: "TASK_VERIFIED", now: new Date(T0.getTime() + 1_500),
    }, fx.store);
    assert.equal(actorless.accepted, false);
    assert.match(String(actorless.reason), /exact attributed executor\/task correlation/u);
    assert.equal(actorless.diagnostics.includes("POLICY_UPDATED"), false);

    const verdictTask = "task-ai-panic-verdict";
    const verdictTaskText = "Review the independent service acceptance result";
    const verdictInvestigation = "investigation-ai-panic-verdict";
    const verdictRecommendation = issueRecommendation(fx, { task: verdictTaskText, revision, task_id: verdictTask, plan_id: planId, investigation_id: verdictInvestigation });
    const verdictEvidence = seedAiPanicPlanEvidence(fx, {
      id: "ai-panic-no-pass", planId, taskId: verdictTask, eventType: "VERDICT_RECORDED", category: "INDEPENDENT_VERDICT",
      origin: "INDEPENDENT_ANALYZER", sourceRevision: "result-version-opaque", result: { verdict: "NO_PASS", result_version: "result-version-opaque" },
    });
    const verdictTraceId = recordStructuredAction(fx, {
      id: "ai-panic-verdict-action", task: verdictTaskText, project: fx.project, root: fx.root,
      task_id: verdictTask, plan_id: planId, investigation_id: verdictInvestigation, strategy: verdictRecommendation.recommended_strategy,
      recommendation_id: verdictRecommendation.recommendation_id,
      executionRefs: [`dispatch-${verdictTask}`],
    });
    const failed = recordExperienceBrainOutcome({
      task: verdictTaskText, project: fx.project, root: fx.root, currentRevision: revision,
      task_id: verdictTask, plan_id: planId, investigation_id: verdictInvestigation, trace_id: verdictTraceId, recommendation_id: verdictRecommendation.recommendation_id,
      strategy: verdictRecommendation.recommended_strategy, outcome: "FAIL", source_event_id: verdictEvidence,
      evidence_ref: verdictEvidence, evidence_kind: "VERDICT_RECORDED", now: new Date(T0.getTime() + 2_000),
    }, fx.store);
    assert.equal(failed.status, "QUEUED");
    assert.equal(failed.accepted, true);

    const staleTask = "task-ai-panic-stale";
    const staleTaskText = "Check stale plan evidence before policy update";
    const staleInvestigation = "investigation-ai-panic-stale";
    const staleRecommendation = issueRecommendation(fx, { task: staleTaskText, revision, task_id: staleTask, plan_id: planId, investigation_id: staleInvestigation, agent_id: "ai-panic-verifier" });
    const staleEvidence = seedAiPanicPlanEvidence(fx, {
      id: "ai-panic-stale-plan", planId, taskId: staleTask, eventType: "TASK_VERIFIED", category: "TEST_RESULT",
      origin: "REGISTERED_MECHANISM", sourceRevision: "verification-id-stale", result: { state: "VERIFIED" }, evidenceRevision: 17, planRevision: 18,
    });
    fx.store.db.prepare("UPDATE ai_panic_evidence SET actor_id=? WHERE evidence_id=?").run("ai-panic-verifier", staleEvidence);
    const staleTraceId = recordStructuredAction(fx, {
      id: "ai-panic-stale-action", task: staleTaskText, project: fx.project, root: fx.root,
      task_id: staleTask, plan_id: planId, investigation_id: staleInvestigation, strategy: staleRecommendation.recommended_strategy,
      recommendation_id: staleRecommendation.recommendation_id,
    });
    const stale = recordExperienceBrainOutcome({
      task: staleTaskText, project: fx.project, root: fx.root, currentRevision: revision,
      task_id: staleTask, plan_id: planId, investigation_id: staleInvestigation, trace_id: staleTraceId, recommendation_id: staleRecommendation.recommendation_id,
      strategy: staleRecommendation.recommended_strategy, outcome: "PASS", source_event_id: staleEvidence,
      evidence_ref: staleEvidence, evidence_kind: "TASK_VERIFIED", now: new Date(T0.getTime() + 3_000),
    }, fx.store);
    assert.equal(stale.status, "IGNORED");
    assert.match(String(stale.reason), /plan revision/u);
  } finally { close(fx); }
});

test("independent outcomes batch before changing policy and train contextual weights", () => {
  const fx = fixture("batch");
  try {
    const task = "Fix the runtime configuration setting";
    const strategy = issueRecommendation(fx, { task }).recommended_strategy;
    const initial = policy(fx);
    const configBefore = weight(initial, strategy, "configuration");
    const first = recordVerified(fx, { id: "batch-pass-1", task, outcome: "PASS", strategy });
    const second = recordVerified(fx, { id: "batch-pass-2", task, outcome: "PASS", strategy, at: new Date(T0.getTime() + 1000) });
    assert.equal(first.status, "QUEUED");
    assert.equal(second.status, "QUEUED");
    assert.equal(Number(policy(fx).policy_version), 0);
    const third = recordVerified(fx, { id: "batch-pass-3", task, outcome: "PASS", strategy, at: new Date(T0.getTime() + 2000) });
    assert.equal(third.status, "UPDATED");
    const batchDiagnostics = fx.policyStore.db.prepare(`SELECT diagnostic_reasons_json FROM experience_brain_outcomes
      WHERE task_id IN ('task-batch-pass-1','task-batch-pass-2','task-batch-pass-3') ORDER BY occurred_at`).all() as Array<{ diagnostic_reasons_json: string }>;
    assert.equal(batchDiagnostics.length, 3);
    for (const row of batchDiagnostics) {
      const reasons = JSON.parse(row.diagnostic_reasons_json) as string[];
      assert.ok(reasons.includes("POLICY_UPDATED"));
      assert.ok(!reasons.includes("POLICY_NOT_UPDATED"));
    }
    const afterPass = policy(fx);
    const configAfterPass = weight(afterPass, strategy, "configuration");
    assert.ok(configAfterPass > configBefore);
    assert.ok(configAfterPass - configBefore <= EXPERIENCE_BRAIN_MAX_UPDATE_DELTA + 1e-9);
    assert.equal((afterPass.stats as Record<string, { observations: number }>)[strategy]!.observations, 3);

    const failStrategy = strategy;
    const failTaskId = "task-batch-failure";
    const failInvestigationId = "investigation-batch-failure";
    const failRecommendation = issueRecommendation(fx, { task, task_id: failTaskId, investigation_id: failInvestigationId });
    const failBefore = weight(afterPass, failStrategy, "configuration");
    for (let i = 1; i <= 3; i++) {
      recordVerified(fx, { id: `batch-fail-${i}`, task, outcome: "FAIL", strategy: failStrategy, task_id: failTaskId, investigation_id: failInvestigationId, recommendation: failRecommendation, at: new Date(T0.getTime() + i * 2000) });
    }
    const afterFail = policy(fx);
    assert.ok(weight(afterFail, failStrategy, "configuration") < failBefore);
    assert.ok(failBefore - weight(afterFail, failStrategy, "configuration") <= EXPERIENCE_BRAIN_MAX_UPDATE_DELTA + 1e-9);
  } finally { close(fx); }
});

test("uncertain outcomes do not train, confirmed retries survive dedupe, and exact repeats dedupe", () => {
  const fx = fixture("dedupe");
  try {
    const task = "Run a focused test for the current error";
    const taskId = "task-dedupe";
    const investigationId = "investigation-dedupe";
    const recommendation = issueRecommendation(fx, { task, task_id: taskId, investigation_id: investigationId });
    const traceId = recordStructuredAction(fx, {
      id: "dedupe-action", task, project: fx.project, root: fx.root, task_id: taskId, investigation_id: investigationId,
      strategy: recommendation.recommended_strategy, recommendation_id: recommendation.recommendation_id,
    });
    const uncertain = recordExperienceBrainOutcome({
      task, project: fx.project, root: fx.root, currentRevision: REVISION,
      task_id: taskId, investigation_id: investigationId, trace_id: traceId,
      recommendation_id: recommendation.recommendation_id, strategy: recommendation.recommended_strategy,
      outcome: "UNVERIFIED", source_event_id: "same-event", evidence_ref: "later-registered",
      evidence_kind: "TEST_RUN_OBSERVED", now: T0,
    }, fx.store);
    assert.equal(uncertain.status, "IGNORED");
    seedTrustedEvidence(fx, { id: "later-registered", outcome: "PASS", taskId, correlationId: "same-event", actionRef: "tool-dedupe-action" });
    const confirmed = recordExperienceBrainOutcome({
      task, project: fx.project, root: fx.root, currentRevision: REVISION,
      task_id: taskId, investigation_id: investigationId, trace_id: traceId,
      recommendation_id: recommendation.recommendation_id, strategy: recommendation.recommended_strategy,
      outcome: "PASS", source_event_id: "same-event", evidence_ref: "later-registered",
      evidence_kind: "TEST_RUN_OBSERVED", now: T0,
    }, fx.store);
    assert.ok(["QUEUED", "UPDATED"].includes(String(confirmed.status)));
    const duplicateEvidenceAlias = recordExperienceBrainOutcome({
      task, project: fx.project, root: fx.root, currentRevision: REVISION,
      task_id: taskId, investigation_id: investigationId, trace_id: traceId,
      recommendation_id: recommendation.recommendation_id, strategy: recommendation.recommended_strategy,
      outcome: "PASS", source_event_id: "later-registered", evidence_ref: "later-registered",
      evidence_kind: "TEST_RUN_OBSERVED", now: T0,
    }, fx.store);
    assert.equal(duplicateEvidenceAlias.status, "DUPLICATE");
    const duplicate = recordExperienceBrainOutcome({
      task, project: fx.project, root: fx.root, currentRevision: REVISION,
      task_id: taskId, investigation_id: investigationId, trace_id: traceId,
      recommendation_id: recommendation.recommendation_id, strategy: recommendation.recommended_strategy,
      outcome: "PASS", source_event_id: "same-event", evidence_ref: "later-registered",
      evidence_kind: "TEST_RUN_OBSERVED", now: T0,
    }, fx.store);
    assert.equal(duplicate.status, "DUPLICATE");
    seedTrustedEvidence(fx, { id: "same-event-replay", outcome: "PASS", taskId, correlationId: "same-event", actionRef: "tool-dedupe-action" });
    const replayWithNewEvidence = recordExperienceBrainOutcome({
      task, project: fx.project, root: fx.root, currentRevision: REVISION, task_id: taskId, investigation_id: investigationId, trace_id: traceId,
      recommendation_id: recommendation.recommendation_id, strategy: recommendation.recommended_strategy,
      outcome: "PASS", source_event_id: "same-event", evidence_ref: "same-event-replay", now: T0,
    }, fx.store);
    assert.equal(replayWithNewEvidence.status, "DUPLICATE");
    assert.equal((policy(fx).stats as Record<string, { observations: number }>)[recommendation.recommended_strategy]!.observations, 0);
  } finally { close(fx); }
});

test("recommendations without prebound task IDs bind on observed action before verified outcomes", () => {
  const fx = fixture("hook-linkage");
  try {
    const task = "Verify the project configuration behavior";
    for (let i = 1; i <= 3; i++) {
      const taskId = `registered-task-${i}`;
      const planId = `registered-plan-${i}`;
      const investigationId = `registered-investigation-${i}`;
      const recommendation = issueRecommendation(fx, { task });
      const context = formatExperienceBrainContext(recommendation);
      assert.ok(context.includes(`Recommendation ID: ${recommendation.recommendation_id}`));
      const observed = recordExperienceBrainObservation({
        task, project: fx.project, root: fx.root, scope: "PROJECT", recommendation_id: recommendation.recommendation_id,
        task_id: taskId, plan_id: planId, investigation_id: investigationId,
        actions: [{ kind: "STRUCTURED_EXECUTION", strategy: recommendation.recommended_strategy, tool_use_id: `hook-action-${i}` }],
    provenance: { source: "codex-hook", event: "PostToolUse", trusted_interface: true },
        db: fx.policyStore.db, policyDb: fx.policyStore.db,
      });
      assert.equal(observed.status, "RECORDED");
      const boundTrace = fx.policyStore.db.prepare("SELECT task_id,plan_id,investigation_id FROM experience_brain_decision_traces WHERE trace_id=?").get(observed.trace_id) as Record<string, unknown>;
      assert.deepEqual({ ...boundTrace }, { task_id: taskId, plan_id: planId, investigation_id: investigationId });
      const evidenceRef = seedTrustedEvidence(fx, { id: `hook-evidence-${i}`, outcome: "PASS", taskId, planId, at: new Date(T0.getTime() + i * 1_000), actionRef: `hook-action-${i}` });
      const outcome = recordExperienceBrainOutcome({
        task, project: fx.project, root: fx.root, currentRevision: REVISION,
        task_id: taskId, plan_id: planId, investigation_id: investigationId, trace_id: String(observed.trace_id),
        recommendation_id: recommendation.recommendation_id, strategy: recommendation.recommended_strategy,
        outcome: "PASS", source_event_id: evidenceRef, evidence_ref: evidenceRef,
        evidence_kind: "TEST_RUN_OBSERVED", now: new Date(T0.getTime() + i * 1_000),
      }, fx.store);
      assert.ok(["QUEUED", "UPDATED"].includes(String(outcome.status)));
      if (i === 3) assert.equal(outcome.status, "UPDATED");
    }
    const stored = fx.policyStore.db.prepare("SELECT task_id,plan_id,accepted,applied FROM experience_brain_outcomes ORDER BY outcome_id").all() as Array<{ task_id: string; plan_id: string; accepted: number; applied: number }>;
    assert.equal(stored.length, 3);
    assert.ok(stored.every((row) => row.task_id.startsWith("registered-task-") && row.plan_id.startsWith("registered-plan-") && row.accepted === 1 && row.applied === 1));
  } finally { close(fx); }
});

test("stale evidence revision is rejected", () => {
  const fx = fixture("stale");
  try {
    const task = "Verify the code configuration";
    const taskId = "task-stale-revision";
    const investigationId = "investigation-stale-revision";
    const recommendation = issueRecommendation(fx, { task, task_id: taskId, investigation_id: investigationId, revision: REVISION });
    const evidenceRef = seedTrustedEvidence(fx, { id: "stale-revision", outcome: "PASS", revision: Number(REVISION), sourceRevision: "16", taskId, actionRef: "tool-stale-revision-action" });
    const traceId = recordStructuredAction(fx, {
      id: "stale-revision-action", task, project: fx.project, root: fx.root, task_id: taskId, investigation_id: investigationId,
      strategy: recommendation.recommended_strategy, recommendation_id: recommendation.recommendation_id,
    });
    const result = recordExperienceBrainOutcome({
      task, project: fx.project, root: fx.root, currentRevision: REVISION, task_id: taskId, investigation_id: investigationId, trace_id: traceId,
      recommendation_id: recommendation.recommendation_id, strategy: recommendation.recommended_strategy,
      outcome: "PASS", source_event_id: "stale-revision", evidence_ref: evidenceRef,
      evidence_kind: "TEST_RUN_OBSERVED", now: T0,
    }, fx.store);
    assert.equal(result.updated, false);
    assert.equal(Number(policy(fx).policy_version), 0);
  } finally { close(fx); }
});

test("test evidence without a source revision is rejected without training policy", () => {
  const fx = fixture("unbound-revision");
  try {
    const task = "Verify the project configuration without revision-bound test evidence";
    const taskId = "unbound-revision-task";
    const investigationId = "investigation-unbound-revision";
    const recommendation = issueRecommendation(fx, { task, task_id: taskId, investigation_id: investigationId });
    const evidenceRef = seedTrustedEvidence(fx, {
      id: "unbound-revision-evidence", outcome: "PASS", taskId, sourceRevision: null,
      actionRef: "tool-unbound-revision-action",
    });
    const traceId = recordStructuredAction(fx, {
      id: "unbound-revision-action", task, project: fx.project, root: fx.root, task_id: taskId, investigation_id: investigationId,
      strategy: recommendation.recommended_strategy, recommendation_id: recommendation.recommendation_id,
    });
    const result = recordExperienceBrainOutcome({
      task, project: fx.project, root: fx.root, currentRevision: REVISION, task_id: taskId, investigation_id: investigationId, trace_id: traceId,
      recommendation_id: recommendation.recommendation_id, strategy: recommendation.recommended_strategy,
      outcome: "PASS", source_event_id: evidenceRef, evidence_ref: evidenceRef,
      evidence_kind: "TEST_RUN_OBSERVED", now: T0,
    }, fx.store);
    assert.equal(result.status, "IGNORED");
    assert.match(String(result.reason), /source revision/u);
    assert.equal(Number(policy(fx).policy_version), 0);
    const stored = fx.policyStore.db.prepare("SELECT accepted,applied FROM experience_brain_outcomes WHERE outcome_id=?").get(result.outcome_id) as { accepted: number; applied: number };
    assert.deepEqual({ ...stored }, { accepted: 0, applied: 0 });
  } finally { close(fx); }
});

test("pending outcomes from different revisions are never combined", () => {
  const fx = fixture("revision-batch");
  try {
    const task = "Verify the runtime configuration";
    assert.equal(recordVerified(fx, { id: "revision-old-1", task, outcome: "PASS", revision: "17" }).status, "QUEUED");
    assert.equal(recordVerified(fx, { id: "revision-old-2", task, outcome: "PASS", revision: "17" }).status, "QUEUED");
    assert.equal(recordVerified(fx, { id: "revision-current-1", task, outcome: "PASS", revision: "18", sourceRevision: "18" }).status, "QUEUED");
    const rows = fx.policyStore.db.prepare("SELECT revision,accepted,reason FROM experience_brain_outcomes ORDER BY occurred_at,outcome_id").all() as Array<{ revision: string; accepted: number; reason: string }>;
    const oldRows = rows.filter((row) => row.revision === "17");
    const currentRows = rows.filter((row) => row.revision === "18");
    assert.equal(oldRows.length, 2);
    assert.ok(oldRows.every((row) => row.accepted === 0 && row.reason.includes("stale")));
    assert.equal(currentRows.length, 1);
    assert.equal(currentRows[0]!.accepted, 1);
    assert.equal(Number(policy(fx).policy_version), 0);
  } finally { close(fx); }
});

test("queued outcomes are revalidated against their source revision before policy updates", () => {
  const fx = fixture("queued-revision-revalidation");
  try {
    const task = "Verify the runtime configuration after an independent test";
    const first = recordVerified(fx, { id: "queued-revision-1", task, outcome: "PASS" });
    const second = recordVerified(fx, { id: "queued-revision-2", task, outcome: "PASS" });
    assert.equal(first.status, "QUEUED");
    assert.equal(second.status, "QUEUED");

    fx.store.db.prepare("UPDATE ai_panic_evidence SET source_revision=NULL WHERE evidence_id=?").run("queued-revision-1");
    const third = recordVerified(fx, { id: "queued-revision-3", task, outcome: "PASS" });
    assert.equal(third.status, "QUEUED");
    assert.equal(Number(policy(fx).policy_version), 0);

    const firstOutcome = fx.policyStore.db.prepare("SELECT accepted,applied,reason FROM experience_brain_outcomes WHERE source_evidence_id=?").get("queued-revision-1") as { accepted: number; applied: number; reason: string };
    assert.deepEqual({ ...firstOutcome }, { accepted: 0, applied: 0, reason: "registered evidence is no longer current" });
    const remaining = fx.policyStore.db.prepare("SELECT count(*) AS count FROM experience_brain_outcomes WHERE accepted=1 AND applied=0").get() as { count: number };
    assert.equal(remaining.count, 2);
  } finally { close(fx); }
});

test("reset-candidate withdraws only unapplied outcomes and preserves audit history", () => {
  const fx = fixture("reset-candidate");
  try {
    const task = "Verify the service configuration with independent tests";
    const first = recordVerified(fx, { id: "reset-candidate-1", task, outcome: "PASS" });
    const candidateId = String(first.outcome_id);
    assert.equal(first.status, "QUEUED");

    const reset = resetBrainCandidate({
      project: fx.project, root: fx.root, scope: "PROJECT", outcome_id: candidateId,
      reason: "review found the evidence was attached to the wrong task",
      db: fx.policyStore.db, policyDb: fx.policyStore.db,
    });
    assert.equal(reset.status, "RESET");
    const withdrawn = fx.policyStore.db.prepare("SELECT accepted,applied,reason FROM experience_brain_outcomes WHERE outcome_id=?").get(candidateId) as { accepted: number; applied: number; reason: string };
    assert.deepEqual({ ...withdrawn }, { accepted: 0, applied: 0, reason: "candidate reset: review found the evidence was attached to the wrong task" });
    assert.equal(resetBrainCandidate({
      project: fx.project, root: fx.root, scope: "PROJECT", outcome_id: candidateId, reason: "repeat reset",
      db: fx.policyStore.db, policyDb: fx.policyStore.db,
    }).status, "ALREADY_RESET");

    let appliedOutcomeId = "";
    for (let i = 2; i <= 4; i++) {
      const outcome = recordVerified(fx, { id: `reset-candidate-${i}`, task, outcome: "PASS" });
      appliedOutcomeId = String(outcome.outcome_id);
    }
    assert.equal(Number(policy(fx).policy_version), 1);
    assert.equal(resetBrainCandidate({
      project: fx.project, root: fx.root, scope: "PROJECT", outcome_id: appliedOutcomeId,
      reason: "must not reset applied evidence", db: fx.policyStore.db, policyDb: fx.policyStore.db,
    }).status, "ALREADY_APPLIED");
  } finally { close(fx); }
});

test("a structurally repeated verified failure is not recommended again without new evidence", () => {
  const fx = fixture("failed-strategy");
  try {
    const task = "Reproduce the same configuration test failure";
    const failedStrategy = issueRecommendation(fx, { task }).recommended_strategy;
    const outcome = recordVerified(fx, { id: "failed-strategy-1", task, outcome: "FAIL", strategy: failedStrategy });
    assert.equal(outcome.status, "QUEUED");
    const next = issueRecommendation(fx, { task });
    assert.notEqual(next.recommended_strategy, failedStrategy);
    const failed = next.strategies.find((item) => item.strategy === failedStrategy);
    assert.equal(failed?.available, false);
    assert.match((failed?.reasons as string[]).join(" "), /blocks repeating/u);
  } finally { close(fx); }
});

test("policy data stores bounded features without raw task text", () => {
  const fx = fixture("redaction");
  const marker = "task-sensitive-marker-7d0f9a";
  try {
    const task = `Run the focused test ${marker}`;
    const taskId = "task-redaction";
    const investigationId = "investigation-redaction";
    const recommendation = issueRecommendation(fx, { task, task_id: taskId, investigation_id: investigationId });
    const evidenceRef = seedTrustedEvidence(fx, { id: "redaction-outcome", outcome: "PASS", taskId, actionRef: "tool-redaction-action" });
    const traceId = recordStructuredAction(fx, {
      id: "redaction-action", task, project: fx.project, root: fx.root, task_id: taskId, investigation_id: investigationId,
      strategy: recommendation.recommended_strategy, recommendation_id: recommendation.recommendation_id,
    });
    recordExperienceBrainOutcome({
      task, project: fx.project, root: fx.root, currentRevision: REVISION, task_id: taskId, investigation_id: investigationId, trace_id: traceId,
      recommendation_id: recommendation.recommendation_id, strategy: recommendation.recommended_strategy,
      outcome: "PASS", source_event_id: "redaction-outcome", evidence_ref: evidenceRef,
      evidence_kind: "TEST_RUN_OBSERVED", now: T0,
    }, fx.store);
    const brainTables = (fx.policyStore.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'experience_brain_%'").all() as Array<{ name: string }>).map((row) => row.name);
    assert.equal((fx.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='experience_brain_policies'").get()), undefined);
    const persisted = brainTables.flatMap((table) => fx.policyStore.db.prepare(`SELECT * FROM "${table}"`).all() as unknown[]).map((row) => JSON.stringify(row)).join("\n");
    assert.equal(persisted.includes(marker), false);
  } finally { close(fx); }
});

test("global policy requires independent projects and remains isolated from project policies", () => {
  const fx = fixture("global");
  try {
    const projectB = `${fx.project}-other`;
    const rootB = join(fx.base, "other-project");
    const globalTask = "Analyze a common dependency import failure";
    const localBeforeA = Number(policy(fx, "PROJECT", fx.project, fx.root).policy_version);
    const localBeforeB = Number(policy(fx, "PROJECT", projectB, rootB).policy_version);
    for (let i = 1; i <= 3; i++) {
      const project = i === 3 ? projectB : fx.project;
      const root = i === 3 ? rootB : fx.root;
      const result = recordVerified(fx, {
        id: `global-${i}`, task: globalTask, outcome: "PASS", project, root, scope: "GLOBAL",
        at: new Date(T0.getTime() + i * 1000),
      });
      if (i < 3) assert.equal(result.status, "QUEUED");
      else assert.equal(result.status, "UPDATED");
    }
    assert.equal(Number(policy(fx, "GLOBAL").policy_version), 1);
    assert.equal(Number(policy(fx, "PROJECT", fx.project, fx.root).policy_version), localBeforeA);
    assert.equal(Number(policy(fx, "PROJECT", projectB, rootB).policy_version), localBeforeB);
  } finally { close(fx); }
});

test("old policy influence decays in recommendations over time", () => {
  const fx = fixture("decay");
  try {
    const task = "Fix runtime configuration settings";
    const strategy = issueRecommendation(fx, { task }).recommended_strategy;
    for (let i = 1; i <= 3; i++) recordVerified(fx, { id: `decay-initial-${i}`, task, outcome: "PASS", strategy, at: new Date(T0.getTime() + i * 1000) });
    const policyAt = new Date(T0.getTime() + 3_000);
    const oldPolicy = policy(fx, "PROJECT", fx.project, fx.root, policyAt);
    const oldWeight = weight(oldPolicy, strategy, "configuration");
    const oldEffectiveWeight = weight({ weights: oldPolicy.effective_weights }, strategy, "configuration");
    const later = new Date(policyAt.getTime() + 30 * 24 * 60 * 60 * 1000);
    const laterPolicy = inspectExperienceBrainPolicy({ task, project: fx.project, root: fx.root, scope: "PROJECT", now: later }, fx.store);
    const decayedWeight = weight({ weights: laterPolicy.effective_weights }, strategy, "configuration");
    assert.ok(Math.abs(oldEffectiveWeight - oldWeight) < 1e-9);
    assert.ok(decayedWeight < oldEffectiveWeight);
    assert.ok(decayedWeight > 0);
  } finally { close(fx); }
});

test("rollback preserves batch history and links the policy revision to outcomes", () => {
  const fx = fixture("rollback");
  try {
    const task = "Analyze dependency graph imports";
    for (let i = 1; i <= 3; i++) recordVerified(fx, { id: `rollback-${i}`, task, outcome: "PASS", at: new Date(T0.getTime() + i * 1000) });
    const current = policy(fx);
    assert.equal(Number(current.policy_version), 1);
    const firstHistory = (current.history as Array<Record<string, unknown>>).find((row) => Number(row.policy_version) === 1);
    assert.ok(firstHistory);
    const trainingTables = (fx.policyStore.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'experience_brain_policy_training%'").all() as Array<{ name: string }>).map((row) => row.name);
    if (trainingTables.length > 0) {
      const linked = fx.policyStore.db.prepare(`SELECT COUNT(*) AS n FROM "${trainingTables[0]}" WHERE history_id=?`).get(firstHistory.history_id) as { n: number };
      assert.ok(Number(linked.n) >= 3);
    } else {
      assert.ok(firstHistory.outcome_id !== null && firstHistory.outcome_id !== undefined);
    }
    const rolled = rollbackExperienceBrainPolicy({ project: fx.project, root: fx.root, scope: "PROJECT", task, version: 1, now: new Date(T0.getTime() + 10_000) }, fx.store);
    assert.equal(rolled.status, "OK");
    assert.equal(Number(policy(fx).policy_version), 2);
    assert.ok((policy(fx).history as unknown[]).length >= 2);
  } finally { close(fx); }
});

test("database-unavailable recommendation fails open with advisory output", () => {
  const recommendation = recommendExperienceStrategy({ task: "Investigate an unknown error", project: "missing", root: "C:/missing" });
  assert.equal(recommendation.status, "UNAVAILABLE");
  assert.ok(recommendation.recommended_strategy);
  assert.match(formatExperienceBrainContext(recommendation, 900), /Current uncertainty/u);
});

test("contextual policy improves held-out utility margins after confirmed training", () => {
  const fx = fixture("held-out");
  try {
    const configTask = "Inspect the application YAML configuration settings";
    const dependencyTask = "Trace the package dependency import graph";
    const heldOutConfig = "Review runtime environment configuration values";
    const heldOutDependency = "Trace service module dependency edges";
    const beforeConfig = recommendExperienceStrategy({ task: heldOutConfig, project: fx.project, root: fx.root, currentRevision: REVISION, now: T0, recordRecommendation: false }, fx.store);
    const beforeDependency = recommendExperienceStrategy({ task: heldOutDependency, project: fx.project, root: fx.root, currentRevision: REVISION, now: T0, recordRecommendation: false }, fx.store);
    const beforeAccuracy = Number(beforeConfig.recommended_strategy === "CONFIGURATION_ANALYSIS") + Number(beforeDependency.recommended_strategy === "DEPENDENCY_ANALYSIS");
    const beforeConfigMargin = score(beforeConfig, "CONFIGURATION_ANALYSIS") - score(beforeConfig, "DEPENDENCY_ANALYSIS");
    const beforeDependencyMargin = score(beforeDependency, "DEPENDENCY_ANALYSIS") - score(beforeDependency, "CONFIGURATION_ANALYSIS");

    for (let i = 1; i <= 3; i++) {
      const configuration = recordVerified(fx, { id: `held-out-config-${i}`, task: configTask, outcome: "PASS", at: new Date(T0.getTime() + i * 1_000) });
      const dependency = recordVerified(fx, { id: `held-out-dependency-${i}`, task: dependencyTask, outcome: "PASS", at: new Date(T0.getTime() + (i + 3) * 1_000) });
      assert.ok(["QUEUED", "UPDATED"].includes(String(configuration.status)));
      assert.ok(["QUEUED", "UPDATED"].includes(String(dependency.status)));
    }

    const afterConfig = recommendExperienceStrategy({ task: heldOutConfig, project: fx.project, root: fx.root, currentRevision: REVISION, now: new Date(T0.getTime() + 10_000), recordRecommendation: false }, fx.store);
    const afterDependency = recommendExperienceStrategy({ task: heldOutDependency, project: fx.project, root: fx.root, currentRevision: REVISION, now: new Date(T0.getTime() + 10_000), recordRecommendation: false }, fx.store);
    const afterAccuracy = Number(afterConfig.recommended_strategy === "CONFIGURATION_ANALYSIS") + Number(afterDependency.recommended_strategy === "DEPENDENCY_ANALYSIS");
    const afterConfigMargin = score(afterConfig, "CONFIGURATION_ANALYSIS") - score(afterConfig, "DEPENDENCY_ANALYSIS");
    const afterDependencyMargin = score(afterDependency, "DEPENDENCY_ANALYSIS") - score(afterDependency, "CONFIGURATION_ANALYSIS");

    assert.ok(afterConfigMargin > beforeConfigMargin, `configuration margin did not improve: ${beforeConfigMargin} -> ${afterConfigMargin}`);
    assert.ok(afterDependencyMargin > beforeDependencyMargin, `dependency margin did not improve: ${beforeDependencyMargin} -> ${afterDependencyMargin}`);
    assert.equal(beforeAccuracy, 2);
    assert.equal(afterAccuracy, 2);
    assert.equal(afterConfig.recommended_strategy, "CONFIGURATION_ANALYSIS");
    assert.equal(afterDependency.recommended_strategy, "DEPENDENCY_ANALYSIS");
    assert.equal(Number(policy(fx).policy_version), 2);
  } finally { close(fx); }
});

test("concurrent confirmed outcomes serialize without losing policy updates", async () => {
  const fx = fixture("concurrent");
  const workers: Array<ReturnType<typeof spawnNode>> = [];
  try {
    const task = "Verify package configuration tests";
    const goPath = join(fx.base, "concurrent.go");
    const submissions: Array<{ task: string; project: string; root: string; dbPath: string; policyDbPath: string; readyPath: string; goPath: string; currentRevision: string; task_id: string; investigation_id: string; trace_id: string; recommendation_id: string; strategy: string; outcome: string; source_event_id: string; evidence_ref: string; evidence_kind: string; occurred_at: string }> = [];
    for (let i = 1; i <= 3; i++) {
      const taskId = `task-concurrent-${i}`;
      const investigationId = `investigation-concurrent-${i}`;
      const at = new Date(T0.getTime() + i * 1_000);
      const recommendation = issueRecommendation(fx, { task, task_id: taskId, investigation_id: investigationId, at });
      const evidenceRef = seedTrustedEvidence(fx, { id: `concurrent-${i}`, outcome: "PASS", at, taskId, correlationId: `concurrent-${i}`, actionRef: `tool-concurrent-action-${i}` });
      const traceId = recordStructuredAction(fx, {
        id: `concurrent-action-${i}`, task, project: fx.project, root: fx.root, task_id: taskId,
        investigation_id: investigationId,
        strategy: recommendation.recommended_strategy, recommendation_id: recommendation.recommendation_id,
      });
      submissions.push({
        task,
        project: fx.project,
        root: fx.root,
        dbPath: join(fx.base, "experience.sqlite"),
        policyDbPath: join(fx.base, "blackbird.db"),
        readyPath: join(fx.base, `worker-${i}.ready`),
        goPath,
        currentRevision: REVISION,
        task_id: taskId,
        investigation_id: investigationId,
        trace_id: traceId,
        recommendation_id: recommendation.recommendation_id,
        strategy: recommendation.recommended_strategy,
        outcome: "PASS",
        source_event_id: `concurrent-${i}`,
        evidence_ref: evidenceRef,
        evidence_kind: "TEST_RUN_OBSERVED",
        occurred_at: at.toISOString(),
      });
    }

    for (const submission of submissions) {
      const source = `
        import { openExperienceStore } from "./src/core/experience.ts";
        import { openStore } from "./src/core/store.ts";
        import { recordExperienceBrainOutcome } from "./src/core/experience-brain.ts";
        import { existsSync, writeFileSync } from "node:fs";
        const input = ${JSON.stringify(submission)};
        const store = openExperienceStore({ root: input.root, path: input.dbPath });
        const primary = openStore({ path: input.policyDbPath });
        try {
          writeFileSync(input.readyPath, "READY", "utf8");
          const deadline = Date.now() + 10_000;
          while (!existsSync(input.goPath)) {
            if (Date.now() >= deadline) throw new Error("concurrent update gate timed out");
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          const result = recordExperienceBrainOutcome({ ...input, db: primary.db, policyDb: primary.db, occurred_at: new Date(input.occurred_at) }, store);
          process.stdout.write(JSON.stringify(result));
          if (result.status === "UNAVAILABLE" || result.status === "IGNORED") process.exitCode = 1;
        } finally { primary.close(); store.close(); }
      `;
      workers.push(spawnNode(source));
    }
    const deadline = Date.now() + 10_000;
    while (!submissions.every((submission) => existsSync(submission.readyPath))) {
      const exited = workers.some((worker) => worker.child.exitCode !== null);
      if (exited || Date.now() >= deadline) throw new Error("concurrent workers did not all open the temporary store before the update gate");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    writeFileSync(goPath, "GO", "utf8");
    const results = await Promise.all(workers.map((worker) => worker.done));
    for (const result of results) {
      assert.equal(result.code, 0, result.stderr || result.stdout);
      const payload = JSON.parse(result.stdout) as Record<string, unknown>;
      assert.ok(["QUEUED", "UPDATED"].includes(String(payload.status)));
    }
    const outcomes = fx.policyStore.db.prepare("SELECT outcome_id,accepted,applied FROM experience_brain_outcomes ORDER BY outcome_id").all() as Array<{ outcome_id: string; accepted: number; applied: number }>;
    assert.equal(outcomes.length, 3);
    assert.ok(outcomes.every((row) => row.accepted === 1 && row.applied === 1));
    assert.equal(Number(policy(fx).policy_version), 1);
    const stats = policy(fx).stats as Record<string, { observations: number }>;
    assert.equal(stats[submissions[0]!.strategy]!.observations, 3);
  } finally {
    for (const worker of workers) if (worker.child.exitCode === null) worker.child.kill();
    await Promise.all(workers.map((worker) => worker.done.catch(() => undefined)));
    close(fx);
  }
});
