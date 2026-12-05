import test from "node:test";
import assert from "node:assert/strict";

import { compareEfficiency, createTaskEfficiencyLedger, measureContext } from "../src/core/engineering-efficiency.ts";

test("context measurement labels characters, bytes, estimates, and provider usage separately", () => {
  const measured = measureContext("A\u{1F600}A", ["A\u{1F600}", "A\u{1F600}", "tail"], { provider_input_tokens: 11, provider_output_tokens: 3 });
  assert.equal(measured.prepared_utf16_code_units, 4);
  assert.equal(measured.prepared_unicode_code_points, 3);
  assert.equal(measured.prepared_utf8_bytes, Buffer.byteLength("A\u{1F600}A", "utf8"));
  assert.equal(measured.estimated_input_tokens, Math.ceil(measured.prepared_utf8_bytes / 4));
  assert.equal(measured.estimated_input_tokens_status, "ESTIMATE");
  assert.equal(measured.provider_input_tokens, 11);
  assert.equal(measured.provider_cached_tokens, null);
  assert.equal(measured.provider_usage_status, "MEASURED");
  assert.equal(measured.repeated_segment_count, 1);
  assert.ok(measured.repeated_utf8_bytes > 0);
});

test("task ledger aggregates work without collapsing context units", () => {
  const ledger = createTaskEfficiencyLedger("task-1");
  ledger.record({ actions: 2, tool_calls: 1, inference_calls: 1, latency_ms: 10, context: measureContext("abc") });
  ledger.record({ actions: 1, tool_calls: 2, inference_calls: 1, retry_count: 1, latency_ms: 5, context: measureContext("\u{1F600}") });
  const aggregate = ledger.aggregate();
  assert.equal(aggregate.actions, 3);
  assert.equal(aggregate.tool_calls, 3);
  assert.equal(aggregate.inference_calls, 2);
  assert.equal(aggregate.retry_count, 1);
  assert.equal(aggregate.latency_ms, 15);
  assert.equal(aggregate.context?.prepared_utf8_bytes, 7);
  assert.equal(aggregate.context?.estimated_input_tokens_status, "ESTIMATE");
  assert.equal(aggregate.context?.provider_usage_status, "NOT_EXPOSED");
});

test("comparison enforces quality and safety while exposing trade-offs", () => {
  const accepted = compareEfficiency({
    baseline: { recall_at_1: 1, actions: 10, context_bytes: 100 },
    candidate: { recall_at_1: 1, actions: 8, context_bytes: 80 },
    quality: [{ name: "recall_at_1", direction: "maximize", maxRegression: 0 }],
    efficiency: [{ name: "actions", direction: "minimize" }, { name: "context_bytes", direction: "minimize" }],
  });
  assert.equal(accepted.status, "CANDIDATE_ACCEPTED");
  assert.equal(accepted.pareto.candidate_dominates, true);

  const blocked = compareEfficiency({
    baseline: { recall_at_1: 1, actions: 10 }, candidate: { recall_at_1: 1, actions: 8 },
    quality: [{ name: "recall_at_1", direction: "maximize" }],
    efficiency: [{ name: "actions", direction: "minimize" }], candidateSafetyViolations: ["production file changed"],
  });
  assert.equal(blocked.status, "CANDIDATE_REJECTED");
  assert.equal(blocked.safety.status, "FAIL");
});

test("missing provider usage is not converted to a token estimate", () => {
  const measured = measureContext("context");
  assert.equal(measured.provider_input_tokens, null);
  assert.equal(measured.provider_usage_status, "NOT_EXPOSED");
  assert.notEqual(measured.estimated_input_tokens, measured.provider_input_tokens);
});

test("explicit efficiency regression bounds remain visible without blocking quality gain", () => {
  const comparison = compareEfficiency({
    baseline: { recall_at_1: 0.9, latency_ms: 100 },
    candidate: { recall_at_1: 1, latency_ms: 105 },
    quality: [{ name: "recall_at_1", direction: "maximize", minImprovement: 0.05 }],
    efficiency: [{ name: "latency_ms", direction: "minimize", maxRegression: 10 }],
  });
  assert.equal(comparison.status, "CANDIDATE_ACCEPTED");
  assert.equal(comparison.efficiency[0]?.status, "UNCHANGED");
  assert.equal(comparison.efficiency[0]?.delta, 5);
});
