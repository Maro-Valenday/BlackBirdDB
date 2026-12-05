import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { buildCanonicalEvaluationPlan, canonicalLatencyMeasurement, canonicalMeasurementStatus, memoryAdapter, normalizeResumedOutcomes, runCanonicalV19Evaluation } from "../scripts/bae-v19-canonical-evaluation.ts";

const source = readFileSync(fileURLToPath(new URL("../scripts/bae-v19-canonical-evaluation.ts", import.meta.url)), "utf8");

test("canonical evaluation plan alternates strategies and preserves held-out rows", () => {
  const plan = buildCanonicalEvaluationPlan({ repeats: 9, taskIds: ["diagnosis", "held_architecture"] });
  assert.equal(plan.length, 6);
  assert.deepEqual(plan.slice(0, 3).map((row) => row.order[0]), ["baseline", "candidate", "baseline"]);
  assert.equal(plan.some((row) => row.heldOut), true);
  assert.deepEqual([...new Set(plan.map((row) => row.repeat))], [1, 2, 3]);
});

test("canonical adapter rejects every non-Codex provider before creating a run", async () => {
  await assert.rejects(
    () => runCanonicalV19Evaluation({ provider: "local" as never, repeats: 1, taskIds: ["diagnosis"] }),
    /requires --provider codex/u,
  );
});

