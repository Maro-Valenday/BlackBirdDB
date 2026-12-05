import assert from "node:assert/strict";
import test from "node:test";

import { buildCanonicalEvaluationPlan, isCompleteCanonicalProfile, normalizeResumedOutcomes } from "../scripts/bae-v19-canonical-evaluation.ts";
import { aggregateEngineeringEfficiencyProfiles, createEngineeringEfficiencyProfile, type EngineeringEfficiencyProfile } from "../src/core/engineering-efficiency.ts";

function validProfile(taskId = "diagnosis:baseline:repeat-1"): EngineeringEfficiencyProfile {
  return createEngineeringEfficiencyProfile({
    task_id: taskId,
    category: "simple_diagnosis",
    provider: "codex",
    model: "NOT_EXPOSED",
    thread_ids: ["thread-preflight-1"],
    call_ids: ["codex-call-preflight-1"],
    initial_state: {
      strategy: "baseline",
      repeat: 1,
      experiment_id: "bae-v19-canonical:preflight",
      scenario_id: "diagnosis",
      run_id: "preflight",
      repetition_id: "repeat-1",
      strategy_id: "baseline",
    },
    final_result: { outcome: "COMPLETED", action: "COMPLETE" },
    verification: { status: "PASS", details: ["preflight evidence verified"] },
    quality: { correctness: { value: 1, provenance: "EXTERNAL", source: "deterministic preflight rubric" } },
    observations: [{
      actions: 1,
      tool_calls: 0,
      inference_calls: 1,
      retry_count: 0,
      repeated_work: 0,
      latency_ms: 10,
      task_completion_time_ms: 11,
      context_segments: ["goal", "invariant"],
      context: {
        prepared_utf16_code_units: 20,
        prepared_unicode_code_points: 20,
        prepared_utf8_bytes: 20,
        estimated_input_tokens: 5,
        estimated_input_tokens_status: "ESTIMATE",
        unique_utf8_bytes: 18,
        repeated_utf8_bytes: 2,
        repeated_segment_count: 0,
        provider_input_tokens: null,
        provider_output_tokens: null,
        provider_cached_tokens: null,
        provider_usage_status: "NOT_EXPOSED",
      },
      quality: { correctness: 1 },
      success: true,
    }],
    safety: { status: "PASS", violations: [] },
  });
}

function providerDiagnostics(profile: EngineeringEfficiencyProfile): Record<string, unknown> {
  const callEvents = profile.call_ids.map((callId, index) => ({
    callId,
    threadId: profile.thread_ids[0],
    providerId: "codex",
    outcome: "SUCCESS",
    durationMs: 10 + index,
  }));
  return {
    provider: "codex",
    provider_id: "codex",
    calls: profile.call_ids.length,
    successfulCalls: profile.call_ids.length,
    failedCalls: 0,
    cancelledCalls: 0,
    call_events: callEvents,
    lastTrace: callEvents.at(-1),
  };
}

function measuredRow(profile: EngineeringEfficiencyProfile): Record<string, unknown> {
  return {
    task_id: "diagnosis",
    strategy: "baseline",
    repeat: 1,
    experiment_id: "bae-v19-canonical:preflight",
    scenario_id: "diagnosis",
    run_id: "preflight",
    repetition_id: "repeat-1",
    strategy_id: "baseline",
    status: "MEASURED",
    profile,
    provider_diagnostics: providerDiagnostics(profile),
  };
}

test("measurement preflight accepts a complete Codex profile and aggregates measured provenance", () => {
  const profile = validProfile();
  assert.equal(isCompleteCanonicalProfile(profile), true);
  const plan = buildCanonicalEvaluationPlan({ repeats: 1, taskIds: ["diagnosis"] });
  const rows = normalizeResumedOutcomes([measuredRow(profile)], plan);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.profile?.provider, "codex");
  assert.equal(rows[0]?.profile?.efficiency.inference_calls.provenance, "MEASURED");
  const aggregate = aggregateEngineeringEfficiencyProfiles([rows[0]!.profile!]);
  assert.equal(aggregate.efficiency.inference_calls.value, 1);
  assert.equal(aggregate.efficiency.prepared_utf8_bytes.value, 20);
  assert.equal(aggregate.efficiency.estimated_input_tokens.provenance, "ESTIMATE");
  assert.equal(aggregate.efficiency.input_tokens.provenance, "NOT_EXPOSED");
});

