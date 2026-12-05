import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";

import {
  buildCandidateComparison,
  evaluateWithCanonicalEngine,
  validateReviewEvidence,
  writePromotionPackage,
} from "../scripts/bae-v191-build-promotion.ts";
import { resolve } from "node:path";

function measurement(value: number, provenance = "MEASURED"): Record<string, unknown> {
  return { value, provenance };
}

function metrics(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    correctness: measurement(1, "EXTERNAL"),
    task_success_rate: measurement(1, "EXTERNAL"),
    prepared_utf8_bytes: measurement(1_000),
    input_tokens: measurement(1_000, "SDK"),
    actions: measurement(3),
    tool_calls: measurement(2),
    inference_calls: measurement(3),
    latency_ms: measurement(10_000),
    output_tokens: measurement(100, "SDK"),
    safety: { status: "PASS", violations: [] },
    ...overrides,
  };
}

test("promotion comparison accepts only measured improvements with no hard regressions", () => {
  const baseline = metrics();
  const candidate = metrics({
    prepared_utf8_bytes: measurement(900),
    input_tokens: measurement(900, "SDK"),
    output_tokens: measurement(105, "SDK"),
  });
  const comparison = buildCandidateComparison(baseline, candidate, metrics(), metrics());

  assert.equal(comparison.recommendation, "CANDIDATE_ACCEPTED");
  assert.equal(comparison.status, "CANDIDATE_ACCEPTED");
  assert.equal(comparison.efficiency.find((item: any) => item.name === "output_tokens")?.status, "REGRESSED_WITHIN_BUDGET");
});

test("promotion comparison rejects latency regressions over the existing 10% bound", () => {
  const candidate = metrics({
    prepared_utf8_bytes: measurement(900),
    input_tokens: measurement(900, "SDK"),
    latency_ms: measurement(11_100),
  });
  const comparison = buildCandidateComparison(metrics(), candidate, metrics(), metrics());

  assert.equal(comparison.recommendation, "CANDIDATE_REJECTED");
  assert.equal(comparison.efficiency.find((item: any) => item.name === "latency_ms")?.status, "REGRESSED");
});

test("promotion comparison rejects held-out quality regression", () => {
  const comparison = buildCandidateComparison(
    metrics(),
    metrics({ prepared_utf8_bytes: measurement(900), input_tokens: measurement(900, "SDK") }),
    metrics(),
    metrics({ correctness: measurement(0.9, "EXTERNAL"), task_success_rate: measurement(0.9, "EXTERNAL") }),
  );

  assert.equal(comparison.recommendation, "CANDIDATE_REJECTED");
  assert.equal(comparison.quality.find((item: any) => item.name === "held_out_correctness")?.status, "REGRESSED");
});

test("missing values and estimated provider tokens cannot become numeric zero", () => {
  const missing = metrics({ input_tokens: { value: null, provenance: "NOT_EXPOSED" } });
  assert.throws(() => buildCandidateComparison(metrics(), missing, metrics(), metrics()), /input_tokens is not measured/u);

  const estimated = metrics({ input_tokens: measurement(250, "ESTIMATE") });
  assert.throws(() => buildCandidateComparison(metrics(), estimated, metrics(), metrics()), /input_tokens has invalid measurement provenance/u);
});

