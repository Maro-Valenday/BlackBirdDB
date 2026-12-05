import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = resolve(import.meta.dirname, "..");
const SCRIPT = join(ROOT, "scripts", "memory-selection-quality-lab.ts");
const FIXTURE = join(ROOT, "tests", "fixtures", "memory-selection-decisions-fixture.json");

function runLab(args: string[], outDir: string) {
  return spawnSync(process.execPath, [SCRIPT, ...args, "--out-dir", outDir], { cwd: ROOT, encoding: "utf8" });
}

test("selection lab validates the protected corpus without claiming model results", () => {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-selection-validation-"));
  try {
    const result = runLab([], dir);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(readFileSync(join(dir, "latest.json"), "utf8"));
    assert.equal(report.status, "N/A");
    assert.equal(report.model_results, false);
    assert.equal(report.corpus.scenario_count, 48);
    assert.equal(report.metrics.action_accuracy, null);
    assert.equal(report.metrics.save_recall, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("selection lab measures a synthetic fixture separately from model quality", () => {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-selection-fixture-"));
  try {
    const result = runLab(["--decisions", FIXTURE], dir);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(readFileSync(join(dir, "latest.json"), "utf8"));
    assert.equal(report.status, "PASS");
    assert.equal(report.mode, "synthetic_fixture");
    assert.equal(report.model_results, false);
    assert.equal(report.metrics.scenario_count, 48);
    assert.equal(report.metrics.action_accuracy, 1);
    assert.equal(report.metrics.required_detail_recall, 1);
    assert.equal(report.metrics.invalid_response_rate, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("selection lab counts malformed and missing fixture decisions instead of repairing them", () => {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-selection-invalid-"));
  const fixture = join(dir, "invalid.json");
  const reportDir = join(dir, "report");
  try {
    writeFileSync(fixture, JSON.stringify({ decisions: [{ id: "A01", action: "CREATE", unexpected: true }] }) + "\n", "utf8");
    const result = runLab(["--decisions", fixture], reportDir);
    assert.equal(result.status, 1);
    const report = JSON.parse(readFileSync(join(reportDir, "latest.json"), "utf8"));
    assert.equal(report.status, "FAIL");
    assert.equal(report.metrics.invalid_responses, 48);
    assert.equal(report.metrics.invalid_response_rate, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("model adapter boundary receives no golden fields and counts its calls", () => {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-selection-adapter-"));
  const adapter = join(ROOT, "tests", "fixtures", "memory-selection-adapter.cjs");
  try {
    const result = runLab(["--category", "A", "--model-command", `node ${adapter}`, "--model-name", "synthetic-adapter"], dir);
    assert.equal(result.status, 1, "the all-SKIP adapter should fail the A-category quality gate");
    const report = JSON.parse(readFileSync(join(dir, "latest.json"), "utf8"));
    assert.equal(report.mode, "model");
    assert.equal(report.model_results, true);
    assert.equal(report.metrics.model_calls, 6);
    assert.equal(report.metrics.invalid_response_rate, 0);
    assert.equal(report.metrics.action_accuracy, 0.5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("model adapter rejects extra decisions instead of filtering them away", () => {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-selection-extra-"));
  const adapter = join(dir, "extra.cjs");
  try {
    writeFileSync(adapter, [
      "const fs = require('node:fs');",
      "const input = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));",
      "process.stdout.write(JSON.stringify({ decisions: [",
      "  { id: input.scenario.id, action: 'SKIP' },",
      "  { id: 'UNRELATED-EXTRA', action: 'CREATE' }",
      "] }));",
    ].join("\n") + "\n", "utf8");
    const result = runLab(["--category", "A", "--model-command", `node ${adapter}`, "--model-name", "extra-decision-adapter"], join(dir, "report"));
    assert.equal(result.status, 1);
    const report = JSON.parse(readFileSync(join(dir, "report", "latest.json"), "utf8"));
    assert.equal(report.metrics.model_calls, 6);
    assert.equal(report.metrics.invalid_responses, 6);
    assert.equal(report.metrics.invalid_response_rate, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("model adapter rejects unknown wrapper and nested provenance fields", () => {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-selection-unknown-fields-"));
  const wrapperAdapter = join(dir, "wrapper.cjs");
  const provenanceAdapter = join(dir, "provenance.cjs");
  try {
    writeFileSync(wrapperAdapter, [
      "const fs = require('node:fs');",
      "const input = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));",
      "process.stdout.write(JSON.stringify({ decisions: [{ id: input.scenario.id, action: 'SKIP' }], unexpected_wrapper_field: true }));",
    ].join("\n") + "\n", "utf8");
    const wrapperResult = runLab(["--category", "A", "--model-command", `node ${wrapperAdapter}`, "--model-name", "unknown-wrapper-field"], join(dir, "wrapper-report"));
    assert.equal(wrapperResult.status, 1);
    const wrapperReport = JSON.parse(readFileSync(join(dir, "wrapper-report", "latest.json"), "utf8"));
    assert.equal(wrapperReport.metrics.invalid_responses, 6);
    assert.equal(wrapperReport.metrics.invalid_response_rate, 1);

    writeFileSync(provenanceAdapter, [
      "const fs = require('node:fs');",
      "const input = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));",
      "process.stdout.write(JSON.stringify({ id: input.scenario.id, action: 'SKIP', provenance: { source_type: 'test_run', unexpected_nested_field: true } }));",
    ].join("\n") + "\n", "utf8");
    const provenanceResult = runLab(["--category", "A", "--model-command", `node ${provenanceAdapter}`, "--model-name", "unknown-provenance-field"], join(dir, "provenance-report"));
    assert.equal(provenanceResult.status, 1);
    const provenanceReport = JSON.parse(readFileSync(join(dir, "provenance-report", "latest.json"), "utf8"));
    assert.equal(provenanceReport.metrics.invalid_responses, 6);
    assert.equal(provenanceReport.metrics.invalid_response_rate, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
