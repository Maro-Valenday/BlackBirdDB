import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import test from "node:test";

import {
  analyzePrompt,
  claimTask,
  createPlan,
  finalizePlan,
  getAgentProfile,
  getGate,
  getPlan,
  openAiPanicStore,
  recordVerdict,
  reportProgress,
  revisePlan,
  saveAnalysis,
  submitResult,
  validateAnalysis,
} from "../src/core/ai-panic.ts";

function setup(): { root: string; store: ReturnType<typeof openAiPanicStore> } {
  const root = mkdtempSync(join(tmpdir(), "bbdb-ai-panic-core-"));
  return { root, store: openAiPanicStore({ path: join(root, "panic.sqlite"), env: { BLACKBIRD_DB: join(root, "primary.sqlite") }, cwd: root }) };
}

test("idempotency keys are scoped by project and worker identities cannot self-accept", () => {
  const fixture = setup();
  try {
    const first = analyzePrompt({ prompt: "Implement and verify a task.", project: "project-a" });
    const second = analyzePrompt({ prompt: "Implement and verify a task.", project: "project-b" });
    saveAnalysis(fixture.store, first);
    saveAnalysis(fixture.store, second);
    const planA = createPlan(fixture.store, { analysis_id: first.analysis_id, project: "project-a", idempotency_key: "same-key" });
    const planB = createPlan(fixture.store, { analysis_id: second.analysis_id, project: "project-b", idempotency_key: "same-key" });
    assert.notEqual(planA.plan_id, planB.plan_id);
    assert.throws(() => recordVerdict(fixture.store, { plan_id: String(planA.plan_id), analyzer_id: "bbdb.overseer.v1", analyzer_version: "1", verdict: "NO_PASS", criteria: ["criterion"], tests: ["test"], result_id: "r", result_version: "1", evidence: "The worker cannot self-accept." }, "project-a"), /cannot self-accept/);
  } finally {
    fixture.store.close();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("a current PASS becomes invalid after explicit rework", () => {
  const fixture = setup();
  try {
    const analysis = analyzePrompt({ prompt: "Implement a small tested change.", project: "project-a" });
    saveAnalysis(fixture.store, analysis);
    const plan = createPlan(fixture.store, { analysis_id: analysis.analysis_id, project: "project-a" });
    let completedTask: Record<string, unknown> | undefined;
    for (;;) {
      const snapshot = getPlan(fixture.store, String(plan.plan_id), "project-a");
      const ready = (snapshot.tasks as Array<Record<string, unknown>>).find((task) => task.status === "READY");
      if (ready === undefined) break;
      const role = getAgentProfile(String(ready.owner_role));
      const claimed = claimTask(fixture.store, { plan_id: String(plan.plan_id), task_id: String(ready.task_id), agent_id: role.agent_id, prompt_hash: role.prompt_hash }, "project-a");
      completedTask = claimed.task as Record<string, unknown>;
      submitResult(fixture.store, { plan_id: String(plan.plan_id), task_id: String(completedTask.task_id), agent_id: role.agent_id, result: { summary: "done", evidence: ["pass"], checks: [], changed_files: [], blockers: [] }, checks: [], changed_files: [] }, "project-a");
    }
    recordVerdict(fixture.store, { plan_id: String(plan.plan_id), analyzer_id: "external.acceptance", analyzer_version: "1", verdict: "PASS", criteria: ["acceptance-coverage", "acceptance-implementation", "acceptance-verification", "acceptance-gate"], tests: ["PASS"], result_id: "r", result_version: "1", evidence: "Independent analyzer recorded PASS." }, "project-a");
    const role = getAgentProfile(String(completedTask!.owner_role));
    reportProgress(fixture.store, { plan_id: String(plan.plan_id), task_id: String(completedTask!.task_id), agent_id: role.agent_id, status: "RUNNING", message: "rework" }, "project-a");
    submitResult(fixture.store, { plan_id: String(plan.plan_id), task_id: String(completedTask!.task_id), agent_id: role.agent_id, result: { summary: "reworked", evidence: ["new pass"], checks: [], changed_files: [], blockers: [] }, checks: [], changed_files: [] }, "project-a");
    const gate = getGate(fixture.store, String(plan.plan_id), "project-a");
    assert.equal(gate.status, "BLOCKED");
    assert.equal(gate.valid, false);
  } finally {
    fixture.store.close();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("rework cycles are bounded by the task attempt budget", () => {
  const fixture = setup();
  try {
    const analysis = analyzePrompt({ prompt: "Implement a small tested change.", project: "rework-budget-project" });
    const implementation = analysis.task_graph.find((node) => node.id === "implementation");
    assert.ok(implementation);
    implementation.depends_on = [];
    validateAnalysis(analysis);
    saveAnalysis(fixture.store, analysis);
    const plan = createPlan(fixture.store, { analysis_id: analysis.analysis_id, project: "rework-budget-project" });
    const task = (plan.tasks as Array<Record<string, unknown>>).find((candidate) => candidate.node_id === "implementation");
    assert.ok(task);
    const role = getAgentProfile(String(task.owner_role));
    const result = (summary: string) => ({ summary, evidence: ["bounded rework fixture"], checks: [], changed_files: [], blockers: [] });
    let current = claimTask(fixture.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id), agent_id: role.agent_id, prompt_hash: role.prompt_hash }, "rework-budget-project");
    submitResult(fixture.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id), agent_id: role.agent_id, result: result("initial"), checks: [], changed_files: [] }, "rework-budget-project");
    for (const [index, expectedAttempt] of [[1, 2], [2, 3] as const]) {
      reportProgress(fixture.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id), agent_id: role.agent_id, status: "RUNNING", message: `rework ${index}` }, "rework-budget-project");
      current = getPlan(fixture.store, String(plan.plan_id), "rework-budget-project");
      const stored = (current.tasks as Array<Record<string, unknown>>).find((candidate) => candidate.task_id === task.task_id);
      assert.equal(stored?.attempt, expectedAttempt);
      submitResult(fixture.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id), agent_id: role.agent_id, result: result(`rework ${index}`), checks: [], changed_files: [] }, "rework-budget-project");
    }
    assert.throws(
      () => reportProgress(fixture.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id), agent_id: role.agent_id, status: "RUNNING", message: "unbounded rework" }, "rework-budget-project"),
      /task rework budget is exhausted/u,
    );
    const finalTask = (getPlan(fixture.store, String(plan.plan_id), "rework-budget-project").tasks as Array<Record<string, unknown>>).find((candidate) => candidate.task_id === task.task_id);
    assert.equal(finalTask?.status, "COMPLETED");
    assert.equal(finalTask?.attempt, 3);
  } finally {
    fixture.store.close();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("claims require a current role hash and expired leases are retry-limited", () => {
  const fixture = setup();
  try {
    const analysis = analyzePrompt({ prompt: "Implement a small tested change.", project: "lease-project" });
    saveAnalysis(fixture.store, analysis);
    const plan = createPlan(fixture.store, { analysis_id: analysis.analysis_id, project: "lease-project" });
    const snapshot = getPlan(fixture.store, String(plan.plan_id), "lease-project");
    const ready = (snapshot.tasks as Array<Record<string, unknown>>).find((task) => task.status === "READY");
    assert.ok(ready);
    const role = getAgentProfile(String(ready.owner_role));
    assert.throws(
      () => claimTask(fixture.store, { plan_id: String(plan.plan_id), task_id: String(ready.task_id), agent_id: role.agent_id }, "lease-project"),
      /prompt_hash is required/u,
    );

    const claim = claimTask(fixture.store, { plan_id: String(plan.plan_id), task_id: String(ready.task_id), agent_id: role.agent_id, prompt_hash: role.prompt_hash }, "lease-project");
    const taskId = String((claim.task as Record<string, unknown>).task_id);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      fixture.store.db.prepare("UPDATE ai_panic_tasks SET lease_until=? WHERE task_id=?").run("2000-01-01T00:00:00.000Z", taskId);
      if (attempt < 3) {
        const retried = claimTask(fixture.store, { plan_id: String(plan.plan_id), task_id: taskId, agent_id: role.agent_id, prompt_hash: role.prompt_hash }, "lease-project");
        assert.equal((retried.task as Record<string, unknown>).status, "RUNNING");
      } else {
        assert.throws(
          () => claimTask(fixture.store, { plan_id: String(plan.plan_id), task_id: taskId, agent_id: role.agent_id, prompt_hash: role.prompt_hash }, "lease-project"),
          /task dependencies are not completed or task is already owned/u,
        );
      }
    }
    const finalTask = getPlan(fixture.store, String(plan.plan_id), "lease-project").tasks as Array<Record<string, unknown>>;
    assert.equal(finalTask.find((task) => task.task_id === taskId)?.status, "FAILED");
    assert.equal(finalTask.find((task) => task.task_id === taskId)?.attempt, 3);
  } finally {
    fixture.store.close();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("overlapping file scopes cannot be claimed concurrently", () => {
  const fixture = setup();
  try {
    const analysis = analyzePrompt({ prompt: "Implement and test an MCP integration.", project: "conflict-project" });
    saveAnalysis(fixture.store, analysis);
    const plan = createPlan(fixture.store, { analysis_id: analysis.analysis_id, project: "conflict-project" });
    fixture.store.db.prepare("UPDATE ai_panic_tasks SET status='READY',dependencies_json='[]',file_scope_json=? WHERE plan_id=? AND node_id IN ('implementation','verification')").run(JSON.stringify(["shared/**"]), String(plan.plan_id));
    const tasks = getPlan(fixture.store, String(plan.plan_id), "conflict-project").tasks as Array<Record<string, unknown>>;
    const implementation = tasks.find((task) => task.node_id === "implementation");
    const verification = tasks.find((task) => task.node_id === "verification");
    assert.ok(implementation);
    assert.ok(verification);
    const implementationRole = getAgentProfile(String(implementation.owner_role));
    const verificationRole = getAgentProfile(String(verification.owner_role));
    claimTask(fixture.store, { plan_id: String(plan.plan_id), task_id: String(implementation.task_id), agent_id: implementationRole.agent_id, prompt_hash: implementationRole.prompt_hash }, "conflict-project");
    assert.throws(
      () => claimTask(fixture.store, { plan_id: String(plan.plan_id), task_id: String(verification.task_id), agent_id: verificationRole.agent_id, prompt_hash: verificationRole.prompt_hash }, "conflict-project"),
      /file scope conflicts with a running task/u,
    );
  } finally {
    fixture.store.close();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("completion requires a result contract and changed files stay inside the task scope", () => {
  const fixture = setup();
  try {
    const analysis = analyzePrompt({ prompt: "Implement and verify a TypeScript change.", project: "contract-project" });
    const implementation = analysis.task_graph.find((node) => node.id === "implementation");
    assert.ok(implementation);
    implementation.depends_on = [];
    validateAnalysis(analysis);
    saveAnalysis(fixture.store, analysis);
    const plan = createPlan(fixture.store, { analysis_id: analysis.analysis_id, project: "contract-project" });
    const task = (plan.tasks as Array<Record<string, unknown>>).find((candidate) => candidate.node_id === "implementation");
    assert.ok(task);
    const role = getAgentProfile(String(task.owner_role));
    const claim = claimTask(fixture.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id), agent_id: role.agent_id, prompt_hash: role.prompt_hash }, "contract-project");
    assert.throws(() => reportProgress(fixture.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id), agent_id: role.agent_id, status: "COMPLETED" }, "contract-project"), /use submit_result/u);
    assert.throws(() => submitResult(fixture.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id), agent_id: role.agent_id, result: { summary: "missing contract" } }, "contract-project"), /result\.evidence is required/u);
    assert.throws(() => submitResult(fixture.store, { plan_id: String(plan.plan_id), task_id: String(task.task_id), agent_id: role.agent_id, result: { summary: "out of scope", evidence: ["fixture"], checks: [], changed_files: ["docs/outside.md"], blockers: [] }, checks: [], changed_files: ["docs/outside.md"] }, "contract-project"), /result changed_files/u);
    assert.equal((claim.task as Record<string, unknown>).status, "RUNNING");
  } finally {
    fixture.store.close();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("prompt analysis preserves multilingual constraints and exposes a parallel branch", () => {
  const prompt = "Research the codebase and implement the change.\nВсе тесты должны использовать временные каталоги и базы.\nИзменять разрешено только файлы внутри каталога BBDB.";
  const analysis = analyzePrompt({ prompt, project: "prompt-project" });
  assert.equal(analysis.source_prompt, prompt);
  assert.ok(analysis.constraints.some((value) => value.includes("Все тесты должны использовать временные каталоги и базы")));
  assert.ok(analysis.constraints.some((value) => value.includes("Изменять разрешено только файлы внутри каталога BBDB")));
  assert.ok(analysis.resource_plan.parallelizable_groups.some((group) => group.length > 1));
  assert.ok(analysis.task_graph.some((node) => node.id === "context-enrichment"));
});

test("prompt analysis preserves bare Russian prohibitions and routes selected specialist roles", () => {
  const prompt = [
    "Работай исключительно над проектом BlackBird DB Cluster (BBDB).",
    "Document the security audit and measure search ranking performance.",
    "Не изменяй его содержимое, конфигурации и Git-состояние.",
    "Не используй основную пользовательскую БД для экспериментов.",
    "Не создавай коммиты и не отправляй изменения в remote.",
  ].join("\n");
  const analysis = analyzePrompt({ prompt, project: "russian-constraints" });
  for (const line of prompt.split("\n").filter((line) => line.startsWith("Работай") || line.startsWith("Не "))) {
    assert.ok(analysis.constraints.includes(line), `missing constraint: ${line}`);
    assert.ok(analysis.requirements.some((requirement) => requirement.text === line && requirement.task_ids.length > 0 && requirement.acceptance_ids.length > 0));
  }
  const required = new Set(analysis.required_specializations);
  const orchestrationRoles = new Set(["prompt-analysis", "testing-regression", "codebase-research", "overseer", "independent-acceptance"]);
  const owners = new Set(analysis.task_graph.map((node) => node.owner_role));
  for (const specialization of required) if (!orchestrationRoles.has(specialization)) assert.ok(owners.has(specialization), `selected role is not routed: ${specialization}`);
});

test("research detection is Unicode-aware and every research acceptance is gate-covered", () => {
  const analysis = analyzePrompt({ prompt: "Изучи проекты Tencent и Google.", project: "research-project" });
  const research = analysis.task_graph.find((node) => node.id === "research");
  assert.ok(research);
  const criterionIds = new Set(analysis.acceptance_criteria.map((criterion) => criterion.split(":", 1)[0]));
  assert.ok(criterionIds.has("acceptance-research"));
  assert.ok(research.acceptance_ids.every((criterion) => criterionIds.has(criterion)));
  const researchRequirement = analysis.requirements.find((requirement) => requirement.id === "research-1");
  assert.ok(researchRequirement);
  assert.deepEqual(researchRequirement.task_ids, ["research"]);
  assert.deepEqual(researchRequirement.acceptance_ids, ["acceptance-research"]);
  validateAnalysis(analysis);
});

test("prompt analysis retains Russian deliverables and acceptance wording", () => {
  const prompt = "\u0418\u0437\u0443\u0447\u0438 \u043f\u0440\u043e\u0435\u043a\u0442\u044b Tencent \u0438 Google. \u041f\u0435\u0440\u0435\u043d\u0435\u0441\u0438 \u043f\u043e\u043b\u0435\u0437\u043d\u044b\u0435 \u043a\u043e\u043c\u043f\u043e\u043d\u0435\u043d\u0442\u044b \u0432 BBDB, \u0434\u043e\u0431\u0430\u0432\u044c \u0442\u0435\u0441\u0442\u044b \u0438 \u0434\u043e\u043a\u0443\u043c\u0435\u043d\u0442\u0430\u0446\u0438\u044e.";
  const analysis = analyzePrompt({ prompt, project: "russian-deliverables" });
  assert.ok(analysis.deliverables.some((value) => value.includes("\u041f\u0435\u0440\u0435\u043d\u0435\u0441\u0438")));
  assert.ok(analysis.acceptance_criteria.some((value) => value.includes("\u0434\u043e\u0431\u0430\u0432\u044c \u0442\u0435\u0441\u0442\u044b")));
  assert.ok(analysis.requirements.some((requirement) => requirement.text.includes("\u041f\u0435\u0440\u0435\u043d\u0435\u0441\u0438")));
});

test("specialization routing recognizes Russian domain terms", () => {
  const analysis = analyzePrompt({ prompt: "\u0418\u0437\u0443\u0447\u0438 \u0438\u043d\u0442\u0435\u0433\u0440\u0430\u0446\u0438\u044e MCP, \u0431\u0430\u0437\u0443 SQLite, \u0431\u0435\u0437\u043e\u043f\u0430\u0441\u043d\u043e\u0441\u0442\u044c \u0438 \u0434\u043e\u043a\u0443\u043c\u0435\u043d\u0442\u0430\u0446\u0438\u044e.", project: "russian-routing" });
  const roles = new Set(analysis.required_specializations);
  assert.ok(roles.has("mcp-integrations"));
  assert.ok(roles.has("databases-storage"));
  assert.ok(roles.has("security-licensing"));
  assert.ok(roles.has("documentation"));
});

test("context sources are bounded before analysis can be persisted", () => {
  assert.throws(
    () => analyzePrompt({ prompt: "Implement a bounded task.", project: "context-project", context_sources: { oversized: "x".repeat(20_001) } }),
    /context_sources must be no larger than/u,
  );
});

test("PASS verdicts must cover every acceptance criterion", () => {
  const fixture = setup();
  try {
    const analysis = analyzePrompt({ prompt: "Implement and verify a small change.", project: "criteria-project" });
    saveAnalysis(fixture.store, analysis);
    const plan = createPlan(fixture.store, { analysis_id: analysis.analysis_id, project: "criteria-project" });
    for (;;) {
      const snapshot = getPlan(fixture.store, String(plan.plan_id), "criteria-project");
      const ready = (snapshot.tasks as Array<Record<string, unknown>>).find((task) => task.status === "READY");
      if (ready === undefined) break;
      const role = getAgentProfile(String(ready.owner_role));
      const claimed = claimTask(fixture.store, { plan_id: String(plan.plan_id), task_id: String(ready.task_id), agent_id: role.agent_id, prompt_hash: role.prompt_hash }, "criteria-project");
      submitResult(fixture.store, { plan_id: String(plan.plan_id), task_id: String(ready.task_id), agent_id: role.agent_id, result: { summary: "complete", evidence: ["fixture"], checks: [], changed_files: [], blockers: [] }, checks: [], changed_files: [] }, "criteria-project");
      assert.equal((claimed.task as Record<string, unknown>).status, "RUNNING");
    }
    assert.throws(() => recordVerdict(fixture.store, { plan_id: String(plan.plan_id), analyzer_id: "external.acceptance", analyzer_version: "1", verdict: "PASS", criteria: ["unrelated"], tests: ["fixture"], result_id: "r", result_version: "1", evidence: "independent review" }, "criteria-project"), /cover every acceptance criterion/u);
  } finally {
    fixture.store.close();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("caller-supplied acceptance cannot finalize a plan without an integrated analyzer dispatch", () => {
  const fixture = setup();
  try {
    const analysis = analyzePrompt({ prompt: "Implement and verify a small change.", project: "accepted-project" });
    saveAnalysis(fixture.store, analysis);
    const plan = createPlan(fixture.store, { analysis_id: analysis.analysis_id, project: "accepted-project" });
    for (;;) {
      const snapshot = getPlan(fixture.store, String(plan.plan_id), "accepted-project");
      const ready = (snapshot.tasks as Array<Record<string, unknown>>).find((task) => task.status === "READY");
      if (ready === undefined) break;
      const role = getAgentProfile(String(ready.owner_role));
      const claimed = claimTask(fixture.store, { plan_id: String(plan.plan_id), task_id: String(ready.task_id), agent_id: role.agent_id, prompt_hash: role.prompt_hash }, "accepted-project");
      submitResult(fixture.store, { plan_id: String(plan.plan_id), task_id: String(ready.task_id), agent_id: role.agent_id, result: { summary: "complete", evidence: ["fixture"], checks: [], changed_files: [], blockers: [] }, checks: [], changed_files: [] }, "accepted-project");
      assert.equal((claimed.task as Record<string, unknown>).status, "RUNNING");
    }
    const blocked = recordVerdict(fixture.store, { plan_id: String(plan.plan_id), analyzer_id: "external.acceptance", analyzer_version: "1", verdict: "PASS", criteria: ["acceptance-coverage", "acceptance-implementation", "acceptance-verification", "acceptance-gate"], tests: ["fixture"], result_id: "accepted-result", result_version: "1", evidence: "Independent fixture analyzer returned PASS." }, "accepted-project");
    assert.equal(blocked.status, "BLOCKED");
    assert.throws(() => finalizePlan(fixture.store, String(plan.plan_id), "accepted-project"), /current independent PASS/u);
    assert.equal(getPlan(fixture.store, String(plan.plan_id), "accepted-project").status, "ACTIVE");
  } finally {
    fixture.store.close();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("overseer can revise an active plan only after running work stops", () => {
  const fixture = setup();
  try {
    const first = analyzePrompt({ prompt: "Implement the first bounded change.", project: "replan-project" });
    const second = analyzePrompt({ prompt: "Implement the revised bounded change after new facts.", project: "replan-project" });
    saveAnalysis(fixture.store, first);
    saveAnalysis(fixture.store, second);
    const plan = createPlan(fixture.store, { analysis_id: first.analysis_id, project: "replan-project" });
    const ready = (plan.tasks as Array<Record<string, unknown>>).find((task) => task.status === "READY");
    assert.ok(ready);
    const role = getAgentProfile(String(ready.owner_role));
    claimTask(fixture.store, { plan_id: String(plan.plan_id), task_id: String(ready.task_id), agent_id: role.agent_id, prompt_hash: role.prompt_hash }, "replan-project");
    assert.throws(
      () => revisePlan(fixture.store, { plan_id: String(plan.plan_id), analysis_id: second.analysis_id, project: "replan-project", reason: "new dependency discovered" }),
      /stop running tasks before revising/u,
    );
    reportProgress(fixture.store, { plan_id: String(plan.plan_id), task_id: String(ready.task_id), agent_id: role.agent_id, status: "FAILED", message: "stopped for replan" }, "replan-project");
    const revised = revisePlan(fixture.store, { plan_id: String(plan.plan_id), analysis_id: second.analysis_id, project: "replan-project", reason: "new dependency discovered", idempotency_key: "replan-once" });
    assert.equal(revised.status, "ACTIVE");
    assert.equal(revised.supersedes_plan_id, plan.plan_id);
    const oldPlan = getPlan(fixture.store, String(plan.plan_id), "replan-project");
    assert.equal(oldPlan.status, "CANCELLED");
    const newPlan = getPlan(fixture.store, String(revised.plan_id), "replan-project");
    assert.equal(newPlan.supersedes_plan_id, plan.plan_id);
    assert.equal(newPlan.revision_reason, "new dependency discovered");
    const repeated = revisePlan(fixture.store, { plan_id: String(plan.plan_id), analysis_id: second.analysis_id, project: "replan-project", reason: "different text is ignored by idempotency", idempotency_key: "replan-once" });
    assert.deepEqual(repeated, revised);
  } finally {
    fixture.store.close();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("concurrent retries share one idempotent plan result", async () => {
  const fixture = setup();
  try {
    const analysis = analyzePrompt({ prompt: "Implement a concurrent idempotent plan.", project: "race-project" });
    saveAnalysis(fixture.store, analysis);
    fixture.store.close();

    const moduleUrl = pathToFileURL(join(process.cwd(), "src/core/ai-panic.ts")).href;
    const workerSource = `
      const { parentPort, workerData } = await import("node:worker_threads");
      const api = await import(workerData.moduleUrl);
      try {
        const store = api.openAiPanicStore({ path: workerData.dbPath, env: { BLACKBIRD_DB: workerData.primaryPath }, cwd: workerData.root });
        const plan = api.createPlan(store, { analysis_id: workerData.analysisId, project: "race-project", idempotency_key: "same-key" });
        store.close();
        parentPort.postMessage({ ok: true, planId: plan.plan_id });
      } catch (error) {
        parentPort.postMessage({ ok: false, error: String(error) });
      }
    `;
    const results = await Promise.all(Array.from({ length: 6 }, () => new Promise<{ ok: boolean; planId?: string; error?: string }>((resolve) => {
      const worker = new Worker(workerSource, { eval: true, workerData: { moduleUrl, dbPath: join(fixture.root, "panic.sqlite"), primaryPath: join(fixture.root, "primary.sqlite"), root: fixture.root, analysisId: analysis.analysis_id } });
      worker.once("message", (message: { ok: boolean; planId?: string; error?: string }) => resolve(message));
      worker.once("error", (error) => resolve({ ok: false, error: String(error) }));
    })));
    assert.ok(results.every((result) => result.ok), JSON.stringify(results));
    assert.equal(new Set(results.map((result) => result.planId)).size, 1);
  } finally {
    if (fixture.store.isOpen()) fixture.store.close();
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

