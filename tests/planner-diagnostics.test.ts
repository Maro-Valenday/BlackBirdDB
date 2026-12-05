import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  AutonomousEngineer,
  BaeError,
  LocalLlmPlanner,
  MockLlmProvider,
  type PlannerContext,
} from "../src/core/autonomous-engineer.ts";

function fixture(label: string): { root: string; lab: string; db: string; cleanup: string } {
  const cleanup = mkdtempSync(join(tmpdir(), `bbdb-planner-diagnostics-${label}-`));
  const root = join(cleanup, "root");
  const lab = join(cleanup, "lab");
  mkdirSync(root, { recursive: true });
  mkdirSync(lab, { recursive: true });
  return { root, lab, db: join(cleanup, "bae.sqlite"), cleanup };
}

function envelope(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    action: "CALL_TOOL",
    goal: "inspect bounded evidence",
    rationale: "the next typed step is required",
    expectedResult: "an observed result",
    successCriteria: ["the result is observed"],
    hypotheses: null,
    toolId: "bae.read_file",
    capabilityId: null,
    capabilityVersion: null,
    arguments: { path: "sample.txt" },
    verification: null,
    escalationReason: null,
    ...overrides,
  };
}

async function plannerError(value: unknown): Promise<BaeError> {
  const f = fixture("case");
  const provider = new MockLlmProvider(() => value);
  const runtime = new AutonomousEngineer({
    config: { project: "planner-diagnostics", root: f.root, labRoot: f.lab, dbPath: f.db, mode: "observe", env: { BLACKBIRD_DB: join(f.cleanup, "primary.sqlite") } },
    planner: new LocalLlmPlanner(provider),
  });
  const task = runtime.enqueue({ title: "diagnostic case", goal: "inspect bounded evidence" });
  const context: PlannerContext = { task: runtime.getTask(task.taskId), observations: [], history: [], tools: runtime.broker.list(), knowledge: [], latestResult: null };
  try {
    await runtime.planner.decide(context);
    throw new Error("planner unexpectedly accepted invalid output");
  } catch (error) {
    assert.ok(error instanceof BaeError);
    return error;
  } finally {
    runtime.close();
    rmSync(f.cleanup, { recursive: true, force: true });
  }
}

test("planner diagnostics distinguish malformed, enum, missing and null failures", async () => {
  assert.equal((await plannerError("not-json")).details.error_category, "malformed_json");
  assert.equal((await plannerError(envelope({ action: "UNSUPPORTED" }))).details.error_category, "unsupported_action");
  const missing = envelope();
  delete missing.goal;
  assert.equal((await plannerError(missing)).details.error_category, "missing_required_field");
  assert.equal((await plannerError(envelope({ action: null }))).details.error_category, "unexpected_null");
});

test("planner decodes bounded JSON object arguments and classifies failures", async () => {
  const f = fixture("decode");
  const provider = new MockLlmProvider(() => envelope({ arguments: { contract: JSON.stringify({ tool_id: "bae.line_count" }) } }));
  const runtime = new AutonomousEngineer({
    config: { project: "planner-diagnostics", root: f.root, labRoot: f.lab, dbPath: f.db, mode: "observe", env: { BLACKBIRD_DB: join(f.cleanup, "primary.sqlite") } },
    planner: new LocalLlmPlanner(provider),
  });
  const task = runtime.enqueue({ title: "decode case", goal: "inspect bounded evidence" });
  const context: PlannerContext = { task: runtime.getTask(task.taskId), observations: [], history: [], tools: runtime.broker.list(), knowledge: [], latestResult: null };
  try {
    const decision = await runtime.planner.decide(context);
    assert.deepEqual(decision.arguments, { contract: { tool_id: "bae.line_count" } });
  } finally {
    runtime.close();
    rmSync(f.cleanup, { recursive: true, force: true });
  }

  const transformation = await plannerError(envelope({ arguments: { contract: "not-json" } }));
  assert.equal(transformation.details.error_category, "transformation");
});

test("planner treats omitted nullable capability identity as unbound", async () => {
  const f = fixture("omitted-capability");
  const response = envelope();
  delete response.capabilityId;
  delete response.capabilityVersion;
  const provider = new MockLlmProvider(() => response);
  const runtime = new AutonomousEngineer({
    config: { project: "planner-diagnostics", root: f.root, labRoot: f.lab, dbPath: f.db, mode: "observe", env: { BLACKBIRD_DB: join(f.cleanup, "primary.sqlite") } },
    planner: new LocalLlmPlanner(provider),
  });
  const task = runtime.enqueue({ title: "omitted capability case", goal: "inspect bounded evidence" });
  const context: PlannerContext = { task: runtime.getTask(task.taskId), observations: [], history: [], tools: runtime.broker.list(), knowledge: [], latestResult: null };
  try {
    const decision = await runtime.planner.decide(context);
    assert.equal(decision.capabilityId, undefined);
    assert.equal(decision.capabilityVersion, undefined);
  } finally {
    runtime.close();
    rmSync(f.cleanup, { recursive: true, force: true });
  }
});

test("planner decodes bounded self-evolution research arguments", async () => {
  const f = fixture("research-arguments");
  const provider = new MockLlmProvider(() => envelope({
    toolId: "bae.research_hypothesis",
    arguments: {
      problem: "repeated research",
      statement: "reuse confirmed context",
      evidence: [{ source: "codebase-map", path: "src/core/a.ts", relation: "calls", status: "OBSERVED", details: "static edge" }],
      criteria: ["actions decrease", "held-out recall does not regress"],
    },
  }));
  const runtime = new AutonomousEngineer({
    config: { project: "planner-diagnostics", root: f.root, labRoot: f.lab, dbPath: f.db, mode: "observe", env: { BLACKBIRD_DB: join(f.cleanup, "primary.sqlite") } },
    planner: new LocalLlmPlanner(provider),
  });
  const task = runtime.enqueue({ title: "research arguments", goal: "inspect bounded evidence" });
  const context: PlannerContext = { task: runtime.getTask(task.taskId), observations: [], history: [], tools: runtime.broker.list(), knowledge: [], latestResult: null };
  try {
    const decision = await runtime.planner.decide(context);
    assert.equal(decision.toolId, "bae.research_hypothesis");
    assert.deepEqual(decision.arguments, {
      problem: "repeated research",
      statement: "reuse confirmed context",
      evidence: [{ source: "codebase-map", path: "src/core/a.ts", relation: "calls", status: "OBSERVED", details: "static edge" }],
      criteria: ["actions decrease", "held-out recall does not regress"],
    });
  } finally {
    runtime.close();
    rmSync(f.cleanup, { recursive: true, force: true });
  }
});
