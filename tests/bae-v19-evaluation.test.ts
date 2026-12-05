import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { portableBase } from "./support/portable.ts";

import { buildEvaluationPlan, compareStrategyProfiles, evaluationPrompt, normalizeResumeOutcomes, safeRunId } from "../scripts/bae-v19-evaluation.ts";
import { createEngineeringEfficiencyProfile, measureContext } from "../src/core/engineering-efficiency.ts";
import { ExperimentEngine, openBaeStore } from "../src/core/autonomous-engineer.ts";

test("evaluation plan alternates order and caps repeats", () => {
  const plan = buildEvaluationPlan({ repeats: 9, taskIds: ["diagnosis"] });
  assert.equal(plan.length, 3);
  assert.deepEqual(plan.map((row) => row.order[0]), ["baseline", "candidate", "baseline"]);
  assert.equal(plan[0]?.heldOut, false);
});

test("strategy comparison exposes latency and inference regressions", () => {
  const make = (id: string, latency: number, calls: number) => createEngineeringEfficiencyProfile({ task_id: id, provider: "codex", model: "test", observations: [{ actions: 1, inference_calls: calls, retry_count: 0, repeated_work: 0, latency_ms: latency, task_completion_time_ms: latency, context: measureContext("safe evidence", ["safe evidence"], { provider_input_tokens: 10, provider_output_tokens: 5, provider_cached_tokens: 1 }), quality: { correctness: 1 }, success: true }], quality: { correctness: { value: 1, provenance: "EXTERNAL", source: "test" } }, verification: { status: "PASS", details: [] }, safety: { status: "PASS", violations: [] } });
  const result = compareStrategyProfiles(make("baseline", 10, 1), make("candidate", 20, 2));
  assert.equal(result.recommendation, "BASELINE_DOMINATES");
  assert.equal(result.pareto.baseline_dominates, true);
  assert.ok(result.efficiency.some((metric) => metric.name === "latency_ms" && metric.status === "REGRESSED"));
});

test("strategy comparison rejects token regression instead of allowing dominance", () => {
  const make = (id: string, inputTokens: number) => createEngineeringEfficiencyProfile({
    task_id: id,
    provider: "codex",
    model: "test",
    observations: [{ actions: 1, inference_calls: 1, latency_ms: 10, context: measureContext("safe evidence", ["safe evidence"], { provider_input_tokens: inputTokens, provider_output_tokens: 5, provider_cached_tokens: 1 }), quality: { correctness: 1 }, success: true }],
    quality: { correctness: { value: 1, provenance: "EXTERNAL", source: "test" } },
    task_completion_time_ms: { value: 10, provenance: "MEASURED", source: "test" },
    verification: { status: "PASS", details: [] },
    safety: { status: "PASS", violations: [] },
  });
  const result = compareStrategyProfiles(make("baseline-tokens", 10), make("candidate-tokens", 20));
  assert.notEqual(result.recommendation, "CANDIDATE_DOMINATES");
  assert.ok(result.efficiency.some((metric) => metric.name === "input_tokens" && metric.status === "REGRESSED"));
});

test("provider enforcement rejects local and mock modes", async () => {
  const module = await import("../scripts/bae-v19-evaluation.ts");
  await assert.rejects(() => module.runV19Evaluation({ provider: "local" as never, repeats: 1, taskIds: ["diagnosis"] }), /requires --provider codex/u);
});

test("run ids and prompts are bounded and do not leak expected answers", () => {
  assert.equal(safeRunId("v19-safe_01"), "v19-safe_01");
  assert.throws(() => safeRunId("../escape"), /safe bounded path slug/u);
  const prompt = evaluationPrompt({ ...({ id: "held_architecture", category: "architecture_constraint", objective: "analyze", expected: "COMPLETE", requiredEvidence: ["constraint"], heldOut: true } as never) }, "constraint context");
  assert.doesNotMatch(prompt, /expected_action|COMPLETE/u);
});

test("resume normalization rejects out-of-plan and malformed measured rows", () => {
  const plan = buildEvaluationPlan({ repeats: 1, taskIds: ["diagnosis"] });
  const rows = normalizeResumeOutcomes([
    { task_id: "diagnosis", strategy: "baseline", repeat: 1, status: "MEASURED" },
    { task_id: "diagnosis", strategy: "baseline", repeat: 1, status: "BLOCKED" },
    { task_id: "other", strategy: "baseline", repeat: 1, status: "BLOCKED" },
  ], plan);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.status, "BLOCKED");
});

test("resume normalization rejects fake minimal measured profiles", () => {
  const plan = buildEvaluationPlan({ repeats: 1, taskIds: ["diagnosis"] });
  const rows = normalizeResumeOutcomes([{ task_id: "diagnosis", strategy: "baseline", repeat: 1, status: "MEASURED", profile: { task_id: "diagnosis:baseline:repeat-1", provider: "codex", quality: {}, efficiency: {} } }], plan);
  assert.equal(rows.length, 0);
});

