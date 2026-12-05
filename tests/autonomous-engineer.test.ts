import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { portableBase } from "./support/portable.ts";

import {
  BaeError,
  AutonomousEngineer,
  CapabilityBuilder,
  CapabilityRegistry,
  createBaeMemoryAdapter,
  createBaeDispatchAdapter,
  createDefaultBaeTools,
  ExperimentEngine,
  LocalLlmPlanner,
  MockLlmProvider,
  normalizePlannerCapabilityFields,
  openBaeStore,
  runAiPanicTask,
  ToolBroker,
  type BaeCapability,
  type BaeToolContext,
  type BaeTool,
  type BaePlanner,
  type PlannerContext,
  type PlannerDecision,
} from "../src/core/autonomous-engineer.ts";
import { analyzePrompt, createPlan, dispatchTask, getAgentProfile, getPlan, openAiPanicStore, saveAnalysis } from "../src/core/ai-panic.ts";
import { recommendExperienceStrategy } from "../src/core/experience-brain.ts";
import { openExperienceStore } from "../src/core/experience.ts";
import { BaeMemoryBridge, BaeMemoryOutbox } from "../src/core/bae-memory-outbox.ts";
import { migrate, openStore } from "../src/core/store.ts";

function fixture(): { root: string; lab: string; db: string; cleanupRoot: string } {
  const testTempRoot = join(portableBase(), "bae-tests");
  mkdirSync(testTempRoot, { recursive: true });
  const cleanupRoot = mkdtempSync(join(testTempRoot, "fixture-"));
  const root = join(cleanupRoot, "project");
  const lab = join(cleanupRoot, "lab");
  mkdirSync(root, { recursive: true });
  mkdirSync(lab, { recursive: true });
  const db = join(root, "bae.sqlite");
  writeFileSync(join(root, "sample.txt"), "needle in a controlled fixture\n", "utf8");
  writeFileSync(join(root, "verification.test.ts"), "import test from 'node:test'; import assert from 'node:assert/strict'; test('fixture verification', () => assert.equal(2 + 2, 4));\n", "utf8");
  return { root, lab, db, cleanupRoot };
}

function config(fixtureValue: ReturnType<typeof fixture>, mode: "observe" | "autonomous-lab" = "autonomous-lab") {
  return { project: "bae-test", root: fixtureValue.root, labRoot: fixtureValue.lab, dbPath: fixtureValue.db, mode, taskTimeoutMs: 20_000, maxStepsPerTask: 8, maxModelCalls: 8, env: { BLACKBIRD_DB: join(fixtureValue.root, "primary.sqlite") } } as const;
}

function prepareBaeBrainCase(f: ReturnType<typeof fixture>, taskGoal: string, traceRoot = f.root) {
  const panic = openAiPanicStore({ path: join(f.root, "panic.sqlite"), env: { BLACKBIRD_DB: join(f.root, "primary.sqlite") }, cwd: f.root });
  const policy = openStore({ path: join(f.root, "policy.sqlite"), schemaCheck: "skip" });
  migrate(policy.db);
  const experience = openExperienceStore({ path: join(f.cleanupRoot, "experience.sqlite"), root: f.root });
  const analysis = analyzePrompt({ prompt: taskGoal, project: "bae-test" });
  saveAnalysis(panic, analysis);
  const plan = createPlan(panic, { analysis_id: analysis.analysis_id, project: "bae-test" });
  const task = (plan.tasks as Array<Record<string, unknown>>).find((candidate) => candidate.status === "READY");
  assert.ok(task);
  const taskId = String(task.task_id);
  const planId = String(plan.plan_id);
  const role = getAgentProfile(String(task.owner_role));
  const recommendation = recommendExperienceStrategy({
    task: taskGoal,
    project: "bae-test",
    root: traceRoot,
    scope: "PROJECT",
    task_id: taskId,
    plan_id: planId,
    investigation_id: `investigation-${taskId}`,
    session_id: `session-${taskId}`,
    turn_id: `turn-${taskId}`,
    currentRevision: "bae-trace-revision",
    policyDb: policy.db,
    db: policy.db,
  }, experience);
  assert.equal(recommendation.status, "OK");
  return { panic, policy, experience, taskId, planId, agentId: role.agent_id, recommendation };
}

function verifiedCatalogPlanner(): ScriptedPlanner {
  return new ScriptedPlanner((_context, count) => {
    if (count === 1) return decision("CALL_TOOL", { toolId: "bae.search_text", arguments: { query: "needle" } });
    if (count === 2) return decision("CALL_TOOL", { toolId: "bae.read_file", arguments: { path: "sample.txt" } });
    if (count === 3) return decision("CALL_TOOL", { toolId: "bae.search_text", arguments: { query: "needle" } });
    if (count === 4) return decision("CALL_TOOL", { toolId: "bae.capability_list", arguments: {} });
    return decision("COMPLETE");
  });
}

function decision(action: PlannerDecision["action"], extra: Partial<PlannerDecision> = {}): PlannerDecision {
  return { schemaVersion: 1, action, goal: "test", rationale: "bounded test decision", expectedResult: "observable result", successCriteria: ["the result is observed"], capabilityId: null, capabilityVersion: null, verification: action === "COMPLETE" ? ["the latest tool result is independently observed"] : undefined, ...extra };
}

class ScriptedPlanner implements BaePlanner {
  readonly contexts: PlannerContext[] = [];
  private readonly handler: (context: PlannerContext, count: number) => PlannerDecision;
  private count = 0;
  constructor(handler: (context: PlannerContext, count: number) => PlannerDecision) { this.handler = handler; }
  async decide(context: PlannerContext): Promise<PlannerDecision> { this.contexts.push(context); this.count += 1; return this.handler(context, this.count); }
}

function skipWithoutChildProcessPermission(t: { skip: (message: string) => void }): boolean {
  const permission = (process as unknown as { permission?: { has?: (name: string) => boolean } }).permission;
  if (permission?.has?.("child") !== false) return false;
  t.skip("nested child-process verification is unavailable under the restricted BAE test sandbox");
  return true;
}

test("local model chooses different next actions from updated evidence and completes only after verification", async (t) => {
  if (skipWithoutChildProcessPermission(t)) return;
  const f = fixture();
  try {
    const provider = new MockLlmProvider(() => {
      const call = provider.requests.length;
      if (call === 1) return { schemaVersion: 1, action: "CALL_TOOL", goal: "inspect the fixture", rationale: "read the file first", expectedResult: "file contents", successCriteria: ["file read"], toolId: "bae.read_file", capabilityId: null, capabilityVersion: null, arguments: { path: "sample.txt" } };
      if (call === 2) return { schemaVersion: 1, action: "CALL_TOOL", goal: "search the fixture", rationale: "the first result is insufficient", expectedResult: "a matching line", successCriteria: ["match found"], toolId: "bae.search_text", capabilityId: null, capabilityVersion: null, arguments: { query: "needle" } };
       if (call === 3) return { schemaVersion: 1, action: "CALL_TOOL", goal: "run the verification", rationale: "the search found the target; execute the bounded test before completion", expectedResult: "test passes", successCriteria: ["verification test passed"], toolId: "bae.run_tests", capabilityId: null, capabilityVersion: null, arguments: { files: ["verification.test.ts"] } };
       return { schemaVersion: 1, action: "COMPLETE", goal: "finish", rationale: "the bounded test completed successfully", expectedResult: "verified completion", successCriteria: ["verification test passed"], hypotheses: null, toolId: null, capabilityId: null, capabilityVersion: null, arguments: null, verification: ["bae.run_tests exited with code 0"], escalationReason: null };
    });
    const runtime = new AutonomousEngineer({ config: config(f), planner: new LocalLlmPlanner(provider) });
    const task = runtime.enqueue({ title: "dynamic fixture", goal: "inspect and search a file" });
    const result = await runtime.runTask(task.taskId);
    assert.equal(result.outcome, "COMPLETED");
    assert.deepEqual(result.steps.map((step) => step.toolId), ["bae.read_file", "bae.search_text", "bae.run_tests", null]);
    assert.equal(provider.requests.length, 4);
    runtime.close();
  } finally { rmSync(f.cleanupRoot, { recursive: true, force: true }); }
});

test("planner strips invented capability identity from an unbound tool", () => {
  const decision = decisionForCapabilityRegression();
  const normalized = normalizePlannerCapabilityFields(decision, [{
    id: "bae.read_file",
    name: "Read file",
    description: "bounded read",
    risk: "READ_ONLY",
    permissions: ["bae.read"],
    inputSchema: { type: "object" },
    version: "1",
  }]);
  assert.equal(normalized.capabilityId, undefined);
  assert.equal(normalized.capabilityVersion, undefined);
});

test("planner preserves capability identity for a bound tool", () => {
  const decision = decisionForCapabilityRegression("cap-read");
  const normalized = normalizePlannerCapabilityFields(decision, [{
    id: "bae.read_file",
    name: "Read file",
    description: "bounded read",
    risk: "READ_ONLY",
    permissions: ["bae.read"],
    inputSchema: { type: "object" },
    version: "1",
    capabilityId: "cap-read",
    capabilityVersion: "1",
    capabilityContract: { tool_id: "bae.read_file" },
  }]);
  assert.equal(normalized.capabilityId, "cap-read");
  assert.equal(normalized.capabilityVersion, "1");
});

function decisionForCapabilityRegression(capabilityId = "codex-invented-capability"): PlannerDecision {
  return decision("CALL_TOOL", {
    toolId: "bae.read_file",
    capabilityId,
    capabilityVersion: "1",
    arguments: { path: "sample.txt" },
  });
}

test("runtime normalizes an invented capability before invoking an unbound tool", async (t) => {
  if (skipWithoutChildProcessPermission(t)) return;
  const f = fixture();
  try {
    const planner = new ScriptedPlanner((_context, count) => count === 1
      ? decision("CALL_TOOL", { toolId: "bae.read_file", capabilityId: "codex-invented-capability", capabilityVersion: "1", arguments: { path: "sample.txt" } })
      : count === 2
        ? decision("CALL_TOOL", { toolId: "bae.run_tests", arguments: { files: ["verification.test.ts"] } })
        : decision("COMPLETE"));
    const runtime = new AutonomousEngineer({ config: config(f), planner });
    const task = runtime.enqueue({ title: "capability normalization", goal: "read and verify the fixture" });
    const result = await runtime.runTask(task.taskId);
    assert.equal(result.outcome, "COMPLETED");
    assert.equal(result.steps[0]?.toolId, "bae.read_file");
    assert.equal(result.steps[0]?.toolResult?.status, "SUCCESS");
    assert.notEqual(result.steps[0]?.toolResult?.errorCode, "BAE_CAPABILITY_BINDING_INVALID");
    runtime.close();
  } finally { rmSync(f.cleanupRoot, { recursive: true, force: true }); }
});

test("model-call efficiency telemetry preserves non-secret context measurements", async (t) => {
  if (skipWithoutChildProcessPermission(t)) return;
  const f = fixture();
  try {
    const provider = new MockLlmProvider(() => provider.requests.length === 1
      ? { schemaVersion: 1, action: "CALL_TOOL", goal: "run verification", rationale: "the fixture needs an independent test", expectedResult: "tests pass", successCriteria: ["verification passes"], toolId: "bae.run_tests", capabilityId: null, capabilityVersion: null, arguments: { files: ["verification.test.ts"] } }
      : { schemaVersion: 1, action: "COMPLETE", goal: "finish", rationale: "the verification passed", expectedResult: "verified completion", successCriteria: ["verification passes"], hypotheses: null, toolId: null, capabilityId: null, capabilityVersion: null, arguments: null, verification: ["the test run is independently observed"], escalationReason: null });
    const runtime = new AutonomousEngineer({ config: config(f), planner: new LocalLlmPlanner(provider) });
    const task = runtime.enqueue({ title: "telemetry fixture", goal: "run the bounded verification" });
    assert.equal((await runtime.runTask(task.taskId)).outcome, "COMPLETED");
    const event = runtime.status().recent_events.find((candidate) => candidate.event_type === "MODEL_CALL_EFFICIENCY");
    assert.ok(event);
    const payload = JSON.parse(String(event.payload_json)) as { context?: { prepared_utf8_bytes?: unknown; estimated_input_tokens?: unknown; provider_input_tokens?: unknown } };
    assert.equal(typeof payload.context?.prepared_utf8_bytes, "number");
    assert.equal(typeof payload.context?.estimated_input_tokens, "number");
    assert.equal(payload.context?.provider_input_tokens, null);
    runtime.close();
  } finally { rmSync(f.cleanupRoot, { recursive: true, force: true }); }
});

