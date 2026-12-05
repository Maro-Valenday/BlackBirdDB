import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  getExperience,
  getExperienceStats,
  openExperienceStore,
  prepareExperience,
  recordExperienceFeedback,
  seedGlobalExperiencePrecedent,
  searchExperience,
  type ExperienceStore,
} from "../src/core/experience.ts";
import { refreshCodebaseMap } from "../src/core/codebase-map.ts";

interface Fixture {
  root: string;
  cache: string;
  dbPath: string;
  sourceBefore: string;
  store: ExperienceStore;
  cleanup(): void;
}

function fixture(label: string): Fixture {
  const base = mkdtempSync(join(tmpdir(), `bbdb-experience-${label}-`));
  const root = join(base, "project");
  const cache = join(base, "cache");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(cache, { recursive: true });
  const sourceBefore = [
    "/** Resolve bearer auth user keys deterministically. */",
    "export function verifyUserKey(value: string): string {",
    "  return value.trim();",
    "}",
    "",
  ].join("\n");
  writeFileSync(join(root, "src", "auth.ts"), sourceBefore, "utf8");
  writeFileSync(join(root, "src", "auth.test.ts"), [
    'import { verifyUserKey } from "./auth.js";',
    "test(\"bearer key\", () => verifyUserKey(\" key \") === \"key\");",
    "",
  ].join("\n"), "utf8");
  writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module", devDependencies: { vitest: "1.0.0" } }), "utf8");
  const refreshed = refreshCodebaseMap(root, { cacheDir: cache, rebuild: true });
  assert.equal(refreshed.status, "PASS");
  const dbPath = join(base, "experience.sqlite");
  const store = openExperienceStore({ path: dbPath, root });
  return {
    root, cache, dbPath, sourceBefore, store,
    cleanup(): void { store.close(); rmSync(base, { recursive: true, force: true }); },
  };
}

test("V1 searches current Codebase Map precedents with explainable static features", () => {
  const f = fixture("search");
  try {
    const result = searchExperience({
      root: f.root, mapCacheDir: f.cache, project: "experience-project", task: "fix bearer auth user key", path: "src/auth.ts", symbol: "verifyUserKey", changeType: "authentication", now: new Date("2026-10-20T00:00:00.000Z"),
    }, f.store);
    assert.equal(result.status, "OK");
    const candidates = result.candidates as Array<Record<string, unknown>>;
    assert.ok(candidates.length >= 1 && candidates.length <= 3);
    assert.equal((candidates[0]?.source as Record<string, unknown>).path, "src/auth.ts");
    assert.equal((candidates[0]?.source as Record<string, unknown>).symbol, "verifyUserKey");
    assert.ok(Array.isArray(candidates[0]?.matched_features));
    assert.ok(Array.isArray(candidates[0]?.related_tests));
    assert.equal((result.freshness_check as Record<string, unknown>).freshness, "current_at_check");
  } finally { f.cleanup(); }
});

test("V1 ordering is stable across independent temporary roots", () => {
  const first = fixture("stable-order-a");
  const second = fixture("stable-order-b");
  const addTieCandidates = (root: string, cache: string): void => {
    writeFileSync(join(root, "src", "alpha.ts"), [
      "/** Validate bearer tokens using an adapter. */",
      "export function validateToken(value: string): string {",
      "  return value.trim();",
      "}",
      "",
    ].join("\n"), "utf8");
    writeFileSync(join(root, "src", "beta.ts"), [
      "/** Validate bearer tokens using an adapter. */",
      "export function validateToken(value: string): string {",
      "  return value.trim();",
      "}",
      "",
    ].join("\n"), "utf8");
    assert.equal(refreshCodebaseMap(root, { cacheDir: cache, rebuild: true }).status, "PASS");
  };
  try {
    addTieCandidates(first.root, first.cache);
    addTieCandidates(second.root, second.cache);
    const search = (root: string, cache: string, store: ExperienceStore): string[] => {
      const result = searchExperience({ root, mapCacheDir: cache, project: "stable-order-project", task: "validate bearer token adapter", symbol: "validateToken" }, store);
      return (result.candidates as Array<Record<string, unknown>>).map((candidate) => String((candidate.source as Record<string, unknown>).path));
    };
    const firstOrder = search(first.root, first.cache, first.store);
    const secondOrder = search(second.root, second.cache, second.store);
    assert.deepEqual(firstOrder, secondOrder);
    assert.equal(firstOrder[0], "src/alpha.ts");
  } finally {
    first.cleanup();
    second.cleanup();
  }
});

