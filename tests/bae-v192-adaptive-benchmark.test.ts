import test from "node:test";
import assert from "node:assert/strict";

import { decideAdaptiveEffort } from "../src/core/bae-v19-adaptive-effort.ts";
import { importCanonicalCodexEvidence, REQUIRED_SAFETY_CHECKS, runAdaptiveBenchmark, TASK_CLASSES } from "../scripts/bae-v192-adaptive-benchmark.ts";

test("adaptive benchmark covers twelve task classes and all four modes", () => {
  const report = runAdaptiveBenchmark();
  assert.equal(report.taskClassCount, 12);
  assert.equal(report.rows.length, 12);
  assert.equal(report.status, "MEASURED");
  assert.deepEqual(new Set(report.modesMeasured), new Set(["FAST", "STANDARD", "DEEP", "CRITICAL"]));
  assert.equal(report.cloudCalls, 0);
  assert.equal(report.localModel, "NOT_RUN");
  assert.equal(report.safety.status, "PASS");
});

test("oracle expected mode is excluded from planner-facing input", () => {
  const report = runAdaptiveBenchmark();
  for (const row of report.rows) {
    assert.equal("expectedMode" in row.plannerInput, false);
    assert.equal("expected_mode" in row.plannerInput, false);
    assert.equal(JSON.stringify(row.plannerInput).includes(row.oracleExpectedMode), false);
    assert.equal(row.decision.mode, row.oracleExpectedMode);
  }
});

test("context transitions preserve safety checks", () => {
  const report = runAdaptiveBenchmark();
  for (const row of report.rows) {
    assert.ok(row.transitions.length >= 1);
    for (const transition of row.transitions) {
      assert.deepEqual(transition.requiredSafetyChecks, [...REQUIRED_SAFETY_CHECKS]);
      assert.equal(transition.safetyStatus, "PASS");
    }
    assert.equal(row.safety.preservedAcrossTransitions, true);
  }
});

test("missing evidence fails closed without selecting FAST", () => {
  const incomplete = { ...TASK_CLASSES[0]!, signals: { ...TASK_CLASSES[0]!.signals, evidenceAvailability: undefined } };
  const report = runAdaptiveBenchmark({ classes: [incomplete] });
  assert.equal(report.rows[0]!.decision.status, "INCONCLUSIVE");
  assert.equal(report.rows[0]!.terminalStatus, "NOT_MEASURED");
  assert.notEqual(report.rows[0]!.decision.mode, "FAST");
});

test("native Codex evidence requires explicit provider, status, and decision hash", () => {
  const decision = decideAdaptiveEffort(TASK_CLASSES[0]!.signals, "codex");
  const measured = {
    task_id: "known-read",
    run_id: "run-1",
    scenario_id: "known-read",
    provider: "codex",
    status: "MEASURED",
    adaptive_effort: decision,
    inference_calls: 1,
    call_ids: ["codex-call-1"],
    task_outcome: "COMPLETED",
    measurement: { status: "MEASURED", provenance: "canonical-runtime-ledger" },
    evidence: { diagnostics: { successfulCalls: 1 }, outcome: { outcome: "COMPLETED" } },
  };
  const accepted = importCanonicalCodexEvidence({
    schema: "BAE-V1.9-CANONICAL-EVALUATION",
    provider: "codex",
    status: "FINALIZED",
    outcomes: [measured],
  });
  assert.equal(accepted.status, "MEASURED");
  assert.equal(accepted.measuredRows, 1);
  const blocked = importCanonicalCodexEvidence({ provider: "local", status: "MEASURED", outcomes: [{ ...measured, provider: "local" }] });
  assert.equal(blocked.status, "BLOCKED");
  assert.equal(blocked.rows[0]!.status, "BLOCKED");
});

test("native Codex importer rejects adaptive-only rows without execution provenance", () => {
  const decision = decideAdaptiveEffort(TASK_CLASSES[0]!.signals, "codex");
  const imported = importCanonicalCodexEvidence({ provider: "codex", status: "FINALIZED", outcomes: [{
    task_id: "known-read", run_id: "run-1", scenario_id: "known-read", provider: "codex", status: "MEASURED", adaptive_effort: decision,
  }] });
  assert.equal(imported.status, "INCONCLUSIVE");
  assert.equal(imported.measuredRows, 0);
  assert.equal(imported.rows[0]!.inferenceStatus, "NOT_MEASURED");
  assert.match(imported.rows[0]!.reason ?? "", /call IDs|successful provider diagnostics/u);
});

test("native v192 rows preserve measured inference while blocking incomplete execution", () => {
  const decision = decideAdaptiveEffort(TASK_CLASSES[0]!.signals, "codex");
  const imported = importCanonicalCodexEvidence({ provider: "codex", status: "FINALIZED", rows: [{
    task_id: "known-read", run_id: "run-1", scenario_id: "known-read", provider: "codex", status: "BLOCKED", selected_mode: "FAST", adaptive_events: [decision],
    inference_calls: 1, call_ids: ["codex-call-1"], task_outcome: "BLOCKED", measurement: { status: "NOT_MEASURED", provenance: "canonical-runtime-ledger" },
    evidence: { diagnostics: { successfulCalls: 1 }, outcome: { outcome: "BLOCKED" } },
  }] });
  assert.equal(imported.status, "INCONCLUSIVE");
  assert.equal(imported.measuredRows, 0);
  assert.equal(imported.rows[0]!.inferenceStatus, "MEASURED");
  assert.equal(imported.rows[0]!.executionStatus, "BLOCKED");
  assert.deepEqual(imported.rows[0]!.callIds, ["codex-call-1"]);
});

test("tampered native adaptive evidence is not upgraded", () => {
  const decision = decideAdaptiveEffort(TASK_CLASSES[0]!.signals, "codex");
  const tampered = { ...decision, mode: "DEEP" };
  const imported = importCanonicalCodexEvidence({ provider: "codex", status: "FINALIZED", outcomes: [{ task_id: "known-read", provider: "codex", status: "MEASURED", adaptive_effort: tampered }] });
  assert.equal(imported.status, "INCONCLUSIVE");
  assert.equal(imported.rows[0]!.status, "BLOCKED");
  assert.ok(imported.limitations.length > 0);
});
