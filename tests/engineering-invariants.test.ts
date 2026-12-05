import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { test, type TestContext } from "node:test";

import {
  codebaseMapCachePath,
  findCodebaseSymbol,
  getCodebaseFile,
  refreshCodebaseMap,
} from "../src/core/codebase-map.ts";
import {
  getExperienceStats,
  openExperienceStore,
  prepareExperience,
  recordExperienceFeedback,
  searchExperience,
} from "../src/core/experience.ts";
import {
  ENGINEERING_INVARIANTS,
  ENGINEERING_INVARIANT_CONFLICT_POLICY,
  getEngineeringInvariant,
  listEngineeringInvariants,
} from "../src/core/engineering-invariants.ts";
import { getExperience } from "../src/core/experience.ts";
import { callTool, listTools, type ToolContext, type ToolResult } from "../src/mcp/tools.ts";
import { assertGeneratedArtifactCurrent } from "../scripts/generate-contract.ts";
import { openMigratedStore } from "./support/migrated-store.ts";
import { assertScenarioDbPathIsNotLive } from "./support/scenario-db-guard.ts";

const NOW = new Date("2026-10-19T12:00:00.000Z");

function tempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function noDatabaseContext(): ToolContext {
  return {
    db: () => { throw new Error("this tool must not open memory storage"); },
    sessionId: null,
    defaultProject: "engineering-invariants-tests",
    now: () => NOW,
    log: () => {},
  };
}

function errorCode(result: ToolResult): string {
  assert.equal(result.isError, true, result.content[0]?.text ?? "expected a tool refusal");
  return String((result.structuredContent as { error?: { code?: string } }).error?.code ?? "");
}

function experienceFixture(t: TestContext): { root: string; cache: string; sourcePath: string; source: string; store: ReturnType<typeof openExperienceStore> } {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-invariant-experience-"));
  const root = join(dir, "project");
  const cache = join(dir, "cache");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(cache, { recursive: true });
  const sourcePath = join(root, "src", "auth.ts");
  const source = "export function verifyUserKey(value: string): string {\n  return value.trim();\n}\n";
  writeFileSync(sourcePath, source, "utf8");
  writeFileSync(join(root, "src", "auth.test.ts"), 'import { verifyUserKey } from "./auth.js";\ntest("auth", () => verifyUserKey(" x ") === "x");\n', "utf8");
  writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module", devDependencies: { vitest: "1.0.0" } }), "utf8");
  assert.equal(refreshCodebaseMap(root, { cacheDir: cache, rebuild: true }).status, "PASS");
  const store = openExperienceStore({ path: join(dir, "experience.sqlite"), root });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 });
  });
  return { root, cache, sourcePath, source, store };
}

function experienceRecommendation(f: ReturnType<typeof experienceFixture>): { precedentId: string; recommendationId: string } {
  const result = searchExperience({ root: f.root, mapCacheDir: f.cache, project: "invariant-project", task: "bearer auth user key", symbol: "verifyUserKey", path: "src/auth.ts" }, f.store);
  const precedentId = String((result.candidates as Array<Record<string, unknown>>)[0]?.id);
  const prepared = prepareExperience({ id: precedentId, root: f.root, mapCacheDir: f.cache, project: "invariant-project", targetPath: "src/auth.ts", targetSymbol: "verifyUserKey" }, f.store);
  return { precedentId, recommendationId: String(prepared.recommendation_id) };
}

test("BBDB-EXPERIENCE-001: prepare is review-only and leaves source bytes unchanged", (t) => {
  const f = experienceFixture(t);
  const { precedentId } = experienceRecommendation(f);
  const before = readFileSync(f.sourcePath, "utf8");
  const prepared = prepareExperience({ id: precedentId, root: f.root, mapCacheDir: f.cache, project: "invariant-project", targetPath: "src/auth.ts", targetSymbol: "verifyUserKey" }, f.store);
  assert.equal(prepared.status, "READY_FOR_REVIEW");
  assert.equal((prepared.patch as Record<string, unknown>).automatic_application, false);
  assert.equal(readFileSync(f.sourcePath, "utf8"), before);
});