test("V1 rejects incompatible framework context and keeps project precedents ahead of global transfer", () => {
  const f = fixture("compatibility");
  try {
    const incompatible = searchExperience({
      root: f.root, mapCacheDir: f.cache, project: "experience-project", task: "bearer auth", symbol: "verifyUserKey", framework: "react",
    }, f.store);
    assert.equal(incompatible.status, "NO_MATCH");
    assert.deepEqual(incompatible.candidates, []);

    const globalId = seedGlobalExperiencePrecedent(f.store.db, {
      id: "exp_global_bearer_auth_transfer",
      title: "bearer auth user key transfer",
      summary: "A lower-confidence global transfer reference.",
      sourcePath: "external/auth.ts",
      symbol: "verifyUserKey",
      framework: "vitest",
      now: new Date("2026-10-20T00:00:00.000Z"),
    });
    const result = searchExperience({ root: f.root, mapCacheDir: f.cache, project: "experience-project", task: "bearer auth user key", symbol: "verifyUserKey" }, f.store);
    const resultCandidates = result.candidates as Array<Record<string, unknown>>;
    assert.equal(resultCandidates[0]?.scope, "project");
    assert.ok(resultCandidates.some((candidate) => candidate.id === globalId));
  } finally { f.cleanup(); }
});

test("V1 fails closed when an explicit framework has no detected project signal", () => {
  const f = fixture("unknown-framework");
  try {
    writeFileSync(join(f.root, "package.json"), JSON.stringify({ type: "module" }), "utf8");
    const refreshed = refreshCodebaseMap(f.root, { cacheDir: f.cache, rebuild: true });
    assert.equal(refreshed.status, "PASS");
    const result = searchExperience({ root: f.root, mapCacheDir: f.cache, project: "experience-project", task: "bearer auth", symbol: "verifyUserKey", framework: "react" }, f.store);
    assert.equal(result.status, "NO_MATCH");
    assert.deepEqual(result.candidates, []);
  } finally { f.cleanup(); }
});

