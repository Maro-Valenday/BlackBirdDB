import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  analyzePrompt,
  createPlan,
  getAgentProfile,
  openAiPanicStore,
  outcomeAnalytics,
  claimTask,
  reportProgress,
  saveAnalysis,
} from "../src/core/ai-panic.ts";
import { createServer } from "../src/mcp/server.ts";
import { appendExecutionEvent, listExecutionEvents } from "../src/core/evidence-ledger.ts";

function fixture(project = "execution-events-project") {
  const root = mkdtempSync(join(tmpdir(), "bbdb-execution-events-"));
  const store = openAiPanicStore({ path: join(root, "panic.sqlite"), env: { BLACKBIRD_DB: join(root, "primary.sqlite") }, cwd: root });
  return { root, store, project };
}

function rpc(server: ReturnType<typeof createServer>, id: number, operation: string, args: Record<string, unknown>): Record<string, unknown> {
  const raw = server.handleMessage({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "ai_panic", arguments: { operation, ...args } } });
  assert.ok(raw);
  const response = JSON.parse(raw) as { result?: { isError?: boolean; structuredContent?: Record<string, unknown> } };
  assert.equal(response.result?.isError, undefined, JSON.stringify(response));
  return response.result?.structuredContent as Record<string, unknown>;
}

test("MCP dispatcher records a complete lifecycle with explicit provenance", () => {
  const fx = fixture();
  const server = createServer({
    defaultProject: fx.project,
    openStore: () => { throw new Error("primary store must not be opened by AI Panic"); },
    openAiPanicStore: () => fx.store,
    log: () => undefined,
  });
  try {
    server.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    server.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" });
    const analysis = rpc(server, 2, "analyze_prompt", { project: fx.project, prompt: "Implement and test a bounded TypeScript change." });
    const plan = rpc(server, 3, "create_plan", { project: fx.project, analysis_id: analysis.analysis_id });
    const task = (plan.tasks as Array<Record<string, unknown>>).find((item) => item.status === "READY");
    assert.ok(task);
    const profile = getAgentProfile(String(task.owner_role));
    const claimed = rpc(server, 4, "claim_task", { project: fx.project, plan_id: plan.plan_id, task_id: task.task_id, agent_id: profile.agent_id, prompt_hash: profile.prompt_hash });
    assert.equal((claimed.task as Record<string, unknown>).status, "RUNNING");
    rpc(server, 5, "report_progress", { project: fx.project, plan_id: plan.plan_id, task_id: task.task_id, agent_id: profile.agent_id, status: "RUNNING", message: "started" });
    rpc(server, 6, "submit_result", {
      project: fx.project,
      plan_id: plan.plan_id,
      task_id: task.task_id,
      agent_id: profile.agent_id,
      result: { summary: "fixture result", evidence: ["caller report"], checks: ["focused"], changed_files: [], blockers: [], duration_ms: 7 },
      checks: ["focused"],
      changed_files: [],
    });
    const listed = rpc(server, 7, "list_execution_events", { project: fx.project, plan_id: plan.plan_id, limit: 100 });
    const events = listed.results as Array<Record<string, unknown>>;
    const byType = new Map(events.map((event) => [String(event.event_type), event]));
    assert.equal(byType.get("PLAN_CREATED")?.origin, "INTERNAL_TRANSITION");
    assert.equal(byType.get("TASK_CLAIMED")?.category, "OBSERVED");
    assert.equal(byType.get("TASK_STARTED")?.category, "CLAIMED");
    assert.equal(byType.get("TEST_RUN_REPORTED")?.origin, "CALLER_REPORT");
    assert.equal(byType.get("TASK_COMPLETED")?.category, "OBSERVED");
    assert.equal(typeof byType.get("TASK_COMPLETED")?.previous_id, "string");
    const forgedRaw = server.handleMessage({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "ai_panic", arguments: { operation: "append_evidence", project: fx.project, plan_id: plan.plan_id, task_id: task.task_id, revision: 2, event_type: "TASK_COMPLETED", category: "CLAIMED", source: "caller" } } });
    assert.ok(forgedRaw);
    const forged = JSON.parse(forgedRaw) as { result?: { isError?: boolean } };
    assert.equal(forged.result?.isError, true);
    const analytics = rpc(server, 8, "outcome_stats", { project: fx.project, plan_id: plan.plan_id });
    const metrics = analytics.metrics as Record<string, unknown>;
    assert.equal(metrics.test_run_reported_count, 1);
    assert.equal(metrics.test_run_observed_count, 0);
    assert.equal(metrics.caller_reported_execution_duration_ms_mean, 7);
    assert.equal(metrics.observed_execution_duration_ms, null);
  } finally {
    server.close();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("caller execution events are bounded, idempotent and project isolated", () => {
  const fx = fixture("caller-events");
  try {
    const first = appendExecutionEvent(fx.store.db, {
      project: fx.project,
      revision: 1,
      event_type: "TEST_RUN_REPORTED",
      category: "CLAIMED",
      origin: "CALLER_REPORT",
      source: "worker",
      actor_id: "worker-1",
      attempt: 1,
      correlation_id: "task:one",
      result: { status: "REPORTED", output: "secret payload must be omitted", execution_root_key: "a".repeat(32) },
      dedupe_key: "caller-test-once",
    });
    const repeated = appendExecutionEvent(fx.store.db, {
      project: fx.project,
      revision: 1,
      event_type: "TEST_RUN_REPORTED",
      category: "CLAIMED",
      origin: "CALLER_REPORT",
      source: "worker",
      actor_id: "worker-1",
      attempt: 1,
      correlation_id: "task:one",
      result: { status: "REPORTED", output: "different", execution_root_key: "b".repeat(32) },
      dedupe_key: "caller-test-once",
    }, false);
    assert.equal(repeated.deduplicated, true);
    assert.deepEqual((first.result as Record<string, unknown>).omitted_fields, ["execution_root_key", "output"]);
    assert.equal((first.result as Record<string, unknown>).execution_root_key, undefined);
    const persisted = listExecutionEvents(fx.store.db, { project: fx.project }).results as Array<Record<string, unknown>>;
    assert.equal((persisted[0]?.result as Record<string, unknown> | undefined)?.execution_root_key, undefined);
    assert.throws(() => appendExecutionEvent(fx.store.db, { project: fx.project, revision: 1, event_type: "TASK_COMPLETED", category: "CLAIMED", origin: "CALLER_REPORT", source: "forged" }, false), /CLAIMED with CALLER_REPORT|requires category\/origin/u);
    assert.throws(() => appendExecutionEvent(fx.store.db, { project: fx.project, revision: 1, event_type: "TEST_RUN_OBSERVED", category: "TEST_RESULT", origin: "REGISTERED_MECHANISM", source: "caller" }), /registered internal mechanism/u);
    assert.equal((listExecutionEvents(fx.store.db, { project: "other-project" }).results as unknown[]).length, 0);
    assert.equal((listExecutionEvents(fx.store.db, { project: fx.project }).results as unknown[]).length, 1);
  } finally {
    fx.store.close();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("analytics reports N/A for absent observations instead of zero", () => {
  const fx = fixture("empty-analytics");
  try {
    const report = outcomeAnalytics(fx.store, fx.project);
    assert.equal(report.status, "N/A");
    const metrics = report.metrics as Record<string, unknown>;
    assert.equal(metrics.retry_count, null);
    assert.equal(metrics.resource_conflict_count, null);
    assert.equal(metrics.independent_pass_rate, null);
  } finally {
    fx.store.close();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("blocked, failed and retry transitions are counted once per real transition", () => {
  const fx = fixture("retry-events");
  try {
    const analysis = analyzePrompt({ project: fx.project, prompt: "Implement and test a bounded TypeScript change." });
    saveAnalysis(fx.store, analysis);
    const plan = createPlan(fx.store, { analysis_id: analysis.analysis_id, project: fx.project });
    const task = (plan.tasks as Array<Record<string, unknown>>).find((item) => item.status === "READY");
    assert.ok(task);
    const profile = getAgentProfile(String(task.owner_role));
    claimTask(fx.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id), agent_id: profile.agent_id, prompt_hash: profile.prompt_hash }, fx.project);
    reportProgress(fx.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id), agent_id: profile.agent_id, status: "BLOCKED", blocked_reason: "fixture blocker" }, fx.project);
    reportProgress(fx.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id), agent_id: profile.agent_id, status: "FAILED", message: "fixture failure" }, fx.project);
    claimTask(fx.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id), agent_id: profile.agent_id, prompt_hash: profile.prompt_hash }, fx.project);
    const events = listExecutionEvents(fx.store.db, { project: fx.project, plan_id: String(plan.plan_id) }).results as Array<Record<string, unknown>>;
    assert.equal(events.filter((event) => event.event_type === "TASK_BLOCKED").length, 1);
    assert.equal(events.filter((event) => event.event_type === "TASK_FAILED").length, 1);
    assert.equal(events.filter((event) => event.event_type === "TASK_RETRY_SCHEDULED").length, 1);
    const metrics = outcomeAnalytics(fx.store, fx.project, String(plan.plan_id)).metrics as Record<string, unknown>;
    assert.equal(metrics.retry_count, 1);
    const taskCount = Number((outcomeAnalytics(fx.store, fx.project, String(plan.plan_id)).sample as Record<string, unknown>).tasks);
    assert.equal(metrics.blocked_task_rate, Number((1 / taskCount).toFixed(4)));
    assert.equal(metrics.failed_task_rate, Number((1 / taskCount).toFixed(4)));
  } finally {
    fx.store.close();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

