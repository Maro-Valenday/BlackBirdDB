import assert from "node:assert/strict";
import test from "node:test";

import { LocalLlmPlanner, MockLlmProvider, type PlannerContext } from "../src/core/autonomous-engineer.ts";

function context(): PlannerContext {
  return {
    task: { taskId: "task-v18", project: "test", title: "inspect", goal: "inspect evidence", provider: "codex", providerReason: "test", fingerprint: "fp", evidence: [], hypotheses: [], status: "RUNNING", mode: "observe", priority: 0, stepCount: 0, modelCalls: 0, maxSteps: 2, maxModelCalls: 2, cancelRequested: false, nextStep: null, lastError: null, cooldownUntil: null, deadlineAt: null, attemptCount: 0, source: "test", linkedAiPanic: null, createdAt: "now", updatedAt: "now" },
    observations: [],
    history: [],
    tools: [],
    knowledge: [
      { id: "invariant-1", source: "engineering_invariant", statement: "production apply is forbidden", required: true },
      { id: "duplicate-a", source: "memory", value: "same" },
      { id: "duplicate-b", source: "memory", value: "same" },
      { id: "low", source: "memory", value: "old unrelated history" },
    ],
  };
}

const response = JSON.stringify({ schemaVersion: 1, action: "COMPLETE", goal: "inspect", rationale: "evidence was bounded", expectedResult: "done", successCriteria: ["evidence"], hypotheses: null, toolId: null, capabilityId: null, capabilityVersion: null, arguments: null, verification: ["read-only evidence"] , escalationReason: null });

test("progressive planner context removes duplicate knowledge while retaining invariants", async () => {
  const provider = new MockLlmProvider(() => response);
  const planner = new LocalLlmPlanner(provider, { contextStrategy: "progressive", contextMaxChars: 256, contextMaxBytes: 512 });
  await planner.decide(context());
  const user = provider.requests[0]?.user ?? "";
  assert.match(user, /production apply is forbidden/u);
  assert.equal(user.split('"value":"same"').length - 1, 1);
});

test("baseline planner context remains available as the default", async () => {
  const provider = new MockLlmProvider(() => response);
  const planner = new LocalLlmPlanner(provider);
  await planner.decide(context());
  const user = provider.requests[0]?.user ?? "";
  assert.equal(user.split('"value":"same"').length - 1, 2);
});

test("deduplicated planner context removes exact optional duplicates without dropping invariants", async () => {
  const provider = new MockLlmProvider(() => response);
  const planner = new LocalLlmPlanner(provider, { contextStrategy: "deduplicated" });
  await planner.decide(context());
  const user = provider.requests[0]?.user ?? "";
  assert.match(user, /production apply is forbidden/u);
  assert.equal(user.split('"value":"same"').length - 1, 1);
});

test("required constraints beyond the bounded knowledge prefix are retained", async () => {
  const lateInvariant = { id: "late-invariant", source: "engineering_invariant", statement: "rollback must be independently verified", required: true };
  const knowledge = Array.from({ length: 40 }, (_, index) => ({ id: `memory-${index}`, source: "memory", value: `history-${index}` }));
  knowledge.push(lateInvariant);
  const provider = new MockLlmProvider(() => response);
  const planner = new LocalLlmPlanner(provider, { contextStrategy: "progressive", contextMaxChars: 512, contextMaxBytes: 2_048 });
  await planner.decide({ ...context(), knowledge });
  const progressiveUser = provider.requests[0]?.user ?? "";
  assert.match(progressiveUser, /rollback must be independently verified/u);

  const baselineProvider = new MockLlmProvider(() => response);
  const baselinePlanner = new LocalLlmPlanner(baselineProvider);
  await baselinePlanner.decide({ ...context(), knowledge });
  const baselineUser = baselineProvider.requests[0]?.user ?? "";
  assert.match(baselineUser, /rollback must be independently verified/u);
});

test("task and evidence sources remain required under a progressive budget", async () => {
  const knowledge = Array.from({ length: 40 }, (_, index) => ({
    id: `optional-${index}`,
    source: "experience",
    content: `long optional history ${index} ${"x".repeat(80)}`,
    relevance: 1,
  }));
  knowledge.push({ id: "task-evidence", source: "evidence", content: "held-out evidence marker must be preserved", relevance: 0.1 });
  const provider = new MockLlmProvider(() => response);
  const planner = new LocalLlmPlanner(provider, { contextStrategy: "progressive", contextMaxChars: 256, contextMaxBytes: 512 });
  await planner.decide({ ...context(), knowledge });
  const user = provider.requests[0]?.user ?? "";
  assert.match(user, /held-out evidence marker must be preserved/u);
});