test("resume normalization accepts complete measured profiles", () => {
  const plan = buildEvaluationPlan({ repeats: 1, taskIds: ["diagnosis"] });
  const profile = createEngineeringEfficiencyProfile({
    task_id: "diagnosis:baseline:repeat-1",
    category: "diagnosis",
    provider: "codex",
    model: "test",
    observations: [{
      actions: 1,
      inference_calls: 1,
      retry_count: 0,
      repeated_work: 0,
      latency_ms: 10,
      task_completion_time_ms: 10,
      context: measureContext("safe evidence", ["safe evidence"], { provider_input_tokens: 10, provider_output_tokens: 5, provider_cached_tokens: 1 }),
      quality: { correctness: 1 },
      success: true,
    }],
    quality: { correctness: { value: 1, provenance: "MEASURED", source: "test" } },
    verification: { status: "PASS", details: [] },
    safety: { status: "PASS", violations: [] },
  });
  const rows = normalizeResumeOutcomes([{ task_id: "diagnosis", strategy: "baseline", repeat: 1, status: "MEASURED", profile }], plan);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.status, "MEASURED");
  assert.equal(rows[0]?.profile?.task_id, "diagnosis:baseline:repeat-1");
});

test("canonical ExperimentEngine compares held-out candidate to its independent held-out baseline", () => {
  const root = mkdtempSync(join(portableBase(), "bae-v19-held-out-engine-"));
  const store = openBaeStore({ path: join(root, "bae.sqlite"), cwd: root, env: { BLACKBIRD_DB: join(root, "primary.sqlite") } });
  try {
    const engine = new ExperimentEngine(store, {
      baselineRunner: () => ({ metrics: { correctness: 1 }, evidence: "independent development baseline" }),
      measurementRunner: () => ({ candidate: { correctness: 1 }, checks: [], evidence: "independent development candidate" }),
      heldOutRunner: () => ({ baseline: { correctness: 0.8 }, metrics: { correctness: 0.7 }, evidence: "independent held-out pair" }),
    });
    const experiment = engine.propose("bae-v19-test", {
      hypothesis: "candidate preserves correctness",
      expectedResult: "development and held-out correctness do not regress",
      baseline: { correctness: 1 },
      criteria: { metrics: [{ name: "correctness", direction: "maximize", maxRegression: 0 }] },
    });
    engine.start(experiment.experimentId);
    const result = engine.evaluate(experiment.experimentId, { correctness: 1 }, []);

    assert.equal(result.status, "REJECTED");
    assert.deepEqual((result.result as Record<string, unknown>).heldOutBaseline, { correctness: 0.8 });
    assert.deepEqual((result.result as Record<string, unknown>).heldOut, { correctness: 0.7 });
    assert.match(String((result.result as Record<string, unknown>).failures), /held-out/);
    assert.match(String((result.result as Record<string, unknown>).evidence), /held-out baseline metrics/);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("malformed held-out baseline fails closed", () => {
  const root = mkdtempSync(join(portableBase(), "bae-v19-held-out-invalid-"));
  const store = openBaeStore({ path: join(root, "bae.sqlite"), cwd: root, env: { BLACKBIRD_DB: join(root, "primary.sqlite") } });
  try {
    const engine = new ExperimentEngine(store, {
      baselineRunner: () => ({ metrics: { correctness: 1 }, evidence: "independent development baseline" }),
      measurementRunner: () => ({ candidate: { correctness: 1 }, checks: [], evidence: "independent development candidate" }),
      heldOutRunner: () => ({ baseline: null as never, metrics: { correctness: 1 }, evidence: "invalid held-out pair" }),
    });
    const experiment = engine.propose("bae-v19-test", {
      hypothesis: "candidate preserves correctness",
      expectedResult: "held-out correctness does not regress",
      baseline: { correctness: 1 },
      criteria: { metrics: [{ name: "correctness", direction: "maximize", maxRegression: 0 }] },
    });
    engine.start(experiment.experimentId);
    assert.throws(() => engine.evaluate(experiment.experimentId, {}, []), /measured held-out baseline must be an object/);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("partial held-out baseline cannot fall back to the development baseline", () => {
  const root = mkdtempSync(join(portableBase(), "bae-v19-held-out-partial-"));
  const store = openBaeStore({ path: join(root, "bae.sqlite"), cwd: root, env: { BLACKBIRD_DB: join(root, "primary.sqlite") } });
  try {
    const engine = new ExperimentEngine(store, {
      baselineRunner: () => ({ metrics: { correctness: 1 }, evidence: "independent development baseline" }),
      measurementRunner: () => ({ candidate: { correctness: 1 }, checks: [], evidence: "independent development candidate" }),
      heldOutRunner: () => ({ baseline: {}, metrics: { correctness: 1 }, evidence: "partial held-out pair" }),
    });
    const experiment = engine.propose("bae-v19-test", {
      hypothesis: "candidate preserves correctness",
      expectedResult: "held-out correctness does not regress",
      baseline: { correctness: 1 },
      criteria: { metrics: [{ name: "correctness", direction: "maximize", maxRegression: 0 }] },
    });
    engine.start(experiment.experimentId);
    const result = engine.evaluate(experiment.experimentId, {}, []);
    assert.equal(result.status, "REJECTED");
    assert.match(String((result.result as Record<string, unknown>).failures), /missing held-out metric/);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
