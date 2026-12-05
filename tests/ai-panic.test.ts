import assert from "node:assert/strict";
import { linkSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  analyzePrompt,
  claimTask,
  createPlan,
  getAgentProfile,
  openAiPanicStore,
  reportProgress,
  saveAnalysis,
  validateAnalysis,
  type AiPanicStore,
} from "../src/core/ai-panic.ts";

import { createServer, type Server } from "../src/mcp/server.ts";
import { openMigratedStore } from "./support/migrated-store.ts";

test("AI Panic refuses a hard-link alias of the configured primary when allowPrimary is enabled", () => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-ai-panic-primary-hard-link-"));
  const primary = join(base, "primary.sqlite");
  const alias = join(base, "primary-alias.sqlite");
  try {
    writeFileSync(primary, "primary-placeholder", "utf8");
    linkSync(primary, alias);
    assert.throws(
      () => openAiPanicStore({ path: alias, env: { BLACKBIRD_DB: primary }, cwd: base, allowPrimary: true }),
      (error: unknown) => (error as { code?: string }).code === "AI_PANIC_DB_PRIMARY_FORBIDDEN",
    );
  } finally { rmSync(base, { recursive: true, force: true }); }
});

interface Harness {
  base: string;
  primary: ReturnType<typeof openMigratedStore>;
  panic: AiPanicStore;
  server: Server;
  call(name: string, args: Record<string, unknown>): Record<string, unknown>;
  close(): void;
}

function harness(): Harness {
  const base = mkdtempSync(join(tmpdir(), "bbdb-ai-panic-"));
  const primary = openMigratedStore({ path: join(base, "primary.sqlite") });
  const panic = openAiPanicStore({ path: join(base, "panic.sqlite"), env: { BLACKBIRD_DB: join(base, "primary.sqlite") } });
  const server = createServer({
    defaultProject: "panic-test-project",
    openStore: () => primary,
    openAiPanicStore: () => panic,
    log: () => {},
  });
  server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }));
  server.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }));
  let nextId = 2;
  const call = (name: string, args: Record<string, unknown>): Record<string, unknown> => {
    const raw = server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } }));
    assert.ok(raw);
    const response = JSON.parse(raw) as { result?: { structuredContent?: Record<string, unknown>; isError?: boolean; content?: Array<{ text?: string }> } };
    assert.ok(response.result);
    if (response.result?.isError) {
      throw new Error(response.result.content?.[0]?.text ?? "AI Panic call failed");
    }
    return response.result.structuredContent ?? {};
  };
  return { base, primary, panic, server, call, close(): void { server.close(); rmSync(base, { recursive: true, force: true }); } };
}

