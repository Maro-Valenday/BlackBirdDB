import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildPromotionPackage, validatePromotionPackage } from "../src/core/bae-v18-promotion.ts";

function completeInput(root: string) {
  const candidate = join(root, "candidate.mjs");
  writeFileSync(candidate, "export const result = 'PASS';\n", "utf8");
  const patchPath = join(root, "candidate.patch");
  writeFileSync(patchPath, "diff --git a/candidate.mjs b/candidate.mjs\n", "utf8");
  const patchSha = createHash("sha256").update("diff --git a/candidate.mjs b/candidate.mjs\n", "utf8").digest("hex");
  return {
    experimentId: "bae_exp_v18_fixture",
    hypothesis: "bounded context preserves quality while reducing repeated work",
    accepted: true,
    baseline: { recall: 1, actions: 10, prepared_utf8_bytes: 1000 },
    candidate: { recall: 1, actions: 8, prepared_utf8_bytes: 800 },
    heldOut: { recall: 1, actions: 8, prepared_utf8_bytes: 820 },
    regression: { quality: "PASS", safety: "PASS" },
    changedFiles: [{ path: candidate, role: "candidate" as const }],
    patch: { path: patchPath, sha256: patchSha },
    dependencies: ["node>=24"],
    safety: { status: "PASS" as const, findings: [] },
    productionCompatibility: { status: "PASS" as const, productionTouched: false, fingerprint: "prod-fp" },
    rollback: { status: "PASS" as const, instructions: "restore lab snapshot", beforeSha256: "b".repeat(64), restoredSha256: "b".repeat(64) },
    immutableFixtures: { fixtureSha256: "c".repeat(64), evaluatorSha256: "d".repeat(64) },
    independentReview: { verdict: "PASS" as const, reviewer: "final_analyzer", evidence: "independent read-only review" },
  };
}

test("promotion package is ready only after every independent gate", () => {
  const root = mkdtempSync(join(tmpdir(), "bae-v18-promotion-"));
  try {
    const pkg = buildPromotionPackage(completeInput(root));
    assert.equal(pkg.status, "READY_FOR_REVIEW");
    assert.equal(pkg.productionApply, "FORBIDDEN");
    assert.equal(pkg.productionMemoryWrite, "FORBIDDEN");
    assert.equal(pkg.gitCommit, "FORBIDDEN");
    assert.equal(validatePromotionPackage(pkg).valid, true);
    assert.match(pkg.changedFiles[0]!.sha256, /^[a-f0-9]{64}$/u);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("missing held-out evidence remains rejected and never becomes reviewable", () => {
  const root = mkdtempSync(join(tmpdir(), "bae-v18-promotion-"));
  try {
    const pkg = buildPromotionPackage({ ...completeInput(root), heldOut: null });
    assert.equal(pkg.status, "INCONCLUSIVE");
    assert.match(pkg.reasons.join(";"), /held-out/u);
    assert.equal(validatePromotionPackage(pkg).valid, false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("tampering with a package is detected by its content hash", () => {
  const root = mkdtempSync(join(tmpdir(), "bae-v18-promotion-"));
  try {
    const pkg = buildPromotionPackage(completeInput(root));
    const tampered = { ...pkg, candidate: { recall: 0.5 } };
    const result = validatePromotionPackage(tampered);
    assert.equal(result.valid, false);
    assert.match(result.reasons.join(";"), /SHA-256/u);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("unsafe production state blocks review even when experiment was accepted", () => {
  const root = mkdtempSync(join(tmpdir(), "bae-v18-promotion-"));
  try {
    const pkg = buildPromotionPackage({ ...completeInput(root), productionCompatibility: { status: "FAIL", productionTouched: true } });
    assert.equal(pkg.status, "CANDIDATE_REJECTED");
    assert.match(pkg.reasons.join(";"), /production/u);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("semantic validation rejects a mutated changed file even with a recomputed package hash", () => {
  const root = mkdtempSync(join(tmpdir(), "bae-v18-promotion-"));
  try {
    const pkg = buildPromotionPackage(completeInput(root));
    writeFileSync(join(root, "candidate.mjs"), "export const result = 'FAIL';\n", "utf8");
    const result = validatePromotionPackage(pkg);
    assert.equal(result.valid, false);
    assert.match(result.reasons.join(";"), /changed file SHA-256 mismatch/u);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("missing independent review evidence cannot be READY_FOR_REVIEW", () => {
  const root = mkdtempSync(join(tmpdir(), "bae-v18-promotion-"));
  try {
    const pkg = buildPromotionPackage({ ...completeInput(root), independentReview: { verdict: "PASS", reviewer: "", evidence: "" } });
    assert.equal(pkg.status, "INCONCLUSIVE");
    assert.equal(validatePromotionPackage(pkg).valid, false);
    assert.match(validatePromotionPackage(pkg).reasons.join(";"), /independent review evidence/u);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
