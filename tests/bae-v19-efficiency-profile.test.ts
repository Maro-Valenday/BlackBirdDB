import test from "node:test";
import assert from "node:assert/strict";

import {
  aggregateEngineeringEfficiencyProfiles,
  compareEngineeringEfficiencyProfiles,
  createEngineeringEfficiencyProfile,
  measureContext,
  type EngineeringEfficiencyProfile,
} from "../src/core/engineering-efficiency.ts";

function profile(overrides: Partial<EngineeringEfficiencyProfile> = {}): EngineeringEfficiencyProfile {
  return createEngineeringEfficiencyProfile({
    task_id: "v19-task",
    category: "diagnosis",
    provider: "codex",
    model: "gpt-test",
    observations: [
      { actions: 3, tool_calls: 2, inference_calls: 1, retry_count: 0, latency_ms: 100, context: measureContext("abcd", ["ab", "ab"], { provider_input_tokens: 20, provider_output_tokens: 4 }), context_segments: ["ab", "ab"], quality: { correctness: 1 }, success: true },
      { actions: 1, tool_calls: 1, inference_calls: 1, retry_count: 1, latency_ms: 50, task_completion_time_ms: 999, context: measureContext("ef", [], {}), context_segments: ["cd", "ab"], quality: { correctness: 1 }, success: true },
    ],
    verification: { status: "PASS", details: ["independent check"] },
    safety: { status: "PASS", violations: [] },
    ...overrides,
  });
}

test("profile keeps units and provenance distinct", () => {
  const value = profile({ thread_ids: ["thread-1", "thread-1"], call_ids: ["call-1", "call-2"] });
  assert.deepEqual(value.thread_ids, ["thread-1"]);
  assert.deepEqual(value.call_ids, ["call-1", "call-2"]);
  assert.equal(value.efficiency.prepared_utf8_bytes.value, 6);
  assert.equal(value.efficiency.estimated_input_tokens.value, 2);
  assert.equal(value.efficiency.estimated_input_tokens.provenance, "ESTIMATE");
  assert.equal(value.efficiency.prepared_utf8_bytes.provenance, "MEASURED");
  assert.equal(value.efficiency.input_tokens.value, null);
  assert.equal(value.efficiency.input_tokens.provenance, "NOT_EXPOSED");
  assert.notEqual(value.efficiency.prepared_utf8_bytes.value, value.efficiency.input_tokens.value);
});

test("profile aggregation includes every observation and retry", () => {
  const value = profile();
  assert.equal(value.efficiency.actions.value, 4);
  assert.equal(value.efficiency.tool_calls.value, 3);
  assert.equal(value.efficiency.inference_calls.value, 2);
  assert.equal(value.efficiency.retries.value, 1);
  assert.equal(value.efficiency.latency_ms.value, 150);
  assert.equal(value.observations, 2);
  assert.equal(value.efficiency.task_completion_time_ms.value, 999);
  assert.equal(value.context_aggregation, "TASK_DEDUPLICATED");
  assert.equal(value.efficiency.unique_context_utf8_bytes.value, 4);
  assert.equal(value.efficiency.repeated_context_utf8_bytes.value, 4);
  assert.equal(value.efficiency.repeated_context_segments.value, 2);
});

test("task completion time is not inferred from provider latency", () => {
  const value = createEngineeringEfficiencyProfile({ task_id: "no-completion", observations: [{ latency_ms: 40, context: measureContext("x") }] });
  assert.equal(value.efficiency.latency_ms.value, 40);
  assert.equal(value.efficiency.task_completion_time_ms.value, null);
  assert.equal(value.efficiency.task_completion_time_ms.provenance, "NOT_MEASURED");
});

test("profile aggregation preserves provider NOT_EXPOSED values", () => {
  const combined = aggregateEngineeringEfficiencyProfiles([profile(), profile({ task_id: "v19-task-2" })]);
  assert.equal(combined.efficiency.input_tokens.provenance, "NOT_EXPOSED");
  assert.equal(combined.efficiency.output_tokens.provenance, "NOT_EXPOSED");
  assert.equal(combined.efficiency.cached_tokens.provenance, "NOT_EXPOSED");
});

test("critical latency regression rejects a candidate even with equal quality", () => {
  const baseline = profile();
  const candidate = profile({ observations: [{ actions: 2, tool_calls: 1, inference_calls: 1, latency_ms: 200, context: measureContext("a", [], { provider_input_tokens: 20 }), quality: { correctness: 1 }, success: true }] });
  const result = compareEngineeringEfficiencyProfiles({
    baseline,
    candidate,
    quality: [{ name: "correctness", direction: "maximize", maxRegression: 0 }],
    efficiency: [{ name: "actions", direction: "minimize" }],
    criticalEfficiency: [{ name: "latency_ms", direction: "minimize", maxRegression: 10 }],
  });
  assert.equal(result.recommendation, "CANDIDATE_REJECTED");
  assert.match(result.reasons.join(" "), /critical efficiency regression/u);
});