test("review requires an independent scope, findings, and hashes for the exact artifacts", (t) => {
  const root = mkdtempSync(join(tmpdir(), "bae-v191-review-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const evidencePath = join(root, "checkpoint.json");
  writeFileSync(evidencePath, "{\"status\":\"MEASURED\"}\n", { flag: "wx" });
  const digest = createHash("sha256").update(readFileSync(evidencePath)).digest("hex");
  const required = [{ path: "checkpoint.json", sha256: digest }];

  assert.throws(() => validateReviewEvidence({ verdict: "PASS", reviewer: "independent" }, root, required), /must include PASS/u);
  assert.throws(() => validateReviewEvidence({
    verdict: "PASS",
    independent: true,
    reviewer: "independent",
    role: "verification_agent",
    scope: "candidate evidence",
    summary: "reviewed the checkpoint",
    findings: [],
    blockers: [],
    reviewed_artifacts: [{ path: "checkpoint.json", sha256: "0".repeat(64) }],
  }, root, required), /hash mismatch/u);

  const review = validateReviewEvidence({
    verdict: "PASS",
    independent: true,
    reviewer: "independent",
    role: "verification_agent",
    scope: "candidate evidence",
    summary: "reviewed the checkpoint against the acceptance criteria",
    findings: [],
    blockers: [],
    reviewed_artifacts: required,
  }, root, required);
  assert.equal(review.verdict, "PASS");
  assert.deepEqual(review.reviewedArtifacts, required);
});

test("promotion package output is exclusive and a duplicate write preserves the original", (t) => {
  const root = mkdtempSync(join(tmpdir(), "bae-v191-package-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const output = join(root, "promotion-package.json");
  writePromotionPackage(output, { status: "INCONCLUSIVE" });
  const original = readFileSync(output, "utf8");

  assert.throws(() => writePromotionPackage(output, { status: "READY_FOR_REVIEW" }));
  assert.equal(readFileSync(output, "utf8"), original);
});

test("canonical ExperimentEngine uses checkpoint runners as the promotion decision source", (t) => {
  mkdirSync(".tmp", { recursive: true });
  const root = mkdtempSync(resolve(".tmp", "bae-v191-engine-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pack = (candidateBytes: number, candidateTokens: number) => ({
    schema: "BAE-V1.9-CANONICAL-EVALUATION",
    provider: "codex",
    implementation_sha256: "a".repeat(64),
    coverage: { all_measured_profiles: true, blocked_rows: 0 },
    outcomes: [],
    lifecycle_metrics: {
      baseline: { metrics: { prepared_utf8_bytes: measurement(1_000), input_tokens: measurement(1_000, "SDK"), actions: measurement(3), tool_calls: measurement(2), inference_calls: measurement(3), latency_ms: measurement(10_000), output_tokens: measurement(100, "SDK") } },
      candidate: { metrics: { prepared_utf8_bytes: measurement(candidateBytes), input_tokens: measurement(candidateTokens, "SDK"), actions: measurement(3), tool_calls: measurement(2), inference_calls: measurement(3), latency_ms: measurement(10_000), output_tokens: measurement(100, "SDK") } },
    },
    aggregates: {
      baseline: { quality: { correctness: measurement(1, "EXTERNAL"), task_success_rate: measurement(1, "EXTERNAL") }, efficiency: {}, safety: { status: "PASS", violations: [] } },
      candidate: { quality: { correctness: measurement(1, "EXTERNAL"), task_success_rate: measurement(1, "EXTERNAL") }, efficiency: {}, safety: { status: "PASS", violations: [] } },
    },
  });
  const baselinePath = join(root, "baseline.json");
  const candidatePath = join(root, "candidate.json");
  const heldOutPath = join(root, "held-out.json");
  writeFileSync(baselinePath, JSON.stringify(pack(1_000, 1_000)), { flag: "wx" });
  writeFileSync(candidatePath, JSON.stringify(pack(900, 900)), { flag: "wx" });
  writeFileSync(heldOutPath, JSON.stringify(pack(900, 900)), { flag: "wx" });
  const repoRoot = resolve(".");
  const input = {
    baselinePath: relative(repoRoot, baselinePath),
    candidatePath: relative(repoRoot, candidatePath),
    heldOutPath: relative(repoRoot, heldOutPath),
    storePath: join(root, "isolated.sqlite"),
  };

  const accepted = evaluateWithCanonicalEngine(input);
  assert.equal(accepted.status, "ACCEPTED");
  assert.equal((accepted.result as Record<string, unknown>).callerMetricsIgnored, true);
  assert.deepEqual((accepted.result as Record<string, unknown>).candidate, {
    correctness: 1,
    task_success_rate: 1,
    prepared_utf8_bytes: 900,
    input_tokens: 900,
    actions: 3,
    tool_calls: 2,
    inference_calls: 3,
    latency_ms: 10_000,
    output_tokens: 100,
  });
  assert.throws(() => evaluateWithCanonicalEngine({ ...input, candidatePath: join(root, "missing.json") }), /ENOENT|artifact path/u);
  const incompletePath = join(root, "incomplete.json");
  const incomplete = pack(900, 900);
  (incomplete.lifecycle_metrics.candidate.metrics.input_tokens as Record<string, unknown>).value = null;
  writeFileSync(incompletePath, JSON.stringify(incomplete), { flag: "wx" });
  assert.throws(() => evaluateWithCanonicalEngine({ ...input, candidatePath: relative(repoRoot, incompletePath) }), /input_tokens is not measured/u);
});
