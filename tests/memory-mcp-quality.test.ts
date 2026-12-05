import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { spawnSync } from "node:child_process";

const ROOT = process.cwd();
const SCRIPT = join(ROOT, "scripts", "memory-mcp-quality-lab.ts");

function run(args: string[]): { status: number | null; output: string } {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: "utf8", windowsHide: true });
  return { status: result.status, output: `${result.stdout ?? ""}\n${result.stderr ?? ""}` };
}

test("MCP Quality V2 candidate is deterministic and uses no working database", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-mcp-quality-candidate-"));
  const outDir = join(root, "candidate");
  try {
    const result = run(["--variant", "candidate", "--out-dir", outDir]);
    assert.equal(result.status, 0, result.output);
    const report = JSON.parse(readFileSync(join(outDir, "latest.json"), "utf8")) as Record<string, any>;
    assert.equal(report.status, "PASS");
    assert.equal(report.metrics.scenario_count, 12);
    assert.equal(report.metrics.pass_count, 12);
    assert.equal(report.boundaries.model_e2e, "N/A: no external model adapter was used");
    assert.equal(report.variant, "candidate");
    assert.equal(report.metrics.unnecessary_repeat_call_count, 0);
    assert.equal(report.metrics.duplicate_call_count, 2, "intentional idempotency calls remain visible");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("MCP Quality V2 comparison proves the guarded candidate does not add calls or context", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-mcp-quality-compare-"));
  const baseline = join(root, "baseline");
  const candidate = join(root, "candidate");
  const comparison = join(root, "comparison");
  try {
    assert.equal(run(["--variant", "baseline", "--out-dir", baseline]).status, 0);
    assert.equal(run(["--variant", "candidate", "--out-dir", candidate]).status, 0);
    const result = run(["--mode", "compare", "--baseline", baseline, "--candidate", candidate, "--out-dir", comparison]);
    assert.equal(result.status, 0, result.output);
    const report = JSON.parse(readFileSync(join(comparison, "latest.json"), "utf8")) as Record<string, any>;
    assert.equal(report.status, "PASS");
    assert.equal(report.same_corpus, true);
    assert.equal(report.acceptance.quality_preserved, true);
    assert.ok(report.metrics.total_mcp_calls.delta < 0, "candidate should remove proven duplicate calls");
    assert.ok(report.metrics.total_context_tokens_estimate.delta <= 0, "candidate should not increase context");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