test("BBDB-EXPERIENCE-002: feedback cannot cross project scope", (t) => {
  const f = experienceFixture(t);
  const { precedentId, recommendationId } = experienceRecommendation(f);
  assert.throws(() => recordExperienceFeedback({ recommendationId, project: "other-project", reaction: "ACCEPTED_UNCHANGED", outcome: "TESTS_PASS", evidenceLevel: "caller_reported", sourceType: "test" }, f.store), (error: unknown) => (error as { code?: string }).code === "EXPERIENCE_SCOPE_MISMATCH");
  assert.throws(() => getExperience({ id: precedentId, project: "other-project" }, f.store), (error: unknown) => (error as { code?: string }).code === "EXPERIENCE_SCOPE_MISMATCH");
  assert.throws(() => getExperience({ id: recommendationId, project: "other-project" }, f.store), (error: unknown) => (error as { code?: string }).code === "EXPERIENCE_SCOPE_MISMATCH");
});

test("BBDB-EXPERIENCE-003: source mutation makes a recommendation stale", (t) => {
  const f = experienceFixture(t);
  const { precedentId } = experienceRecommendation(f);
  writeFileSync(f.sourcePath, `${f.source}// changed after search\n`, "utf8");
  assert.throws(() => prepareExperience({ id: precedentId, root: f.root, mapCacheDir: f.cache, project: "invariant-project", targetPath: "src/auth.ts", targetSymbol: "verifyUserKey" }, f.store), (error: unknown) => (error as { code?: string }).code === "STALE_SOURCE");
});

test("BBDB-EXPERIENCE-004: feedback preserves separate reaction outcome and caller evidence", (t) => {
  const f = experienceFixture(t);
  const { recommendationId } = experienceRecommendation(f);
  const result = recordExperienceFeedback({ recommendationId, project: "invariant-project", reaction: "ACCEPTED_MODIFIED", outcome: "UNVERIFIED", evidenceLevel: "caller_reported", sourceType: "model", sourceRef: "agent-1", evidence: "reported only" }, f.store);
  assert.equal(result.reaction, "ACCEPTED_MODIFIED");
  assert.equal(result.outcome, "UNVERIFIED");
  assert.equal((result.evidence as Record<string, unknown>).proof_promoted, false);
});

test("BBDB-EXPERIENCE-005: duplicate feedback is bounded and rating calculation is reproducible", (t) => {
  const f = experienceFixture(t);
  const { recommendationId } = experienceRecommendation(f);
  const input = { recommendationId, project: "invariant-project", reaction: "ACCEPTED_UNCHANGED", outcome: "TESTS_PASS", evidenceLevel: "caller_reported", sourceType: "test", sourceRef: "suite", evidenceKind: "test_run", evidence: "1 passed, 0 failed" } as const;
  const first = recordExperienceFeedback(input, f.store);
  const second = recordExperienceFeedback(input, f.store);
  assert.equal(second.status, "DUPLICATE");
  const rating = first.rating as Record<string, unknown>;
  assert.equal(rating.formula_version, "v3-smoothed-1");
  assert.ok(Number(rating.score_v3) >= 0 && Number(rating.score_v3) <= 1);
  assert.equal(getExperienceStats(f.store).feedback, 1);
});

test("BBDB-MCP-001: confirmed catalog is immutable, searchable, and refuses undeclared arguments", () => {
  const tool = listTools().find((item) => item.name === "engineering_invariants");
  assert.ok(tool);
  assert.equal((tool.inputSchema as { additionalProperties?: boolean }).additionalProperties, false);

  const context = noDatabaseContext();
  const first = callTool("engineering_invariants", { operation: "list", limit: 20 }, context);
  const second = callTool("engineering_invariants", { operation: "list", limit: 20 }, context);
  assert.equal(first.isError, undefined);
  assert.deepEqual(first.structuredContent, second.structuredContent);
  const listed = first.structuredContent as { authority: string; results: Array<{ id: string; status: string }> };
  assert.equal(listed.authority, ENGINEERING_INVARIANT_CONFLICT_POLICY);
  assert.deepEqual(listed.results.map((entry) => entry.id), ENGINEERING_INVARIANTS.map((entry) => entry.id));
  assert.ok(listed.results.every((entry) => entry.status === "CONFIRMED"));
  assert.equal(errorCode(callTool("engineering_invariants", { operation: "list", limit: 20, unadvertised: true }, context)), "ARG_UNKNOWN");
  assert.equal(errorCode(callTool("engineering_invariants", { operation: "get", id: "BBDB-UNKNOWN-001" }, context)), "ENGINEERING_INVARIANT_NOT_FOUND");
  assert.equal((callTool("engineering_invariants", { operation: "list", query: "passing evidence" }, context).structuredContent as { results: unknown[] }).results.length > 0, true);
  assert.ok(getEngineeringInvariant("bbdb-error-001"));
  assert.equal(listEngineeringInvariants("no matching invariant").length, 0);
});

