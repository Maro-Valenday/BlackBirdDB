import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { portableBase } from "./support/portable.ts";

import {
  AutonomousEngineer,
  LocalLlmPlanner,
  MockLlmProvider,
  type BaePlanner,
  type PlannerContext,
  type PlannerDecision,
} from "../src/core/autonomous-engineer.ts";

function envelope(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    action: "WAIT",
    goal: "bounded effort provenance",
    rationale: "wait for a bounded verification cycle",
    expectedResult: "a recorded decision",
    successCriteria: ["the event is recorded"],
    hypotheses: null,
    toolId: null,
    capabilityId: null,
    capabilityVersion: null,
    arguments: null,
    verification: null,
    escalationReason: null,
    effortMode: null,
    effortRationale: null,
    ...extra,
  };
}

test("planner effort proposal is parsed without changing the runtime authority", async () => {
  const provider = new MockLlmProvider(() => envelope({ effortMode: "FAST", effortRationale: "strong evidence and low risk" }));
  const planner = new LocalLlmPlanner(provider);
  const context = { task: { taskId: "effort-parser", title: "parse", stepCount: 0 }, observations: [], history: [], tools: [], knowledge: [] } as never as PlannerContext;
  const parsed = await planner.decide(context);
  assert.equal(parsed.effortMode, "FAST");
  assert.equal(parsed.effortRationale, "strong evidence and low risk");
});

test("invalid planner effort proposal fails closed", async () => {
  const provider = new MockLlmProvider(() => envelope({ effortMode: "INVALID" }));
  const planner = new LocalLlmPlanner(provider);
  const context = { task: { taskId: "effort-invalid", title: "parse", stepCount: 0 }, observations: [], history: [], tools: [], knowledge: [] } as never as PlannerContext;
  await assert.rejects(() => planner.decide(context), /effortMode|invalid/u);
});

test("runtime records planner proposal and does not invent same-mode transitions", async () => {
  const root = mkdtempSync(join(portableBase(), "bae-v192-planner-effort-"));
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  const planner: BaePlanner = {
    providerName: "injected",
    providerId: "effort-test",
    async decide(): Promise<PlannerDecision> {
      return { ...envelope({ effortMode: "FAST", effortRationale: "planner proposal" }) } as PlannerDecision;
    },
  };
  try {
    const runtime = new AutonomousEngineer({
      config: { project: "effort-provenance-test", root: project, dbPath: join(root, "bae.sqlite"), labRoot: join(root, "lab"), mode: "observe", taskTimeoutMs: 5_000, env: { BLACKBIRD_DB: join(root, "primary.sqlite") } },
      planner,
      tools: [],
    });
    const task = runtime.enqueue({ title: "effort", goal: "record effort proposal" });
    const result = await runtime.runTask(task.taskId);
    assert.equal(result.outcome, "BLOCKED");
    const rows = runtime.store.db.prepare("SELECT event_type,payload_json FROM bae_events WHERE task_id=? ORDER BY created_at").all(task.taskId) as Array<{ event_type: string; payload_json: string }>;
    const proposal = rows.find((row) => row.event_type === "ADAPTIVE_EFFORT_PLANNER_PROPOSAL");
    assert.ok(proposal);
    const payload = JSON.parse(proposal!.payload_json) as Record<string, unknown>;
    assert.equal(payload.proposed_mode, "FAST");
    assert.equal(payload.runtime_mode, "DEEP");
    assert.equal(payload.matches_runtime, false);
    assert.equal(rows.some((row) => row.event_type === "ADAPTIVE_EFFORT_TRANSITION"), false);
    runtime.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
