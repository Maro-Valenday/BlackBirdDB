import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  analyzePrompt,
  claimTask,
  createPlan,
  dispatchTask,
  getAgentProfile,
  getPlan,
  integrateTask,
  openAiPanicStore,
  recordVerdict,
  finalizePlan,
  saveAnalysis,
  submitResult,
  verifyTask,
  type AgentDispatchAdapter,
} from "../src/core/ai-panic.ts";
import { listExecutionEvents } from "../src/core/evidence-ledger.ts";
import { canonicalJson, sha256Hex } from "../src/core/text.ts";

function fixture(project: string): { root: string; store: ReturnType<typeof openAiPanicStore> } {
  const root = mkdtempSync(join(tmpdir(), "bbdb-ai-panic-v3-"));
  return { root, store: openAiPanicStore({ path: join(root, "panic.sqlite"), env: { BLACKBIRD_DB: join(root, "primary.sqlite") }, cwd: root }) };
}

test("dispatch without a registered host remains blocked and never claims the task", () => {
  const fx = fixture("v3-no-dispatcher");
  try {
    const analysis = analyzePrompt({ prompt: "Implement and verify a bounded TypeScript change.", project: "v3-no-dispatcher" });
    saveAnalysis(fx.store, analysis);
    const plan = createPlan(fx.store, { analysis_id: analysis.analysis_id, project: "v3-no-dispatcher" });
    const task = (plan.tasks as Array<Record<string, unknown>>).find((candidate) => candidate.status === "READY");
    assert.ok(task);
    const result = dispatchTask(fx.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id) }, "v3-no-dispatcher");
    assert.equal(result.state, "DISPATCH_BLOCKED");
    assert.equal(result.real_execution, false);
    const snapshot = getPlan(fx.store, String(plan.plan_id), "v3-no-dispatcher");
    const current = (snapshot.tasks as Array<Record<string, unknown>>).find((candidate) => candidate.task_id === task.task_id);
    assert.equal(current?.status, "READY");
    assert.equal((current?.execution as Record<string, unknown>)?.state, "DISPATCH_BLOCKED");
    const events = listExecutionEvents(fx.store.db, { project: "v3-no-dispatcher", plan_id: String(plan.plan_id) }).results as Array<Record<string, unknown>>;
    assert.ok(events.some((event) => event.event_type === "AGENT_DISPATCH_BLOCKED" && event.origin === "INTERNAL_TRANSITION"));
  } finally {
    fx.store.close();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("a substantive task cannot bypass a registered dispatcher through direct claim", () => {
  const fx = fixture("v3-dispatch-required");
  try {
    const analysis = analyzePrompt({ prompt: "Implement and verify a TypeScript MCP integration with isolation, regression tests and documentation.", project: "v3-dispatch-required" });
    saveAnalysis(fx.store, analysis);
    const plan = createPlan(fx.store, { analysis_id: analysis.analysis_id, project: "v3-dispatch-required" });
    const task = (plan.tasks as Array<Record<string, unknown>>).find((candidate) => candidate.status === "READY");
    assert.ok(task);
    fx.store.dispatcher = { dispatch: () => ({ accepted: false, reason: "fixture does not launch agents" }) };
    const profile = getAgentProfile(String(task.owner_role));
    assert.throws(
      () => claimTask(fx.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id), agent_id: profile.agent_id, prompt_hash: profile.prompt_hash }, "v3-dispatch-required"),
      (error: unknown) => error instanceof Error && (error as Error & { code?: string }).code === "AI_PANIC_DISPATCH_REQUIRED",
    );
    const snapshot = getPlan(fx.store, String(plan.plan_id), "v3-dispatch-required");
    const unchanged = (snapshot.tasks as Array<Record<string, unknown>>).find((candidate) => candidate.task_id === task.task_id);
    assert.equal(unchanged?.status, "READY");
  } finally {
    fx.store.close();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("a caller-only non-PASS verdict keeps caller provenance", () => {
  const fx = fixture("v3-caller-verdict");
  try {
    const analysis = analyzePrompt({ prompt: "Implement and verify a bounded TypeScript change.", project: "v3-caller-verdict" });
    saveAnalysis(fx.store, analysis);
    const plan = createPlan(fx.store, { analysis_id: analysis.analysis_id, project: "v3-caller-verdict" });
    recordVerdict(fx.store, {
      plan_id: String(plan.plan_id),
      analyzer_id: "caller.fake-analyzer",
      analyzer_version: "fixture-v1",
      verdict: "NO_PASS",
      criteria: ["fixture-criterion"],
      tests: ["not-run"],
      result_id: "caller-verdict-1",
      result_version: "1",
      evidence: "Caller reported that independent acceptance was unavailable.",
    }, "v3-caller-verdict");
    const verdictEvent = (listExecutionEvents(fx.store.db, { project: "v3-caller-verdict", plan_id: String(plan.plan_id) }).results as Array<Record<string, unknown>>)
      .find((event) => event.event_type === "VERDICT_RECORDED");
    assert.equal(verdictEvent?.category, "CLAIMED");
    assert.equal(verdictEvent?.origin, "CALLER_REPORT");
    assert.equal((verdictEvent?.result as Record<string, unknown>)?.independent_receipt, false);
  } finally {
    fx.store.close();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("a blocked dispatch can be retried once a real host adapter is registered", () => {
  const fx = fixture("v3-dispatch-retry");
  try {
    const analysis = analyzePrompt({ prompt: "Implement and verify a bounded TypeScript change.", project: "v3-dispatch-retry" });
    saveAnalysis(fx.store, analysis);
    const plan = createPlan(fx.store, { analysis_id: analysis.analysis_id, project: "v3-dispatch-retry" });
    const task = (plan.tasks as Array<Record<string, unknown>>).find((candidate) => candidate.status === "READY");
    assert.ok(task);
    const first = dispatchTask(fx.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id) }, "v3-dispatch-retry");
    assert.equal(first.state, "DISPATCH_BLOCKED");
    let calls = 0;
    fx.store.dispatcher = {
      dispatch: (request) => {
        calls += 1;
        const profile = getAgentProfile(request.agent_id);
        claimTask(fx.store, { plan_id: request.plan_id, task_id: request.task_id, agent_id: request.agent_id, prompt_hash: profile.prompt_hash }, "v3-dispatch-retry");
        submitResult(fx.store, { plan_id: request.plan_id, task_id: request.task_id, agent_id: request.agent_id, result: { summary: "retry result", evidence: ["adapter receipt"], checks: [], changed_files: [], blockers: [] }, checks: [], changed_files: [] }, "v3-dispatch-retry");
        return { accepted: true, started: true, executor_id: "retry-executor", receipt_id: "retry-receipt" };
      },
    };
    const retried = dispatchTask(fx.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id) }, "v3-dispatch-retry");
    assert.equal(retried.state, "RESULT_CLAIMED");
    assert.equal(retried.real_execution, true);
    assert.equal(calls, 1);
    assert.equal((retried.execution as Record<string, unknown>)?.attempt, 2);
  } finally {
    fx.store.close();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("a registered adapter receives a self-contained brief and preserves execution states", () => {
  const fx = fixture("v3-adapter");
  try {
    const analysis = analyzePrompt({ prompt: "Implement and verify a bounded TypeScript change.", project: "v3-adapter" });
    saveAnalysis(fx.store, analysis);
    const plan = createPlan(fx.store, { analysis_id: analysis.analysis_id, project: "v3-adapter" });
    const task = (plan.tasks as Array<Record<string, unknown>>).find((candidate) => candidate.status === "READY");
    assert.ok(task);
    let verifyCalls = 0;
    let integrateCalls = 0;
    const adapter: AgentDispatchAdapter = {
      dispatch: (request) => {
        assert.equal(request.brief.ai_panic_context !== undefined, true);
        assert.equal((request.brief.task as Record<string, unknown>).task_id, task.task_id);
        assert.equal((request.brief.ai_panic_context as Record<string, unknown>).role, "specialist");
        const { brief_hash: briefHash, ...briefWithoutHash } = request.brief;
        assert.equal(briefHash, sha256Hex(canonicalJson(briefWithoutHash)));
        const profile = getAgentProfile(request.agent_id);
        const claimed = claimTask(fx.store, { plan_id: request.plan_id, task_id: request.task_id, agent_id: request.agent_id, prompt_hash: profile.prompt_hash }, "v3-adapter");
        submitResult(fx.store, { plan_id: request.plan_id, task_id: request.task_id, agent_id: request.agent_id, result: { summary: "adapter result", evidence: ["registered adapter receipt"], checks: [], changed_files: [], blockers: [] }, checks: [], changed_files: [] }, "v3-adapter");
        assert.equal((claimed.task as Record<string, unknown>).status, "RUNNING");
        return { accepted: true, started: true, executor_id: "registered-adapter", receipt_id: "receipt-v3-1" };
      },
      verify: (request) => { verifyCalls += 1; return { verified: true, verification_id: `verify:${request.result_hash.slice(0, 8)}` }; },
      integrate: (request) => { integrateCalls += 1; return { integrated: true, integration_id: `integrate:${request.result_hash.slice(0, 8)}` }; },
    };
    fx.store.dispatcher = adapter;
    const dispatched = dispatchTask(fx.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id) }, "v3-adapter");
    assert.equal(dispatched.state, "RESULT_CLAIMED");
    assert.equal(dispatched.real_execution, true);
    const verified = verifyTask(fx.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id) }, "v3-adapter");
    assert.equal(verified.state, "VERIFIED");
    const verifiedAgain = verifyTask(fx.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id), idempotency_key: "verify-v3-once" }, "v3-adapter");
    const verifiedAgainDelivery = verifyTask(fx.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id), idempotency_key: "verify-v3-once" }, "v3-adapter");
    assert.equal(verifiedAgain.state, "VERIFIED");
    assert.equal(verifiedAgainDelivery.state, "VERIFIED");
    assert.equal(verifyCalls, 1);
    const integrated = integrateTask(fx.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id) }, "v3-adapter");
    assert.equal(integrated.state, "INTEGRATED");
    const integratedAgain = integrateTask(fx.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id), idempotency_key: "integrate-v3-once" }, "v3-adapter");
    const integratedAgainDelivery = integrateTask(fx.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id), idempotency_key: "integrate-v3-once" }, "v3-adapter");
    assert.equal(integratedAgain.state, "INTEGRATED");
    assert.equal(integratedAgainDelivery.state, "INTEGRATED");
    assert.equal(integrateCalls, 1);
    const snapshot = getPlan(fx.store, String(plan.plan_id), "v3-adapter");
    const current = (snapshot.tasks as Array<Record<string, unknown>>).find((candidate) => candidate.task_id === task.task_id);
    assert.equal((current?.execution as Record<string, unknown>)?.state, "INTEGRATED");
    const events = listExecutionEvents(fx.store.db, { project: "v3-adapter", plan_id: String(plan.plan_id) }).results as Array<Record<string, unknown>>;
    assert.ok(events.some((event) => event.event_type === "AGENT_ACCEPTED" && event.origin === "REGISTERED_MECHANISM"));
    assert.ok(events.some((event) => event.event_type === "AGENT_RESULT_RECEIVED" && event.origin === "REGISTERED_MECHANISM"));
    assert.ok(events.some((event) => event.event_type === "TASK_VERIFIED" && event.category === "TEST_RESULT"));
    assert.ok(events.some((event) => event.event_type === "TASK_INTEGRATED" && event.origin === "REGISTERED_MECHANISM"));
  } finally {
    fx.store.close();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("PASS is accepted only when the independent-acceptance task has an integrated dispatch receipt", () => {
  const fx = fixture("v3-independent-gate");
  try {
    const analysis = analyzePrompt({ prompt: "Implement and verify a bounded TypeScript change.", project: "v3-independent-gate" });
    saveAnalysis(fx.store, analysis);
    const plan = createPlan(fx.store, { analysis_id: analysis.analysis_id, project: "v3-independent-gate" });
    fx.store.dispatcher = {
      dispatch: (request) => {
        const profile = getAgentProfile(request.agent_id);
        claimTask(fx.store, { plan_id: request.plan_id, task_id: request.task_id, agent_id: request.agent_id, prompt_hash: profile.prompt_hash }, "v3-independent-gate");
        submitResult(fx.store, { plan_id: request.plan_id, task_id: request.task_id, agent_id: request.agent_id, result: { summary: "registered task result", evidence: ["adapter receipt"], checks: [], changed_files: [], blockers: [] }, checks: [], changed_files: [] }, "v3-independent-gate");
        return { accepted: true, started: true, executor_id: `executor:${request.task_id}`, receipt_id: `receipt:${request.task_id}` };
      },
      verify: (request) => ({ verified: true, verification_id: `verified:${request.result_hash.slice(0, 8)}` }),
      integrate: (request) => ({ integrated: true, integration_id: `integrated:${request.result_hash.slice(0, 8)}` }),
    };
    let independentDispatchId = "";
    for (;;) {
      const snapshot = getPlan(fx.store, String(plan.plan_id), "v3-independent-gate");
      const ready = (snapshot.tasks as Array<Record<string, unknown>>).find((task) => task.status === "READY");
      if (ready === undefined) break;
      const dispatched = dispatchTask(fx.store, { plan_id: String(plan.plan_id), task_id: String(ready.task_id) }, "v3-independent-gate");
      verifyTask(fx.store, { plan_id: String(plan.plan_id), task_id: String(ready.task_id) }, "v3-independent-gate");
      integrateTask(fx.store, { plan_id: String(plan.plan_id), task_id: String(ready.task_id) }, "v3-independent-gate");
      if (String(ready.node_id) === "independent-acceptance") independentDispatchId = String(dispatched.dispatch_id);
    }
    assert.notEqual(independentDispatchId, "");
    const gate = getPlan(fx.store, String(plan.plan_id), "v3-independent-gate").gate as Record<string, unknown>;
    const verdict = recordVerdict(fx.store, {
      plan_id: String(plan.plan_id),
      analyzer_id: "bbdb.independent-acceptance.v1",
      analyzer_version: "fixture-1",
      verdict: "PASS",
      criteria: (gate.criteria as string[]).map((criterion) => criterion.split(":", 1)[0]),
      tests: ["registered adapter integration"],
      result_id: "independent-result",
      result_version: "fixture-1",
      dispatch_id: independentDispatchId,
      evidence: "PASS is bound to the integrated independent acceptance dispatch receipt.",
    }, "v3-independent-gate");
    assert.equal(verdict.status, "PASS");
    assert.equal(verdict.valid, true);
    assert.equal(finalizePlan(fx.store, String(plan.plan_id), "v3-independent-gate").status, "ACCEPTED");
  } finally {
    fx.store.close();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("trivial work uses a bounded direct-allowed graph while preserving independent review", () => {
  const analysis = analyzePrompt({ prompt: "Fix a typo in README.", project: "v3-trivial" });
  assert.equal(analysis.complexity, "trivial");
  assert.equal(analysis.delegation_policy?.mode, "DIRECT_ALLOWED");
  assert.ok(analysis.task_graph.length < 5);
  assert.ok(analysis.task_graph.some((task) => task.id === "independent-acceptance"));
});

test("dispatch checks running file scopes before invoking the host adapter", () => {
  const fx = fixture("v3-dispatch-conflict");
  try {
    const analysis = analyzePrompt({ prompt: "Implement and test an MCP integration.", project: "v3-dispatch-conflict" });
    const implementation = analysis.task_graph.find((node) => node.id === "implementation");
    const verification = analysis.task_graph.find((node) => node.id === "verification");
    assert.ok(implementation);
    assert.ok(verification);
    implementation.depends_on = [];
    verification.depends_on = [];
    saveAnalysis(fx.store, analysis);
    const plan = createPlan(fx.store, { analysis_id: analysis.analysis_id, project: "v3-dispatch-conflict" });
    fx.store.db.prepare("UPDATE ai_panic_tasks SET status='READY',dependencies_json='[]',file_scope_json=? WHERE plan_id=? AND node_id IN ('implementation','verification')").run(JSON.stringify(["shared/**"]), String(plan.plan_id));
    const tasks = getPlan(fx.store, String(plan.plan_id), "v3-dispatch-conflict").tasks as Array<Record<string, unknown>>;
    const implementationTask = tasks.find((candidate) => candidate.node_id === "implementation");
    const verificationTask = tasks.find((candidate) => candidate.node_id === "verification");
    assert.ok(implementationTask);
    assert.ok(verificationTask);
    const implementationRole = getAgentProfile(String(implementationTask.owner_role));
    const verificationRole = getAgentProfile(String(verificationTask.owner_role));
    claimTask(fx.store, { plan_id: String(plan.plan_id), task_id: String(implementationTask.task_id), agent_id: implementationRole.agent_id, prompt_hash: implementationRole.prompt_hash }, "v3-dispatch-conflict");
    let calls = 0;
    fx.store.dispatcher = { dispatch: () => { calls += 1; return { accepted: true, started: true, executor_id: "conflict-executor", receipt_id: "conflict-receipt" }; } };
    const blocked = dispatchTask(fx.store, { plan_id: String(plan.plan_id), task_id: String(verificationTask.task_id), agent_id: verificationRole.agent_id, prompt_hash: verificationRole.prompt_hash }, "v3-dispatch-conflict");
    assert.equal(blocked.state, "DISPATCH_BLOCKED");
    assert.equal(blocked.blocked_reason, "RESOURCE_CONFLICT");
    assert.equal(calls, 0);
  } finally {
    fx.store.close();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("verification and integration failures are recorded and bounded", () => {
  const fx = fixture("v3-stage-retries");
  try {
    const analysis = analyzePrompt({ prompt: "Implement and verify a bounded TypeScript change.", project: "v3-stage-retries" });
    saveAnalysis(fx.store, analysis);
    const plan = createPlan(fx.store, { analysis_id: analysis.analysis_id, project: "v3-stage-retries" });
    const task = (plan.tasks as Array<Record<string, unknown>>).find((candidate) => candidate.status === "READY");
    assert.ok(task);
    let verifyCalls = 0;
    let integrateCalls = 0;
    fx.store.dispatcher = {
      dispatch: (request) => {
        const profile = getAgentProfile(request.agent_id);
        claimTask(fx.store, { plan_id: request.plan_id, task_id: request.task_id, agent_id: request.agent_id, prompt_hash: profile.prompt_hash }, "v3-stage-retries");
        submitResult(fx.store, { plan_id: request.plan_id, task_id: request.task_id, agent_id: request.agent_id, result: { summary: "stage retry result", evidence: ["bounded adapter fixture"], checks: [], changed_files: [], blockers: [] }, checks: [], changed_files: [] }, "v3-stage-retries");
        return { accepted: true, started: true, executor_id: "stage-executor", receipt_id: "stage-dispatch-receipt" };
      },
      verify: () => {
        verifyCalls += 1;
        return verifyCalls < 3 ? { verified: false, reason: `verify failure ${verifyCalls}` } : { verified: true, verification_id: "stage-verification" };
      },
      integrate: () => {
        integrateCalls += 1;
        if (integrateCalls < 3) throw new Error(`integration failure ${integrateCalls}`);
        return { integrated: true, integration_id: "stage-integration" };
      },
    };
    const dispatched = dispatchTask(fx.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id) }, "v3-stage-retries");
    assert.equal(dispatched.state, "RESULT_CLAIMED");
    assert.equal(verifyTask(fx.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id) }, "v3-stage-retries").state, "RESULT_CLAIMED");
    assert.equal(verifyTask(fx.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id) }, "v3-stage-retries").state, "RESULT_CLAIMED");
    assert.equal(verifyTask(fx.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id) }, "v3-stage-retries").state, "VERIFIED");
    assert.equal(integrateTask(fx.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id) }, "v3-stage-retries").state, "VERIFIED");
    assert.equal(integrateTask(fx.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id) }, "v3-stage-retries").state, "VERIFIED");
    assert.equal(integrateTask(fx.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id) }, "v3-stage-retries").state, "INTEGRATED");
    assert.equal(verifyCalls, 3);
    assert.equal(integrateCalls, 3);
    const events = listExecutionEvents(fx.store.db, { project: "v3-stage-retries", plan_id: String(plan.plan_id) }).results as Array<Record<string, unknown>>;
    assert.equal(events.filter((event) => event.event_type === "TASK_VERIFICATION_FAILED").length, 2);
    assert.equal(events.filter((event) => event.event_type === "TASK_INTEGRATION_FAILED").length, 2);
  } finally {
    fx.store.close();
    rmSync(fx.root, { recursive: true, force: true });
  }
});
