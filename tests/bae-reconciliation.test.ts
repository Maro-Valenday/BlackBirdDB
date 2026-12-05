import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  createAutonomousEngineer,
  createBaeDispatchAdapter,
  openBaeStore,
  type BaePlanner,
  type PlannerContext,
  type PlannerDecision,
} from "../src/core/autonomous-engineer.ts";
import { openAiPanicStore } from "../src/core/ai-panic.ts";

function planner(): BaePlanner {
  return {
    providerId: "reconciliation-fixture",
    providerName: "injected",
    async decide(_context: PlannerContext): Promise<PlannerDecision> {
      throw new Error("planner must not be called by reconciliation");
    },
  };
}

function runtime(root: string, db: string, recoverOnOpen = false) {
  return createAutonomousEngineer({
    config: { project: "reconcile-project", root, dbPath: db, mode: "observe", env: { BLACKBIRD_DB: join(root, "primary.sqlite") } },
    planner: planner(),
    recoverOnOpen,
  });
}

function request(taskId: string, project = "reconcile-project") {
  return {
    dispatch_id: "dispatch-reconcile-1",
    project,
    plan_id: "plan-reconcile-1",
    task_id: taskId,
    agent_id: "blackbirddb-bae",
    attempt: 1,
    revision: 1,
    executor_id: "blackbirddb-bae",
    receipt_id: "bae-receipt:dispatch-reconcile-1",
    host: "local-bae",
    correlation_id: "dispatch-reconcile-1",
  };
}

test("BAE adapter reconciles a completed persisted task after a fresh instance", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-reconcile-"));
  const db = join(root, "bae.sqlite");
  const panic = openAiPanicStore({ path: join(root, "panic.sqlite"), env: { BLACKBIRD_DB: join(root, "primary.sqlite") }, cwd: root });
  const first = runtime(root, db);
  try {
    const task = first.enqueue({ title: "persisted result", goal: "verify persisted work", source: "ai-panic", linkedAiPanic: { planId: "plan-reconcile-1", taskId: "task-reconcile-1", agentId: "blackbirddb-bae" } });
    assert.equal(first.store.claimTask(task.taskId, "reconcile-project"), true);
    first.store.saveDecision(task.taskId, 1, { schemaVersion: 1, action: "CALL_TOOL", goal: "read", rationale: "fixture", expectedResult: "verified", successCriteria: ["verified"], toolId: "bae.read_file", capabilityId: null, capabilityVersion: null, arguments: { path: "fixture.txt" } }, false);
    first.store.saveStepResult(task.taskId, 1, "bae.read_file", { status: "SUCCESS", summary: "verified fixture", verified: true, verificationKind: "file_read", changedFiles: ["src/fix.ts"] }, "EXECUTED");
    first.store.setTask(task.taskId, { status: "COMPLETED", stepCount: 1 });
    first.close();

    const second = runtime(root, db);
    try {
      const adapter = createBaeDispatchAdapter(second, panic);
      const result = adapter.reconcile!(request("task-reconcile-1"));
      assert.equal(result.state, "completed");
      assert.equal(result.execution_state, "RESULT_CLAIMED");
      assert.equal(result.execution_outcome, "succeeded");
      assert.equal(result.result_available, true);
      assert.deepEqual(result.changed_files, ["src/fix.ts"]);
      const verified = adapter.verify!({ ...request("task-reconcile-1"), result_hash: "persisted-hash" });
      assert.equal(verified.verified, true);
      const integrated = adapter.integrate!({ ...request("task-reconcile-1"), result_hash: "persisted-hash" });
      assert.equal(integrated.integrated, true);
    } finally {
      second.close();
    }
  } finally {
    try { first.close(); } catch { /* already closed */ }
    panic.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("BAE reconciliation keeps a queued checkpoint unknown and never starts work", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-reconcile-queued-"));
  const db = join(root, "bae.sqlite");
  const panic = openAiPanicStore({ path: join(root, "panic.sqlite"), env: { BLACKBIRD_DB: join(root, "primary.sqlite") }, cwd: root });
  const runtimeInstance = runtime(root, db);
  try {
    const task = runtimeInstance.enqueue({ title: "queued checkpoint", goal: "resume later", source: "ai-panic", linkedAiPanic: { planId: "plan-reconcile-1", taskId: "task-queued", agentId: "blackbirddb-bae" } });
    runtimeInstance.store.setTask(task.taskId, { status: "WAITING", nextStep: "RESUME_CHECKPOINT" });
    const adapter = createBaeDispatchAdapter(runtimeInstance, panic);
    const result = adapter.reconcile!(request("task-queued"));
    assert.equal(result.state, "unknown");
    assert.equal(result.execution_state, "UNKNOWN");
    assert.equal(result.reason, "BAE_CHECKPOINT_RESUMABLE");
    assert.equal(runtimeInstance.store.getTask(task.taskId).status, "WAITING");
  } finally {
    runtimeInstance.close();
    panic.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("BAE reconciliation fails closed for foreign or missing linked tasks", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-reconcile-scope-"));
  const runtimeInstance = runtime(root, join(root, "bae.sqlite"));
  const panic = openAiPanicStore({ path: join(root, "panic.sqlite"), env: { BLACKBIRD_DB: join(root, "primary.sqlite") }, cwd: root });
  try {
    const adapter = createBaeDispatchAdapter(runtimeInstance, panic);
    const missing = adapter.reconcile!(request("missing-task"));
    assert.equal(missing.state, "not_found");
    const foreign = adapter.reconcile!(request("missing-task", "foreign-project"));
    assert.equal(foreign.state, "unknown");
    assert.equal(foreign.reason, "BAE_PROJECT_MISMATCH");
  } finally {
    runtimeInstance.close();
    panic.close();
    rmSync(root, { recursive: true, force: true });
  }
});
