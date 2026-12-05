import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  analyzePrompt,
  cancelTask,
  createPlan,
  dispatchTask,
  getPlan,
  openAiPanicStore,
  reconcileTask,
  recoverTasks,
  saveAnalysis,
  verifyTask,
  type AgentDispatchAdapter,
} from "../src/core/ai-panic.ts";
import { listExecutionEvents } from "../src/core/evidence-ledger.ts";
import { callTool, type ToolContext } from "../src/mcp/tools.ts";

interface Fixture {
  root: string;
  store: ReturnType<typeof openAiPanicStore>;
  project: string;
  planId: string;
  taskId: string;
}

function fixture(project: string, dispatcher?: AgentDispatchAdapter): Fixture {
  const root = mkdtempSync(join(tmpdir(), "bbdb-recovery-v1-"));
  const store = openAiPanicStore({ path: join(root, "control.sqlite"), env: { BLACKBIRD_DB: join(root, "primary.sqlite") }, cwd: root, dispatcher });
  const analysis = analyzePrompt({ prompt: "Execute one bounded fixture task and preserve partial changes on cancellation.", project });
  saveAnalysis(store, analysis);
  const plan = createPlan(store, { analysis_id: analysis.analysis_id, project });
  const task = (plan.tasks as Array<Record<string, unknown>>).find((candidate) => candidate.status === "READY");
  assert.ok(task);
  return { root, store, project, planId: String(plan.plan_id), taskId: String(task.task_id) };
}