test("measurement preflight preserves blocked rows instead of manufacturing measurements", () => {
  const plan = buildCanonicalEvaluationPlan({ repeats: 1, taskIds: ["diagnosis"] });
  const rows = normalizeResumedOutcomes([{ task_id: "diagnosis", strategy: "baseline", repeat: 1, status: "BLOCKED", reason: "task timeout" }], plan);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.status, "BLOCKED");
  assert.equal(rows[0]?.profile, undefined);
});

test("measurement preflight rejects wrong provider, mismatched identity, and incomplete evidence", () => {
  const plan = buildCanonicalEvaluationPlan({ repeats: 1, taskIds: ["diagnosis"] });
  const wrongProvider = validProfile();
  wrongProvider.provider = "local";
  const wrongIdentity = validProfile("other:candidate:repeat-1");
  const incomplete = { ...validProfile(), efficiency: { ...validProfile().efficiency, inference_calls: { value: null, provenance: "NOT_MEASURED" as const } } };
  assert.equal(normalizeResumedOutcomes([{ ...measuredRow(wrongProvider), profile: wrongProvider }], plan).length, 0);
  assert.equal(normalizeResumedOutcomes([{ ...measuredRow(wrongIdentity), task_id: "diagnosis", strategy: "candidate", strategy_id: "candidate", profile: wrongIdentity }], plan).length, 0);
  assert.equal(normalizeResumedOutcomes([{ ...measuredRow(incomplete), profile: incomplete }], plan).length, 0);
});

test("measurement preflight rejects estimated token usage presented as provider input tokens", () => {
  const profile = validProfile();
  profile.efficiency.input_tokens = { value: 5, provenance: "ESTIMATE", source: "UTF-8 bytes divided by four" };
  profile.provenance["efficiency.input_tokens"] = "ESTIMATE";
  assert.equal(isCompleteCanonicalProfile(profile), false);
});

test("measurement preflight requires canonical correlation identifiers", () => {
  const profile = validProfile();
  const plan = buildCanonicalEvaluationPlan({ repeats: 1, taskIds: ["diagnosis"] });
  const missing = normalizeResumedOutcomes([{ task_id: "diagnosis", strategy: "baseline", repeat: 1, status: "MEASURED", profile }], plan);
  assert.equal(missing.length, 0);
  const rows = normalizeResumedOutcomes([measuredRow(profile)], plan);
  const row = rows[0] as Record<string, unknown> | undefined;
  for (const field of ["experiment_id", "scenario_id", "run_id", "repetition_id", "strategy_id"]) {
    assert.equal(typeof row?.[field], "string", `missing ${field}`);
  }
});

test("measurement preflight rejects forged measured profiles and duplicate checkpoint keys", () => {
  const plan = buildCanonicalEvaluationPlan({ repeats: 1, taskIds: ["diagnosis"] });
  const forged = validProfile();
  forged.call_ids = ["forged-call"];
  forged.thread_ids = ["forged-thread"];
  const original = measuredRow(validProfile());
  assert.equal(normalizeResumedOutcomes([{ ...original, profile: forged }], plan).length, 0);
  assert.throws(() => normalizeResumedOutcomes([
    { task_id: "diagnosis", strategy: "baseline", repeat: 1, status: "BLOCKED", reason: "first" },
    { task_id: "diagnosis", strategy: "baseline", repeat: 1, status: "BLOCKED", reason: "second" },
  ], plan), /duplicate checkpoint outcome/u);
});

