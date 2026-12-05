import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";

export const PROMOTION_STATUSES = ["READY_FOR_REVIEW", "CANDIDATE_REJECTED", "INCONCLUSIVE", "BLOCKED"] as const;
export type PromotionStatus = (typeof PROMOTION_STATUSES)[number];

export interface PromotionFileInput {
  path: string;
  sha256?: string;
  role?: "candidate" | "test" | "fixture" | "report" | "other";
}

export interface PromotionFile {
  path: string;
  sha256: string;
  role: string;
  bytes: number | null;
}

export interface PromotionEvidence {
  experimentId: string;
  hypothesis: string;
  baseline: Record<string, unknown>;
  candidate: Record<string, unknown>;
  heldOut: Record<string, unknown> | null;
  regression: Record<string, unknown> | null;
  changedFiles: PromotionFile[];
  patch: { path: string; sha256: string } | null;
  dependencies: string[];
  safety: { status: "PASS" | "FAIL" | "NOT_MEASURED"; findings: string[] };
  productionCompatibility: { status: "PASS" | "FAIL" | "NOT_MEASURED"; productionTouched: boolean; fingerprint?: string };
  rollback: { status: "PASS" | "FAIL" | "NOT_MEASURED"; instructions: string; beforeSha256?: string; restoredSha256?: string };
  immutableFixtures: { fixtureSha256: string; evaluatorSha256: string } | null;
  independentReview: { verdict: "PASS" | "NO_PASS" | "NOT_MEASURED"; reviewer: string; evidence: string };
}

export interface PromotionPackage extends PromotionEvidence {
  accepted: boolean;
  status: PromotionStatus;
  packageSha256: string;
  reasons: string[];
  productionApply: "FORBIDDEN";
  productionMemoryWrite: "FORBIDDEN";
  gitCommit: "FORBIDDEN";
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
}

