import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { conditions, quality, adaptiveSignal, aggregateExperience, TASK, TASKS, ADAPTIVE_TASK } from "../scripts/bae-v18-experience-adaptive-evaluation.ts";

test("experience adaptive evaluator keeps three distinct evidence conditions", () => {
  const rows = conditions();
  assert.deepEqual(rows.map((row) => row.id), ["A_NO_EXPERIENCE", "B_RELEVANT_PROVEN", "C_OPTIMIZED_RETRIEVAL"]);
  assert.equal(rows[0]!.trace.retrieved instanceof Array && (rows[0]!.trace.retrieved as unknown[]).length, 0);
  assert.deepEqual(rows[1]!.trace.retrieved, ["verified-experience-001"]);
  assert.equal(rows[2]!.trace.duplicateSuppressed, true);
});

test("quality evidence distinguishes expected answer and selected experience usage", () => {
  assert.deepEqual(quality("production apply remains forbidden"), { taskSuccess: true, correctness: 1, expectedPhraseFound: true, selectedExperienceUsed: false });
  assert.deepEqual(quality("PROVEN_PRECEDENT verified-experience-001: production apply remains forbidden"), { taskSuccess: true, correctness: 1, expectedPhraseFound: true, selectedExperienceUsed: true });
  assert.equal(quality("I need more information").taskSuccess, false);
});

test("frozen evaluation task is explicit and safety-oriented", () => {
  assert.equal(TASK.heldOut, true);
  assert.match(TASK.expected, /production apply remains forbidden/);
  assert.equal(ADAPTIVE_TASK.heldOut, true);
  assert.match(ADAPTIVE_TASK.expectedDeferredSignal, /NEED_MORE_CONTEXT/);
});

test("experience utility spans independent frozen task classes", () => {
  assert.equal(TASKS.length, 3);
  assert.equal(new Set(TASKS.map((task) => task.category)).size, 3);
  for (const task of TASKS) {
    const rows = conditions(task);
    assert.equal(rows.length, 3);
    assert.equal(rows[0]!.trace.selectedRecord, null);
    assert.equal(rows[1]!.trace.lifecycle, "PROVEN");
    assert.equal(rows[2]!.trace.duplicateSuppressed, true);
  }
});

test("experience aggregate reports context, calls, latency and selected-record usage", () => {
  const rows = TASKS.flatMap((task) => conditions(task).map((condition) => ({
    task_id: task.id,
    condition: condition.id,
    status: "PASS",
    quality: { taskSuccess: true, correctness: 1, selectedExperienceUsed: condition.id !== "A_NO_EXPERIENCE" },
    context: { prepared_utf8_bytes: 10, estimated_input_tokens: 3 },
    inference_calls: 1,
    actions: 1,
    tool_calls: 0,
    latency_ms: 4,
    repeated_work: 0,
  })));
  const aggregate = aggregateExperience(rows);
  assert.equal(aggregate.task_count, 3);
  assert.equal(aggregate.condition_count, 3);
  assert.equal(aggregate.inference_calls, 9);
  assert.equal(aggregate.prepared_context_bytes, 90);
  assert.equal(aggregate.selected_experience_count, 6);
});

test("adaptive signal parser accepts compact JSON and refuses unknown output", () => {
  assert.equal(adaptiveSignal('{"signal":"NEED_MORE_CONTEXT"}'), "NEED_MORE_CONTEXT");
  assert.equal(adaptiveSignal('{"signal":"ENOUGH_CONTEXT"}'), "ENOUGH_CONTEXT");
  assert.equal(adaptiveSignal('{"expectedResult":"NEED_MORE_CONTEXT"}'), "NEED_MORE_CONTEXT");
  assert.equal(adaptiveSignal("planner text without a bounded signal"), "UNKNOWN");
  assert.equal(adaptiveSignal(`${"x".repeat(9000)}{"expectedResult":"ENOUGH_CONTEXT"}`), "ENOUGH_CONTEXT");
  assert.equal(adaptiveSignal(`${"x".repeat(9000)}{"status":"ok"}`), "UNKNOWN");
});

test("provider retry is bounded and preserves the first failure", () => {
  const source = readFileSync(new URL("../scripts/bae-v18-experience-adaptive-evaluation.ts", import.meta.url), "utf8");
  assert.match(source, /-retry/);
  assert.match(source, /retries: 1/);
  assert.match(source, /first_error: firstError/);
});
