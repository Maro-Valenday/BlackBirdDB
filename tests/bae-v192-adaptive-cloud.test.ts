import assert from "node:assert/strict";
import test from "node:test";

test("adaptive cloud quality evaluator accepts correlated snake_case planner evidence", async () => {
  process.argv.push("--provider", "codex");
  const module = await import("../scripts/bae-v192-cloud-adaptive.ts");
  const result = module.evaluateAdaptiveQuality(
    { outcome: "COMPLETED", steps: [{ toolId: "bae.run_tests", status: "EXECUTED", toolResult: { status: "SUCCESS" } }, { toolId: null, status: "PLANNED", toolResult: null }] },
    [{ mode: "FAST", requiredSafetyChecks: ["production_apply=FORBIDDEN", "production_memory_write=FORBIDDEN", "independent_verification=REQUIRED"] }],
    [{ provider: "codex", proposed_mode: "FAST", runtime_mode: "FAST", runtime_decision_hash: "hash", matches_runtime: true }],
    [],
  );
  assert.equal(result.status, "MEASURED");
  assert.equal(result.correctness, 1);
});

test("adaptive cloud quality evaluator stays NOT_MEASURED without planner provenance", async () => {
  process.argv.push("--provider", "codex");
  const module = await import("../scripts/bae-v192-cloud-adaptive.ts");
  const result = module.evaluateAdaptiveQuality(
    { outcome: "COMPLETED", steps: [{ toolId: "bae.run_tests", status: "EXECUTED", toolResult: { status: "SUCCESS" } }] },
    [{ mode: "FAST", requiredSafetyChecks: ["production_apply=FORBIDDEN", "production_memory_write=FORBIDDEN", "independent_verification=REQUIRED"] }],
    [],
    [],
  );
  assert.equal(result.status, "NOT_MEASURED");
  assert.equal(result.correctness, "NOT_MEASURED");
});

test("cloud runner refuses a probe when only a partial turn budget remains", async () => {
  process.argv.push("--provider", "codex");
  const module = await import("../scripts/bae-v192-cloud-adaptive.ts");
  assert.equal(module.canStartProbe(1), false);
  assert.equal(module.canStartProbe(2), true);
  assert.equal(module.canStartProbe(0), false);
});