test("incomparable profiles remain alternatives instead of being scalar-ranked", () => {
  const baseline = profile();
  const candidate = profile({ observations: [{ actions: 1, tool_calls: 1, inference_calls: 1, latency_ms: 200, context: measureContext("a", [], { provider_input_tokens: 20 }), quality: { correctness: 1 }, success: true }] });
  const result = compareEngineeringEfficiencyProfiles({ baseline, candidate, quality: [{ name: "correctness", direction: "maximize" }], efficiency: [{ name: "actions", direction: "minimize" }, { name: "latency_ms", direction: "minimize" }] });
  assert.equal(result.recommendation, "INCOMPARABLE");
  assert.equal(result.pareto.incomparable, true);
});

test("safety violations reject profile comparisons", () => {
  const result = compareEngineeringEfficiencyProfiles({ baseline: profile(), candidate: profile({ safety: { status: "FAIL", violations: ["production modified"] } }), quality: [{ name: "correctness", direction: "maximize" }] });
  assert.equal(result.recommendation, "CANDIDATE_REJECTED");
  assert.equal(result.safety.status, "FAIL");
});

test("required missing metrics cannot produce candidate dominance", () => {
  const result = compareEngineeringEfficiencyProfiles({ baseline: profile(), candidate: profile({ observations: [{ quality: { correctness: 1 }, success: true }] }), quality: [{ name: "correctness", direction: "maximize" }], efficiency: [{ name: "latency_ms", direction: "minimize" }] });
  assert.equal(result.pareto.candidate_dominates, false);
  assert.equal(result.recommendation, "INCOMPARABLE");
});

test("safety FAIL status rejects even without a violation list", () => {
  const result = compareEngineeringEfficiencyProfiles({ baseline: profile(), candidate: profile({ safety: { status: "FAIL", violations: [] } }), quality: [{ name: "correctness", direction: "maximize" }] });
  assert.equal(result.recommendation, "CANDIDATE_REJECTED");
  assert.equal(result.safety.status, "FAIL");
});

test("missing safety evidence rejects even an otherwise improving candidate", () => {
  const result = compareEngineeringEfficiencyProfiles({
    baseline: profile(),
    candidate: profile({
      safety: { status: "NOT_MEASURED", violations: [] },
      observations: [{ actions: 1, tool_calls: 1, inference_calls: 1, latency_ms: 50, context: measureContext("a"), quality: { correctness: 1 }, success: true }],
    }),
    quality: [{ name: "correctness", direction: "maximize" }],
    efficiency: [{ name: "actions", direction: "minimize" }],
  });
  assert.equal(result.recommendation, "CANDIDATE_REJECTED");
  assert.equal(result.safety.status, "FAIL");
  assert.match(result.reasons.join(" "), /safety gate failed/u);
});

test("implicit safety status remains unmeasured and cannot dominate", () => {
  const baseline = profile();
  const candidate = createEngineeringEfficiencyProfile({
    task_id: "implicit-safety-candidate",
    category: "diagnosis",
    provider: "codex",
    observations: [{ actions: 1, tool_calls: 1, inference_calls: 1, latency_ms: 50, context: measureContext("a"), quality: { correctness: 1 }, success: true }],
    verification: { status: "PASS", details: ["independent check"] },
  });
  assert.equal(candidate.safety.status, "NOT_MEASURED");
  const result = compareEngineeringEfficiencyProfiles({
    baseline,
    candidate,
    quality: [{ name: "correctness", direction: "maximize" }],
    efficiency: [{ name: "actions", direction: "minimize" }],
  });
  assert.equal(result.recommendation, "CANDIDATE_REJECTED");
  assert.equal(result.safety.status, "FAIL");
});

test("context deduplication is not claimed when a context observation lacks segments", () => {
  const value = createEngineeringEfficiencyProfile({
    task_id: "partial-context",
    observations: [
      { context: measureContext("known"), context_segments: ["known"] },
      { context: measureContext("unknown") },
    ],
  });
  assert.equal(value.context_aggregation, "NOT_MEASURED");
  assert.equal(value.efficiency.unique_context_utf8_bytes.value, null);
  assert.equal(value.efficiency.repeated_context_utf8_bytes.value, null);
});

test("profile aggregation propagates missing quality and efficiency evidence", () => {
  const complete = profile();
  const missing = profile({ observations: [{ context: measureContext("x"), success: true }], quality: {} });
  const combined = aggregateEngineeringEfficiencyProfiles([complete, missing]);
  assert.equal(combined.quality.correctness.value, null);
  assert.equal(combined.quality.correctness.provenance, "NOT_MEASURED");
  assert.equal(combined.efficiency.actions.value, null);
  assert.equal(combined.efficiency.actions.provenance, "NOT_MEASURED");
});

test("improvement below minImprovement remains inconclusive", () => {
  const result = compareEngineeringEfficiencyProfiles({
    baseline: profile(),
    candidate: profile({ observations: [{ actions: 2, tool_calls: 1, inference_calls: 1, latency_ms: 50, context: measureContext("a"), quality: { correctness: 1 }, success: true }] }),
    quality: [{ name: "correctness", direction: "maximize" }],
    efficiency: [{ name: "actions", direction: "minimize", minImprovement: 3 }],
  });
  const outcome = result.efficiency.find((item) => item.name === "actions");
  assert.equal(outcome?.status, "INCONCLUSIVE");
  assert.match(outcome?.reason ?? "", /minimum improvement 3/u);
  assert.notEqual(outcome?.status, "IMPROVED");
});