test("AI Panic MCP lifecycle preserves coverage, dependencies, role hashes, and isolated storage", () => {
  const h = harness();
  try {
    const analysisResult = h.call("ai_panic", {
      operation: "analyze_prompt",
      prompt: "Implement a TypeScript MCP integration. It must keep the project database isolated. Verify with tests and an independent PASS.",
      project: "panic-test-project",
      constraints: ["Only temporary databases may be used in tests."],
    });
    const analysis = analysisResult.analysis as Record<string, unknown>;
    assert.equal(typeof analysis.analysis_id, "string");
    assert.ok(Array.isArray(analysis.task_graph));
    assert.ok(Array.isArray(analysis.requirements));
    for (const requirement of analysis.requirements as Array<Record<string, unknown>>) {
      assert.ok((requirement.task_ids as unknown[]).length > 0);
      assert.ok((requirement.acceptance_ids as unknown[]).length > 0);
    }

    const planResult = h.call("ai_panic", {
      operation: "create_plan",
      analysis_id: analysis.analysis_id as string,
      project: "panic-test-project",
      idempotency_key: "create-plan-once",
    });
    const repeatedPlanResult = h.call("ai_panic", {
      operation: "create_plan",
      analysis_id: analysis.analysis_id as string,
      project: "panic-test-project",
      idempotency_key: "create-plan-once",
    });
    assert.equal(repeatedPlanResult.plan_id, planResult.plan_id);
    const planId = planResult.plan_id as string;
    const tasks = planResult.tasks as Array<Record<string, unknown>>;
    const preflight = tasks.find((task) => task.node_id === "preflight");
    assert.ok(preflight);
    const role = h.call("ai_panic", { operation: "get_agent_profile", agent_id: preflight.owner_role as string });
    assert.equal(role.agent_id, preflight.owner_role);
    assert.match(String(role.prompt_hash), /^[a-f0-9]{64}$/u);
    assert.throws(() => h.call("ai_panic", {
      operation: "claim_task",
      plan_id: planId,
      project: "panic-test-project",
      task_id: preflight.task_id as string,
      agent_id: preflight.owner_role as string,
      prompt_hash: "0".repeat(64),
    }), /AI_PANIC_ROLE_HASH_MISMATCH/u);

    const claimed = h.call("ai_panic", {
      operation: "claim_task",
      plan_id: planId,
      project: "panic-test-project",
      task_id: preflight.task_id as string,
      agent_id: preflight.owner_role as string,
      prompt_hash: role.prompt_hash as string,
      idempotency_key: "claim-preflight-once",
    });
    const task = claimed.task as Record<string, unknown>;
    assert.equal(task.status, "RUNNING");
    const result = h.call("ai_panic", {
      operation: "submit_result",
      plan_id: planId,
      project: "panic-test-project",
      task_id: task.task_id as string,
      agent_id: preflight.owner_role as string,
      result: { summary: "preflight complete", evidence: ["temporary fixture inspected"], checks: ["coverage"], changed_files: [], blockers: [] },
      checks: ["coverage"],
      idempotency_key: "result-preflight-once",
    });
    assert.equal((result.task as Record<string, unknown>).status, "COMPLETED");

    const gate = h.call("ai_panic", { operation: "get_gate", plan_id: planId, project: "panic-test-project" });
    assert.equal(gate.status, "BLOCKED");
    const stats = h.call("ai_panic", { operation: "stats", project: "panic-test-project" });
    assert.equal(stats.plans, 1);
    assert.equal(stats.completed_tasks, 1);

    const tableNames = h.panic.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{ name: string }>;
    assert.ok(tableNames.some((table) => table.name === "ai_panic_plans"));
    // V17 always provisions the unified primary schema. This fixture injects
    // an explicit legacy sidecar opener, so lifecycle rows must remain in that
    // sidecar even though the primary tables exist for the default path.
    assert.equal(h.panic.storage, "separate_sqlite");
    const primaryTables = h.primary.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'ai_panic_%'").all() as unknown[];
    assert.ok(primaryTables.length > 0);
    assert.equal(Number((h.primary.db.prepare("SELECT COUNT(*) AS n FROM ai_panic_plans").get() as { n?: unknown }).n ?? 0), 0);
  } finally {
    h.close();
  }
});

test("AI Panic refuses finalization without a current independent PASS", () => {
  const h = harness();
  try {
    const analysisResult = h.call("ai_panic", { operation: "analyze_prompt", prompt: "Add a tested backend API.", project: "panic-test-project" });
    const planResult = h.call("ai_panic", { operation: "create_plan", analysis_id: (analysisResult.analysis as Record<string, unknown>).analysis_id as string, project: "panic-test-project" });
    const result = h.call("ai_panic", { operation: "finalize_task", plan_id: planResult.plan_id as string, project: "panic-test-project" });
    assert.fail(`expected refusal, got ${JSON.stringify(result)}`);
  } catch (error) {
    assert.match(String(error), /AI_PANIC_FINALIZE_INCOMPLETE|AI_PANIC_GATE_REQUIRED/u);
  } finally {
    h.close();
  }
});

