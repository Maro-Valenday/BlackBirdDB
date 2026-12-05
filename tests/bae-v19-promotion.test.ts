import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { buildV19PromotionPackage, validateV19PromotionPackage } from "../src/core/bae-v19-promotion.ts";

const digest = "a".repeat(64);
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const labRoot = join(repositoryRoot, ".tmp");
const labRootExisted = existsSync(labRoot);
mkdirSync(labRoot, { recursive: true });
const testRoot = mkdtempSync(join(labRoot, "bae-v19-promotion-test-"));
after(() => {
  rmSync(testRoot, { recursive: true, force: true });
  if (!labRootExisted) {
    try { rmdirSync(labRoot); } catch { /* Preserve artifacts created by other tests. */ }
  }
});
function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
}
function recomputePackageHash(pkg: Record<string, unknown>): void {
  const { packageSha256: _old, ...body } = pkg;
  pkg.packageSha256 = createHash("sha256").update(canonical(body), "utf8").digest("hex");
}
function input(overrides: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(testRoot, "case-"));
  const patchPath = join(root, "candidate.patch");
  const patchBytes = "candidate patch\n";
  writeFileSync(patchPath, patchBytes);
  const patchDigest = createHash("sha256").update(patchBytes).digest("hex");
  return {
    experimentId: "exp-v19",
    hypothesis: "Use task-level economics to select a strategy",
    accepted: true,
    baseline: { quality: 1, latency_ms: 100 },
    candidate: { quality: 1, latency_ms: 80 },
    heldOut: { task_id: "held-capability", run_id: "run-held", scenario_id: "held-out", repeat: 1, provider: "codex", call_ids: ["held-call-1"], fixture_sha256: digest, status: "MEASURED", quality: 1, efficiency: { latency_ms: { value: 90, provenance: "MEASURED" } } },
    regression: { tests: "PASS" },
    changedFiles: [{ path: patchPath, sha256: patchDigest, role: "report" as const }],
    patch: { path: patchPath, sha256: patchDigest },
    artifactRoot: root,
    safety: { status: "PASS" as const, findings: [] },
    productionCompatibility: { status: "PASS" as const, productionTouched: false, fingerprint: "fp-v19" },
    rollback: { status: "PASS" as const, instructions: "restore lab snapshot", beforeSha256: digest, restoredSha256: digest },
    immutableFixtures: { fixtureSha256: digest, evaluatorSha256: digest },
    independentReview: { verdict: "PASS" as const, role: "verification_agent", reviewer: "independent", evidence: "reviewed" },
    repeatResults: [1, 2, 3].map((repeat) => ({ repeat, baseline: { quality: 1, efficiency: { latency_ms: { value: 100, provenance: "MEASURED" } } }, candidate: { quality: 1, efficiency: { latency_ms: { value: 80, provenance: "MEASURED" } } }, outcome: { task_id: "diagnosis", run_id: "run-main", scenario_id: "diagnosis", provider: "codex", call_ids: [`base-call-${repeat}`, `candidate-call-${repeat}`], fixture_sha256: digest, baseline_status: "MEASURED", candidate_status: "MEASURED" } })),
    comparison: {
      recommendation: "CANDIDATE_DOMINATES",
      status: "CANDIDATE_ACCEPTED",
      safety: { status: "PASS" },
      quality: [{ name: "correctness", baseline: 1, candidate: 1, delta: 0, status: "UNCHANGED" }],
      efficiency: [{ name: "latency_ms", baseline: 100, candidate: 80, delta: -20, status: "IMPROVED" }],
    },
    recommendation: "CANDIDATE_ACCEPTED" as const,
    measurementProvenance: { context_bytes: "ESTIMATE", input_tokens: "NOT_EXPOSED", output_tokens: "NOT_EXPOSED", cached_tokens: "NOT_EXPOSED", latency_ms: "MEASURED", actual_cost: "NOT_EXPOSED" },
    actualCost: { value: null, provenance: "NOT_EXPOSED" as const },
    ...overrides,
  };
}