function sha(value: string): string { return createHash("sha256").update(value, "utf8").digest("hex"); }
function text(value: unknown, field: string, max = 4_000): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > max) throw new Error(`${field} must be a bounded non-empty string`);
  return value.trim();
}
function object(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field} must be an object`);
  return value as Record<string, unknown>;
}

function validDigest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

function nonEmptyRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value as Record<string, unknown>).length > 0;
}

function semanticReasons(pkg: PromotionPackage): string[] {
  const reasons: string[] = [];
  if (pkg.accepted !== true) reasons.push("experiment was not accepted by the independent evaluator");
  if (!nonEmptyRecord(pkg.baseline) || !nonEmptyRecord(pkg.candidate)) reasons.push("baseline and candidate evidence must be non-empty objects");
  if (pkg.heldOut === null || !nonEmptyRecord(pkg.heldOut)) reasons.push("held-out result is missing or empty");
  if (pkg.regression === null || !nonEmptyRecord(pkg.regression)) reasons.push("regression result is missing or empty");
  if (pkg.safety.status !== "PASS") reasons.push(`safety assessment is ${pkg.safety.status}`);
  if (pkg.productionCompatibility.status !== "PASS" || pkg.productionCompatibility.productionTouched || !textValue(pkg.productionCompatibility.fingerprint)) reasons.push("production compatibility gate did not prove an untouched production state");
  if (pkg.rollback.status !== "PASS") reasons.push(`rollback proof is ${pkg.rollback.status}`);
  if (!validDigest(pkg.rollback.beforeSha256) || !validDigest(pkg.rollback.restoredSha256) || pkg.rollback.beforeSha256 !== pkg.rollback.restoredSha256) reasons.push("rollback proof hashes are missing or do not match");
  if (pkg.patch === null || !validDigest(pkg.patch.sha256) || !textValue(pkg.patch.path)) {
    reasons.push("reproducible patch artifact is missing or invalid");
  } else if (!existsSync(pkg.patch.path)) {
    reasons.push("reproducible patch artifact does not exist");
  } else if (createHash("sha256").update(readFileSync(pkg.patch.path)).digest("hex") !== pkg.patch.sha256) {
    reasons.push("reproducible patch artifact SHA-256 mismatch");
  }
  if (pkg.immutableFixtures === null || !validDigest(pkg.immutableFixtures.fixtureSha256) || !validDigest(pkg.immutableFixtures.evaluatorSha256)) reasons.push("immutable fixture/evaluator hashes are missing or invalid");
  if (pkg.independentReview.verdict !== "PASS" || !textValue(pkg.independentReview.reviewer) || !textValue(pkg.independentReview.evidence)) reasons.push("independent review evidence is missing or not PASS");
  for (const file of pkg.changedFiles) {
    if (!validDigest(file.sha256)) reasons.push(`changed file has invalid SHA-256: ${file.path}`);
    if (existsSync(file.path)) {
      const actual = createHash("sha256").update(readFileSync(file.path)).digest("hex");
      if (actual !== file.sha256) reasons.push(`changed file SHA-256 mismatch: ${file.path}`);
    }
  }
  return reasons;
}

function textValue(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function hashPromotionFile(input: PromotionFileInput): PromotionFile {
  const path = text(input.path, "changedFiles.path", 1_000);
  const role = input.role ?? "other";
  if (input.sha256 !== undefined) {
    const digest = text(input.sha256, "changedFiles.sha256", 128).toLowerCase();
    if (!/^[a-f0-9]{64}$/u.test(digest)) throw new Error("changedFiles.sha256 must be a SHA-256 digest");
    return { path, sha256: digest, role, bytes: null };
  }
  let content: Buffer;
  try { content = readFileSync(path); }
  catch (error) { throw new Error(`cannot hash changed file ${path}: ${error instanceof Error ? error.message : String(error)}`); }
  let bytes: number | null = content.byteLength;
  try { bytes = statSync(path).size; } catch { /* retain content length */ }
  return { path, sha256: createHash("sha256").update(content).digest("hex"), role, bytes };
}

function normalizeFiles(value: unknown): PromotionFile[] {
  if (!Array.isArray(value) || value.length > 128) throw new Error("changedFiles must be an array of at most 128 files");
  const files = value.map((item) => hashPromotionFile(object(item, "changedFiles[]") as PromotionFileInput));
  const seen = new Set<string>();
  for (const file of files) {
    const key = file.path.replace(/\\/gu, "/").toLowerCase();
    if (seen.has(key)) throw new Error(`duplicate changed file ${file.path}`);
    seen.add(key);
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

function buildReasons(input: PromotionEvidence & { accepted: boolean }): string[] {
  const reasons: string[] = [];
  if (!input.accepted) reasons.push("experiment was not accepted by the independent evaluator");
  if (!nonEmptyRecord(input.heldOut)) reasons.push("held-out result is missing or empty");
  if (!nonEmptyRecord(input.regression)) reasons.push("regression result is missing or empty");
  if (input.safety.status !== "PASS") reasons.push(`safety assessment is ${input.safety.status}`);
  if (input.productionCompatibility.status !== "PASS" || input.productionCompatibility.productionTouched || !textValue(input.productionCompatibility.fingerprint)) reasons.push("production compatibility gate did not prove an untouched production state");
  if (input.rollback.status !== "PASS") reasons.push(`rollback proof is ${input.rollback.status}`);
  if (!validDigest(input.rollback.beforeSha256) || !validDigest(input.rollback.restoredSha256) || input.rollback.beforeSha256 !== input.rollback.restoredSha256) reasons.push("rollback proof hashes are missing or do not match");
  if (input.patch === null || !validDigest(input.patch.sha256) || !textValue(input.patch.path)) reasons.push("reproducible patch artifact is missing or invalid");
  else if (!existsSync(input.patch.path)) reasons.push("reproducible patch artifact does not exist");
  else if (createHash("sha256").update(readFileSync(input.patch.path)).digest("hex") !== input.patch.sha256) reasons.push("reproducible patch artifact SHA-256 mismatch");
  if (input.immutableFixtures === null || !validDigest(input.immutableFixtures.fixtureSha256) || !validDigest(input.immutableFixtures.evaluatorSha256)) reasons.push("immutable fixture/evaluator hashes are missing or invalid");
  if (input.independentReview.verdict !== "PASS" || !textValue(input.independentReview.reviewer) || !textValue(input.independentReview.evidence)) reasons.push("independent review evidence is missing or not PASS");
  for (const file of input.changedFiles) {
    if (!validDigest(file.sha256)) reasons.push(`changed file has invalid SHA-256: ${file.path}`);
    else if (existsSync(file.path) && createHash("sha256").update(readFileSync(file.path)).digest("hex") !== file.sha256) reasons.push(`changed file SHA-256 mismatch: ${file.path}`);
  }
  return reasons;
}

export function buildPromotionPackage(input: {
  experimentId: string;
  hypothesis: string;
  accepted: boolean;
  baseline: Record<string, unknown>;
  candidate: Record<string, unknown>;
  heldOut?: Record<string, unknown> | null;
  regression?: Record<string, unknown> | null;
  changedFiles: PromotionFileInput[];
  patch?: { path: string; sha256: string } | null;
  dependencies?: string[];
  safety?: PromotionEvidence["safety"];
  productionCompatibility?: PromotionEvidence["productionCompatibility"];
  rollback?: PromotionEvidence["rollback"];
  immutableFixtures?: PromotionEvidence["immutableFixtures"];
  independentReview?: PromotionEvidence["independentReview"];
}): PromotionPackage {
  const evidence: PromotionEvidence = {
    experimentId: text(input.experimentId, "experimentId", 200),
    hypothesis: text(input.hypothesis, "hypothesis"),
    baseline: object(input.baseline, "baseline"),
    candidate: object(input.candidate, "candidate"),
    heldOut: input.heldOut === undefined || input.heldOut === null ? null : object(input.heldOut, "heldOut"),
    regression: input.regression === undefined || input.regression === null ? null : object(input.regression, "regression"),
    changedFiles: normalizeFiles(input.changedFiles),
    patch: input.patch === undefined || input.patch === null ? null : { path: text(input.patch.path, "patch.path", 1_000), sha256: text(input.patch.sha256, "patch.sha256", 128).toLowerCase() },
    dependencies: [...new Set((input.dependencies ?? []).map((item) => text(item, "dependencies[]", 300)))].sort(),
    safety: input.safety ?? { status: "NOT_MEASURED", findings: [] },
    productionCompatibility: input.productionCompatibility ?? { status: "NOT_MEASURED", productionTouched: false },
    rollback: input.rollback ?? { status: "NOT_MEASURED", instructions: "Restore the recorded lab snapshot and verify its SHA-256." },
    immutableFixtures: input.immutableFixtures ?? null,
    independentReview: input.independentReview ?? { verdict: "NOT_MEASURED", reviewer: "NOT_MEASURED", evidence: "" },
  };
  const reasons = buildReasons({ ...evidence, accepted: input.accepted });
  const hardReject = !input.accepted || evidence.safety.status === "FAIL" || evidence.productionCompatibility.status === "FAIL" || evidence.productionCompatibility.productionTouched;
  const status: PromotionStatus = reasons.length === 0 ? "READY_FOR_REVIEW" : hardReject ? "CANDIDATE_REJECTED" : "INCONCLUSIVE";
  const body = { ...evidence, status, reasons, accepted: input.accepted, productionApply: "FORBIDDEN", productionMemoryWrite: "FORBIDDEN", gitCommit: "FORBIDDEN" };
  return { ...body, packageSha256: sha(canonical(body)) };
}

export function validatePromotionPackage(pkg: PromotionPackage): { status: PromotionStatus; valid: boolean; reasons: string[]; packageSha256: string } {
  const { packageSha256, ...body } = pkg;
  const reasons = [...new Set([...pkg.reasons, ...semanticReasons(pkg)])];
  const actual = sha(canonical(body));
  if (actual !== packageSha256) reasons.push("package SHA-256 does not match its content");
  if (pkg.productionApply !== "FORBIDDEN" || pkg.productionMemoryWrite !== "FORBIDDEN" || pkg.gitCommit !== "FORBIDDEN") reasons.push("promotion package contains an unsafe side-effect policy");
  if (pkg.status === "READY_FOR_REVIEW" && reasons.length > 0) reasons.push("READY_FOR_REVIEW package fails independent semantic validation");
  const valid = reasons.length === 0 && pkg.status === "READY_FOR_REVIEW";
  return { status: valid ? "READY_FOR_REVIEW" : pkg.status, valid, reasons, packageSha256: actual };
}