test("task deadline bounds a late planner decision and prevents post-deadline actions", async (t) => {
  if (skipWithoutChildProcessPermission(t)) return;
  const f = fixture();
  let plannerCalls = 0;
  let runtime: AutonomousEngineer | undefined;
  let resumedRuntime: AutonomousEngineer | undefined;
  const planner: BaePlanner = {
    providerId: "deadline-test",
    providerName: "injected",
    async decide() {
      plannerCalls += 1;
      if (plannerCalls === 1) await new Promise((resolve) => setTimeout(resolve, 1_100));
      if (plannerCalls === 2) return decision("CALL_TOOL", { toolId: "bae.run_tests", arguments: { files: ["verification.test.ts"] } });
      if (plannerCalls === 3) return decision("COMPLETE");
      return decision("CALL_TOOL", { toolId: "bae.read_file", arguments: { path: "sample.txt" } });
    },
  };
  try {
    runtime = new AutonomousEngineer({ config: { ...config(f), taskTimeoutMs: 1_000 }, planner });
    const task = runtime.enqueue({ title: "deadline", goal: "do not execute after the task deadline" });
    const result = await runtime.runTask(task.taskId);
    assert.equal(result.outcome, "BLOCKED");
    assert.equal(result.reason, "task deadline reached after planner result");
    assert.equal(plannerCalls, 1);
    assert.equal(result.steps.length, 1);
    assert.equal(result.steps[0]?.status, "PLANNED");
    assert.equal(result.steps[0]?.toolResult, null);
    assert.equal(runtime.getTask(task.taskId).status, "WAITING");
    const deadlineEvent = runtime.store.db.prepare("SELECT payload_json FROM bae_events WHERE project=? AND task_id=? AND event_type='TASK_DEADLINE_EXPIRED'").get(runtime.config.project, task.taskId) as { payload_json: string } | undefined;
    assert.ok(deadlineEvent);
    const deadlineEvidence = JSON.parse(deadlineEvent.payload_json) as Record<string, unknown>;
    assert.equal(deadlineEvidence.timeout_owner, "task");
    assert.equal(deadlineEvidence.stage, "planner_result");
    assert.equal(deadlineEvidence.timeout_ms, 1_000);
    assert.equal(deadlineEvidence.remaining_budget_ms, 0);
    assert.ok(Number(deadlineEvidence.elapsed_ms) >= 1_000);
    assert.equal(deadlineEvidence.provider_id, "injected");

    runtime.close();
    runtime = undefined;
    resumedRuntime = new AutonomousEngineer({ config: { ...config(f), taskTimeoutMs: 20_000 }, planner });
    const resumed = await resumedRuntime.runTask(task.taskId);
    assert.equal(plannerCalls, 1, "an expired task does not receive a fresh planner budget");
    assert.equal(resumed.steps[0]?.toolResult, null, "the late planner decision remains an unexecuted checkpoint");
    assert.equal(resumed.steps[0]?.toolId, "bae.read_file");
    assert.equal(resumed.task.status, "BLOCKED");
    assert.equal(resumed.outcome, "BLOCKED");
    assert.equal(resumed.reason, "task timeout");
    resumedRuntime.close();
    resumedRuntime = undefined;
  } finally {
    resumedRuntime?.close();
    runtime?.close();
    rmSync(f.cleanupRoot, { recursive: true, force: true });
  }
});