test("cancellation records a single request and reconciliation never dispatches again", () => {
  let dispatchCalls = 0;
  let cancelCalls = 0;
  let reconcileCalls = 0;
  const adapter: AgentDispatchAdapter = {
    dispatch: (request) => {
      dispatchCalls += 1;
      return { accepted: true, started: true, executor_id: "fixture:session-1", receipt_id: "fixture:receipt-1", host: "fixture-host", session_id: "session-1", correlation_id: request.dispatch_id, execution_state: "UNKNOWN", execution_outcome: "unknown", timed_out: true };
    },
    cancel: () => {
      cancelCalls += 1;
      return { requested: true, confirmed: false, cancellation_id: "cancel-1", execution_state: "CANCEL_REQUESTED", execution_outcome: "unknown", reason: "fixture-pending" };
    },
    reconcile: () => {
      reconcileCalls += 1;
      return { state: "completed", execution_state: "RESULT_CLAIMED", execution_outcome: "succeeded", result_available: true, completeness: "complete", changed_files: ["artifact.txt"], messages_available: true, diff_available: true, result_ref: "fixture://session-1" };
    },
  };
  const fx = fixture("recovery-unknown", adapter);
  try {
    const dispatched = dispatchTask(fx.store, { plan_id: fx.planId, task_id: fx.taskId }, fx.project);
    assert.equal(dispatched.state, "UNKNOWN");
    assert.equal(dispatchCalls, 1);
    const requested = cancelTask(fx.store, { plan_id: fx.planId, task_id: fx.taskId }, fx.project);
    assert.equal(requested.state, "CANCEL_REQUESTED");
    assert.equal(cancelCalls, 1);
    const repeated = cancelTask(fx.store, { plan_id: fx.planId, task_id: fx.taskId }, fx.project);
    assert.equal(repeated.cancellation_state, "PENDING_CONFIRMATION");
    assert.equal(cancelCalls, 1);
    const recovered = reconcileTask(fx.store, { plan_id: fx.planId, task_id: fx.taskId }, fx.project);
    assert.equal(recovered.state, "RESULT_CLAIMED");
    assert.equal(reconcileCalls, 1);
    const recoveredAgain = recoverTasks(fx.store, { plan_id: fx.planId }, fx.project);
    assert.equal(recoveredAgain.dispatch_started, false);
    assert.equal(reconcileCalls, 1);
    assert.equal(recoveredAgain.requested, 0);
    const snapshot = getPlan(fx.store, fx.planId, fx.project);
    const task = (snapshot.tasks as Array<Record<string, unknown>>).find((item) => item.task_id === fx.taskId);
    assert.equal((task?.execution as Record<string, unknown>)?.state, "RESULT_CLAIMED");
    const events = listExecutionEvents(fx.store.db, { project: fx.project, plan_id: fx.planId, task_id: fx.taskId }).results as Array<Record<string, unknown>>;
    assert.equal(events.filter((event) => event.event_type === "AGENT_CANCELLATION_REQUESTED").length, 2);
    assert.equal(events.filter((event) => event.event_type === "AGENT_RECONCILIATION_OBSERVED").length, 1);
  } finally {
    fx.store.close();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("confirmed cancellation blocks completion and preserves the host partial diff", () => {
  let cancelCalls = 0;
  const adapter: AgentDispatchAdapter = {
    dispatch: () => ({ accepted: true, started: true, executor_id: "fixture:session-2", receipt_id: "fixture:receipt-2", host: "fixture-host", session_id: "session-2", execution_state: "EXECUTING", execution_outcome: "unknown" }),
    cancel: () => {
      cancelCalls += 1;
      return { requested: true, confirmed: true, cancellation_id: "cancel-2", execution_state: "CANCELLED", execution_outcome: "cancelled", changed_files: ["src/partial.txt"] };
    },
  };
  const fx = fixture("recovery-cancelled", adapter);
  try {
    assert.equal(dispatchTask(fx.store, { plan_id: fx.planId, task_id: fx.taskId }, fx.project).state, "EXECUTING");
    const cancelled = cancelTask(fx.store, { plan_id: fx.planId, task_id: fx.taskId }, fx.project);
    assert.equal(cancelled.state, "CANCELLED");
    assert.equal(cancelCalls, 1);
    const task = (cancelled.task as Record<string, unknown>);
    assert.equal(task.status, "BLOCKED");
    assert.deepEqual(task.changed_files, ["src/partial.txt"]);
    const repeated = cancelTask(fx.store, { plan_id: fx.planId, task_id: fx.taskId }, fx.project);
    assert.equal(repeated.idempotent, true);
    assert.equal(cancelCalls, 1);
    const verify = verifyTask(fx.store, { plan_id: fx.planId, task_id: fx.taskId }, fx.project);
    assert.equal(verify.real_verification, false);
  } finally {
    fx.store.close();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("cancelling before dispatch blocks only the task and does not call a host", () => {
  let calls = 0;
  const fx = fixture("recovery-before-dispatch", { dispatch: () => { calls += 1; return { accepted: true, started: true, executor_id: "unexpected", receipt_id: "unexpected" }; } });
  try {
    const cancelled = cancelTask(fx.store, { plan_id: fx.planId, task_id: fx.taskId }, fx.project);
    assert.equal(cancelled.cancellation_state, "CANCELLED_BEFORE_DISPATCH");
    assert.equal((cancelled.task as Record<string, unknown>).status, "BLOCKED");
    assert.equal(calls, 0);
  } finally {
    fx.store.close();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("cancellation adapter errors remain UNKNOWN and are not retried", () => {
  let cancelCalls = 0;
  const fx = fixture("recovery-cancel-error", {
    dispatch: () => ({ accepted: true, started: true, executor_id: "fixture:error-session", receipt_id: "fixture:error-receipt", execution_state: "EXECUTING", execution_outcome: "unknown" }),
    cancel: () => { cancelCalls += 1; throw new Error("host connection lost before abort acknowledgement"); },
  });
  try {
    assert.equal(dispatchTask(fx.store, { plan_id: fx.planId, task_id: fx.taskId }, fx.project).state, "EXECUTING");
    const first = cancelTask(fx.store, { plan_id: fx.planId, task_id: fx.taskId }, fx.project);
    assert.equal(first.state, "UNKNOWN");
    assert.equal(first.cancellation_state, "UNKNOWN");
    const second = cancelTask(fx.store, { plan_id: fx.planId, task_id: fx.taskId }, fx.project);
    assert.equal(second.cancellation_state, "PENDING_CONFIRMATION");
    assert.equal(cancelCalls, 1);
  } finally {
    fx.store.close();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("repeated reconciliation of the same observation does not duplicate evidence", () => {
  let reconcileCalls = 0;
  const fx = fixture("recovery-dedupe", {
    dispatch: () => ({ accepted: true, started: true, executor_id: "fixture:dedupe-session", receipt_id: "fixture:dedupe-receipt", execution_state: "UNKNOWN", execution_outcome: "unknown", timed_out: true }),
    reconcile: () => {
      reconcileCalls += 1;
      return { state: "unknown", execution_state: "UNKNOWN", execution_outcome: "unknown", host: "fixture-host", session_id: "dedupe-session", correlation_id: "dedupe-correlation", result_ref: "fixture://dedupe-session", result_available: false, completeness: "unknown", messages_available: false, diff_available: false, observed_at: "2026-01-01T00:00:00.000Z" };
    },
  });
  try {
    dispatchTask(fx.store, { plan_id: fx.planId, task_id: fx.taskId }, fx.project);
    assert.equal(reconcileTask(fx.store, { plan_id: fx.planId, task_id: fx.taskId }, fx.project).state, "UNKNOWN");
    assert.equal(reconcileTask(fx.store, { plan_id: fx.planId, task_id: fx.taskId }, fx.project).state, "UNKNOWN");
    const events = listExecutionEvents(fx.store.db, { project: fx.project, plan_id: fx.planId, task_id: fx.taskId }).results as Array<Record<string, unknown>>;
    assert.equal(events.filter((event) => event.event_type === "AGENT_RECONCILIATION_UNKNOWN").length, 1);
    assert.equal(reconcileCalls, 2);
  } finally {
    fx.store.close();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("cancelling a claimed result is a local no-op and never calls the host", () => {
  let cancelCalls = 0;
  const fx = fixture("recovery-completed", {
    dispatch: () => ({ accepted: true, started: true, executor_id: "fixture:completed-session", receipt_id: "fixture:completed-receipt", execution_state: "RESULT_CLAIMED", execution_outcome: "succeeded" }),
    cancel: () => { cancelCalls += 1; return { requested: true, confirmed: true, execution_state: "CANCELLED", execution_outcome: "cancelled" }; },
  });
  try {
    const dispatched = dispatchTask(fx.store, { plan_id: fx.planId, task_id: fx.taskId }, fx.project);
    assert.equal(dispatched.state, "RESULT_CLAIMED");
    const cancelled = cancelTask(fx.store, { plan_id: fx.planId, task_id: fx.taskId }, fx.project);
    assert.equal(cancelled.cancellation_state, "COMPLETED_BEFORE_CANCEL");
    assert.equal(cancelled.host_called, false);
    assert.equal(cancelCalls, 0);
  } finally {
    fx.store.close();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("recovery lifecycle rejects stale revision and foreign root bindings", () => {
  const fx = fixture("recovery-binding", {
    dispatch: () => ({ accepted: true, started: true, executor_id: "fixture:binding-session", receipt_id: "fixture:binding-receipt", execution_state: "UNKNOWN", execution_outcome: "unknown", timed_out: true }),
  });
  try {
    dispatchTask(fx.store, { plan_id: fx.planId, task_id: fx.taskId }, fx.project);
    assert.throws(() => reconcileTask(fx.store, { plan_id: fx.planId, task_id: fx.taskId, revision: 99 }, fx.project), /plan revision changed/u);
    assert.throws(() => cancelTask(fx.store, { plan_id: fx.planId, task_id: fx.taskId, root: join(fx.root, "foreign") }, fx.project), /task root does not match/u);
  } finally {
    fx.store.close();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("recovery operations use the existing task-scoped MCP boundary", () => {
  const fx = fixture("recovery-mcp");
  const context: ToolContext = { db: () => { throw new Error("primary memory unavailable"); }, sessionId: null, defaultProject: fx.project, aiPanicStore: fx.store };
  try {
    const cancelled = callTool("ai_panic", { operation: "cancel_task", plan_id: fx.planId, task_id: fx.taskId, project: fx.project }, context);
    assert.equal(cancelled.isError, undefined);
    assert.equal((cancelled.structuredContent as Record<string, unknown>).cancellation_state, "CANCELLED_BEFORE_DISPATCH");
    const recovered = callTool("ai_panic", { operation: "reconcile_task", plan_id: fx.planId, task_id: fx.taskId, project: fx.project }, context);
    assert.equal(recovered.isError, undefined);
  } finally {
    fx.store.close();
    rmSync(fx.root, { recursive: true, force: true });
  }
});