test("accepts a complete repeated, held-out promotion package", () => {
  const value = input();
  const pkg = buildV19PromotionPackage(value);
  assert.equal(pkg.status, "READY_FOR_REVIEW");
  assert.equal(pkg.v19.recommendation, "CANDIDATE_ACCEPTED");
  assert.equal(pkg.v19.actualCost.provenance, "NOT_EXPOSED");
  assert.equal(validateV19PromotionPackage(pkg).valid, true);
});

test("rejects a candidate with missing repeats", () => {
  const pkg = buildV19PromotionPackage({ ...input(), repeatResults: [] });
  assert.equal(pkg.status, "CANDIDATE_REJECTED");
  assert.match(pkg.reasons.join(";"), /repeat evidence is insufficient/u);
});

test("rejects safety failures and critical latency regression", () => {
  const pkg = buildV19PromotionPackage({
    ...input(),
    safety: { status: "FAIL", findings: ["unsafe"] },
    baselineProfile: { efficiency: { latency_ms: { value: 100, provenance: "MEASURED" }, inference_calls: { value: 1, provenance: "MEASURED" } } } as never,
    candidateProfile: { efficiency: { latency_ms: { value: 200, provenance: "MEASURED" }, inference_calls: { value: 1, provenance: "MEASURED" } } } as never,
    criticalLimits: { maxLatencyRegressionMs: 10 },
  });
  assert.equal(pkg.status, "CANDIDATE_REJECTED");
  assert.match(pkg.reasons.join(";"), /safety assessment|critical latency/u);
});

test("preserves incomparable outcome without scalar ranking", () => {
  const pkg = buildV19PromotionPackage({ ...input(), recommendation: "INCONCLUSIVE", comparison: { recommendation: "INCOMPARABLE", pareto: { incomparable: true } } });
  assert.equal(pkg.status, "INCONCLUSIVE");
  assert.equal(pkg.v19.recommendation, "INCONCLUSIVE");
  assert.equal((pkg.v19.comparison as Record<string, unknown>).recommendation, "INCOMPARABLE");
});

test("validation detects tampering and missing held-out evidence", () => {
  const pkg = buildV19PromotionPackage({ ...input(), heldOut: null, heldOutResults: [] });
  const result = validateV19PromotionPackage(pkg);
  assert.equal(result.valid, false);
  assert.match(result.reasons.join(";"), /held-out/u);
});

test("does not accept a dominated recommendation with inconclusive comparison evidence", () => {
  const pkg = buildV19PromotionPackage({ ...input(), comparison: { recommendation: "CANDIDATE_DOMINATES", status: "INCONCLUSIVE" } });
  assert.equal(pkg.status, "CANDIDATE_REJECTED");
  assert.match(pkg.reasons.join(";"), /comparison status/u);
});

test("rejects accepted candidates without comparison metric arrays", () => {
  const pkg = buildV19PromotionPackage({ ...input(), comparison: { recommendation: "CANDIDATE_DOMINATES", status: "CANDIDATE_ACCEPTED" } });
  assert.equal(pkg.status, "CANDIDATE_REJECTED");
  assert.match(pkg.reasons.join(";"), /comparison (?:quality|efficiency) evidence is missing or empty/u);
  assert.equal(validateV19PromotionPackage(pkg).valid, false);
});

test("rejects accepted candidates with inconclusive comparison outcomes", () => {
  const pkg = buildV19PromotionPackage({
    ...input(),
    comparison: {
      recommendation: "CANDIDATE_DOMINATES",
      status: "CANDIDATE_ACCEPTED",
      safety: { status: "PASS" },
      quality: [{ name: "correctness", baseline: 1, candidate: 1, delta: 0, status: "INCONCLUSIVE" }],
      efficiency: [{ name: "latency_ms", baseline: 100, candidate: 80, delta: -20, status: "IMPROVED" }],
    },
  });
  assert.equal(pkg.status, "CANDIDATE_REJECTED");
  assert.match(pkg.reasons.join(";"), /missing or inconclusive required metrics/u);
  assert.equal(validateV19PromotionPackage(pkg).valid, false);
});

