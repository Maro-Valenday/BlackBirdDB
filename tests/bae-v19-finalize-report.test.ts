import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const SCRIPT = fileURLToPath(new URL("../scripts/bae-v19-finalize-report.ts", import.meta.url));

test("V1.9 finalizer preserves historical rejection and removes stale synthetic limitations", () => {
  const lab = join(ROOT, ".tmp", "bae-v19-finalizer-tests");
  mkdirSync(lab, { recursive: true });
  const dir = mkdtempSync(join(lab, "case-"));
  try {
    const source = join(dir, "source.json");
    const economics = join(dir, "economics.json");
    const experience = join(dir, "experience.json");
    writeFileSync(source, JSON.stringify({ schema: "BAE-V1.8", status: "CANDIDATE_REJECTED", limitations: ["Deterministic outcomes are synthetic and explicitly INCONCLUSIVE"], promotion_package: { status: "CANDIDATE_REJECTED" } }), "utf8");
    writeFileSync(economics, JSON.stringify({ schema: "BAE-V1.9-ECONOMICS", status: "MEASURED", provider: "codex", profile: { provenance: "SDK" }, repeats: { count: 3 }, comparison: { pareto: { incomparable: true } }, uncertainty: "NO_STATISTICAL_SIGNIFICANCE" }), "utf8");
    writeFileSync(experience, JSON.stringify({ schema: "BAE-V1.8-EXPERIENCE-ADAPTIVE", status: "INCONCLUSIVE", provider: "codex", experience_efficiency: { status: "MEASURED" } }), "utf8");
    const result = spawnSync(process.execPath, [SCRIPT, "--source", source, "--economics-report", economics, "--experience-report", experience, "--verdict", "PENDING"], { cwd: ROOT, encoding: "utf8", windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout) as { report_json: string; report_md: string };
    assert.ok(existsSync(output.report_json));
    const report = JSON.parse(readFileSync(output.report_json, "utf8")) as Record<string, unknown>;
    assert.equal((report.historical_v18_negative_precedent as Record<string, unknown>).status, "CANDIDATE_REJECTED");
    assert.equal((report.engineering_efficiency_profile as Record<string, unknown>).provenance, "SDK");
    assert.equal((report.repeats as Record<string, unknown>).count, 3);
    assert.equal(report.promotion_package, "NOT_MEASURED");
    assert.ok(Array.isArray(report.gate_reasons));
    assert.ok((report.limitations as string[]).every((item) => !item.includes("Deterministic outcomes are synthetic")));
    assert.notEqual(output.report_json, output.report_md);
    rmSync(output.report_json, { force: true });
    rmSync(output.report_md, { force: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("V1.9 marks a supplied V1.8 promotion package as historical", () => {
  const lab = join(ROOT, ".tmp", "bae-v19-finalizer-historical-promotion");
  mkdirSync(lab, { recursive: true });
  const source = join(lab, "source.json");
  const promotion = join(lab, "promotion.json");
  const economics = join(lab, "economics.json");
  const experience = join(lab, "experience.json");
  const adaptive = join(lab, "adaptive.json");
  writeFileSync(source, JSON.stringify({ schema: "BAE-V1.8", provider: "codex" }), "utf8");
  writeFileSync(promotion, JSON.stringify({ schema: "BAE-V1.8-PROMOTION", status: "CANDIDATE_REJECTED", package: { status: "CANDIDATE_REJECTED" } }), "utf8");
  writeFileSync(economics, JSON.stringify({ schema: "BAE-V1.8-ECONOMICS", provider: "codex", status: "MEASURED", baseline: { quality: 1 }, candidate: { quality: 1 }, comparison: { quality: 1 }, held_out: { quality: 1 } }), "utf8");
  writeFileSync(experience, JSON.stringify({ schema: "BAE-V1.8-EXPERIENCE", provider: "codex", status: "MEASURED", experience_efficiency: { status: "MEASURED" }, conditions: { task: "legacy" } }), "utf8");
  writeFileSync(adaptive, JSON.stringify({ schema: "BAE-V1.8-ADAPTIVE", provider: "codex", status: "MEASURED", adaptive_planner: { status: "MEASURED" } }), "utf8");
  const result = spawnSync(process.execPath, [SCRIPT, "--source", source, "--promotion-report", promotion, "--economics-report", economics, "--experience-report", experience, "--adaptive-report", adaptive, "--verdict", "PENDING"], { cwd: ROOT, encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout) as { report_json: string; report_md: string };
  const report = JSON.parse(readFileSync(output.report_json, "utf8")) as Record<string, unknown>;
  const historical = report.promotion_package as Record<string, unknown>;
  assert.equal(historical.historical_v18, true);
  assert.equal(historical.provenance, "V1.8");
  assert.deepEqual(report.legacy_normalizations, { economics: true, experience: true, adaptive: true });
  rmSync(output.report_json, { force: true });
  rmSync(output.report_md, { force: true });
});

test("V1.9 finalizer rejects missing source paths", () => {
  const result = spawnSync(process.execPath, [SCRIPT, "--source", "docs/does-not-exist-v19.json"], { cwd: ROOT, encoding: "utf8", windowsHide: true });
  assert.notEqual(result.status, 0);
  assert.match(`${result.stderr}\n${result.stdout}`, /--source must name an existing regular(?: non-symlink)? file/u);
});

test("V1.9 finalizer rejects outside-repository artifacts and downgrades an unproven PASS", () => {
  const outside = join(tmpdir(), "bae-v19-outside-secret.json");
  writeFileSync(outside, JSON.stringify({ provider: "codex", status: "PASS", secret: "must-not-be-read" }), "utf8");
  try {
    const pathResult = spawnSync(process.execPath, [SCRIPT, "--source", outside], { cwd: ROOT, encoding: "utf8", windowsHide: true });
    assert.notEqual(pathResult.status, 0);
    assert.match(`${pathResult.stderr}\n${pathResult.stdout}`, /inside the repository/u);

    const lab = join(ROOT, ".tmp", "bae-v19-finalizer-pass");
    mkdirSync(lab, { recursive: true });
    const source = join(lab, "source.json");
    writeFileSync(source, JSON.stringify({ schema: "BAE-V1.8", provider: "codex", status: "PASS" }), "utf8");
    const passResult = spawnSync(process.execPath, [SCRIPT, "--source", source, "--verdict", "PASS"], { cwd: ROOT, encoding: "utf8", windowsHide: true });
    assert.equal(passResult.status, 0, passResult.stderr);
    const output = JSON.parse(passResult.stdout) as { report_json: string; report_md: string };
    const report = JSON.parse(readFileSync(output.report_json, "utf8")) as Record<string, unknown>;
    assert.equal(report.status, "INCOMPLETE");
    assert.match(JSON.stringify(report.limitations), /economics evidence (?:is not measured|status is not canonical)/u);
    rmSync(output.report_json, { force: true });
    rmSync(output.report_md, { force: true });
  } finally {
    rmSync(outside, { force: true });
  }
});

test("V1.9 finalizer rejects an in-repository symlink to an outside artifact", () => {
  const lab = join(ROOT, ".tmp", "bae-v19-finalizer-symlink");
  mkdirSync(lab, { recursive: true });
  const outside = join(tmpdir(), "bae-v19-symlink-secret.json");
  const link = join(lab, "source.json");
  writeFileSync(outside, JSON.stringify({ schema: "BAE-V1.8", provider: "codex" }), "utf8");
  try {
    symlinkSync(outside, link, "file");
    const result = spawnSync(process.execPath, [SCRIPT, "--source", link], { cwd: ROOT, encoding: "utf8", windowsHide: true });
    assert.notEqual(result.status, 0);
    assert.match(`${result.stderr}\n${result.stdout}`, /regular non-symlink file|resolve inside the repository/u);
  } finally {
    rmSync(link, { force: true });
    rmSync(outside, { force: true });
    rmSync(lab, { recursive: true, force: true });
  }
});

test("V1.9 finalizer normalizes cloud harness aggregates and direct promotion package", () => {
  const lab = join(ROOT, ".tmp", "bae-v19-finalizer-harness");
  mkdirSync(lab, { recursive: true });
  const source = join(lab, "source.json");
  const economics = join(lab, "cloud.json");
  const promotion = join(lab, "promotion.json");
  writeFileSync(source, JSON.stringify({ schema: "BAE-V1.8", provider: "codex" }), "utf8");
  writeFileSync(economics, JSON.stringify({ schema: "BAE-V1.9-CLOUD-EVALUATION", provider: "codex", status: "MEASURED", aggregates: { baseline: { quality: 1 }, candidate: { quality: 1 }, comparison: { pareto: { incomparable: true } } }, outcomes: [{ ok: true }], coverage: { held_out: 1 }, provider_diagnostics: { calls: 1 } }), "utf8");
  writeFileSync(promotion, JSON.stringify({ status: "READY_FOR_REVIEW", provider: "codex", promotion: { recommendation: "CANDIDATE_ACCEPTED" } }), "utf8");
  const result = spawnSync(process.execPath, [SCRIPT, "--source", source, "--economics-report", economics, "--promotion-report", promotion, "--verdict", "PENDING"], { cwd: ROOT, encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout) as { report_json: string; report_md: string };
  const report = JSON.parse(readFileSync(output.report_json, "utf8")) as Record<string, unknown>;
  assert.deepEqual((report.baseline_candidate as Record<string, unknown>).pareto, { incomparable: true });
  assert.equal(report.candidate_recommendation, "CANDIDATE_ACCEPTED");
  rmSync(output.report_json, { force: true });
  rmSync(output.report_md, { force: true });
});

test("V1.9 PASS gate rejects status-only cloud artifacts and arbitrary suite evidence", () => {
  const lab = join(ROOT, ".tmp", "bae-v19-finalizer-bypass");
  mkdirSync(lab, { recursive: true });
  const source = join(lab, "source.json");
  const cloud = join(lab, "cloud.json");
  const economics = join(lab, "economics.json");
  const experience = join(lab, "experience.json");
  const adaptive = join(lab, "adaptive.json");
  const fakeSuite = join(lab, "fake-suite.json");
  for (const [path, value] of [[source, { provider: "codex", status: "PASS" }], [cloud, { status: "PASS", execution_scope: "CANONICAL_BAE_RUNTIME" }], [economics, { provider: "codex", status: "MEASURED" }], [experience, { provider: "codex", status: "MEASURED" }], [adaptive, { provider: "codex", status: "MEASURED" }], [fakeSuite, { test: true, pass: false }]] as const) writeFileSync(path, JSON.stringify(value), "utf8");
  const result = spawnSync(process.execPath, [SCRIPT, "--source", source, "--cloud-report", cloud, "--economics-report", economics, "--experience-report", experience, "--adaptive-report", adaptive, "--full-suite-evidence", fakeSuite, "--full-suite-status", "PASS", "--verdict", "PASS"], { cwd: ROOT, encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout) as { report_json: string; report_md: string };
  const report = JSON.parse(readFileSync(output.report_json, "utf8")) as Record<string, unknown>;
  assert.equal(report.status, "INCOMPLETE");
  assert.match(JSON.stringify(report.limitations), /provider diagnostics|coverage|verifiable test report/u);
  rmSync(output.report_json, { force: true });
  rmSync(output.report_md, { force: true });
});

test("V1.9 PASS gate rejects tampered READY_FOR_REVIEW promotion packages", () => {
  const lab = join(ROOT, ".tmp", "bae-v19-finalizer-promotion-tamper");
  mkdirSync(lab, { recursive: true });
  const source = join(lab, "source.json");
  const promotion = join(lab, "promotion.json");
  writeFileSync(source, JSON.stringify({ provider: "codex", status: "PASS" }), "utf8");
  writeFileSync(promotion, JSON.stringify({ provider: "codex", status: "READY_FOR_REVIEW", accepted: true, packageSha256: "0".repeat(64), v19: { recommendation: "CANDIDATE_ACCEPTED" } }), "utf8");
  const result = spawnSync(process.execPath, [SCRIPT, "--source", source, "--promotion-report", promotion, "--verdict", "PASS"], { cwd: ROOT, encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout) as { report_json: string; report_md: string };
  const report = JSON.parse(readFileSync(output.report_json, "utf8")) as Record<string, unknown>;
  assert.equal(report.status, "INCOMPLETE");
  assert.match(JSON.stringify(report.limitations), /promotion package validation/u);
  rmSync(output.report_json, { force: true });
  rmSync(output.report_md, { force: true });
});

test("V1.9 report carries parsed TAP suite metrics and evidence hash", () => {
  const lab = join(ROOT, ".tmp", "bae-v19-finalizer-tap");
  mkdirSync(lab, { recursive: true });
  const source = join(lab, "source.json");
  const tap = join(lab, "suite.tap");
  writeFileSync(source, JSON.stringify({ schema: "BAE-V1.8", provider: "codex" }), "utf8");
  writeFileSync(tap, "ℹ tests 3\nℹ pass 2\nℹ fail 0\nℹ skipped 1\nℹ duration_ms 12.5\n", "utf8");
  const result = spawnSync(process.execPath, [SCRIPT, "--source", source, "--full-suite-evidence", tap, "--full-suite-status", "PASS", "--verdict", "PENDING"], { cwd: ROOT, encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout) as { report_json: string; report_md: string };
  const report = JSON.parse(readFileSync(output.report_json, "utf8")) as Record<string, unknown>;
  const suite = report.full_suite as Record<string, unknown>;
  assert.deepEqual({ tests: suite.tests, passed: suite.passed, failed: suite.failed, skipped: suite.skipped, duration_ms: suite.duration_ms }, { tests: 3, passed: 2, failed: 0, skipped: 1, duration_ms: 12.5 });
  assert.match(String(suite.evidence_sha256), /^[a-f0-9]{64}$/u);
  rmSync(output.report_json, { force: true });
  rmSync(output.report_md, { force: true });
});

test("V1.9 keeps report status separate from final analyzer verdict", () => {
  const lab = join(ROOT, ".tmp", "bae-v19-finalizer-analyzer-verdict");
  mkdirSync(lab, { recursive: true });
  const source = join(lab, "source.json");
  writeFileSync(source, JSON.stringify({ schema: "BAE-V1.8" }), "utf8");
  const result = spawnSync(process.execPath, [SCRIPT, "--source", source, "--verdict", "INCONCLUSIVE", "--final-analyzer-verdict", "NO_PASS"], { cwd: ROOT, encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout) as { report_json: string; report_md: string };
  const report = JSON.parse(readFileSync(output.report_json, "utf8")) as Record<string, unknown>;
  assert.equal(report.status, "INCONCLUSIVE");
  assert.equal((report.final_analyzer as Record<string, unknown>).verdict, "NO_PASS");
  assert.match(readFileSync(output.report_md, "utf8"), /Independent final_analyzer: \*\*NO_PASS\*\*/u);
  rmSync(output.report_json, { force: true });
  rmSync(output.report_md, { force: true });
});

test("V1.9 downgrades requested PASS when final analyzer rejects", () => {
  const lab = join(ROOT, ".tmp", "bae-v19-finalizer-pass-analyzer-reject");
  mkdirSync(lab, { recursive: true });
  const source = join(lab, "source.json");
  writeFileSync(source, JSON.stringify({ schema: "BAE-V1.8" }), "utf8");
  const result = spawnSync(process.execPath, [SCRIPT, "--source", source, "--verdict", "PASS", "--final-analyzer-verdict", "NO_PASS"], { cwd: ROOT, encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout) as { report_json: string; report_md: string };
  const report = JSON.parse(readFileSync(output.report_json, "utf8")) as Record<string, unknown>;
  assert.equal(report.status, "INCOMPLETE");
  assert.equal((report.final_analyzer as Record<string, unknown>).verdict, "NO_PASS");
  assert.match(JSON.stringify(report.gate_reasons), /final analyzer verdict is NO_PASS/u);
  rmSync(output.report_json, { force: true });
  rmSync(output.report_md, { force: true });
});

