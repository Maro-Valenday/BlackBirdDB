import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { openBaeStore } from "../src/core/autonomous-engineer.ts";
import { formatBaeMonitor, readBaeMonitorSnapshot } from "../src/core/bae-monitor.ts";

function fixture(): { root: string; db: string; primary: string } {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-monitor-"));
  return { root, db: join(root, "bae.sqlite"), primary: join(root, "primary.sqlite") };
}

test("BAE monitor reads existing task/step/event state without creating a worker", () => {
  const f = fixture();
  let store: ReturnType<typeof openBaeStore> | undefined;
  try {
    store = openBaeStore({ path: f.db, env: { BLACKBIRD_DB: f.primary }, cwd: f.root });
    const task = store.enqueue("monitor-project", {
      title: "Inspect fixture",
      goal: "Read the bounded fixture and verify the result",
      source: "ai-panic",
      linkedAiPanic: { planId: "plan-1", taskId: "panic-task-1", agentId: "blackbirddb-bae" },
    }, { mode: "observe", maxSteps: 4, maxModelCalls: 4, provider: "injected", providerReason: "isolated test" });
    assert.equal(store.claimTask(task.taskId, "monitor-project"), true);
    store.log("monitor-project", "TASK_STARTED", task.taskId, { provider: "injected" });
    store.log("monitor-project", "TOOL_STARTED", task.taskId, { tool_id: "bae.read_file", sequence: 1, status: "RUNNING", authorization: "Bearer monitor-secret" });
    store.log("monitor-project", "TOOL_RESULT", task.taskId, { tool_id: "bae.read_file", status: "SUCCESS", duration_ms: 4 });
    store.close();
    store = undefined;

    const snapshot = readBaeMonitorSnapshot({ path: f.db, project: "monitor-project" });
    assert.equal(snapshot.state, "OBSERVED");
    assert.equal(snapshot.tasks.length, 1);
    assert.equal(snapshot.tasks[0]?.phase, "EXECUTING");
    assert.equal(snapshot.tasks[0]?.completed_tools, 0);
    assert.equal(snapshot.tasks[0]?.linked_ai_panic?.task_id, "panic-task-1");
    assert.equal(snapshot.recent_events.some((event) => event.summary === "tool result: bae.read_file (SUCCESS)"), true);
    assert.doesNotMatch(JSON.stringify(snapshot), /monitor-secret/u);
    assert.doesNotMatch(formatBaeMonitor(snapshot), /%/u);
    assert.doesNotMatch(formatBaeMonitor(snapshot), /Bearer/u);
  } finally {
    store?.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("BAE monitor is project scoped and reports an unavailable database explicitly", () => {
  const f = fixture();
  let store: ReturnType<typeof openBaeStore> | undefined;
  try {
    store = openBaeStore({ path: f.db, env: { BLACKBIRD_DB: f.primary }, cwd: f.root });
    store.enqueue("project-a", { title: "A", goal: "A" }, { mode: "observe", maxSteps: 1, maxModelCalls: 1, provider: "injected" });
    store.enqueue("project-b", { title: "B", goal: "B" }, { mode: "observe", maxSteps: 1, maxModelCalls: 1, provider: "injected" });
    store.close();
    store = undefined;
    const scoped = readBaeMonitorSnapshot({ path: f.db, project: "project-a" });
    assert.equal(scoped.state, "OBSERVED");
    assert.deepEqual(scoped.tasks.map((task) => task.project), ["project-a"]);
    const missing = readBaeMonitorSnapshot({ path: join(f.root, "missing.sqlite"), project: "project-a" });
    assert.equal(missing.state, "UNKNOWN");
    assert.equal(missing.reason, "BAE_DB_UNAVAILABLE");
  } finally {
    store?.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});