test("BBDB-CONTRACT-001: current contract bytes pass and a controlled drift is named", (t) => {
  const dir = tempDir(t, "bbdb-invariant-contract-");
  const expectedPath = join(dir, "expected.json");
  const artifactPath = join(dir, "contract.json");
  const expected = "{\"version\":1}\n";
  writeFileSync(expectedPath, expected, "utf8");
  writeFileSync(artifactPath, expected, "utf8");
  assert.doesNotThrow(() => assertGeneratedArtifactCurrent(expected, readFileSync(artifactPath, "utf8"), "fixture/contract.json"));

  writeFileSync(artifactPath, "{\"version\":2}\n", "utf8");
  assert.throws(
    () => assertGeneratedArtifactCurrent(expected, readFileSync(artifactPath, "utf8"), "fixture/contract.json"),
    /BBDB-CONTRACT-001: fixture\/contract\.json is stale/u,
  );
});

test("BBDB-ERROR-001: only evidence-backed confirm verifies a fix and linked output includes the current rule", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-invariant-error-"));
  const store = openMigratedStore({ path: join(dir, "blackbird.db") });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 });
  });
  const context: ToolContext = {
    db: () => store.db,
    sessionId: null,
    defaultProject: "engineering-invariants-tests",
    now: () => NOW,
    log: () => {},
  };
  const created = callTool("error_memory", {
    operation: "save",
    state: "FIXED_UNVERIFIED",
    symptoms: ["invariant confirmation fixture"],
    fix: "Keep the confirming evidence attached.",
    invariant_refs: ["BBDB-ERROR-001"],
  }, context);
  assert.equal(created.isError, undefined);
  const recordId = String((created.structuredContent as { id: string }).id);
  const beforeInvalidCalls = Number(store.db.prepare("SELECT COUNT(*) AS count FROM records").get()?.count);

  assert.equal(errorCode(callTool("error_memory", {
    operation: "confirm", record_id: recordId, test_command: "node --test",
    test_result: "9 passed, 0 failed", evidence: "109 passed, 0 failed", evidence_kind: "test_run",
  }, context)), "ERROR_MEMORY_VERIFICATION_REQUIRED");
  assert.equal(errorCode(callTool("error_memory", { operation: "update", record_id: recordId, state: "VERIFIED" }, context)), "ERROR_MEMORY_TRANSITION_INVALID");
  assert.equal(errorCode(callTool("error_memory", {
    operation: "save", state: "OBSERVED", symptoms: ["bad link"], invariant_refs: ["BBDB-UNKNOWN-001"],
  }, context)), "ERROR_MEMORY_INVARIANT_REFERENCE_INVALID");
  assert.equal(Number(store.db.prepare("SELECT COUNT(*) AS count FROM records").get()?.count), beforeInvalidCalls);

  const confirmed = callTool("error_memory", {
    operation: "confirm", record_id: recordId, test_command: "node --test",
    test_result: "2 passed, 0 failed", evidence: "2 passed, 0 failed", evidence_kind: "test_run",
  }, context);
  assert.equal(confirmed.isError, undefined);
  const confirmedId = String((confirmed.structuredContent as { id: string }).id);
  const read = callTool("error_memory", { operation: "get", record_id: confirmedId }, context);
  assert.equal(read.isError, undefined);
  const view = read.structuredContent as {
    state: string;
    record_status: string;
    authoritative_invariants: Array<{ id: string; status: string; statement: string }>;
    error_memory: { invariant_refs: string[]; verification: { asserted_by: string; outcome: string } };
  };
  assert.equal(view.state, "VERIFIED");
  assert.equal(view.record_status, "UNPROVEN");
  assert.deepEqual(view.error_memory.invariant_refs, ["BBDB-ERROR-001"]);
  assert.equal(view.error_memory.verification.asserted_by, "caller");
  assert.equal(view.error_memory.verification.outcome, "passed");
  assert.equal(view.authoritative_invariants[0]?.id, "BBDB-ERROR-001");
  assert.equal(view.authoritative_invariants[0]?.status, "CONFIRMED");

  const searched = callTool("error_memory", {
    operation: "search", query: "invariant confirmation fixture", scope: "project", limit: 5,
  }, context);
  assert.equal(searched.isError, undefined);
  const searchResults = (searched.structuredContent as {
    results: Array<{
      id: string;
      why_matched: { fields: string[] };
      authoritative_invariants: Array<{ id: string; status: string }>;
    }>;
  }).results;
  const searchHit = searchResults.find((entry) => entry.id === confirmedId);
  assert.ok(searchHit, "search should return the Error Memory record linked to the invariant");
  assert.ok(searchHit.why_matched.fields.includes("symptoms"));
  assert.equal(searchHit.authoritative_invariants[0]?.id, "BBDB-ERROR-001");
  assert.equal(searchHit.authoritative_invariants[0]?.status, "CONFIRMED");
});