test("experience storage containment resolves junction aliases", (t) => {
  const f = fixture("junction-guard");
  const alias = join(f.root, "..", "project-alias");
  try {
    symlinkSync(f.root, alias, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    f.cleanup();
    t.skip(`directory links are unavailable in this environment: ${String(error)}`);
    return;
  }
  try {
    assert.throws(
      () => openExperienceStore({ path: join(f.root, "experience-inside.sqlite"), root: alias }),
      (error: unknown) => (error as { code?: string }).code === "EXPERIENCE_DB_IN_PROJECT",
    );
  } finally { f.cleanup(); }
});

test("experience store refuses the configured primary BBDB path", () => {
  const f = fixture("primary-db");
  const primary = join(f.root, "..", "primary.sqlite");
  try {
    assert.throws(
      () => openExperienceStore({ path: primary, root: f.root, env: { BLACKBIRD_DB: primary }, cwd: f.root }),
      (error: unknown) => (error as { code?: string }).code === "EXPERIENCE_DB_PRIMARY_FORBIDDEN",
    );
    assert.equal(existsSync(primary), false);
  } finally { f.cleanup(); }
});

test("experience store refuses a hard-link alias of the configured primary even when allowPrimary is enabled", () => {
  const f = fixture("primary-hard-link");
  const primary = join(f.root, "..", "primary.sqlite");
  const alias = join(f.root, "..", "primary-alias.sqlite");
  try {
    writeFileSync(primary, "primary-placeholder", "utf8");
    linkSync(primary, alias);
    assert.throws(
      () => openExperienceStore({ path: alias, root: f.root, env: { BLACKBIRD_DB: primary }, cwd: f.root, allowPrimary: true }),
      (error: unknown) => (error as { code?: string }).code === "EXPERIENCE_DB_PRIMARY_FORBIDDEN",
    );
  } finally { f.cleanup(); }
});

test("get enforces project scope and global seed cannot overwrite a project id", () => {
  const f = fixture("scope-read");
  try {
    const result = searchExperience({ root: f.root, mapCacheDir: f.cache, project: "project-a", task: "bearer auth", symbol: "verifyUserKey" }, f.store);
    const precedentId = String((result.candidates as Array<Record<string, unknown>>)[0]?.id);
    const prepared = prepareExperience({ id: precedentId, root: f.root, mapCacheDir: f.cache, project: "project-a", targetPath: "src/auth.ts", targetSymbol: "verifyUserKey" }, f.store);
    const recommendationId = String(prepared.recommendation_id);
    assert.throws(() => getExperience({ id: precedentId, project: "project-b" }, f.store), (error: unknown) => (error as { code?: string }).code === "EXPERIENCE_SCOPE_MISMATCH");
    assert.throws(() => getExperience({ id: recommendationId, project: "project-b" }, f.store), (error: unknown) => (error as { code?: string }).code === "EXPERIENCE_SCOPE_MISMATCH");
    assert.throws(() => getExperience({ id: precedentId }, f.store), (error: unknown) => (error as { code?: string }).code === "EXPERIENCE_PROJECT_REQUIRED");
    assert.throws(() => seedGlobalExperiencePrecedent(f.store.db, { id: precedentId, title: "collision", summary: "collision", sourcePath: "other.ts" }), (error: unknown) => (error as { code?: string }).code === "EXPERIENCE_ID_CONFLICT");
  } finally { f.cleanup(); }
});

test("V2 prepares a review-only patch and refuses stale source", () => {
  const f = fixture("prepare");
  try {
    const result = searchExperience({ root: f.root, mapCacheDir: f.cache, project: "experience-project", task: "bearer auth", symbol: "verifyUserKey", now: new Date("2026-10-20T00:00:00.000Z") }, f.store);
    const id = (result.candidates as Array<Record<string, unknown>>)[0]?.id as string;
    assert.ok(id);
    const before = readFileSync(join(f.root, "src", "auth.ts"), "utf8");
    const prepared = prepareExperience({ id, root: f.root, mapCacheDir: f.cache, project: "experience-project", task: "bearer auth", targetPath: "src/auth.ts", targetSymbol: "verifyUserKey", now: new Date("2026-10-20T00:01:00.000Z") }, f.store);
    assert.equal(prepared.status, "READY_FOR_REVIEW");
    assert.equal(readFileSync(join(f.root, "src", "auth.ts"), "utf8"), before);
    const patch = prepared.patch as Record<string, unknown>;
    assert.equal(patch.automatic_application, false);
    assert.match(String(patch.diff), /^--- a\/src\/auth\.ts/m);
    writeFileSync(join(f.root, "src", "auth.ts"), `${before}// unrelated edit\n`, "utf8");
    const stale = prepareExperience({ id, root: f.root, mapCacheDir: f.cache, project: "experience-project", targetPath: "src/auth.ts", targetSymbol: "verifyUserKey" }, f.store);
    assert.fail(`expected stale source refusal, received ${JSON.stringify(stale)}`);
  } catch (error) {
    assert.equal((error as { code?: string }).code, "STALE_SOURCE");
  } finally { f.cleanup(); }
});

test("V2 redacts secrets and refuses oversized diffs", () => {
  const f = fixture("patch-safety");
  try {
    const result = searchExperience({ root: f.root, mapCacheDir: f.cache, project: "experience-project", task: "bearer auth", path: "src/auth.ts", symbol: "verifyUserKey" }, f.store);
    const precedentId = String((result.candidates as Array<Record<string, unknown>>)[0]?.id);
    const targetPath = join(f.root, "src", "target.ts");
    writeFileSync(targetPath, `export function verifyUserKey(value: string): string {\n  return "${"x".repeat(13000)}";\n}\n`, "utf8");
    assert.equal(refreshCodebaseMap(f.root, { cacheDir: f.cache }).status, "PASS");
    const oversized = prepareExperience({ id: precedentId, root: f.root, mapCacheDir: f.cache, project: "experience-project", targetPath: "src/target.ts", targetSymbol: "verifyUserKey" }, f.store);
    assert.equal(oversized.status, "NO_SAFE_TEMPLATE");
    assert.match(String(oversized.reason), /maximum safe patch size/i);
    assert.equal(readFileSync(targetPath, "utf8").includes("CANARY_SECRET"), false);

    const secretSource = f.sourceBefore.replace("return value.trim();", 'return "token=CANARY_SECRET";');
    writeFileSync(join(f.root, "src", "secret-target.ts"), secretSource, "utf8");
    assert.equal(refreshCodebaseMap(f.root, { cacheDir: f.cache, rebuild: true }).status, "PASS");
    const redacted = prepareExperience({ id: precedentId, root: f.root, mapCacheDir: f.cache, project: "experience-project", targetPath: "src/secret-target.ts", targetSymbol: "verifyUserKey" }, f.store);
    assert.equal(redacted.status, "NO_SAFE_TEMPLATE");
    assert.match(String(redacted.reason), /credential-like|hashes inconsistent/i);
    assert.equal(JSON.stringify(redacted).includes("CANARY_SECRET"), false);
  } finally { f.cleanup(); }
});

test("V3 keeps feedback provenance, deduplicates repeats, and uses bounded deterministic smoothing", () => {
  const f = fixture("feedback");
  try {
    const result = searchExperience({ root: f.root, mapCacheDir: f.cache, project: "experience-project", task: "bearer auth", symbol: "verifyUserKey" }, f.store);
    const precedentId = (result.candidates as Array<Record<string, unknown>>)[0]?.id as string;
    const prepared = prepareExperience({ id: precedentId, root: f.root, mapCacheDir: f.cache, project: "experience-project", targetPath: "src/auth.ts", targetSymbol: "verifyUserKey" }, f.store);
    const recommendationId = String(prepared.recommendation_id);
    const input = { recommendationId, project: "experience-project", reaction: "ACCEPTED_UNCHANGED", outcome: "TESTS_PASS", evidenceLevel: "caller_reported", sourceType: "test", sourceRef: "local-suite", evidenceKind: "test_run", evidence: "1 passed, 0 failed" } as const;
    const first = recordExperienceFeedback(input, f.store);
    assert.equal(first.status, "RECORDED");
    assert.equal((first.evidence as Record<string, unknown>).proof_promoted, false);
    const duplicate = recordExperienceFeedback(input, f.store);
    assert.equal(duplicate.status, "DUPLICATE");
    const failed = recordExperienceFeedback({
      ...input,
      reaction: "REJECTED",
      outcome: "TESTS_FAIL",
      evidenceLevel: "registered_source",
      sourceRef: "ci-failure",
      evidence: "0 passed, 1 failed",
      failureReason: "fixture failure control",
    }, f.store);
    assert.equal(failed.status, "RECORDED");
    assert.equal(failed.outcome, "TESTS_FAIL");
    const persistedFailure = f.store.db.prepare("SELECT outcome FROM experience_feedback WHERE id=?").get(failed.feedback_id) as { outcome?: string } | undefined;
    assert.equal(persistedFailure?.outcome, "TESTS_FAIL");
    assert.equal(Number((failed.rating as Record<string, unknown>).fail_weight), 0.75);
    const rating = first.rating as Record<string, unknown>;
    assert.equal(rating.formula_version, "v3-smoothed-1");
    assert.ok(Number(rating.score_v3) >= 0 && Number(rating.score_v3) <= 1);
    const stats = getExperienceStats(f.store);
    assert.equal(stats.feedback, 2);
    const got = getExperience({ id: precedentId, root: f.root, project: "experience-project", mapCacheDir: f.cache }, f.store);
    assert.equal(got.freshness, "current");
  } finally { f.cleanup(); }
});

test("V2 refuses undeclared slot values and exposes bounded storage limits", () => {
  const f = fixture("slots");
  try {
    const result = searchExperience({ root: f.root, mapCacheDir: f.cache, project: "experience-project", task: "bearer auth", symbol: "verifyUserKey" }, f.store);
    const precedentId = (result.candidates as Array<Record<string, unknown>>)[0]?.id as string;
    const prepared = prepareExperience({ id: precedentId, root: f.root, mapCacheDir: f.cache, project: "experience-project", targetPath: "src/auth.ts", targetSymbol: "verifyUserKey", slotValues: { undeclared: "value" } }, f.store);
    assert.equal(prepared.status, "NO_SAFE_TEMPLATE");
    assert.match(String(prepared.reason), /no slots|Unknown slot|not applicable/i);
    const stats = getExperienceStats(f.store);
    assert.deepEqual(stats.row_limits, {
      experience_precedents: 2048,
      experience_recommendations: 4096,
      experience_feedback: 8192,
      experience_rating_history: 16384,
    });
  } finally { f.cleanup(); }
});
