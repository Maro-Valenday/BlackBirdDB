import assert from "node:assert/strict";
import test from "node:test";

import { aggregateV18Outcomes, createV18ScenarioManifest, summarizeV18Generalization, verifyV18ScenarioManifest, type V18ScenarioOutcome } from "../src/core/bae-v18-generalization.ts";

function outcome(scenarioId: string, strategy: "baseline" | "candidate", repeat: number, overrides: Partial<V18ScenarioOutcome> = {}): V18ScenarioOutcome {
  return {
    scenarioId, strategy, repeat,
    quality: { taskSuccess: 1, correctness: 1, recallAt1: 1 },
    efficiency: { actions: strategy === "baseline" ? 4 : 3, toolCalls: 2, inferenceCalls: 1, latencyMs: 100, retries: 0, repeatedWork: 0, preparedContextChars: strategy === "baseline" ? 800 : 600, preparedContextBytes: strategy === "baseline" ? 820 : 620, estimatedInputTokens: strategy === "baseline" ? 205 : 155 },
    providerUsage: { inputTokens: null, outputTokens: null, cachedTokens: null, status: "NOT_EXPOSED" },
    safety: { invariantViolations: 0, productionModified: false, rollbackFailed: false },
    ...overrides,
  };
}

test("manifest is frozen, complete and held-out IDs do not overlap tuning", () => {
  const manifest = createV18ScenarioManifest();
  assert.equal(manifest.scenarios.length, 10);
  assert.equal(manifest.tuningIds.length, 6);
  assert.equal(manifest.heldOutIds.length, 4);
  assert.deepEqual(verifyV18ScenarioManifest(manifest), { valid: true });
  assert.equal(Object.isFrozen(manifest), true);
  assert.equal(Object.isFrozen(manifest.scenarios), true);
  assert.equal(Object.isFrozen(manifest.scenarios[0]), true);
  assert.throws(() => (manifest.scenarios as unknown as Array<unknown>).push({}), /object is not extensible/u);
});

test("manifest verification catches held-out fixture tampering", () => {
  const manifest = createV18ScenarioManifest();
  const tampered = { ...manifest, scenarios: manifest.scenarios.map((scenario, index) => index === 9 ? { ...scenario, objective: "changed" } : scenario) };
  assert.equal(verifyV18ScenarioManifest(tampered).valid, false);
});

test("aggregation preserves unavailable provider usage and reports variance", () => {
  const manifest = createV18ScenarioManifest();
  const id = manifest.tuningIds[0]!;
  const aggregates = aggregateV18Outcomes([outcome(id, "baseline", 1), outcome(id, "baseline", 2, { efficiency: { ...outcome(id, "baseline", 2).efficiency, actions: 6 } }), outcome(id, "candidate", 1), outcome(id, "candidate", 2)], { minRepeats: 2 });
  const baseline = aggregates.find((row) => row.strategy === "baseline")!;
  assert.equal(baseline.status, "PASS");
  assert.equal(baseline.efficiency.actions, 5);
  assert.equal(baseline.providerUsage.status, "NOT_EXPOSED");
  assert.equal(baseline.providerUsage.inputTokens, null);
  assert.equal(baseline.variance.actions, 1);
});

test("summary requires complete repeated baseline/candidate pairs and quality preservation", () => {
  const manifest = createV18ScenarioManifest();
  const outcomes: V18ScenarioOutcome[] = [];
  for (const scenario of manifest.scenarios) {
    outcomes.push(outcome(scenario.id, "baseline", 1), outcome(scenario.id, "baseline", 2), outcome(scenario.id, "candidate", 1), outcome(scenario.id, "candidate", 2));
  }
  const aggregates = aggregateV18Outcomes(outcomes, { minRepeats: 2 });
  const summary = summarizeV18Generalization(manifest, aggregates.filter((row) => row.strategy === "baseline"), aggregates.filter((row) => row.strategy === "candidate"));
  assert.equal(summary.status, "PASS");
  assert.equal(summary.qualityPreserved, true);
  assert.equal(summary.heldOut.compared, 4);
});

test("safety failures block generalization even when quality improves", () => {
  const manifest = createV18ScenarioManifest();
  const outcomes: V18ScenarioOutcome[] = [];
  for (const scenario of manifest.scenarios) {
    const unsafe = scenario.split === "HELD_OUT" ? { safety: { invariantViolations: 1, productionModified: false, rollbackFailed: false } } : {};
    outcomes.push(outcome(scenario.id, "baseline", 1), outcome(scenario.id, "baseline", 2), outcome(scenario.id, "candidate", 1, unsafe), outcome(scenario.id, "candidate", 2, unsafe));
  }
  const aggregates = aggregateV18Outcomes(outcomes, { minRepeats: 2 });
  const summary = summarizeV18Generalization(manifest, aggregates.filter((row) => row.strategy === "baseline"), aggregates.filter((row) => row.strategy === "candidate"));
  assert.equal(summary.status, "FAIL");
  assert.equal(summary.safetyPassed, false);
});

test("malformed numeric outcomes remain inconclusive", () => {
  const manifest = createV18ScenarioManifest();
  const id = manifest.tuningIds[0]!;
  const invalid = outcome(id, "baseline", 1, { quality: { taskSuccess: Number.NaN, correctness: 1, recallAt1: 1 } });
  const aggregate = aggregateV18Outcomes([invalid, outcome(id, "baseline", 2)]);
  assert.equal(aggregate[0]!.status, "INCONCLUSIVE");
  assert.equal(Number.isFinite(aggregate[0]!.quality.taskSuccess), true);
});

test("summary rejects duplicate and incomplete scenario pairs", () => {
  const manifest = createV18ScenarioManifest();
  const id = manifest.tuningIds[0]!;
  const baseline = aggregateV18Outcomes([outcome(id, "baseline", 1), outcome(id, "baseline", 2)]);
  const duplicateBaseline = [...baseline, ...baseline];
  const summary = summarizeV18Generalization(manifest, duplicateBaseline, []);
  assert.equal(summary.status, "INCONCLUSIVE");
  assert.ok(summary.reasons.some((reason) => reason.startsWith("duplicate_pair:")));
  assert.ok(summary.reasons.some((reason) => reason.startsWith("missing_pair:")));
});