test("AI Panic refuses a caller-supplied PASS without an integrated analyzer dispatch", () => {
  const h = harness();
  try {
    const analysisResult = h.call("ai_panic", {
      operation: "analyze_prompt",
      prompt: "Implement and verify a small TypeScript MCP change.",
      project: "panic-test-project",
    });
    const planResult = h.call("ai_panic", {
      operation: "create_plan",
      analysis_id: (analysisResult.analysis as Record<string, unknown>).analysis_id as string,
      project: "panic-test-project",
    });
    const planId = planResult.plan_id as string;
    const gateCriteria = ((planResult.gate as Record<string, unknown>).criteria as string[]).map((criterion) => criterion.split(":", 1)[0]);

    for (;;) {
      const snapshot = h.call("ai_panic", { operation: "get_plan", plan_id: planId, project: "panic-test-project" });
      const ready = (snapshot.tasks as Array<Record<string, unknown>>).find((task) => task.status === "READY");
      if (ready === undefined) break;
      const profile = h.call("ai_panic", { operation: "get_agent_profile", agent_id: ready.owner_role as string });
      const claimed = h.call("ai_panic", {
        operation: "claim_task",
        plan_id: planId,
        project: "panic-test-project",
        task_id: ready.task_id as string,
        agent_id: profile.agent_id as string,
        prompt_hash: profile.prompt_hash as string,
      });
      h.call("ai_panic", {
        operation: "submit_result",
        plan_id: planId,
        project: "panic-test-project",
        task_id: (claimed.task as Record<string, unknown>).task_id as string,
        agent_id: profile.agent_id as string,
        result: { summary: `completed ${ready.node_id as string}`, evidence: ["synthetic acceptance fixture"], checks: ["focused synthetic check"], changed_files: [], blockers: [] },
        checks: ["focused synthetic check"],
      });
    }

    const verdict = h.call("ai_panic", {
      operation: "record_verdict",
      plan_id: planId,
      project: "panic-test-project",
      analyzer_id: "external.acceptance.fixture",
      analyzer_version: "2026-10-21",
      verdict: "PASS",
      criteria: gateCriteria,
      tests: ["AI Panic MCP lifecycle"],
      result_id: "fixture-result-1",
      result_version: "1",
      evidence: "Independent fixture analyzer reviewed the completed plan and returned PASS.",
    });
    assert.equal(verdict.status, "BLOCKED");
    assert.equal(verdict.valid, false);
    assert.throws(() => h.call("ai_panic", { operation: "finalize_task", plan_id: planId, project: "panic-test-project" }), /AI_PANIC_FINALIZE_GATE_REQUIRED/u);
  } finally {
    h.close();
  }
});

test("AI Panic rejects dependency cycles before a plan can be persisted", () => {
  const analysis = analyzePrompt({ prompt: "Implement a tested TypeScript change.", project: "cycle-project" });
  const first = analysis.task_graph[0];
  const second = analysis.task_graph[1];
  first.depends_on = [second.id];
  second.depends_on = [first.id];
  assert.throws(() => validateAnalysis(analysis), /task graph contains a dependency cycle/u);
});

test("AI Panic serializes overlapping file scopes and releases them after failure", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-ai-panic-conflict-"));
  const store = openAiPanicStore({ path: join(root, "panic.sqlite"), env: { BLACKBIRD_DB: join(root, "primary.sqlite") }, cwd: root });
  try {
    const analysis = analyzePrompt({ prompt: "Implement and verify a TypeScript change.", project: "conflict-project" });
    const implementation = analysis.task_graph.find((node) => node.id === "implementation");
    const verification = analysis.task_graph.find((node) => node.id === "verification");
    assert.ok(implementation);
    assert.ok(verification);
    implementation.depends_on = [];
    verification.depends_on = [];
    validateAnalysis(analysis);
    saveAnalysis(store, analysis);
    const plan = createPlan(store, { analysis_id: analysis.analysis_id, project: "conflict-project" });
    const implementationRole = getAgentProfile("bbdb.typescript-javascript.v1");
    const verificationRole = getAgentProfile("bbdb.testing-regression.v1");
    const implementationTask = (plan.tasks as Array<Record<string, unknown>>).find((task) => task.node_id === "implementation");
    const verificationTask = (plan.tasks as Array<Record<string, unknown>>).find((task) => task.node_id === "verification");
    assert.ok(implementationTask);
    assert.ok(verificationTask);
    claimTask(store, { plan_id: String(plan.plan_id), task_id: String(implementationTask.task_id), agent_id: implementationRole.agent_id, prompt_hash: implementationRole.prompt_hash }, "conflict-project");
    assert.throws(() => claimTask(store, { plan_id: String(plan.plan_id), task_id: String(verificationTask.task_id), agent_id: verificationRole.agent_id, prompt_hash: verificationRole.prompt_hash }, "conflict-project"), /task file scope conflicts with a running task/u);
    reportProgress(store, { plan_id: String(plan.plan_id), task_id: String(implementationTask.task_id), agent_id: implementationRole.agent_id, status: "FAILED", message: "synthetic failure" }, "conflict-project");
    const released = claimTask(store, { plan_id: String(plan.plan_id), task_id: String(verificationTask.task_id), agent_id: verificationRole.agent_id, prompt_hash: verificationRole.prompt_hash }, "conflict-project");
    assert.equal((released.task as Record<string, unknown>).status, "RUNNING");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