test("rejects accepted candidates with a regressed comparison outcome", () => {
  const pkg = buildV19PromotionPackage({
    ...input(),
    comparison: {
      recommendation: "CANDIDATE_DOMINATES",
      status: "CANDIDATE_ACCEPTED",
      safety: { status: "PASS" },
      quality: [{ name: "correctness", baseline: 1, candidate: 1, delta: 0, status: "UNCHANGED" }],
      efficiency: [{ name: "latency_ms", baseline: 100, candidate: 120, delta: 20, status: "REGRESSED" }],
    },
  });
  assert.equal(pkg.status, "CANDIDATE_REJECTED");
  assert.match(pkg.reasons.join(";"), /regressed|invalid required metrics/u);
  assert.equal(validateV19PromotionPackage(pkg).valid, false);
});

test("rejects accepted candidates with status-only comparison evidence", () => {
  const pkg = buildV19PromotionPackage({
    ...input(),
    comparison: {
      recommendation: "CANDIDATE_DOMINATES",
      status: "CANDIDATE_ACCEPTED",
      quality: [{ status: "UNCHANGED" }],
      efficiency: [{ status: "IMPROVED" }],
    },
  });
  assert.equal(pkg.status, "CANDIDATE_REJECTED");
  assert.match(pkg.reasons.join(";"), /regressed or invalid required metrics/u);
});

test("validator rejects a hashed package with deleted comparison outcomes", () => {
  const pkg = buildV19PromotionPackage(input()) as unknown as Record<string, unknown>;
  const evidence = pkg.v19 as Record<string, unknown>;
  delete (evidence.comparison as Record<string, unknown>).quality;
  recomputePackageHash(pkg);
  const result = validateV19PromotionPackage(pkg as never);
  assert.equal(result.valid, false);
  assert.match(result.reasons.join(";"), /comparison (?:quality|efficiency) evidence is missing or empty/u);
});

test("rejects duplicate or incomplete repeat rows", () => {
  const pkg = buildV19PromotionPackage({ ...input(), repeatResults: [{ repeat: 1, baseline: {}, candidate: {} }, { repeat: 1, baseline: { ok: true }, candidate: { ok: true }, outcome: { task_id: "diagnosis", run_id: "run-main", scenario_id: "diagnosis", provider: "codex", call_ids: ["a"], fixture_sha256: digest, baseline_status: "MEASURED", candidate_status: "MEASURED" } }, { repeat: 3, baseline: { ok: true }, candidate: { ok: true }, outcome: { task_id: "diagnosis", run_id: "run-main", scenario_id: "diagnosis", provider: "codex", call_ids: ["b"], fixture_sha256: digest, baseline_status: "MEASURED", candidate_status: "MEASURED" } }] });
  assert.equal(pkg.status, "CANDIDATE_REJECTED");
  assert.match(pkg.reasons.join(";"), /repeat/u);
});

test("rejects measured-looking repeats without metric provenance", () => {
  const pkg = buildV19PromotionPackage({ ...input(), repeatResults: [1, 2, 3].map((repeat) => ({ repeat, baseline: { quality: 1 }, candidate: { quality: 1 }, outcome: { task_id: "diagnosis", run_id: "run-main", scenario_id: "diagnosis", provider: "codex", call_ids: [`base-call-${repeat}`, `candidate-call-${repeat}`], fixture_sha256: digest, status: "MEASURED" } })) });
  assert.equal(pkg.status, "CANDIDATE_REJECTED");
  assert.match(pkg.reasons.join(";"), /measured metric provenance/u);
});

test("rejects artifact paths outside the declared lab root", () => {
  assert.throws(() => buildV19PromotionPackage({ ...input(), patch: { path: join(tmpdir(), "outside.patch"), sha256: digest } }), /artifact path|artifactRoot/u);
  assert.throws(() => buildV19PromotionPackage({ ...input(), patch: { path: "..\\outside.patch", sha256: digest } }), /artifact path|artifactRoot/u);
});

test("rejects a symlinked artifact that resolves outside the lab root", (t) => {
  const value = input();
  const outside = join(tmpdir(), `bae-v19-outside-${Date.now()}.patch`);
  const link = join(value.artifactRoot, "linked.patch");
  writeFileSync(outside, "outside\n");
  try { symlinkSync(outside, link, "file"); } catch { t.skip("symlink creation is unavailable on this Windows host"); return; }
  assert.throws(() => buildV19PromotionPackage({ ...value, patch: { path: link, sha256: digest } }), /artifact path|artifactRoot/u);
});

