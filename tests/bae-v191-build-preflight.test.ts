import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildDeterministicPreflightReport, writePreflightReport } from "../scripts/bae-v191-build-preflight.ts";

test("V1.9.1 deterministic preflight validates measured rows and preserves blocked evidence", () => {
  const report = buildDeterministicPreflightReport();
  assert.equal(report.status, "PASS");
  assert.equal(report.provider, "deterministic-preflight");
  assert.equal(report.real_cloud_inference, "NOT_RUN");
  assert.equal(report.bytes_are_tokens, false);
  assert.equal(report.rows.length, 8);
  assert.ok(report.rows.every((row: Record<string, unknown>) => row.status === "MEASURED"));
  assert.ok(report.rows.every((row: Record<string, unknown>) => row.evidence_class === "SYNTHETIC_NOT_CLOUD" && Array.isArray(row.cloud_call_ids) && row.cloud_call_ids.length === 0));
  assert.equal(report.metric_states.estimated_input_tokens, "ESTIMATED");
  assert.equal(report.metric_states.provider_input_tokens, "NOT_EXPOSED");
  assert.equal(report.metric_states.absent_latency, "NOT_MEASURED");
  assert.equal(report.blocked_fixture.status, "BLOCKED");
  assert.equal(report.blocked_fixture.profile_created, false);
  assert.equal(report.missing_required_evidence_fixture.status, "BLOCKED");
  assert.equal(report.missing_required_evidence_fixture.measurement_created, false);
  assert.equal(report.missing_latency_fixture.status, "NOT_MEASURED");
  assert.equal(report.missing_latency_fixture.value, null);
  assert.equal(report.missing_latency_fixture.provenance, "NOT_MEASURED");
  assert.equal(report.aggregate.status, "MEASURED");
  assert.equal(report.held_out.status, "MEASURED");
  assert.equal(report.held_out.measured_rows, 2);
  assert.equal(report.held_out.baseline.prepared_context_bytes, 20);
  assert.equal(report.held_out.candidate.prepared_context_bytes, 20);
  assert.ok(report.held_out.correlation.every((row: Record<string, unknown>) => row.scenario_id === "held_capability" && row.run_id === "preflight-heldout"));
  assert.equal(report.checks.provenance, "PASS");
  assert.equal(report.experiment_engine.engine, "canonical ExperimentEngine");
  assert.equal(report.experiment_engine.status, "PASS");
  assert.equal(report.experiment_engine.accepted.status, "ACCEPTED");
  assert.deepEqual(report.experiment_engine.accepted.baseline, { correctness: 1, prepared_context_bytes: 100 });
  assert.deepEqual(report.experiment_engine.accepted.candidate, { correctness: 1, prepared_context_bytes: 80 });
  assert.deepEqual(report.experiment_engine.accepted.held_out, { correctness: 1, prepared_context_bytes: 90 });
  assert.equal(report.experiment_engine.rejected.status, "REJECTED");
  assert.equal(report.experiment_engine.missing_measurement.status, "INCONCLUSIVE");
  assert.equal(report.experiment_engine.checks.held_out, "PASS");
  assert.equal(report.experiment_engine.checks.missing_measurement_inconclusive, "PASS");
  for (const strategy of ["A_NO_EXPERIENCE", "B_EXISTING_RETRIEVAL", "C_OPTIMIZED_RETRIEVAL"]) {
    const pair = report.rows.filter((row: Record<string, unknown>) => row.experience_strategy === strategy && row.held_out === false);
    assert.deepEqual(pair.map((row: Record<string, any>) => row.strategy).sort(), ["baseline", "candidate"]);
    assert.ok(pair.every((row: Record<string, any>) => row.correlation.scenario_id === "diagnosis" && row.correlation.run_id === "preflight"));
  }
});

test("V1.9.1 preflight output uses exclusive creation", () => {
  const root = mkdtempSync(join(tmpdir(), "bae-v191-preflight-"));
  const output = join(root, "preflight.json");
  const written = writePreflightReport(output);
  assert.equal(written, output);
  const parsed = JSON.parse(readFileSync(output, "utf8")) as Record<string, unknown>;
  assert.equal(parsed.status, "PASS");
  assert.throws(() => writePreflightReport(output), /already exists/u);
});

