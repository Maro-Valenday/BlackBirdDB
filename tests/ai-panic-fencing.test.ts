import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { analyzePrompt, claimTask, createPlan, getAgentProfile, getPlan, openAiPanicStore, reportProgress, saveAnalysis } from "../src/core/ai-panic.ts";

test("expired and re-claimed AI Panic leases fence stale progress updates", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-ai-panic-fencing-"));
  const store = openAiPanicStore({ path: join(root, "panic.sqlite"), env: { BLACKBIRD_DB: join(root, "primary.sqlite") }, cwd: root });
  try {
    const project = "fencing-project";
    const analysis = analyzePrompt({ prompt: "Inspect a bounded fixture and report the result.", project });
    saveAnalysis(store, analysis);
    const plan = createPlan(store, { analysis_id: analysis.analysis_id, project });
    const ready = (getPlan(store, String(plan.plan_id), project).tasks as Array<Record<string, unknown>>).find((task) => task.status === "READY");
    assert.ok(ready);
    const role = getAgentProfile(String(ready.owner_role));
    const first = claimTask(store, { plan_id: String(plan.plan_id), task_id: String(ready.task_id), agent_id: role.agent_id, prompt_hash: role.prompt_hash, lease_seconds: 60 }, project);
    const firstTask = first.task as Record<string, unknown>;
    const firstRevision = Number(firstTask.revision);
    const taskId = String(firstTask.task_id);
    store.db.prepare("UPDATE ai_panic_tasks SET lease_until=? WHERE task_id=?").run("2000-01-01T00:00:00.000Z", taskId);
    assert.throws(
      () => reportProgress(store, { plan_id: String(plan.plan_id), task_id: taskId, agent_id: role.agent_id, status: "FAILED", message: "stale", expected_task_revision: firstRevision }, project),
      /AI_PANIC_LEASE_EXPIRED|lease expired/u,
    );
    const second = claimTask(store, { plan_id: String(plan.plan_id), task_id: taskId, agent_id: role.agent_id, prompt_hash: role.prompt_hash, lease_seconds: 60 }, project);
    const secondRevision = Number((second.task as Record<string, unknown>).revision);
    assert.ok(secondRevision > firstRevision);
    assert.throws(
      () => reportProgress(store, { plan_id: String(plan.plan_id), task_id: taskId, agent_id: role.agent_id, status: "FAILED", message: "stale after re-claim", expected_task_revision: firstRevision }, project),
      /AI_PANIC_TASK_REVISION_CONFLICT|re-claimed/u,
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
