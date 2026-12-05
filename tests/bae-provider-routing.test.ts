import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AutonomousEngineer, type BaePlanner, type PlannerDecision } from "../src/core/autonomous-engineer.ts";

function waitDecision(): PlannerDecision {
  return {
    schemaVersion: 1,
    action: "WAIT",
    goal: "wait for a new signal",
    rationale: "the selected provider received the task",
    expectedResult: "the task remains bounded",
    successCriteria: ["provider identity is preserved"],
    hypotheses: [],
    toolId: null,
    arguments: null,
    verification: null,
    escalationReason: null,
  };
}

test("an explicit task provider uses its planner and never falls back silently", async () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-provider-routing-"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }), "utf8");
  const env = { ...process.env, BLACKBIRD_DB: join(root, "primary.sqlite") };
  let localCalls = 0;
  const defaultPlanner: BaePlanner = { providerId: "codex-fixture", providerName: "codex", async decide() { throw new Error("default planner must not receive a task pinned to local"); } };
  const localPlanner: BaePlanner = {
    providerId: "local-fixture",
    providerName: "local",
    lastCall: null,
    async decide() {
      localCalls += 1;
      this.lastCall = { providerId: "local-fixture", model: "fixture-local", durationMs: 1, outcome: "SUCCESS" };
      return waitDecision();
    },
  };
  const runtime = new AutonomousEngineer({
    config: { project: "provider-routing", root, dbPath: join(root, "bae.sqlite"), mode: "observe", env },
    planner: defaultPlanner,
    plannerFactory: (provider) => provider === "local" ? localPlanner : undefined,
  });
  try {
    const task = runtime.enqueue({ title: "local classification", goal: "use the explicitly selected local provider", provider: "local", providerReason: "low-risk classification policy" });
    const summary = await runtime.runTask(task.taskId);
    assert.equal(summary.outcome, "BLOCKED");
    assert.equal(localCalls, 1);
    assert.equal(summary.task.provider, "local");
    assert.equal(summary.task.providerReason, "low-risk classification policy");
    assert.equal(runtime.store.listModelCalls("provider-routing")[0]?.provider_id, "local-fixture");
  } finally {
    runtime.close();
    rmSync(root, { recursive: true, force: true });
  }
});