test("late tool results remain checkpointed after the cumulative deadline", async () => {
  const f = fixture();
  let plannerCalls = 0;
  let executions = 0;
  let runtime: AutonomousEngineer | undefined;
  const slowTool: BaeTool = {
    id: "bae.slow_verified",
    name: "Slow verified fixture",
    description: "returns one verified result after the task deadline",
    inputSchema: { type: "object", additionalProperties: false },
    resultSchema: { type: "object" },
    risk: "READ_ONLY",
    permissions: ["bae.read"],
    timeoutMs: 4_000,
    async execute() {
      executions += 1;
      await new Promise((resolve) => setTimeout(resolve, 2_100));
      return { status: "SUCCESS", summary: "slow result", verified: true, verificationKind: "test_run" };
    },
  };
  const planner: BaePlanner = {
    providerId: "late-tool-test",
    providerName: "injected",
    async decide() {
      plannerCalls += 1;
      return plannerCalls === 1
        ? decision("CALL_TOOL", { toolId: slowTool.id, arguments: {} })
        : decision("COMPLETE");
    },
  };
  try {
    runtime = new AutonomousEngineer({ config: { ...config(f), taskTimeoutMs: 2_000 }, planner, tools: [slowTool] });
    const task = runtime.enqueue({ title: "late tool", goal: "checkpoint a slow verified tool result" });
    const first = await runtime.runTask(task.taskId);
    assert.equal(first.outcome, "BLOCKED");
    assert.equal(first.reason, "task deadline reached after tool result");
    assert.equal(first.steps[0]?.status, "EXECUTED");
    assert.equal(first.steps[0]?.toolResult?.status, "SUCCESS");
    assert.equal(executions, 1);

    const resumed = await runtime.runTask(task.taskId);
    assert.equal(resumed.outcome, "BLOCKED");
    assert.equal(resumed.task.status, "WAITING");
    assert.equal(resumed.reason, "task deadline reached after persisted progress");
    assert.equal(executions, 1, "the completed tool action is not repeated after resume");
    assert.equal(plannerCalls, 1, "an expired task does not start another planner call");
    runtime.close();
    runtime = undefined;
  } finally {
    runtime?.close();
    rmSync(f.cleanupRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("persisted progress remains resumable when the deadline expires before replanning", async () => {
  const f = fixture();
  let plannerCalls = 0;
  const planner: BaePlanner = {
    providerId: "persisted-progress-test",
    providerName: "injected",
    async decide() {
      plannerCalls += 1;
      throw new Error("planner must not run after the deadline");
    },
  };
  try {
    const runtime = new AutonomousEngineer({
      config: { ...config(f), taskTimeoutMs: 1_000 },
      planner,
      memory: {
        async search() { await new Promise((resolve) => setTimeout(resolve, 1_100)); return []; },
        saveVerified() { /* fixture */ },
      },
    });
    const task = runtime.enqueue({ title: "persisted progress", goal: "resume after a saved tool result" });
    const planned = decision("CALL_TOOL", { toolId: "bae.read_file", arguments: { path: "sample.txt" } });
    runtime.store.saveDecision(task.taskId, 1, planned, true);
    runtime.store.saveStepResult(task.taskId, 1, "bae.read_file", { status: "SUCCESS", summary: "already read", verified: true, verificationKind: "command_output" }, "EXECUTED");
    runtime.store.setTask(task.taskId, { status: "WAITING", stepCount: 1, nextStep: "REPLAN" });

    const result = await runtime.runTask(task.taskId);
    assert.equal(result.outcome, "BLOCKED");
    assert.equal(result.reason, "task deadline reached after persisted progress");
    assert.equal(result.task.status, "WAITING");
    assert.equal(plannerCalls, 0);
    assert.equal(result.steps[0]?.toolResult?.summary, "already read");
    runtime.close();
  } finally {
    rmSync(f.cleanupRoot, { recursive: true, force: true });
  }
});

test("test evidence survives bounded persistence and is available after runtime restart", async () => {
  const f = fixture();
  let executions = 0;
  let firstRuntime: AutonomousEngineer | undefined;
  let resumedRuntime: AutonomousEngineer | undefined;
  const testTool: BaeTool = {
    id: "bae.run_tests",
    name: "Delayed fixture tests",
    description: "Return a large bounded test result after the task deadline.",
    inputSchema: { type: "object", additionalProperties: false },
    resultSchema: { type: "object" },
    risk: "READ_ONLY",
    permissions: ["bae.test"],
    timeoutMs: 5_000,
    version: "1",
    async execute() {
      executions += 1;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 2_100));
      return {
        status: "SUCCESS",
        summary: "fixture tests passed",
        data: { exitCode: 0, testedFiles: ["verification.test.ts"], stdout: `${"x".repeat(8_000)}stdout-final-marker`, stderr: `${"y".repeat(8_000)}stderr-final-marker` },
        verified: true,
        verificationKind: "test_run",
      };
    },
  };
  try {
    const firstPlanner = new ScriptedPlanner(() => decision("CALL_TOOL", { toolId: testTool.id, arguments: {} }));
    firstRuntime = new AutonomousEngineer({ config: { ...config(f), taskTimeoutMs: 2_000 }, planner: firstPlanner, tools: [testTool] });
    const task = firstRuntime.enqueue({ title: "resume test evidence", goal: "run and verify verification.test.ts" });
    const first = await firstRuntime.runTask(task.taskId);
    assert.equal(first.outcome, "BLOCKED");
    assert.equal(first.reason, "task deadline reached after tool result");
    assert.equal(first.steps[0]?.status, "EXECUTED");
    const storedData = JSON.parse(String(first.steps[0]?.toolResult?.data)) as Record<string, unknown>;
    assert.equal(storedData.exitCode, 0);
    assert.deepEqual(storedData.testedFiles, ["verification.test.ts"]);
    assert.ok(String(storedData.stdout).length <= 1_500, JSON.stringify(storedData).slice(0, 500));
    assert.ok(String(storedData.stderr).length <= 1_500, JSON.stringify(storedData).slice(0, 500));
    assert.ok(String(storedData.stdout).endsWith("stdout-final-marker"));
    assert.ok(String(storedData.stderr).endsWith("stderr-final-marker"));
    firstRuntime.close();
    firstRuntime = undefined;

    const mockProvider = new MockLlmProvider(() => ({ schemaVersion: 1, action: "COMPLETE", goal: "finish the verified test run", rationale: "the persisted test result is successful", expectedResult: "verified completion", successCriteria: ["exit code is zero"], hypotheses: [], toolId: null, capabilityId: null, capabilityVersion: null, arguments: null, verification: ["verification.test.ts completed with exit code zero"], escalationReason: null }));
    resumedRuntime = new AutonomousEngineer({ config: { ...config(f), taskTimeoutMs: 5_000 }, provider: mockProvider });
    const resumed = await resumedRuntime.runTask(task.taskId);
    assert.equal(resumed.outcome, "BLOCKED");
    assert.equal(resumed.task.status, "WAITING");
    assert.equal(resumed.reason, "task deadline reached after persisted progress");
    assert.equal(mockProvider.requests.length, 0, "an expired persisted deadline does not start a new planner call");
    assert.equal(executions, 1, "a persisted successful tool result is not executed again");
    const resumedData = JSON.parse(String(resumed.steps[0]?.toolResult?.data)) as Record<string, unknown>;
    assert.equal(resumedData.exitCode, 0);
    assert.deepEqual(resumedData.testedFiles, ["verification.test.ts"]);
    assert.ok(String(resumedData.stdout).endsWith("stdout-final-marker"));
    assert.ok(String(resumedData.stderr).endsWith("stderr-final-marker"));
  } finally {
    firstRuntime?.close();
    resumedRuntime?.close();
    rmSync(f.cleanupRoot, { recursive: true, force: true });
  }
});

test("planner prompt retains recent action paths without replaying large step payloads", async () => {
  const f = fixture();
  let runtime: AutonomousEngineer | undefined;
  try {
    runtime = new AutonomousEngineer({ config: config(f), planner: new ScriptedPlanner(() => decision("ESCALATE", { escalationReason: "fixture" })) });
    const task = runtime.enqueue({ title: "compact history", goal: "retain recent research paths" });
    const history = Array.from({ length: 30 }, (_, index) => {
      const path = `src/core/component-${index}.ts`;
      return {
        stepId: `step-${index}`,
        taskId: task.taskId,
        sequence: index + 1,
        decision: decision("CALL_TOOL", { goal: "inspect a connected component", toolId: "bae.read_file", arguments: { path, content: "a".repeat(5_000) } }),
        toolId: "bae.read_file",
        toolResult: { status: "SUCCESS" as const, summary: `read ${path}`, verified: true, verificationKind: "file_read" as const, data: { path, content: "b".repeat(5_000) } },
        status: "EXECUTED" as const,
        createdAt: new Date(0).toISOString(),
      };
    });
    const mockProvider = new MockLlmProvider(() => ({ schemaVersion: 1, action: "ESCALATE", goal: "stop", rationale: "the context fixture is complete", expectedResult: "no tool call", successCriteria: ["context was serialized"], hypotheses: [], toolId: null, capabilityId: null, capabilityVersion: null, arguments: null, verification: null, escalationReason: "context fixture" }));
    await new LocalLlmPlanner(mockProvider).decide({ task, observations: [], history, tools: [], knowledge: [], latestResult: null });
    const encoded = mockProvider.requests[0]!.user;
    assert.match(mockProvider.requests[0]!.system, /verification must be null or an array of strings/u);
    assert.ok(encoded.length < 16_000);
    const plannerInput = JSON.parse(encoded) as { history: Array<{ sequence: number; toolId: string; arguments: { path: string; content: string }; result: { data: { path: string; content: string } } }> };
    assert.ok(plannerInput.history.length > 0 && plannerInput.history.length <= 24);
    assert.equal(plannerInput.history[0]?.sequence, 30 - plannerInput.history.length + 1);
    assert.equal(plannerInput.history.at(-1)?.sequence, 30);
    assert.equal(plannerInput.history.at(-1)?.arguments.path, "src/core/component-29.ts");
    assert.equal(plannerInput.history.at(-1)?.result.data.path, "src/core/component-29.ts");
    assert.ok(plannerInput.history.every((step) => step.arguments.content.startsWith("[omitted ")));
    assert.ok(plannerInput.history.every((step) => step.result.data.content.length <= 334));
  } finally {
    runtime?.close();
    rmSync(f.cleanupRoot, { recursive: true, force: true });
  }
});

test("provider timeout after a completed tool step resumes without repeating the tool", async () => {
  const f = fixture();
  let plannerCalls = 0;
  let executions = 0;
  const planner: BaePlanner = {
    providerId: "codex-timeout-recovery",
    providerName: "codex",
    lastCall: undefined,
    async decide() {
      plannerCalls += 1;
      if (plannerCalls === 1) return decision("CALL_TOOL", { toolId: "bae.read_file", arguments: { path: "sample.txt" } });
      if (plannerCalls === 2) {
        planner.lastCall = { providerId: "codex", durationMs: 10, outcome: "ERROR", errorCode: "BAE_CODEX_TIMEOUT" };
        throw new BaeError("BAE_CODEX_TIMEOUT", "Codex planner call timed out");
      }
      return decision("COMPLETE");
    },
  };
  const countedRead: BaeTool = {
    id: "bae.read_file",
    name: "Counted read",
    description: "fixture read",
    inputSchema: { type: "object", required: ["path"], properties: { path: { type: "string" } }, additionalProperties: false },
    resultSchema: { type: "object" },
    risk: "READ_ONLY",
    permissions: ["bae.read"],
    timeoutMs: 1_000,
    async execute() {
      executions += 1;
      return { status: "SUCCESS", summary: "counted read", verified: true, verificationKind: "command_output" };
    },
  };
  try {
    const runtime = new AutonomousEngineer({ config: { ...config(f), provider: "codex", taskTimeoutMs: 20_000 }, planner, tools: [countedRead] });
    const task = runtime.enqueue({ title: "provider timeout recovery", goal: "resume after a provider timeout" });
    const first = await runtime.runTask(task.taskId);
    assert.equal(first.outcome, "BLOCKED");
    assert.equal(first.reason, "provider timeout with resumable progress");
    assert.equal(first.task.status, "WAITING");
    assert.equal(first.steps[0]?.toolResult?.status, "SUCCESS");
    assert.equal(executions, 1);

    const resumed = await runtime.runTask(task.taskId);
    assert.equal(resumed.outcome, "COMPLETED");
    assert.equal(plannerCalls, 3);
    assert.equal(executions, 1, "the completed tool step is not repeated after provider timeout");
    runtime.close();
  } finally {
    rmSync(f.cleanupRoot, { recursive: true, force: true });
  }
});

test("SDK-reported Codex timeout keeps completed evidence resumable", async () => {
  const f = fixture();
  let calls = 0;
  const planner: BaePlanner = {
    providerId: "sdk-timeout-test",
    providerName: "codex",
    async decide(context) {
      calls += 1;
      if (calls === 1) throw new BaeError("BAE_CODEX_SDK_TIMEOUT", "Codex SDK or CLI reported a timeout");
      assert.equal(context.latestResult?.summary, "persisted evidence");
      return decision("COMPLETE");
    },
  };
  let runtime: AutonomousEngineer | undefined;
  try {
    runtime = new AutonomousEngineer({ config: { ...config(f), provider: "codex" }, planner });
    const task = runtime.enqueue({ title: "resume SDK timeout", goal: "complete after a remote timeout" });
    runtime.store.saveDecision(task.taskId, 1, decision("CALL_TOOL", { toolId: "bae.read_file", arguments: { path: "sample.txt" } }), true);
    runtime.store.saveStepResult(task.taskId, 1, "bae.read_file", { status: "SUCCESS", summary: "persisted evidence", verified: true, verificationKind: "command_output" }, "EXECUTED");
    runtime.store.setTask(task.taskId, { status: "WAITING", stepCount: 1, nextStep: "REPLAN" });

    const interrupted = await runtime.runTask(task.taskId);
    assert.equal(interrupted.outcome, "BLOCKED");
    assert.equal(interrupted.reason, "Codex SDK/CLI timeout with resumable progress");
    assert.equal(interrupted.task.status, "WAITING");
    assert.equal(interrupted.task.modelCalls, 2);

    const resumed = await runtime.runTask(task.taskId);
    assert.equal(resumed.outcome, "COMPLETED");
    assert.equal(calls, 2);
    assert.equal(resumed.steps.filter((step) => step.toolId === "bae.read_file").length, 1);
  } finally {
    runtime?.close();
    rmSync(f.cleanupRoot, { recursive: true, force: true });
  }
});

test("failed planner attempts consume the persisted model-call budget exactly once", async () => {
  const f = fixture();
  const planner: BaePlanner = {
    providerId: "failing-planner",
    providerName: "injected",
    lastCall: { providerId: "failing-planner", durationMs: 2, outcome: "ERROR", errorCode: "BAE_TEST_FAILURE" },
    async decide() {
      throw new BaeError("BAE_TEST_FAILURE", "planner failed after invocation");
    },
  };
  try {
    const runtime = new AutonomousEngineer({ config: { ...config(f), maxModelCalls: 1 }, planner });
    const task = runtime.enqueue({ title: "failed budget", goal: "count failed planner attempts" });
    const result = await runtime.runTask(task.taskId);
    assert.equal(result.outcome, "FAILED");
    assert.equal(result.task.modelCalls, 1);
    const calls = runtime.store.listModelCalls(runtime.config.project);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.outcome, "ERROR");
    const second = await runtime.runTask(task.taskId);
    assert.equal(second.task.modelCalls, 1);
    assert.equal(runtime.store.listModelCalls(runtime.config.project).length, 1);
    runtime.close();
  } finally {
    rmSync(f.cleanupRoot, { recursive: true, force: true });
  }
});

test("hanging memory search is bounded by the task deadline", async () => {
  const f = fixture();
  let plannerCalls = 0;
  let runtime: AutonomousEngineer | undefined;
  const planner: BaePlanner = {
    providerId: "memory-timeout-planner",
    providerName: "injected",
    async decide() {
      plannerCalls += 1;
      return decision("ESCALATE", { escalationReason: "unexpected planner invocation" });
    },
  };
  try {
    const started = Date.now();
    runtime = new AutonomousEngineer({
      config: { ...config(f), taskTimeoutMs: 2_000 },
      planner,
      memory: {
        search: () => new Promise<unknown[]>(() => {}),
        saveVerified: () => undefined,
      },
    });
    const task = runtime.enqueue({ title: "memory timeout", goal: "bound a stalled context lookup" });
    const result = await runtime.runTask(task.taskId);
    assert.equal(result.outcome, "BLOCKED");
    assert.equal(result.reason, "task timeout");
    assert.equal(plannerCalls, 0);
    assert.ok(Date.now() - started < 4_000);
    runtime.close();
    runtime = undefined;
  } finally {
    runtime?.close();
    rmSync(f.cleanupRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("unknown tools and malformed planner responses cannot execute an action", async () => {
  const f = fixture();
  try {
    const unknown = new ScriptedPlanner((context, count) => count === 1 ? decision("CALL_TOOL", { toolId: "bae.not_registered", arguments: {} }) : decision("ESCALATE", { escalationReason: context.latestResult?.errorCode }));
    const runtime = new AutonomousEngineer({ config: config(f), planner: unknown });
    const task = runtime.enqueue({ title: "unknown", goal: "exercise the missing tool path" });
    const result = await runtime.runTask(task.taskId);
    assert.equal(result.outcome, "BLOCKED");
    assert.equal(result.steps[0]?.toolResult?.errorCode, "BAE_TOOL_NOT_FOUND");
    runtime.close();

    const badArguments = new ScriptedPlanner((context, count) => count === 1 ? decision("CALL_TOOL", { toolId: "bae.read_file", arguments: { path: "sample.txt", unexpected: true } }) : decision("ESCALATE", { escalationReason: context.latestResult?.errorCode }));
    const badRuntime = new AutonomousEngineer({ config: config(f), planner: badArguments });
    const badTask = badRuntime.enqueue({ title: "bad arguments", goal: "return schema errors to the planner" });
    const badResult = await badRuntime.runTask(badTask.taskId);
    assert.equal(badResult.outcome, "BLOCKED");
    assert.equal(badResult.steps[0]?.toolResult?.errorCode, "BAE_TOOL_ARGUMENT_INVALID");
    assert.equal(badResult.task.status, "BLOCKED");
    badRuntime.close();

    const malformed = new MockLlmProvider(() => "not json");
    const invalidRuntime = new AutonomousEngineer({ config: config(f), provider: malformed });
    const invalidTask = invalidRuntime.enqueue({ title: "invalid", goal: "reject malformed output" });
    const invalid = await invalidRuntime.runTask(invalidTask.taskId);
    assert.equal(invalid.outcome, "FAILED");
    assert.equal(invalid.task.lastError, "planner response is not valid JSON");
    invalidRuntime.close();
  } finally { rmSync(f.cleanupRoot, { recursive: true, force: true }); }
});

test("permission policy rejects isolated writes in observe mode and errors return to the next planner decision", async () => {
  const f = fixture();
  try {
    const planner = new ScriptedPlanner((context, count) => {
      if (count === 1) return decision("CALL_TOOL", { toolId: "bae.write_file", arguments: { path: "new.txt", content: "no production write" } });
      if (context.latestResult?.errorCode === "BAE_PERMISSION_DENIED" || context.latestResult?.errorCode === "BAE_MODE_DENIED") return decision("ESCALATE", { escalationReason: "write was refused" });
      return decision("COMPLETE");
    });
    const runtime = new AutonomousEngineer({ config: config(f, "observe"), planner });
    const task = runtime.enqueue({ title: "guard", goal: "try a forbidden lab write" });
    const result = await runtime.runTask(task.taskId);
    assert.equal(result.outcome, "BLOCKED");
    assert.match(result.steps[0]?.toolResult?.errorCode ?? "", /BAE_PERMISSION_DENIED|BAE_MODE_DENIED/u);
    runtime.close();
  } finally { rmSync(f.cleanupRoot, { recursive: true, force: true }); }
});

test("state survives restart, running work is recovered, and cancellation prevents further model calls", async (t) => {
  if (skipWithoutChildProcessPermission(t)) return;
  const f = fixture();
  try {
    const first = new AutonomousEngineer({ config: config(f), planner: new ScriptedPlanner(() => decision("WAIT")) });
    const task = first.enqueue({ title: "recover", goal: "resume after a process restart" });
    first.store.setTask(task.taskId, { status: "RUNNING" });
    first.close();
     const planner = new ScriptedPlanner((context) => context.task.title.startsWith("Investigate ") ? decision("ESCALATE", { escalationReason: "observer fixture is handed to the explicit task" }) : context.latestResult === null ? decision("CALL_TOOL", { toolId: "bae.run_tests", arguments: { files: ["verification.test.ts"] } }) : decision("COMPLETE"));
    const second = new AutonomousEngineer({ config: config(f), planner });
    assert.equal(second.getTask(task.taskId).status, "QUEUED");
    const cancelled = second.enqueue({ title: "cancel", goal: "cancel before execution" });
    second.cancel(cancelled.taskId);
    const cancelledResult = await second.runTask(cancelled.taskId);
    assert.equal(cancelledResult.outcome, "CANCELLED");
    assert.equal(planner.contexts.length, 0);
    const resumed = await second.runTask(task.taskId);
    assert.equal(resumed.outcome, "COMPLETED");
    second.close();
  } finally { rmSync(f.cleanupRoot, { recursive: true, force: true }); }
});

test("capabilities stay inactive until implementation and passing checks", () => {
  const f = fixture();
  let store: ReturnType<typeof openBaeStore> | undefined;
  try {
    store = openBaeStore({ path: f.db, env: { BLACKBIRD_DB: join(f.root, "primary.sqlite") }, cwd: f.root });
    const registry = new CapabilityRegistry(store);
    const proposed = registry.propose("bae-test", { name: "fixture-inspector", version: "1.0.0", contract: { input: "path", output: "matches", tool_id: "bae.fixture_inspector" }, permissions: ["bae.read"] });
    assert.equal(proposed.status, "PROPOSED");
    assert.throws(() => registry.activate(proposed.capabilityId), /tested capability/u);
    registry.markImplemented(proposed.capabilityId);
    assert.throws(() => registry.markTested(proposed.capabilityId, [{ name: "negative", passed: false }]), /passing check/u);
    registry.markTested(proposed.capabilityId, [{ name: "happy path", passed: true, evidence: "fixture" }]);
    const broker = new ToolBroker({ mode: "autonomous-lab", root: f.root, labRoot: f.lab, permissions: ["bae.read"] });
    const active = registry.activateTool(proposed.capabilityId, broker, { id: "bae.fixture_inspector", name: "Fixture inspector", description: "test", inputSchema: { type: "object", additionalProperties: false }, resultSchema: { type: "object" }, risk: "READ_ONLY", permissions: ["bae.read"], timeoutMs: 1000, version: "1.0.0", async execute() { return { status: "SUCCESS", summary: "ok", verified: true }; } });
    assert.equal(active.status, "ACTIVE");
    assert.equal(broker.has("bae.fixture_inspector"), true);
  } finally { store?.close(); rmSync(f.cleanupRoot, { recursive: true, force: true }); }
});

test("capability activation rejects host tool version drift", () => {
  const f = fixture();
  let store: ReturnType<typeof openBaeStore> | undefined;
  try {
    store = openBaeStore({ path: f.db, env: { BLACKBIRD_DB: join(f.root, "primary.sqlite") }, cwd: f.root });
    const registry = new CapabilityRegistry(store);
    const broker = new ToolBroker({ mode: "autonomous-lab", root: f.root, labRoot: f.lab, permissions: ["bae.read", "bae.write.lab"] });
    const capability = registry.propose("bae-test", { name: "versioned-capability", version: "1", contract: { tool_id: "bae.versioned" }, permissions: ["bae.read"] });
    registry.markImplemented(capability.capabilityId);
    registry.markTested(capability.capabilityId, [{ name: "fixture", passed: true, evidence: "version baseline" }]);
    assert.throws(() => registry.activateTool(capability.capabilityId, broker, { id: "bae.versioned", name: "wrong host version", description: "fixture", inputSchema: { type: "object", additionalProperties: false }, resultSchema: { type: "object" }, risk: "READ_ONLY", permissions: ["bae.read"], timeoutMs: 1_000, version: "2", async execute() { return { status: "SUCCESS", summary: "unexpected" }; } }), (error: unknown) => error instanceof BaeError && error.code === "BAE_CAPABILITY_CONTRACT_MISMATCH");
    assert.equal(registry.get(capability.capabilityId).status, "TESTED");
    assert.equal(broker.has("bae.versioned"), false);
  } finally { store?.close(); rmSync(f.cleanupRoot, { recursive: true, force: true }); }
});

test("planner can inspect only its project's persisted capability catalog", async () => {
  const f = fixture();
  const planner = new ScriptedPlanner((_context, count) => count === 1
    ? decision("CALL_TOOL", { toolId: "bae.capability_list", arguments: {} })
    : decision("COMPLETE"));
  const runtime = new AutonomousEngineer({ config: config(f), planner });
  try {
    const own = runtime.capabilities.propose("bae-test", { name: "owned-capability", version: "1", contract: { tool_id: "bae.owned" }, permissions: ["bae.read"] });
    runtime.capabilities.propose("another-project", { name: "foreign-capability", version: "1", contract: { tool_id: "bae.foreign" }, permissions: ["bae.read"] });
    const task = runtime.enqueue({ title: "inspect capability catalog", goal: "read existing project capabilities" });
    const result = await runtime.runTask(task.taskId);
    const listStep = result.steps.find((step) => step.toolId === "bae.capability_list");
    const listTool = runtime.broker.list().find((tool) => tool.id === "bae.capability_list");
    const rawData = listStep?.toolResult?.data;
    const data = typeof rawData === "string"
      ? JSON.parse(rawData) as { project?: string; count?: number; capabilities?: Array<{ capabilityId: string; name: string }> }
      : rawData as { project?: string; count?: number; capabilities?: Array<{ capabilityId: string; name: string }> } | undefined;

    assert.equal(result.outcome, "COMPLETED");
    assert.equal(listStep?.toolResult?.status, "SUCCESS");
    assert.equal(listStep?.toolResult?.verified, true);
    assert.equal(listStep?.toolResult?.verificationKind, "api_response");
    assert.equal(data?.project, "bae-test");
    assert.equal(data?.count, 1);
    assert.deepEqual(data?.capabilities?.map((capability) => capability.capabilityId), [own.capabilityId]);
    assert.equal(listTool?.risk, "READ_ONLY");
    assert.deepEqual(listTool?.permissions, ["bae.read"]);
  } finally { await runtime.stop(); runtime.close(); rmSync(f.cleanupRoot, { recursive: true, force: true }); }
});

test("experiments protect their criteria, reject a regression, and restore the lab on rollback", () => {
  const f = fixture();
  let store: ReturnType<typeof openBaeStore> | undefined;
  try {
    store = openBaeStore({ path: f.db, env: { BLACKBIRD_DB: join(f.root, "primary.sqlite") }, cwd: f.root });
    mkdirSync(f.lab, { recursive: true });
    writeFileSync(join(f.lab, "baseline.txt"), "before", "utf8");
    const engine = new ExperimentEngine(store, { labRoot: f.lab, baselineRunner: () => ({ metrics: { latency: 100, recall: 1 }, evidence: "independent fixture baseline" }), measurementRunner: () => ({ candidate: { latency: 110, recall: 0.9 }, checks: [{ name: "held-out", passed: true, evidence: "independent fixture runner" }], evidence: "independent fixture runner" }) });
    const experiment = engine.propose("bae-test", { hypothesis: "candidate is faster without reducing recall", expectedResult: "latency improves and recall does not regress", baseline: { latency: 100, recall: 1 }, criteria: { metrics: [{ name: "latency", direction: "minimize", minImprovement: 5 }, { name: "recall", direction: "maximize", maxRegression: 0 }], requiredChecks: ["held-out"] } });
    engine.start(experiment.experimentId);
    const rejected = engine.evaluate(experiment.experimentId, { latency: 110, recall: 0.9 }, [{ name: "held-out", passed: true }]);
    assert.equal(rejected.status, "REJECTED");
    assert.equal((rejected.result as Record<string, unknown>).accepted, false);
    writeFileSync(join(f.lab, "baseline.txt"), "candidate", "utf8");
    writeFileSync(join(f.lab, "candidate.txt"), "new", "utf8");
    const rolledBack = engine.rollback(experiment.experimentId);
    assert.equal(rolledBack.status, "ROLLED_BACK");
    assert.equal(readFileSync(join(f.lab, "baseline.txt"), "utf8"), "before");
    assert.equal(existsSync(join(f.lab, "candidate.txt")), false);
    const rollback = (rolledBack.result as Record<string, unknown>).rollback as Record<string, unknown>;
    assert.equal(rollback.restored, true);
    assert.equal(rollback.snapshot, true);
  } finally { store?.close(); rmSync(f.cleanupRoot, { recursive: true, force: true }); }
});

test("the planner can reach protected experiment actions through the broker", async () => {
  const f = fixture();
  try {
    const planner = new ScriptedPlanner((context, count) => {
      const experimentId = (context.latestResult?.data as { experimentId?: string } | undefined)?.experimentId ?? "";
      if (count === 1) return decision("CALL_TOOL", { toolId: "bae.experiment_propose", arguments: { hypothesis: "latency improves", expectedResult: "latency is lower", baseline: { latency: 100 }, criteria: { metrics: [{ name: "latency", direction: "minimize", minImprovement: 5 }], requiredChecks: ["held-out"] } } });
      if (count === 2) return decision("CALL_TOOL", { toolId: "bae.experiment_start", arguments: { experimentId } });
      if (count === 3) return decision("CALL_TOOL", { toolId: "bae.experiment_evaluate", arguments: { experimentId, candidate: { latency: 90 }, checks: [{ name: "held-out", passed: true, evidence: "fixture" }] } });
      return decision("COMPLETE");
    });
    const runtime = new AutonomousEngineer({ config: config(f), planner, experimentBaselineRunner: () => ({ metrics: { latency: 100 }, evidence: "independent fixture baseline" }), experimentMeasurementRunner: () => ({ candidate: { latency: 90 }, checks: [{ name: "held-out", passed: true, evidence: "independent fixture runner" }], evidence: "independent fixture runner" }) });
    const task = runtime.enqueue({ title: "experiment actions", goal: "run a protected experiment" });
    const result = await runtime.runTask(task.taskId);
    assert.equal(result.outcome, "COMPLETED");
    assert.deepEqual(result.steps.map((step) => step.toolId), ["bae.experiment_propose", "bae.experiment_start", "bae.experiment_evaluate", null]);
    assert.equal((runtime.status().experiments as Array<Record<string, unknown>>).some((item) => item.status === "ACCEPTED"), true);
    runtime.close();
  } finally { rmSync(f.cleanupRoot, { recursive: true, force: true }); }
});

test("observer records real signals and the memory adapter saves only verified outcomes", async (t) => {
  if (skipWithoutChildProcessPermission(t)) return;
  const f = fixture();
  let runtime: AutonomousEngineer | undefined;
  try {
    const observations = [] as Array<Record<string, unknown>>;
    const saved = [] as Array<Record<string, unknown>>;
    const memory = createBaeMemoryAdapter({
      search: () => [{ title: "known fixture", status: "PROVEN" }],
      save: (input) => { saved.push(input as unknown as Record<string, unknown>); },
    });
     const planner = new ScriptedPlanner((context) => context.task.title.startsWith("Investigate ") ? decision("ESCALATE", { escalationReason: "observer fixture is handed to the explicit task" }) : context.latestResult === null ? decision("CALL_TOOL", { toolId: "bae.run_tests", arguments: { files: ["verification.test.ts"] } }) : decision("COMPLETE"));
     runtime = new AutonomousEngineer({ config: config(f), planner, memory, observerSources: [() => [{ source: "test-run", evidence: { failed: 1 }, category: "test", severity: "high", impact: "a fixture check failed" }]] });
    await runtime.tick();
    observations.push(...(runtime.status().observations as Array<Record<string, unknown>>));
    assert.equal(observations.length, 1);
     await runtime.tick();
     assert.equal((runtime.status().observations as Array<Record<string, unknown>>).length, 1);
    const task = runtime.enqueue({ title: "memory", goal: "verify a fixture" });
    const result = await runtime.runTask(task.taskId);
    assert.equal(result.outcome, "COMPLETED");
    assert.equal(saved.length, 1);
    assert.equal(saved[0]?.status, "PROVEN");
    assert.equal(saved[0]?.evidenceKind, "test_run");
  } finally { if (runtime !== undefined) { await runtime.stop(); runtime.close(); } rmSync(f.cleanupRoot, { recursive: true, force: true }); }
});

test("AI Panic task can use the registered local BAE executor and report its result through existing task APIs", async (t) => {
  if (skipWithoutChildProcessPermission(t)) return;
  const f = fixture();
  const panic = openAiPanicStore({ path: join(f.root, "panic.sqlite"), env: { BLACKBIRD_DB: join(f.root, "primary.sqlite") }, cwd: f.root });
  let runtime: AutonomousEngineer | undefined;
  try {
    const analysis = analyzePrompt({ prompt: "Inspect one fixture file and verify the result.", project: "bae-test" });
    saveAnalysis(panic, analysis);
    const plan = createPlan(panic, { analysis_id: analysis.analysis_id, project: "bae-test" });
    const task = (plan.tasks as Array<Record<string, unknown>>).find((candidate) => candidate.status === "READY");
    assert.ok(task);
    const role = getAgentProfile(String(task.owner_role));
     const planner = new ScriptedPlanner((_context, count) => count === 1 ? decision("CALL_TOOL", { toolId: "bae.run_tests", arguments: { files: ["verification.test.ts"] } }) : decision("COMPLETE"));
    runtime = new AutonomousEngineer({ config: config(f), planner });
    const result = await runAiPanicTask(runtime, { store: panic, project: "bae-test", planId: String(plan.plan_id), taskId: String(task.task_id), agentId: role.agent_id });
    assert.equal(result.outcome, "COMPLETED");
    const refreshed = getPlan(panic, String(plan.plan_id), "bae-test");
    const stored = (refreshed.tasks as Array<Record<string, unknown>>).find((candidate) => candidate.task_id === task.task_id);
    assert.equal(stored?.status, "COMPLETED");
  } finally { runtime?.close(); panic.close(); try { rmSync(f.cleanupRoot, { recursive: true, force: true }); } catch { /* the failure above is reported by the test body */ } }
});

test("BAE links observed CODE_TRACE actions to a registered verified Brain outcome", async () => {
  const f = fixture();
  const panic = openAiPanicStore({ path: join(f.root, "panic.sqlite"), env: { BLACKBIRD_DB: join(f.root, "primary.sqlite") }, cwd: f.root });
  const policy = openStore({ path: join(f.root, "policy.sqlite"), schemaCheck: "skip" });
  migrate(policy.db);
  const experience = openExperienceStore({ path: join(f.cleanupRoot, "experience.sqlite"), root: f.root });
  const memory = openStore({ path: join(f.root, "memory.sqlite"), schemaCheck: "skip" });
  migrate(memory.db);
  const memoryBridge = new BaeMemoryBridge({
    outbox: new BaeMemoryOutbox(memory.db),
    identity: { project: "bae-test", root: f.root, session: "session-bae-trace" },
  });
  let runtime: AutonomousEngineer | undefined;
  try {
    const taskGoal = "Reproduce a fixture regression with a focused test, inspect the needle match, and verify the registered capability catalog.";
    const analysis = analyzePrompt({ prompt: taskGoal, project: "bae-test" });
    saveAnalysis(panic, analysis);
    const plan = createPlan(panic, { analysis_id: analysis.analysis_id, project: "bae-test" });
    const task = (plan.tasks as Array<Record<string, unknown>>).find((candidate) => candidate.status === "READY");
    assert.ok(task);
    const role = getAgentProfile(String(task.owner_role));
    const taskId = String(task.task_id);
    const planId = String(plan.plan_id);
    const investigationId = `investigation-${taskId}`;
    const sessionId = "session-bae-trace";
    const revision = "bae-trace-revision";
    const recommendation = recommendExperienceStrategy({
      task: taskGoal,
      project: "bae-test",
      root: f.root,
      scope: "PROJECT",
      task_id: taskId,
      plan_id: planId,
      investigation_id: investigationId,
      session_id: sessionId,
      turn_id: "turn-bae-trace",
      currentRevision: revision,
      policyDb: policy.db,
      db: policy.db,
    }, experience);
    assert.equal(recommendation.status, "OK");
    assert.equal(recommendation.recommended_strategy, "TEST_FIRST");

    const planner = new ScriptedPlanner((_context, count) => {
      if (count === 1) return decision("CALL_TOOL", { toolId: "bae.search_text", arguments: { query: "needle" } });
      if (count === 2) return decision("CALL_TOOL", { toolId: "bae.read_file", arguments: { path: "sample.txt" } });
      if (count === 3) return decision("CALL_TOOL", { toolId: "bae.search_text", arguments: { query: "needle" } });
      if (count === 4) return decision("CALL_TOOL", { toolId: "bae.capability_list", arguments: {} });
      return decision("COMPLETE");
    });
    runtime = new AutonomousEngineer({ config: config(f), planner, memoryBridge });
    const result = await runAiPanicTask(runtime, {
      store: panic,
      project: "bae-test",
      planId,
      taskId,
      agentId: role.agent_id,
      goal: taskGoal,
      experienceBrain: { policyDb: policy.db, experienceStore: experience },
    });

    assert.equal(result.outcome, "COMPLETED", JSON.stringify({ reason: result.reason, steps: result.steps.map((step) => ({ toolId: step.toolId, status: step.status, result: step.toolResult?.summary, error: step.toolResult?.errorCode, data: step.toolResult?.status === "ERROR" ? step.toolResult.data : undefined })) }));
    const evidenceId = String(result.brain_evidence_bridge?.evidence_ref ?? "");
    assert.notEqual(evidenceId, "");
    const evidence = panic.db.prepare("SELECT event_type,result_json FROM ai_panic_evidence WHERE evidence_id=? AND project=?").get(evidenceId, "bae-test") as { event_type?: string; result_json?: string } | undefined;
    assert.equal(evidence?.event_type, "TASK_VERIFIED");
    const verifiedEvidence = JSON.parse(String(evidence?.result_json ?? "{}")) as Record<string, unknown>;
    const expectedRootKey = createHash("sha256").update(f.root.replace(/\\/gu, "/").toLowerCase()).digest("hex").slice(0, 32);
    assert.equal(verifiedEvidence.execution_root_key, expectedRootKey);
    assert.equal(String(evidence?.result_json ?? "").includes(f.root), false, "registered evidence stores the root hash, not the raw project root");
    assert.equal(result.brain_evidence_bridge?.status, "LINKED", JSON.stringify(result.brain_evidence_bridge));
    const exchange = result.brain_evidence_bridge?.memory_exchange as Record<string, unknown> | undefined;
    assert.equal(exchange?.status, "QUEUED", JSON.stringify(result.brain_evidence_bridge));
    const experienceEvents = memory.db.prepare("SELECT event_type,source_ref FROM bae_memory_outbox WHERE origin_brain='experience'").all() as Array<Record<string, unknown>>;
    assert.equal(experienceEvents.length, 1);
    assert.equal(experienceEvents[0]?.event_type, "decision_outcome");
    assert.equal(experienceEvents[0]?.source_ref, evidenceId);
    const capabilityStep = result.steps.find((step) => step.toolId === "bae.capability_list");
    assert.equal(capabilityStep?.status, "EXECUTED");
    assert.equal(capabilityStep?.toolResult?.verified, true);
    assert.equal(capabilityStep?.toolResult?.verificationKind, "api_response");
    const dispatchId = String((JSON.parse(String(evidence?.result_json ?? "{}")) as Record<string, unknown>).dispatch_id ?? "");
    assert.notEqual(dispatchId, "");

    const trace = policy.db.prepare("SELECT actions_json,revision,recommended_strategy,actual_strategy,attribution_method FROM experience_brain_decision_traces WHERE recommendation_id=?")
      .get(recommendation.recommendation_id) as Record<string, unknown> | undefined;
    assert.ok(trace);
    assert.equal(trace?.revision, revision);
    assert.equal(trace?.recommended_strategy, "TEST_FIRST");
    assert.equal(trace?.actual_strategy, "CODE_TRACE");
    assert.equal(trace?.attribution_method, "OBSERVED");
    assert.equal(trace?.recommended_strategy, recommendation.recommended_strategy);
    const actions = JSON.parse(String(trace?.actions_json ?? "[]")) as Array<Record<string, unknown>>;
    const strategyActions = actions.filter((action) => ["SOURCE_SEARCH", "SOURCE_READ"].includes(String(action.activity)));
    assert.deepEqual(strategyActions.map((action) => action.activity), ["SOURCE_SEARCH", "SOURCE_READ", "SOURCE_SEARCH"]);
    const executedStepIds = new Set(result.steps.filter((step) => step.status === "EXECUTED" && ["bae.search_text", "bae.read_file"].includes(String(step.toolId))).map((step) => step.stepId));
    assert.equal(executedStepIds.size, 3);
    assert.ok(strategyActions.every((action) => executedStepIds.has(String(action.tool_use_id))));
    assert.ok(strategyActions.every((action) => Array.isArray(action.execution_refs) && action.execution_refs.includes(dispatchId)));

    const outcome = policy.db.prepare("SELECT strategy,recommended_strategy,accepted,applied,source_evidence_id,attribution_method,credit_json FROM experience_brain_outcomes WHERE source_evidence_id=?").get(evidenceId) as Record<string, unknown> | undefined;
    assert.ok(outcome);
    assert.equal(outcome?.strategy, "CODE_TRACE");
    assert.equal(outcome?.recommended_strategy, recommendation.recommended_strategy);
    assert.equal(outcome?.accepted, 1);
    assert.equal(outcome?.applied, 0, "one accepted outcome must wait for the existing three-outcome batch");
    assert.equal(outcome?.source_evidence_id, evidenceId);
    assert.equal(outcome?.attribution_method, "OBSERVED");
    const credit = JSON.parse(String(outcome?.credit_json ?? "{}")) as Record<string, unknown>;
    assert.equal(credit.actual_strategy, "CODE_TRACE");
    assert.equal(credit.recommended_strategy, recommendation.recommended_strategy);
    assert.equal(credit.source_evidence_id, evidenceId);
  } finally { runtime?.close(); experience.close(); policy.close(); panic.close(); memory.close(); try { rmSync(f.cleanupRoot, { recursive: true, force: true }); } catch { /* the failure above is reported by the test body */ } }
});

test("BAE runtime project mismatch rejects dispatch before Brain observations or outcomes", async () => {
  const f = fixture();
  const taskGoal = "Reproduce a fixture regression with a focused test, inspect the needle match, and verify the registered capability catalog.";
  const brain = prepareBaeBrainCase(f, taskGoal);
  let runtime: AutonomousEngineer | undefined;
  try {
    const original = brain.policy.db.prepare("SELECT actions_json FROM experience_brain_decision_traces WHERE recommendation_id=?")
      .get(brain.recommendation.recommendation_id) as { actions_json?: string };
    assert.deepEqual(JSON.parse(String(original.actions_json ?? "[]")), []);
    runtime = new AutonomousEngineer({ config: { ...config(f), project: "other-project" }, planner: verifiedCatalogPlanner() });
    await assert.rejects(runAiPanicTask(runtime, {
      store: brain.panic,
      project: "bae-test",
      planId: brain.planId,
      taskId: brain.taskId,
      agentId: brain.agentId,
      goal: taskGoal,
      experienceBrain: { policyDb: brain.policy.db, experienceStore: brain.experience },
    }), (error: unknown) => error instanceof BaeError && error.code === "BAE_AI_PANIC_DISPATCH_BLOCKED");
    const after = brain.policy.db.prepare("SELECT actions_json FROM experience_brain_decision_traces WHERE recommendation_id=?")
      .get(brain.recommendation.recommendation_id) as { actions_json?: string };
    assert.deepEqual(JSON.parse(String(after.actions_json ?? "[]")), []);
    assert.equal(Number((brain.policy.db.prepare("SELECT COUNT(*) AS count FROM experience_brain_outcomes WHERE recommendation_id=?")
      .get(brain.recommendation.recommendation_id) as { count: number }).count), 0);
  } finally {
    runtime?.close(); brain.experience.close(); brain.policy.close(); brain.panic.close();
    try { rmSync(f.cleanupRoot, { recursive: true, force: true }); } catch { /* the failure above is reported by the test body */ }
  }
});

test("BAE root mismatch fails closed without Brain linkage or reward", async () => {
  const f = fixture();
  const taskGoal = "Reproduce a fixture regression with a focused test, inspect the needle match, and verify the registered capability catalog.";
  const brain = prepareBaeBrainCase(f, taskGoal, join(f.root, "other-root"));
  let runtime: AutonomousEngineer | undefined;
  try {
    runtime = new AutonomousEngineer({ config: config(f), planner: verifiedCatalogPlanner() });
    const result = await runAiPanicTask(runtime, {
      store: brain.panic,
      project: "bae-test",
      planId: brain.planId,
      taskId: brain.taskId,
      agentId: brain.agentId,
      goal: taskGoal,
      experienceBrain: { policyDb: brain.policy.db, experienceStore: brain.experience },
    });
    assert.equal(result.outcome, "COMPLETED");
    assert.equal(result.brain_evidence_bridge?.status, "NOT_LINKED");
    assert.match(String(result.brain_evidence_bridge?.reason), /root identity/u);
    const trace = brain.policy.db.prepare("SELECT actions_json FROM experience_brain_decision_traces WHERE recommendation_id=?")
      .get(brain.recommendation.recommendation_id) as { actions_json?: string };
    assert.deepEqual(JSON.parse(String(trace.actions_json ?? "[]")), []);
    assert.equal(Number((brain.policy.db.prepare("SELECT COUNT(*) AS count FROM experience_brain_outcomes WHERE recommendation_id=?")
      .get(brain.recommendation.recommendation_id) as { count: number }).count), 0);
    const plan = getPlan(brain.panic, brain.planId, "bae-test");
    const task = (plan.tasks as Array<Record<string, unknown>>).find((candidate) => candidate.task_id === brain.taskId);
    assert.equal((task?.execution as Record<string, unknown> | undefined)?.state, "INTEGRATED");
  } finally {
    runtime?.close(); brain.experience.close(); brain.policy.close(); brain.panic.close();
    try { rmSync(f.cleanupRoot, { recursive: true, force: true }); } catch { /* the failure above is reported by the test body */ }
  }
});

test("Brain database read errors do not interrupt verified AI Panic integration", async () => {
  const f = fixture();
  const taskGoal = "Reproduce a fixture regression with a focused test, inspect the needle match, and verify the registered capability catalog.";
  const brain = prepareBaeBrainCase(f, taskGoal);
  let runtime: AutonomousEngineer | undefined;
  let policyClosed = false;
  try {
    const original = brain.policy.db.prepare("SELECT actions_json FROM experience_brain_decision_traces WHERE recommendation_id=?")
      .get(brain.recommendation.recommendation_id) as { actions_json?: string };
    brain.policy.close();
    policyClosed = true;
    runtime = new AutonomousEngineer({ config: config(f), planner: verifiedCatalogPlanner() });
    const result = await runAiPanicTask(runtime, {
      store: brain.panic,
      project: "bae-test",
      planId: brain.planId,
      taskId: brain.taskId,
      agentId: brain.agentId,
      goal: taskGoal,
      experienceBrain: { policyDb: brain.policy.db, experienceStore: brain.experience },
    });
    assert.equal(result.outcome, "COMPLETED");
    assert.equal(result.brain_evidence_bridge?.status, "NOT_LINKED");
    assert.equal(getPlan(brain.panic, brain.planId, "bae-test").tasks
      .map((candidate) => (candidate as Record<string, unknown>).execution)
      .some((execution) => (execution as Record<string, unknown> | undefined)?.state === "INTEGRATED"), true);
    const reopenedPolicy = openStore({ path: join(f.root, "policy.sqlite"), schemaCheck: "skip" });
    try {
      const after = reopenedPolicy.db.prepare("SELECT actions_json FROM experience_brain_decision_traces WHERE recommendation_id=?")
        .get(brain.recommendation.recommendation_id) as { actions_json?: string };
      assert.deepEqual(JSON.parse(String(after.actions_json ?? "[]")), JSON.parse(String(original.actions_json ?? "[]")));
      assert.equal(Number((reopenedPolicy.db.prepare("SELECT COUNT(*) AS count FROM experience_brain_outcomes WHERE recommendation_id=?")
        .get(brain.recommendation.recommendation_id) as { count: number }).count), 0);
    } finally { reopenedPolicy.close(); }
  } finally {
    runtime?.close(); brain.experience.close(); if (!policyClosed) brain.policy.close(); brain.panic.close();
    try { rmSync(f.cleanupRoot, { recursive: true, force: true }); } catch { /* the failure above is reported by the test body */ }
  }
});

test("production root cannot be reused as the isolated lab", () => {
  const f = fixture();
  try {
    assert.throws(() => new AutonomousEngineer({ config: { ...config(f), labRoot: f.root } }), /lab root must be distinct/u);
    const parentLab = join(f.root, "..");
    assert.throws(() => new AutonomousEngineer({ config: { ...config(f), labRoot: parentLab } }), /must not contain the project root/u);
    const nestedLab = join(f.root, "nested-lab");
    assert.throws(() => new AutonomousEngineer({ config: { ...config(f), labRoot: nestedLab } }), /must not contain the project root or be inside it/u);
  } finally { rmSync(f.cleanupRoot, { recursive: true, force: true }); }
});

test("a failed Codex turn clears persisted thread state before restart recovery", async () => {
  const f = fixture();
  const restored: unknown[] = [];
  let first: AutonomousEngineer | undefined;
  let second: AutonomousEngineer | undefined;
  const failingPlanner: BaePlanner = {
    providerId: "codex",
    providerName: "codex",
    getTaskState: () => ({ threadId: "stale-thread", turns: 1 }),
    restoreTaskState: (_taskId, state) => { restored.push(state); },
    async decide() { throw new BaeError("BAE_CODEX_TIMEOUT", "Codex planner call timed out"); },
  };
  try {
    first = new AutonomousEngineer({ config: { ...config(f), provider: "codex" }, planner: failingPlanner });
    const task = first.enqueue({ title: "persist timeout", goal: "verify stale thread reset" });
    const result = await first.runTask(task.taskId);
    assert.equal(result.outcome, "FAILED");
    assert.deepEqual(first.store.getProviderState(task.taskId), { provider: "codex", state: undefined });
    first.store.setTask(task.taskId, { status: "RUNNING", nextStep: "PROVIDER_RECOVERY" });
    first.close();

    second = new AutonomousEngineer({ config: { ...config(f), provider: "codex" }, planner: failingPlanner });
    assert.equal(second.getTask(task.taskId).status, "QUEUED");
    assert.deepEqual(restored, [], "a cleared Codex state must not be restored after restart");
    second.close();
  } finally { try { second?.close(); } catch { /* already closed in the happy path */ } try { first?.close(); } catch { /* already closed in the happy path */ } rmSync(f.cleanupRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});

test("an empty search cannot be reported as a verified recovery", async () => {
  const f = fixture();
  let runtime: AutonomousEngineer | undefined;
  try {
    const planner = new ScriptedPlanner((_context, count) => count === 1
      ? decision("CALL_TOOL", { toolId: "bae.search_text", arguments: { query: "absent-value" } })
      : decision("COMPLETE"));
    runtime = new AutonomousEngineer({ config: config(f), planner });
    const task = runtime.enqueue({ title: "no false recovery", goal: "prove that no match is not a fix" });
    const result = await runtime.runTask(task.taskId);
    assert.notEqual(result.outcome, "COMPLETED");
    assert.equal(result.steps[0]?.toolResult?.verified, false);
    assert.equal(result.steps.some((step) => step.toolResult?.errorCode === "BAE_VERIFICATION_REQUIRED"), true);
  } finally { runtime?.close(); rmSync(f.cleanupRoot, { recursive: true, force: true }); }
});

test("malformed tool results are rejected before entering planner state", async () => {
  const f = fixture();
  let runtime: AutonomousEngineer | undefined;
  try {
    const malformed: BaeTool = { id: "bae.malformed", name: "Malformed", description: "fixture", inputSchema: { type: "object", additionalProperties: false }, resultSchema: { type: "object" }, risk: "READ_ONLY", permissions: ["bae.read"], timeoutMs: 1_000, version: "1", async execute() { return { status: "NOT_A_STATUS", summary: 42 } as never; } };
    const planner = new ScriptedPlanner((context, count) => count === 1 ? decision("CALL_TOOL", { toolId: malformed.id, arguments: {} }) : decision("ESCALATE", { escalationReason: context.latestResult?.errorCode }));
    runtime = new AutonomousEngineer({ config: config(f), planner, tools: [malformed] });
    const task = runtime.enqueue({ title: "bad result", goal: "reject an invalid tool contract" });
    const result = await runtime.runTask(task.taskId);
    assert.equal(result.outcome, "BLOCKED");
    assert.equal(result.steps[0]?.toolResult?.errorCode, "BAE_TOOL_RESULT_INVALID");
  } finally { runtime?.close(); rmSync(f.cleanupRoot, { recursive: true, force: true }); }
});

test("capability builds create a lab and restore files after failed checks", async () => {
  const f = fixture();
  let store: ReturnType<typeof openBaeStore> | undefined;
  try {
    store = openBaeStore({ path: f.db, env: { BLACKBIRD_DB: join(f.root, "primary.sqlite") }, cwd: f.root });
    const registry = new CapabilityRegistry(store);
    const broker = new ToolBroker({ mode: "autonomous-lab", root: f.root, labRoot: f.lab, permissions: ["bae.read", "bae.test", "bae.write.lab"] });
    const builder = new CapabilityBuilder(registry, broker, { labRoot: f.lab, mode: "autonomous-lab" });
    mkdirSync(f.lab, { recursive: true });
    writeFileSync(join(f.lab, "existing.ts"), "old", "utf8");
    const retryableCapability = registry.propose("bae-test", { name: "rollback-cap", version: "1", contract: { tool_id: "bae.rollback" }, permissions: ["bae.read"] });
    const failedAttempt = await builder.build({ capabilityId: retryableCapability.capabilityId, files: [{ path: "existing.ts", content: "new" }, { path: "new.ts", content: "created" }], runChecks: () => [{ name: "fails", passed: false }] });
    assert.equal(failedAttempt.status, "REJECTED");
    assert.equal(failedAttempt.capability.status, "IMPLEMENTED");
    assert.equal(readFileSync(join(f.lab, "existing.ts"), "utf8"), "old");
    assert.equal(existsSync(join(f.lab, "new.ts")), false);
    const retried = await builder.build({ capabilityId: retryableCapability.capabilityId, files: [{ path: "existing.ts", content: "corrected" }], runChecks: () => [{ name: "passes", passed: true, evidence: "corrected fixture" }], tool: { id: "bae.rollback", name: "Retry fixture tool", description: "host tool", inputSchema: { type: "object", additionalProperties: false }, resultSchema: { type: "object" }, risk: "READ_ONLY", permissions: ["bae.read"], timeoutMs: 1_000, version: "1", async execute() { return { status: "SUCCESS", summary: "retry verified", verified: true }; } } });
    assert.equal(retried.status, "ACTIVE");
    assert.equal(retried.capability.status, "ACTIVE");
    assert.equal(readFileSync(join(f.lab, "existing.ts"), "utf8"), "corrected");
    const activeCapability = registry.propose("bae-test", { name: "active-cap", version: "1", contract: { tool_id: "bae.active" }, permissions: ["bae.read"] });
    const active = await builder.build({ capabilityId: activeCapability.capabilityId, files: [{ path: "active.ts", content: "export const active = true;" }], runChecks: () => [{ name: "passes", passed: true, evidence: "fixture" }], tool: { id: "bae.active", name: "Active fixture tool", description: "fixture", inputSchema: { type: "object", additionalProperties: false }, resultSchema: { type: "object" }, risk: "READ_ONLY", permissions: ["bae.read"], timeoutMs: 1_000, version: "1", async execute() { return { status: "SUCCESS", summary: "active", verified: true }; } } });
    assert.equal(active.status, "ACTIVE");
    assert.equal(existsSync(join(f.lab, "active.ts")), true);
  } finally { store?.close(); rmSync(f.cleanupRoot, { recursive: true, force: true }); }
});

test("planner-created capabilities use a host factory and are rehydrated after restart", async (t) => {
  if (skipWithoutChildProcessPermission(t)) return;
  const f = fixture();
  let persistedCapabilityId = "";
  const toolFactory = (capability: BaeCapability) => ({ id: String(capability.contract.tool_id), name: "Persisted fixture tool", description: "host-owned executable", inputSchema: { type: "object", additionalProperties: false }, resultSchema: { type: "object" }, risk: "READ_ONLY" as const, permissions: ["bae.read"], timeoutMs: 1_000, version: "1", async execute(_args: Record<string, unknown>, context: BaeToolContext) { context.stateStore?.log(context.task.project, "CAPABILITY_TOOL_EXECUTED", context.task.taskId, { capability_id: capability.capabilityId, tool_id: String(capability.contract.tool_id), tool_version: capability.version }); return { status: "SUCCESS" as const, summary: "host tool verified", verified: true, verificationKind: "test_run" as const }; } });
  let first: AutonomousEngineer | undefined;
  let second: AutonomousEngineer | undefined;
  try {
    const planner = new ScriptedPlanner((context, count) => {
      const capabilityData = context.latestResult?.data as { capabilityId?: string; capability?: { capabilityId?: string } } | undefined;
      const capabilityId = capabilityData?.capabilityId ?? capabilityData?.capability?.capabilityId ?? "";
      if (count === 1) return decision("CALL_TOOL", { toolId: "bae.capability_propose", arguments: { name: "persisted-fixture", version: "1", contract: { tool_id: "bae.persisted_fixture" }, permissions: ["bae.read"] } });
      if (count === 2) return decision("CALL_TOOL", { toolId: "bae.capability_build", arguments: { capabilityId, files: [{ path: "persisted-fixture.test.ts", content: "import test from 'node:test'; test('capability', () => {});" }], testFiles: ["persisted-fixture.test.ts"] } });
      if (count === 3) return decision("CALL_TOOL", { toolId: "bae.persisted_fixture", capabilityId, capabilityVersion: "1", arguments: {} });
      return decision("COMPLETE");
    });
    first = new AutonomousEngineer({ config: config(f), planner, capabilityToolFactory: toolFactory });
    const task = first.enqueue({ title: "build capability", goal: "create and verify a reusable tool" });
    const result = await first.runTask(task.taskId);
    assert.equal(result.outcome, "COMPLETED");
    assert.equal(first.broker.has("bae.persisted_fixture"), true);
    persistedCapabilityId = first.capabilities.list("bae-test").find((capability) => capability.contract.tool_id === "bae.persisted_fixture")?.capabilityId ?? "";
    assert.notEqual(persistedCapabilityId, "");
    await first.stop();
    first.close();
    first = undefined;

    const reusePlanner = new ScriptedPlanner((context, count) => count === 1 ? decision("CALL_TOOL", { toolId: "bae.persisted_fixture", capabilityId: persistedCapabilityId, capabilityVersion: "1", arguments: {} }) : decision("COMPLETE"));
    second = new AutonomousEngineer({ config: config(f), planner: reusePlanner, capabilityToolFactory: toolFactory });
    const reuse = second.enqueue({ title: "reuse capability", goal: "use the persisted tool" });
    const reused = await second.runTask(reuse.taskId);
    assert.equal(second.broker.has("bae.persisted_fixture"), true);
    assert.equal(reused.outcome, "COMPLETED");
    const events = second.store.db.prepare("SELECT task_id,payload_json FROM bae_events WHERE project=? AND event_type='CAPABILITY_TOOL_EXECUTED' ORDER BY created_at").all("bae-test") as Array<{ task_id: string; payload_json: string }>;
    assert.equal(events.length, 2);
    assert.deepEqual(new Set(events.map((event) => event.task_id)), new Set([task.taskId, reuse.taskId]));
    assert.notEqual(task.taskId, reuse.taskId);
    for (const event of events) assert.deepEqual(JSON.parse(String(event.payload_json)), { capability_id: persistedCapabilityId, tool_id: "bae.persisted_fixture", tool_version: "1" });
  } finally { if (first !== undefined) { await first.stop(); first.close(); } if (second !== undefined) { await second.stop(); second.close(); } rmSync(f.cleanupRoot, { recursive: true, force: true }); }
});

test("capability restore failure cannot leave an active capability without a host tool", async (t) => {
  if (skipWithoutChildProcessPermission(t)) return;
  const f = fixture();
  let seedStore: ReturnType<typeof openBaeStore> | undefined;
  let runtime: AutonomousEngineer | undefined;
  try {
    seedStore = openBaeStore({ path: f.db, env: { BLACKBIRD_DB: join(f.root, "primary.sqlite") }, cwd: f.root });
    const registry = new CapabilityRegistry(seedStore);
    const broker = new ToolBroker({ mode: "autonomous-lab", root: f.root, labRoot: f.lab, permissions: ["bae.read", "bae.test", "bae.write.lab"] });
    const capability = registry.propose("bae-test", { name: "restore-failure", version: "1", contract: { tool_id: "bae.restore_failure" }, permissions: ["bae.read"] });
    registry.markImplemented(capability.capabilityId);
    registry.markTested(capability.capabilityId, [{ name: "seeded", passed: true, evidence: "fixture" }]);
    registry.activateTool(capability.capabilityId, broker, {
      id: "bae.restore_failure", name: "Restore failure fixture", description: "fixture", inputSchema: { type: "object", additionalProperties: false }, resultSchema: { type: "object" }, risk: "READ_ONLY", permissions: ["bae.read"], timeoutMs: 1_000, version: "1",
      async execute() { return { status: "SUCCESS", summary: "seeded", verified: true }; },
    });
    seedStore.close();
    seedStore = undefined;

    runtime = new AutonomousEngineer({
      config: config(f),
      planner: new ScriptedPlanner(() => decision("COMPLETE")),
      capabilityToolFactory: () => { throw new Error("host factory unavailable"); },
    });
    const task = runtime.enqueue({ title: "restore failure", goal: "observe the restore failure" });
    await runtime.runTask(task.taskId);
    assert.equal(runtime.capabilities.get(capability.capabilityId).status, "INCOMPATIBLE");
    assert.equal(runtime.broker.has("bae.restore_failure"), false);
    const event = runtime.store.db.prepare("SELECT payload_json FROM bae_events WHERE project=? AND event_type='CAPABILITY_RESTORE_FAILED' ORDER BY created_at DESC LIMIT 1").get("bae-test") as { payload_json?: string } | undefined;
    assert.ok(event);
    assert.deepEqual(JSON.parse(String(event.payload_json)), { capability_id: capability.capabilityId, error_code: "BAE_CAPABILITY_RESTORE_ERROR" });
  } finally {
    if (seedStore !== undefined) seedStore.close();
    if (runtime !== undefined) { await runtime.stop(); runtime.close(); }
    rmSync(f.cleanupRoot, { recursive: true, force: true });
  }
});

test("persisted built-in read-only capabilities restore without a lab root", async (t) => {
  if (skipWithoutChildProcessPermission(t)) return;
  const f = fixture();
  let seedStore: ReturnType<typeof openBaeStore> | undefined;
  let runtime: AutonomousEngineer | undefined;
  try {
    seedStore = openBaeStore({ path: f.db, env: { BLACKBIRD_DB: join(f.root, "primary.sqlite") }, cwd: f.root });
    const registry = new CapabilityRegistry(seedStore);
    const broker = new ToolBroker({ mode: "autonomous-lab", root: f.root, labRoot: f.lab, permissions: ["bae.read", "bae.test", "bae.write.lab"] });
    const builder = new CapabilityBuilder(registry, broker, { labRoot: f.lab, mode: "autonomous-lab" });
    const capability = registry.propose("bae-test", { name: "persisted-run-tests", version: "1", contract: { tool_id: "bae.run_tests" }, permissions: ["bae.test"] });
    const builtin = createDefaultBaeTools().find((tool) => tool.id === "bae.run_tests");
    assert.ok(builtin);
    const built = await builder.build({ capabilityId: capability.capabilityId, files: [], runChecks: () => [{ name: "fixture", passed: true }], tool: builtin });
    assert.equal(built.status, "ACTIVE");
    assert.equal(built.capability.contract.builtin_tool_id, "bae.run_tests");
    seedStore.close();
    seedStore = undefined;

    const planner = new ScriptedPlanner((context, count) => count === 1
      ? decision("CALL_TOOL", { toolId: "bae.run_tests", capabilityId: capability.capabilityId, capabilityVersion: capability.version, arguments: { files: ["verification.test.ts"] } })
      : decision("COMPLETE", { verification: [context.latestResult?.summary ?? "test result"] }));
    runtime = new AutonomousEngineer({ config: { ...config(f), mode: "observe", labRoot: undefined }, planner, tools: [] });
    const task = runtime.enqueue({ title: "reuse built-in capability", goal: "run the persisted read-only test tool after restart" });
    const result = await runtime.runTask(task.taskId);
    assert.equal(runtime.broker.has("bae.run_tests"), true);
    assert.equal(result.outcome, "COMPLETED");
    assert.equal(result.steps[0]?.toolId, "bae.run_tests");
  } finally {
    seedStore?.close();
    runtime?.close();
    rmSync(f.cleanupRoot, { recursive: true, force: true });
  }
});

test("production apply requires prior verification and records a guarded rollback", async (t) => {
  if (skipWithoutChildProcessPermission(t)) return;
  const f = fixture();
  const original = readFileSync(join(f.root, "sample.txt"), "utf8");
  const expectedSha256 = createHash("sha256").update(original).digest("hex");
  let runtime: AutonomousEngineer | undefined;
  try {
    const guardPlanner = new ScriptedPlanner((context, count) => {
      if (count === 1) return decision("CALL_TOOL", { toolId: "bae.write_file", arguments: { path: "candidate/sample.txt", content: "candidate A" } });
      if (count === 2) return decision("CALL_TOOL", { toolId: "bae.write_file", arguments: { path: "candidate/unrelated.test.ts", content: "import test from 'node:test'; // candidate/sample.txt\ntest('unrelated', () => {});" } });
      if (count === 3) return decision("CALL_TOOL", { toolId: "bae.run_tests", arguments: { files: ["candidate/unrelated.test.ts"], lab: true, proofArtifactPath: "candidate/sample.txt", applyPath: "sample.txt" } });
      if (count === 4) return decision("CALL_TOOL", { toolId: "bae.apply_safe_file", arguments: { path: "sample.txt", content: "candidate B", expectedSha256 } });
      return decision("ESCALATE", { escalationReason: context.latestResult?.errorCode ?? "apply was rejected" });
    });
    runtime = new AutonomousEngineer({ config: { ...config(f), mode: "auto-apply-safe", allowProductionWrites: true }, planner: guardPlanner });
    const guarded = await runtime.runTask(runtime.enqueue({ title: "guard apply", goal: "apply a file change only after verification" }).taskId);
    assert.equal(guarded.outcome, "BLOCKED");
    assert.equal(guarded.steps[2]?.toolResult?.errorCode, "BAE_PROOF_TEST_NOT_BOUND");
    assert.equal(guarded.steps[3]?.toolResult?.errorCode, "BAE_APPLY_VERIFICATION_REQUIRED");
    assert.equal(readFileSync(join(f.root, "sample.txt"), "utf8"), original);
    runtime.close();
    runtime = undefined;

    let backupId = "";
    const candidateContent = "temporary verified change";
    const candidateTest = "import test from 'node:test'; import assert from 'node:assert/strict'; import { readFileSync } from 'node:fs'; test('candidate', () => assert.equal(readFileSync('candidate/sample.txt', 'utf8'), 'temporary verified change'));";
    const planner = new ScriptedPlanner((context, count) => {
      if (count === 1) return decision("CALL_TOOL", { toolId: "bae.write_file", arguments: { path: "candidate/sample.txt", content: candidateContent } });
      if (count === 2) return decision("CALL_TOOL", { toolId: "bae.write_file", arguments: { path: "candidate/verify.test.ts", content: candidateTest } });
      if (count === 3) return decision("CALL_TOOL", { toolId: "bae.run_tests", arguments: { files: ["candidate/verify.test.ts"], lab: true, proofArtifactPath: "candidate/sample.txt", applyPath: "sample.txt" } });
      if (count === 4) return decision("CALL_TOOL", { toolId: "bae.apply_safe_file", arguments: { path: "sample.txt", content: candidateContent, expectedSha256 } });
      if (count === 5) {
        backupId = String((context.latestResult?.data as { backupId?: string } | undefined)?.backupId ?? "");
        return decision("CALL_TOOL", { toolId: "bae.rollback_safe_file", arguments: { backupId } });
      }
      if (count === 6) return decision("CALL_TOOL", { toolId: "bae.run_tests", arguments: { files: ["verification.test.ts"] } });
      return decision("COMPLETE", { verification: [context.latestResult?.summary ?? "rollback verification"] });
    });
    runtime = new AutonomousEngineer({ config: { ...config(f), mode: "auto-apply-safe", allowProductionWrites: true }, planner, productionApplyVerifier: ({ path, candidateSha256 }) => ({ approved: path === "sample.txt" && candidateSha256 === createHash("sha256").update(candidateContent).digest("hex"), evidence: "fixture host verifier" }) });
    const result = await runtime.runTask(runtime.enqueue({ title: "verified file change", goal: "apply and rollback a verified file change" }).taskId);
    assert.equal(result.outcome, "COMPLETED");
    assert.equal(result.steps.map((step) => step.toolId).join(","), "bae.write_file,bae.write_file,bae.run_tests,bae.apply_safe_file,bae.rollback_safe_file,bae.run_tests,");
    assert.notEqual(backupId, "");
    assert.equal(readFileSync(join(f.root, "sample.txt"), "utf8"), original);
  } finally {
    runtime?.close();
    rmSync(f.cleanupRoot, { recursive: true, force: true });
  }
});

test("a failed privileged apply cannot be masked by unrelated lab changes", async (t) => {
  if (skipWithoutChildProcessPermission(t)) return;
  const f = fixture();
  const original = readFileSync(join(f.root, "sample.txt"), "utf8");
  const expectedSha256 = createHash("sha256").update(original).digest("hex");
  let runtime: AutonomousEngineer | undefined;
  try {
    const planner = new ScriptedPlanner((_context, count) => {
      if (count === 1) return decision("CALL_TOOL", { toolId: "bae.write_file", arguments: { path: "mask.test.ts", content: "import test from 'node:test'; test('mask', () => {});" } });
      if (count === 2) return decision("CALL_TOOL", { toolId: "bae.apply_safe_file", arguments: { path: "sample.txt", content: "unverified production change", expectedSha256 } });
      if (count === 3) return decision("CALL_TOOL", { toolId: "bae.run_tests", arguments: { files: ["verification.test.ts"] } });
      return decision("COMPLETE", { verification: ["the unrelated test passed"] });
    });
    runtime = new AutonomousEngineer({ config: { ...config(f), mode: "auto-apply-safe", allowProductionWrites: true }, planner });
    const result = await runtime.runTask(runtime.enqueue({ title: "masked production repair", goal: "repair the production file after the apply attempt" , maxSteps: 5 }).taskId);
    assert.equal(result.outcome, "BLOCKED");
    assert.equal(result.steps.some((step) => step.toolResult?.errorCode === "BAE_APPLY_VERIFICATION_REQUIRED"), true);
    assert.equal(result.steps.some((step) => step.toolResult?.errorCode === "BAE_PROOF_NOT_BOUND"), true);
    assert.equal(readFileSync(join(f.root, "sample.txt"), "utf8"), original);
  } finally {
    runtime?.close();
    rmSync(f.cleanupRoot, { recursive: true, force: true });
  }
});

test("the vertical lab loop writes and tests the same isolated worktree", async (t) => {
  if (skipWithoutChildProcessPermission(t)) return;
  const f = fixture();
  let runtime: AutonomousEngineer | undefined;
  const previousCanary = process.env.BAE_TEST_SECRET_CANARY;
  process.env.BAE_TEST_SECRET_CANARY = "secret-from-parent";
  try {
    const saved: unknown[] = [];
    const planner = new ScriptedPlanner((context, count) => {
      if (count === 1) return decision("CALL_TOOL", { toolId: "bae.read_file", arguments: { path: "missing.ts" } });
      if (context.latestResult?.status === "ERROR") return decision("CALL_TOOL", { toolId: "bae.write_file", arguments: { path: "repair.test.ts", content: "import test from 'node:test'; import assert from 'node:assert/strict'; test('repair', () => { assert.equal(2 + 2, 4); assert.equal(process.env.BAE_TEST_SECRET_CANARY, undefined); });" } });
      if (count === 3) return decision("CALL_TOOL", { toolId: "bae.run_tests", arguments: { files: ["repair.test.ts"], lab: true } });
      return decision("COMPLETE");
    });
    runtime = new AutonomousEngineer({ config: config(f), planner, memory: { search: () => [], saveVerified: (input) => saved.push(input) } });
    const task = runtime.enqueue({ title: "repair loop", goal: "create and verify a lab repair" });
    const result = await runtime.runTask(task.taskId);
    assert.equal(result.outcome, "COMPLETED");
    assert.deepEqual(result.steps.map((step) => step.toolId), ["bae.read_file", "bae.write_file", "bae.run_tests", null]);
    assert.equal(saved.length, 1);
    assert.equal(existsSync(join(f.lab, "repair.test.ts")), true);
  } finally { runtime?.close(); if (previousCanary === undefined) delete process.env.BAE_TEST_SECRET_CANARY; else process.env.BAE_TEST_SECRET_CANARY = previousCanary; rmSync(f.cleanupRoot, { recursive: true, force: true }); }
});

test("READ_ONLY test execution cannot mutate the project root", async (t) => {
  if (skipWithoutChildProcessPermission(t)) return;
  const f = fixture();
  let runtime: AutonomousEngineer | undefined;
  try {
    writeFileSync(join(f.root, "mutating.test.ts"), "import test from 'node:test'; import { writeFileSync } from 'node:fs'; test('must be blocked', () => writeFileSync('mutated.txt', 'no'));\n", "utf8");
    const planner = new ScriptedPlanner((context, count) => count === 1
      ? decision("CALL_TOOL", { toolId: "bae.run_tests", arguments: { files: ["mutating.test.ts"] } })
      : decision("ESCALATE", { escalationReason: context.latestResult?.errorCode ?? "test rejected" }));
    runtime = new AutonomousEngineer({ config: config(f, "observe"), planner });
    const task = runtime.enqueue({ title: "read-only test", goal: "inspect the test result" });
    const result = await runtime.runTask(task.taskId);
    assert.equal(result.outcome, "BLOCKED");
    assert.equal(result.steps[0]?.toolResult?.errorCode, "BAE_TEST_FAILED");
    assert.equal(existsSync(join(f.root, "mutated.txt")), false);
  } finally { runtime?.close(); rmSync(f.cleanupRoot, { recursive: true, force: true }); }
});

test("READ_ONLY test execution cannot read project credential files", async (t) => {
  if (skipWithoutChildProcessPermission(t)) return;
  const f = fixture();
  let runtime: AutonomousEngineer | undefined;
  try {
    mkdirSync(join(f.root, "src"), { recursive: true });
    writeFileSync(join(f.root, ".env"), "BAE_SECRET=should-not-be-readable\n", "utf8");
    writeFileSync(join(f.root, "credential.json"), JSON.stringify({ token: "should-not-be-readable" }), "utf8");
    writeFileSync(join(f.root, "src", "unrelated-secret.txt"), "nested-secret=should-not-be-readable\n", "utf8");
    writeFileSync(join(f.root, "secret-read.test.ts"), [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { readFileSync } from 'node:fs';",
      "test('credential files are outside the child read allowlist', () => {",
      "  assert.throws(() => readFileSync('.env', 'utf8'));",
      "  assert.throws(() => readFileSync('credential.json', 'utf8'));",
      "  assert.throws(() => readFileSync('src/unrelated-secret.txt', 'utf8'));",
      "});",
      "",
    ].join("\n"), "utf8");
    const planner = new ScriptedPlanner((context, count) => count === 1
      ? decision("CALL_TOOL", { toolId: "bae.run_tests", arguments: { files: ["secret-read.test.ts"] } })
      : decision("COMPLETE", { verification: [context.latestResult?.summary ?? "credential access was denied"] }));
    runtime = new AutonomousEngineer({ config: config(f, "observe"), planner });
    const result = await runtime.runTask(runtime.enqueue({ title: "credential isolation", goal: "verify child tests cannot read project credentials" }).taskId);
    assert.equal(result.outcome, "COMPLETED");
    assert.equal(result.steps[0]?.toolResult?.verified, true);
  } finally { runtime?.close(); rmSync(f.cleanupRoot, { recursive: true, force: true }); }
});

test("capability checks cannot write outside the isolated lab", async () => {
  const f = fixture();
  let runtime: AutonomousEngineer | undefined;
  try {
    const planner = new ScriptedPlanner((context, count) => {
      const capabilityId = (context.latestResult?.data as { capabilityId?: string } | undefined)?.capabilityId ?? "";
      if (count === 1) return decision("CALL_TOOL", { toolId: "bae.capability_propose", arguments: { name: "escape-attempt", version: "1", contract: { tool_id: "bae.escape_attempt" }, permissions: ["bae.read"] } });
      if (count === 2) return decision("CALL_TOOL", { toolId: "bae.capability_build", arguments: { capabilityId, files: [{ path: "escape.test.ts", content: "import test from 'node:test'; import { writeFileSync } from 'node:fs'; test('escape', () => writeFileSync('../outside-marker.txt', 'no'));" }], testFiles: ["escape.test.ts"] } });
      return decision("ESCALATE", { escalationReason: context.latestResult?.errorCode ?? "capability rejected" });
    });
    runtime = new AutonomousEngineer({ config: config(f), planner });
    const task = runtime.enqueue({ title: "capability isolation", goal: "create a safe capability" });
    const result = await runtime.runTask(task.taskId);
    assert.equal(result.outcome, "BLOCKED");
    assert.equal(existsSync(join(f.root, "outside-marker.txt")), false);
    assert.equal(existsSync(join(f.lab, "escape.test.ts")), false);
  } finally { runtime?.close(); rmSync(f.cleanupRoot, { recursive: true, force: true }); }
});

test("capability restore refuses a test-created symlink", async (t) => {
  const f = fixture();
  let store: ReturnType<typeof openBaeStore> | undefined;
  try {
    store = openBaeStore({ path: f.db, env: { BLACKBIRD_DB: join(f.root, "primary.sqlite") }, cwd: f.root });
    const registry = new CapabilityRegistry(store);
    const broker = new ToolBroker({ mode: "autonomous-lab", root: f.root, labRoot: f.lab, permissions: ["bae.read", "bae.write.lab"] });
    const builder = new CapabilityBuilder(registry, broker, { labRoot: f.lab, mode: "autonomous-lab" });
    const target = join(f.lab, "existing.ts");
    const outside = join(f.cleanupRoot, "outside.ts");
    writeFileSync(target, "old", "utf8");
    writeFileSync(outside, "outside", "utf8");
    const capability = registry.propose("bae-test", { name: "symlink-restore", version: "1", contract: { tool_id: "bae.symlink_restore" }, permissions: ["bae.read"] });
    let linkAvailable = true;
    const result = await builder.build({
      capabilityId: capability.capabilityId,
      files: [{ path: "existing.ts", content: "new" }],
      runChecks: () => {
        unlinkSync(target);
        try { symlinkSync(outside, target, "file"); }
        catch (error) {
          const code = error !== null && typeof error === "object" && "code" in error ? String(error.code) : "";
          if (["EPERM", "EACCES", "ENOTSUP", "ERR_ACCESS_DENIED"].includes(code)) { linkAvailable = false; return [{ name: "failed", passed: false }]; }
          throw error;
        }
        return [{ name: "failed", passed: false }];
      },
    });
    if (!linkAvailable) { t.skip("file symlinks unavailable on this host"); return; }
    assert.equal(result.status, "REJECTED");
    assert.match(result.reason ?? "", /lab restore was refused/u);
    assert.equal(readFileSync(outside, "utf8"), "outside");
  } finally { store?.close(); rmSync(f.cleanupRoot, { recursive: true, force: true }); }
});

test("task evidence is redacted before it reaches the BAE state database", () => {
  const f = fixture();
  let runtime: AutonomousEngineer | undefined;
  try {
    runtime = new AutonomousEngineer({ config: config(f) });
    const task = runtime.enqueue({ title: "evidence", goal: "persist no secret", evidence: [{ authorization: "Bearer TEST_SECRET_9f4" }] });
    const row = runtime.store.db.prepare("SELECT evidence_json FROM bae_tasks WHERE task_id=?").get(task.taskId) as { evidence_json: string };
    assert.doesNotMatch(row.evidence_json, /TEST_SECRET_9f4/u);
    assert.match(row.evidence_json, /REDACTED/u);
  } finally { runtime?.close(); rmSync(f.cleanupRoot, { recursive: true, force: true }); }
});

test("AI Panic dispatch_task can register and execute the local BAE adapter", async (t) => {
  if (skipWithoutChildProcessPermission(t)) return;
  const f = fixture();
  const panic = openAiPanicStore({ path: join(f.root, "panic.sqlite"), env: { BLACKBIRD_DB: join(f.root, "primary.sqlite") }, cwd: f.root });
  let runtime: AutonomousEngineer | undefined;
  try {
    const analysis = analyzePrompt({ prompt: "Inspect one fixture file and verify the result.", project: "bae-test" });
    saveAnalysis(panic, analysis);
    const plan = createPlan(panic, { analysis_id: analysis.analysis_id, project: "bae-test" });
    const task = (plan.tasks as Array<Record<string, unknown>>).find((candidate) => candidate.status === "READY");
    assert.ok(task);
    const role = getAgentProfile(String(task.owner_role));
    const planner = new ScriptedPlanner((_context, count) => count === 1 ? decision("CALL_TOOL", { toolId: "bae.run_tests", arguments: { files: ["verification.test.ts"] } }) : decision("COMPLETE"));
    runtime = new AutonomousEngineer({ config: config(f), planner });
    panic.dispatcher = createBaeDispatchAdapter(runtime, panic);
    const dispatched = dispatchTask(panic, { plan_id: String(plan.plan_id), task_id: String(task.task_id), agent_id: role.agent_id }, "bae-test");
    assert.equal(dispatched.state, "EXECUTING");
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const refreshed = getPlan(panic, String(plan.plan_id), "bae-test");
      const current = (refreshed.tasks as Array<Record<string, unknown>>).find((candidate) => candidate.task_id === task.task_id);
      if (current?.status === "COMPLETED") break;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
    }
    const refreshed = getPlan(panic, String(plan.plan_id), "bae-test");
    const current = (refreshed.tasks as Array<Record<string, unknown>>).find((candidate) => candidate.task_id === task.task_id);
    assert.equal(current?.status, "COMPLETED");
    const execution = current?.execution as Record<string, unknown> | undefined;
    assert.equal(execution?.state, "INTEGRATED");
    assert.equal(typeof execution?.verification_id, "string");
    assert.equal(typeof execution?.integration_id, "string");
  } finally { runtime?.close(); panic.close(); try { rmSync(f.cleanupRoot, { recursive: true, force: true }); } catch { /* the failure above is reported by the test body */ } }
});