test("canonical adapter is wired to the existing runtime and derives metrics from persisted outcomes", () => {
  assert.match(source, /new AutonomousEngineer\(/u);
  assert.match(source, /new LocalLlmPlanner\(/u);
  assert.match(source, /runtime\.runTask\(/u);
  assert.match(source, /BaeRunSummary\.steps|summary\.steps/u);
  assert.match(source, /bae_model_calls|listModelCalls/u);
  assert.match(source, /MODEL_CALL_EFFICIENCY/u);
  assert.match(source, /tool_calls.*BaeRunSummary/u);
  assert.doesNotMatch(source, /actions:\s*1\b/u);
  assert.doesNotMatch(source, /tool_calls:\s*0\b/u);
  assert.match(source, /verification\.test\.ts/u);
  assert.match(source, /bae\.run_tests/u);
});

test("canonical evaluator keeps cloud and production safety boundaries explicit", () => {
  assert.match(source, /workingDirectory: options\.providerRoot/u);
  assert.match(source, /mode: "observe"/u);
  assert.match(source, /provider: "codex"/u);
  assert.match(source, /local_model: "NOT_RUN"/u);
  assert.match(source, /production_apply: "NOT_RUN"/u);
  assert.match(source, /production_memory_write: "NOT_WRITTEN"/u);
});

test("canonical evaluator restores checkpoints and caps each row by remaining cloud budget", () => {
  assert.match(source, /normalizeResumedOutcomes\(resume\.outcomes, plan\)/u);
  assert.match(source, /cloudCalls = resumedCalls\.some\(\(calls\) => calls === null\)/u);
  assert.match(source, /maxPlannerCalls: remainingCloudCalls/u);
  assert.match(source, /maxModelCalls: plannerCallBudget/u);
  assert.match(source, /BAE_V19_RESOURCE_BUDGET_OVERRUN/u);
  assert.match(source, /Math\.min\(timeoutMs, remainingMs\)/u);
  assert.doesNotMatch(source, /boundedNumber\(options\.maxCloudCalls, 1, 20, 20\)/u);
  assert.match(source, /maxThreadTurns: 3/u);
  assert.match(source, /modelReasoningEffort: "low"/u);
});

test("canonical resume rejects forged minimal measured profiles and identity mismatches", () => {
  const plan = buildCanonicalEvaluationPlan({ repeats: 1, taskIds: ["diagnosis"] });
  const rows = normalizeResumedOutcomes([
    { task_id: "diagnosis", strategy: "baseline", repeat: 1, status: "MEASURED", profile: { efficiency: { inference_calls: { value: 1, provenance: "MEASURED" } } } },
    { task_id: "diagnosis", strategy: "candidate", repeat: 1, status: "MEASURED", profile: { task_id: "other:candidate:repeat-1", efficiency: { inference_calls: { value: 1, provenance: "MEASURED" } } } },
  ], plan);
  assert.equal(rows.length, 0);
});

test("canonical resume keeps checkpoint evidence when profile persistence is too large", () => {
  assert.match(source, /try\s*\{\s*\r?\n\s*persistEngineeringEfficiencyProfile\(resumedProfileStore/u);
  assert.match(source, /persistenceSkippedCount\s*\+=\s*1/u);
  assert.match(source, /persistence_skip_reasons/u);
  assert.match(source, /persistence_skipped_count/u);
  assert.match(source, /catch \(error\)/u);
});

test("canonical measurement is fail-closed for provider or task failures", () => {
  assert.equal(canonicalMeasurementStatus("COMPLETED"), "MEASURED");
  assert.equal(canonicalMeasurementStatus("FAILED"), "BLOCKED");
  assert.equal(canonicalMeasurementStatus("CANCELLED"), "BLOCKED");
  assert.equal(canonicalMeasurementStatus(undefined), "BLOCKED");
});

test("canonical latency keeps absent provider durations unmeasured", () => {
  assert.deepEqual(canonicalLatencyMeasurement([], undefined), {
    value: null,
    provenance: "NOT_MEASURED",
    source: "provider latency not exposed",
  });
  assert.deepEqual(canonicalLatencyMeasurement([{ duration_ms: undefined }]), {
    value: null,
    provenance: "NOT_MEASURED",
    source: "one or more provider latencies not exposed",
  });
  assert.equal(canonicalLatencyMeasurement([{ duration_ms: 0 }]).value, 0);
  assert.equal(canonicalLatencyMeasurement([{ duration_ms: 0 }]).provenance, "MEASURED");
});

test("canonical report exposes finalizer lifecycle and coverage gates", () => {
  assert.match(source, /execution_scope: "CANONICAL_BAE_RUNTIME"/u);
  assert.match(source, /lifecycle_metrics:/u);
  assert.match(source, /all_measured_profiles: allMeasuredProfiles/u);
  assert.match(source, /provider_diagnostics: providerDiagnostics/u);
  assert.match(source, /held_out:/u);
  assert.match(source, /persistEngineeringEfficiencyProfile\(resumedProfileStore/u);
});

test("canonical run-level engine requires paired measured rows and persists a real experiment", () => {
  assert.match(source, /buildRunExperimentEvidence\(\{ outcomes, fixtureHash, runId \}\)/u);
  assert.match(source, /const paired = baseline\.length > 0 && candidate\.length > 0/u);
  assert.match(source, /const heldPaired = heldBaseline\.length > 0 && heldCandidate\.length > 0/u);
  assert.match(source, /engine\.propose\(/u);
  assert.match(source, /engine\.start\(proposed\.experimentId\)/u);
  assert.match(source, /engine\.evaluate\(proposed\.experimentId/u);
  assert.match(source, /experiment_engine: runExperiment/u);
  assert.match(source, /candidate_selection: runExperiment\.candidate_selection/u);
});

test("V1.9.2 candidate preserves broker metadata and uses bounded deduplication", () => {
  assert.match(source, /V1\.9\.2 candidate hypothesis/u);
  assert.match(source, /options\.strategy === "candidate"\s*\n\s*\? "deduplicated"/u);
  assert.match(source, /contextMaxBytes = options\.strategy === "candidate" \? 24_000/u);
  assert.doesNotMatch(source, /const plannerTools = options\.strategy === "candidate"/u);
  assert.doesNotMatch(source, /permissions: \[\]/u);
  assert.match(source, /candidate-evidence-floor/u);
  assert.match(source, /required evidence markers/u);
});

test("candidate evidence floor is injected as required task evidence only for candidate", () => {
  const task = { id: "fixture", category: "test", objective: "inspect", expected: "COMPLETE", requiredEvidence: ["conflicting", "verification"] } as const;
  const taskByTitle = new Map([["title", task]]);
  const baseline = memoryAdapter(taskByTitle, "A_NO_EXPERIENCE", undefined, "", "", {}, false).search({ project: "p", task: { title: "title" } }) as Array<Record<string, unknown>>;
  const candidate = memoryAdapter(taskByTitle, "A_NO_EXPERIENCE", undefined, "", "", {}, true).search({ project: "p", task: { title: "title" } }) as Array<Record<string, unknown>>;
  assert.equal(baseline.length, 0);
  assert.equal(candidate.length, 1);
  assert.equal(candidate[0]?.required, true);
  assert.match(String(candidate[0]?.content), /conflicting; verification/u);
});