test("BBDB-CODEBASE-001: explicit project root and containment checks work on a temporary repository", (t) => {
  const dir = tempDir(t, "bbdb-invariant-codebase-");
  const root = join(dir, "project");
  const cache = join(dir, "cache");
  const outside = join(dir, "outside.ts");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "entry.ts"), "export function InvariantFixtureEntry() { return true; }\n", "utf8");
  writeFileSync(outside, "export function OutsideInvariantSentinel() { return true; }\n", "utf8");
  let symlinkCreated = false;
  try {
    symlinkSync(outside, join(root, "src", "linked.ts"), "file");
    symlinkCreated = true;
  } catch {
    // The existing codebase-map suite separately reports unsupported symlink creation as skipped.
  }
  const cachePath = codebaseMapCachePath(root, cache);
  assert.equal(relative(root, cachePath).startsWith(`..${sep}`), true);
  assert.equal(refreshCodebaseMap(root, { cacheDir: cache, now: NOW }).status, "PASS");
  const found = findCodebaseSymbol(root, "InvariantFixtureEntry", { cacheDir: cache }) as { results: Array<{ path: string }> };
  assert.equal(found.results[0]?.path, "src/entry.ts");
  if (symlinkCreated) {
    const linked = findCodebaseSymbol(root, "OutsideInvariantSentinel", { cacheDir: cache }) as { results: unknown[] };
    assert.equal(linked.results.length, 0);
  }

  const context = noDatabaseContext();
  const previousRoot = process.env.BBDB_CODEBASE_ROOT;
  delete process.env.BBDB_CODEBASE_ROOT;
  t.after(() => {
    if (previousRoot === undefined) delete process.env.BBDB_CODEBASE_ROOT;
    else process.env.BBDB_CODEBASE_ROOT = previousRoot;
  });
  assert.equal(errorCode(callTool("codebase_map", { operation: "stats" }, context)), "CODEBASE_ROOT_REQUIRED");
  assert.equal(errorCode(callTool("codebase_map", { operation: "refresh", root: "." }, context)), "CODEBASE_ROOT_INVALID");
  assert.throws(() => getCodebaseFile(root, "../outside.ts", { cacheDir: cache }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "CODEBASE_PATH_INVALID");
    return true;
  });
});

test("BBDB-TEST-DB-001: temporary paths pass and a designated live path is rejected without opening it", (t) => {
  const dir = tempDir(t, "bbdb-invariant-db-guard-");
  const livePath = join(dir, "designated-live.db");
  const tempPath = join(dir, "test-fixture.db");
  assert.doesNotThrow(() => assertScenarioDbPathIsNotLive(tempPath, livePath));
  assert.throws(() => assertScenarioDbPathIsNotLive(livePath, livePath), /BBDB-TEST-DB-001/u);
});