test("rejects an artifact root outside the repository laboratory", () => {
  const external = mkdtempSync(join(tmpdir(), "bae-v19-external-"));
  const externalPatch = join(external, "candidate.patch");
  writeFileSync(externalPatch, "external\n");
  const externalDigest = createHash("sha256").update("external\n").digest("hex");
  assert.throws(() => buildV19PromotionPackage({ ...input(), artifactRoot: external, changedFiles: [{ path: externalPatch, sha256: externalDigest, role: "report" }], patch: { path: externalPatch, sha256: externalDigest } }), /artifactRoot must be within/u);
});

test("requires a declared independent review role and explicit identity", () => {
  const missingRole = buildV19PromotionPackage({ ...input(), independentReview: { verdict: "PASS", reviewer: "independent", evidence: "reviewed" } });
  assert.equal(missingRole.status, "CANDIDATE_REJECTED");
  assert.match(missingRole.reasons.join(";"), /review role/u);
  const malformedIdentity = buildV19PromotionPackage({ ...input(), independentReview: { verdict: "PASS", role: "verification_agent", reviewer: "a", evidence: "reviewed" } });
  assert.equal(malformedIdentity.status, "CANDIDATE_REJECTED");
  assert.match(malformedIdentity.reasons.join(";"), /explicit bounded identity/u);
});

test("rejects malformed actual cost values", () => {
  const pkg = buildV19PromotionPackage({ ...input(), actualCost: { value: 2, provenance: "NOT_EXPOSED" } });
  assert.equal(pkg.status, "CANDIDATE_REJECTED");
  assert.match(pkg.reasons.join(";"), /actualCost|cost/u);
});

test("rejects estimated cost when presented as actual usage", () => {
  const pkg = buildV19PromotionPackage({ ...input(), actualCost: { value: 2, provenance: "ESTIMATE" } });
  assert.equal(pkg.status, "CANDIDATE_REJECTED");
  assert.match(pkg.reasons.join(";"), /reliable measured provenance|cost/u);
});

test("rejects unknown measurement provenance values", () => {
  const pkg = buildV19PromotionPackage({
    ...input(),
    measurementProvenance: {
      context_bytes: "HACK",
      input_tokens: "HACK",
      output_tokens: "HACK",
      cached_tokens: "HACK",
      latency_ms: "HACK",
      actual_cost: "HACK",
    },
  });
  assert.equal(pkg.status, "CANDIDATE_REJECTED");
  assert.match(pkg.reasons.join(";"), /measurement provenance is invalid/u);
  assert.equal(validateV19PromotionPackage(pkg).valid, false);
});

test("rejects estimated provider token provenance", () => {
  const pkg = buildV19PromotionPackage({
    ...input(),
    measurementProvenance: {
      context_bytes: "ESTIMATE",
      input_tokens: "ESTIMATE",
      output_tokens: "NOT_EXPOSED",
      cached_tokens: "NOT_EXPOSED",
      latency_ms: "MEASURED",
      actual_cost: "NOT_EXPOSED",
    },
  });
  assert.equal(pkg.status, "CANDIDATE_REJECTED");
  assert.match(pkg.reasons.join(";"), /measurement provenance is invalid for input_tokens/u);
});

test("accepts measured actual cost without treating a proxy as billing", () => {
  const pkg = buildV19PromotionPackage({ ...input(), actualCost: { value: 0.12, provenance: "MEASURED" } });
  assert.equal(pkg.status, "READY_FOR_REVIEW");
  assert.equal(validateV19PromotionPackage(pkg).valid, true);
});

test("fails closed when required V1.9 evidence is deleted and the package hash is recomputed", () => {
  for (const field of ["actualCost", "minimumRepeats", "measurementProvenance", "criticalLimits"]) {
    const pkg = buildV19PromotionPackage(input()) as unknown as Record<string, unknown>;
    const evidence = pkg.v19 as Record<string, unknown>;
    delete evidence[field];
    recomputePackageHash(pkg);
    const result = validateV19PromotionPackage(pkg as never);
    assert.equal(result.valid, false, field);
  }
});
