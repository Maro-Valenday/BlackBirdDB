import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { getRecord, saveRecord } from "../src/core/records.ts";
import { CODEBASE_MAP_ANALYZER_VERSION, refreshCodebaseMap } from "../src/core/codebase-map.ts";
import { readLifecycle } from "../src/core/lifecycle.ts";
import { retrieve } from "../src/core/retrieval.ts";
import { callTool, listTools } from "../src/mcp/tools.ts";
import type { ToolContext, ToolResult } from "../src/mcp/tools.ts";
import { openMigratedStore } from "./support/migrated-store.ts";

const PROJECT = "error-memory-fixture";
const NOW = new Date("2026-10-19T12:00:00.000Z");

function fixture(t: TestContext, label: string) {
  const dir = mkdtempSync(join(tmpdir(), `bbdb-error-memory-${label}-`));
  const path = join(dir, "blackbird.db");
  const store = openMigratedStore({ path });
  const fx = { dir, path, store };
  t.after(() => {
    fx.store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return fx;
}

function invoke(db: Parameters<ToolContext["db"]>[0] extends never ? never : ReturnType<ToolContext["db"]>, operation: string, args: Record<string, unknown> = {}, project = PROJECT): ToolResult {
  const context: ToolContext = {
    db: () => db,
    sessionId: null,
    defaultProject: project,
    now: () => NOW,
    telemetry: () => {},
    log: () => {},
  };
  return callTool("error_memory", { operation, ...args }, context);
}

function payload(result: ToolResult): Record<string, unknown> {
  assert.equal(result.isError, undefined, result.content[0]?.text ?? "unexpected error");
  assert.ok(result.structuredContent && typeof result.structuredContent === "object");
  return result.structuredContent as Record<string, unknown>;
}

function errorCode(result: ToolResult): string {
  assert.equal(result.isError, true, JSON.stringify(result.structuredContent));
  const data = result.structuredContent as { error?: { code?: string } };
  assert.ok(data.error?.code);
  return data.error.code;
}

function save(db: ReturnType<ToolContext["db"]>, args: Record<string, unknown> = {}, project = PROJECT): Record<string, unknown> {
  return payload(invoke(db, "save", { symptoms: ["SQLite busy timeout expires during write"], ...args, project }, project));
}

test("Error Memory tool is registered and enforces operation-specific inputs", (t) => {
  const fx = fixture(t, "schema");
  const errorMemoryTool = listTools().find((tool) => tool.name === "error_memory");
  assert.ok(errorMemoryTool);
  const inputSchema = errorMemoryTool.inputSchema as { properties?: Record<string, { enum?: string[] }> };
  assert.deepEqual(inputSchema.properties?.["state"]?.enum, ["OBSERVED", "HYPOTHESIS", "FIXED_UNVERIFIED"]);
  assert.equal(errorCode(invoke(fx.store.db, "unknown")), "ERROR_MEMORY_OPERATION_INVALID");
  assert.equal(errorCode(invoke(fx.store.db, "get", { record_id: "rec_missing", symptoms: ["not allowed"] })), "ERROR_MEMORY_ARGUMENT_NOT_APPLICABLE");
  assert.equal(errorCode(callTool("error_memory", { operation: "get", unexpected: true }, {
    db: () => fx.store.db, sessionId: null, defaultProject: PROJECT, now: () => NOW,
  })), "ARG_UNKNOWN");
});

test("observations remain unproven and exact duplicates do not promote confidence", (t) => {
  const fx = fixture(t, "dedup");
  const first = save(fx.store.db);
  assert.equal(first.state, "OBSERVED");
  assert.equal(first.record_status, "UNPROVEN");
  const duplicate = save(fx.store.db, { state: "HYPOTHESIS", cause: "A write lock lasts longer than the configured timeout", cause_confidence: "hypothesis" });
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.confidence_promoted, false);
  assert.equal(duplicate.state, "OBSERVED");
  assert.equal(Number(fx.store.db.prepare("SELECT COUNT(*) AS count FROM records").get()?.count), 1);
});

test("state transitions preserve history and VERIFIED requires matching passing test evidence", (t) => {
  const fx = fixture(t, "transitions");
  const observed = save(fx.store.db);
  const observedId = String(observed.id);

  assert.equal(errorCode(invoke(fx.store.db, "update", { record_id: observedId, state: "VERIFIED" })), "ERROR_MEMORY_TRANSITION_INVALID");
  const hypothesis = payload(invoke(fx.store.db, "update", {
    record_id: observedId, state: "HYPOTHESIS", cause: "A long write transaction holds the lock", cause_confidence: "hypothesis",
  }));
  assert.equal(hypothesis.state, "HYPOTHESIS");
  assert.equal(getRecord(fx.store.db, observedId)?.status, "SUPERSEDED");

  const fixed = payload(invoke(fx.store.db, "update", {
    record_id: String(hypothesis.id), state: "FIXED_UNVERIFIED", fix: "Keep the write transaction bounded and retry only SQLITE_BUSY.",
  }));
  assert.equal(fixed.state, "FIXED_UNVERIFIED");
  const fixedId = String(fixed.id);
  const countBeforeRejectedConfirm = Number(fx.store.db.prepare("SELECT COUNT(*) AS count FROM records").get()?.count);
  assert.equal(errorCode(invoke(fx.store.db, "confirm", {
    record_id: fixedId, test_command: "node --test tests/error-memory.test.ts", test_result: "9 passed", evidence_kind: "test_run",
  })), "ERROR_MEMORY_FIELD_INVALID");
  assert.equal(Number(fx.store.db.prepare("SELECT COUNT(*) AS count FROM records").get()?.count), countBeforeRejectedConfirm);
  for (const testResult of [
    "1 failed, 0 passed",
    "0 tests passed, 0 failed",
    "did not pass",
    "no success",
    "no successful tests",
    "not successful",
    "unsuccessful",
    "success: false",
    "0 successes",
    "1 test passed; incomplete test run",
    "test execution interrupted after 1 pass",
    "test suite aborted after 1 pass",
    "test run completed",
  ]) {
    assert.equal(errorCode(invoke(fx.store.db, "confirm", {
      record_id: fixedId,
      test_command: "node --test tests/error-memory.test.ts",
      test_result: testResult,
      evidence: `Observed test output: ${testResult}`,
      evidence_kind: "test_run",
    })), "ERROR_MEMORY_VERIFICATION_REQUIRED", testResult);
    assert.equal(Number(fx.store.db.prepare("SELECT COUNT(*) AS count FROM records").get()?.count), countBeforeRejectedConfirm);
  }
  assert.equal(errorCode(invoke(fx.store.db, "confirm", {
    record_id: fixedId,
    test_command: "node --test tests/error-memory.test.ts",
    test_result: "9 passed, 0 failed",
    evidence: "The tests passed, with no failures.",
    evidence_kind: "test_run",
  })), "ERROR_MEMORY_VERIFICATION_REQUIRED", "a passing summary without matching output is insufficient evidence");
  assert.equal(errorCode(invoke(fx.store.db, "confirm", {
    record_id: fixedId,
    test_command: "node --test tests/error-memory.test.ts",
    test_result: "9 passed, 0 failed",
    evidence: "Observed test output: 109 passed, 0 failed",
    evidence_kind: "test_run",
  })), "ERROR_MEMORY_VERIFICATION_REQUIRED", "a result embedded in a larger count is not an exact match");
  assert.equal(Number(fx.store.db.prepare("SELECT COUNT(*) AS count FROM records").get()?.count), countBeforeRejectedConfirm);

  const confirmed = payload(invoke(fx.store.db, "confirm", {
    record_id: fixedId,
    test_command: "node --test tests/error-memory.test.ts",
    test_result: "9 passed, 0 failed; cancelled 0",
    evidence: "Observed test output: 9 passed, 0 failed; cancelled 0",
    evidence_kind: "test_run",
  }));
  assert.equal(confirmed.state, "VERIFIED");
  assert.equal(confirmed.record_status, "UNPROVEN");
  assert.equal(confirmed.verification_asserted_by, "caller");
  assert.equal(confirmed.system_executed_test, false);
  assert.equal(confirmed.proof_promoted, false);
  assert.equal(confirmed.verification_evidence_attached, true);
  const reportedId = String(confirmed.id);
  const reported = getRecord(fx.store.db, reportedId);
  assert.equal(reported?.status, "UNPROVEN");
  const reportEntry = reported?.meta["error_memory"] as { cause_confidence: string; state: string; verification: { outcome: string; asserted_by: string; confirmation_method: string } };
  assert.equal(reportEntry.cause_confidence, "hypothesis");
  assert.equal(reportEntry.state, "VERIFIED");
  assert.equal(reportEntry.verification.outcome, "passed");
  assert.equal(reportEntry.verification.asserted_by, "caller");
  assert.equal(reportEntry.verification.confirmation_method, "evidence_backed");
  assert.equal(reported?.meta["evidence_kind"], undefined);
  assert.equal(readLifecycle(fx.store.db, reportedId).links.some((link) => link.relation === "SUPERSEDES"), true);
  const readConfirmed = payload(invoke(fx.store.db, "get", { record_id: reportedId }));
  assert.equal(readConfirmed.state, "VERIFIED");
  assert.equal((readConfirmed.error_memory as { verification: { outcome: string } }).verification.outcome, "passed");
  assert.equal(errorCode(invoke(fx.store.db, "update", { record_id: reportedId, fix: "A caller cannot edit a verified report in place." })), "ERROR_MEMORY_TRANSITION_INVALID");
  const countBeforeVerifiedBypass = Number(fx.store.db.prepare("SELECT COUNT(*) AS count FROM records").get()?.count);
  assert.equal(errorCode(invoke(fx.store.db, "supersede", {
    record_id: reportedId,
    state: "VERIFIED",
    fix: "A caller supplied a test report cannot promote this fix.",
    test_command: "npm test",
    test_result: "999 passed, 0 failed",
    evidence: "Caller supplied passing output",
    evidence_kind: "test_run",
  })), "ERROR_MEMORY_TRANSITION_INVALID");
  assert.equal(Number(fx.store.db.prepare("SELECT COUNT(*) AS count FROM records").get()?.count), countBeforeVerifiedBypass);
});

test("legacy caller-confirmed entries and generic metadata writes remain unproven", (t) => {
  const fx = fixture(t, "untrusted-confirmation");
  const legacy = saveRecord(fx.store.db, {
    title: "Error: legacy caller report",
    body: "Caller-reported test result for a historical Error Memory entry.",
    kind: "failure",
    project: PROJECT,
    status: "PROVEN",
    evidence: "Caller-reported passing test output",
    meta: {
      evidence_kind: "test_run",
      error_memory: {
        version: 1,
        state: "VERIFIED",
        symptoms: ["legacy caller report failure marker"],
        error_code: null,
        context: null,
        technology: [],
        cause: null,
        cause_confidence: null,
        fix: "Use the corrected retry policy.",
        verification: {
          command: "npm test",
          result: "1159 passed, 0 failed",
          outcome: "passed",
          evidence_kind: "test_run",
          recorded_at: NOW.toISOString(),
          asserted_by: "caller",
        },
        code_refs: [],
        origin_reference: null,
      },
    },
  });
  assert.equal(fx.store.db.prepare("SELECT status FROM records WHERE id=?").get(legacy.record.id)?.status, "PROVEN");
  assert.equal(getRecord(fx.store.db, legacy.record.id)?.status, "UNPROVEN");
  const legacyView = payload(invoke(fx.store.db, "get", { record_id: legacy.record.id }));
  assert.equal(legacyView.state, "FIXED_UNVERIFIED");
  assert.equal(legacyView.record_status, "UNPROVEN");
  const legacyEntry = legacyView.error_memory as { verification: { outcome: string; asserted_by: string } };
  assert.equal(legacyEntry.verification.outcome, "unconfirmed");
  assert.equal(legacyEntry.verification.asserted_by, "caller");

  const context: ToolContext = {
    db: () => fx.store.db,
    sessionId: null,
    defaultProject: PROJECT,
    now: () => NOW,
    telemetry: () => {},
    log: () => {},
  };
  const genericRead = callTool("memory_get", { id: legacy.record.id }, context);
  assert.equal(genericRead.structuredContent?.["status"], "UNPROVEN");
  const countBeforeGenericSave = Number(fx.store.db.prepare("SELECT COUNT(*) AS count FROM records").get()?.count);
  assert.equal(errorCode(callTool("memory_save", {
    title: "Forged Error Memory",
    body: "Generic memory_save must not create typed Error Memory metadata.",
    kind: "failure",
    status: "PROVEN",
    evidence: "Caller asserts a passing test",
    meta: { evidence_kind: "test_run", error_memory: legacyEntry },
  }, context)), "ERROR_MEMORY_NAMESPACE_RESERVED");
  assert.equal(Number(fx.store.db.prepare("SELECT COUNT(*) AS count FROM records").get()?.count), countBeforeGenericSave);

  const genericBase = saveRecord(fx.store.db, { title: "Base", body: "Generic replacement target.", kind: "fact", project: PROJECT });
  const countBeforeGenericSupersede = Number(fx.store.db.prepare("SELECT COUNT(*) AS count FROM records").get()?.count);
  assert.equal(errorCode(callTool("memory_lifecycle", {
    operation: "supersede",
    record_id: genericBase.record.id,
    title: "Forged Error Memory replacement",
    body: "Generic lifecycle must not create typed Error Memory metadata.",
    meta: { error_memory: legacyEntry },
  }, context)), "ERROR_MEMORY_NAMESPACE_RESERVED");
  assert.equal(Number(fx.store.db.prepare("SELECT COUNT(*) AS count FROM records").get()?.count), countBeforeGenericSupersede);
});

test("generic memory_save cannot supersede an Error Memory target as PROVEN", (t) => {
  const fx = fixture(t, "generic-save-supersede");
  const target = saveRecord(fx.store.db, {
    title: "Error: legacy target for generic save",
    body: "A caller-confirmed Error Memory row used to probe generic replacement.",
    kind: "failure",
    project: PROJECT,
    status: "PROVEN",
    evidence: "Caller-reported passing test output",
    meta: {
      evidence_kind: "test_run",
      error_memory: {
        version: 1,
        state: "VERIFIED",
        symptoms: ["generic save supersede target marker"],
        verification: { outcome: "passed", asserted_by: "caller" },
      },
    },
  }).record;
  const context: ToolContext = {
    db: () => fx.store.db,
    sessionId: null,
    defaultProject: PROJECT,
    now: () => NOW,
    telemetry: () => {},
    log: () => {},
  };
  const beforeCount = Number(fx.store.db.prepare("SELECT COUNT(*) AS count FROM records").get()?.count);
  const beforeTarget = fx.store.db.prepare("SELECT status, superseded_by FROM records WHERE id=?").get(target.id);

  const result = callTool("memory_save", {
    title: "Generic replacement claiming a verified fix",
    body: "Caller supplied evidence cannot promote an Error Memory fix.",
    kind: "failure",
    status: "PROVEN",
    evidence: "Caller asserts passing tests",
    meta: { evidence_kind: "test_run" },
    supersedes: target.id,
  }, context);

  assert.equal(errorCode(result), "ERROR_MEMORY_TARGET_REQUIRES_TYPED_OPERATION");
  assert.equal(Number(fx.store.db.prepare("SELECT COUNT(*) AS count FROM records").get()?.count), beforeCount);
  assert.deepEqual(fx.store.db.prepare("SELECT status, superseded_by FROM records WHERE id=?").get(target.id), beforeTarget);
});

test("generic memory_lifecycle cannot supersede an Error Memory target as PROVEN", (t) => {
  const fx = fixture(t, "generic-lifecycle-supersede");
  const target = saveRecord(fx.store.db, {
    title: "Error: legacy target for generic lifecycle",
    body: "A caller-confirmed Error Memory row used to probe generic replacement.",
    kind: "failure",
    project: PROJECT,
    status: "PROVEN",
    evidence: "Caller-reported passing test output",
    meta: {
      evidence_kind: "test_run",
      error_memory: {
        version: 1,
        state: "VERIFIED",
        symptoms: ["generic lifecycle supersede target marker"],
        verification: { outcome: "passed", asserted_by: "caller" },
      },
    },
  }).record;
  const context: ToolContext = {
    db: () => fx.store.db,
    sessionId: null,
    defaultProject: PROJECT,
    now: () => NOW,
    telemetry: () => {},
    log: () => {},
  };
  const beforeCount = Number(fx.store.db.prepare("SELECT COUNT(*) AS count FROM records").get()?.count);
  const beforeTarget = fx.store.db.prepare("SELECT status, superseded_by FROM records WHERE id=?").get(target.id);

  const result = callTool("memory_lifecycle", {
    operation: "supersede",
    record_id: target.id,
    title: "Generic lifecycle replacement claiming a verified fix",
    body: "Caller supplied evidence cannot promote an Error Memory fix.",
    status: "PROVEN",
    evidence: "Caller asserts passing tests",
    meta: { evidence_kind: "test_run" },
  }, context);

  assert.equal(errorCode(result), "ERROR_MEMORY_TARGET_REQUIRES_TYPED_OPERATION");
  assert.equal(Number(fx.store.db.prepare("SELECT COUNT(*) AS count FROM records").get()?.count), beforeCount);
  assert.deepEqual(fx.store.db.prepare("SELECT status, superseded_by FROM records WHERE id=?").get(target.id), beforeTarget);
});

test("contesting a caller report moves it out of search without treating it as proof", (t) => {
  const fx = fixture(t, "contest");
  const fixed = save(fx.store.db, { state: "FIXED_UNVERIFIED", fix: "Use the bounded retry." });
  const reported = payload(invoke(fx.store.db, "confirm", {
    record_id: fixed.id,
    test_command: "npm test",
    test_result: "1159 tests passed",
    evidence: "Observed test output: 1159 tests passed",
    evidence_kind: "test_run",
  }));
  const contested = payload(invoke(fx.store.db, "contest", { record_id: reported.id, reason: "The reported test was for a different checkout." }));
  assert.equal(contested.state, "CONTESTED");
  assert.equal(contested.previous_state, "VERIFIED");
  assert.equal(contested.record_status, "UNPROVEN");
  assert.equal(contested.lifecycle_status, "CONTESTED");
  const search = payload(invoke(fx.store.db, "search", { query: "SQLite busy timeout expires during write", limit: 10 }));
  assert.equal((search.results as unknown[]).length, 0);
});

test("contradictory fixes are preserved and linked instead of silently selecting one", (t) => {
  const fx = fixture(t, "conflict");
  const first = save(fx.store.db, { state: "FIXED_UNVERIFIED", error_code: "SQLITE_BUSY", fix: "Increase the connection timeout." });
  const second = save(fx.store.db, { state: "FIXED_UNVERIFIED", error_code: "SQLITE_BUSY", fix: "Reduce the transaction duration." });
  assert.equal(second.created, true);
  assert.equal((second.conflicting_fixes as unknown[]).length, 1);
  const links = readLifecycle(fx.store.db, String(second.id)).links;
  assert.ok(links.some((link) => link.relation === "CONTRADICTS" && link.to_id === first.id));
  assert.equal(getRecord(fx.store.db, String(first.id))?.status, "UNPROVEN");
});

test("search uses FTS5 plus Ranking V3 and isolates project/global records", (t) => {
  const fx = fixture(t, "scope");
  save(fx.store.db, { error_code: "SQLITE_BUSY", technology: ["SQLite", "Node.js"], cause: "Long transactions hold the write lock", fix: "Shorten the write transaction." });
  save(fx.store.db, { error_code: "SQLITE_BUSY", technology: ["SQLite", "Node.js"], fix: "A global example with a different cause.", context: "Shared cache example." }, "OpenCode-Global");
  save(fx.store.db, { error_code: "SQLITE_BUSY", technology: ["SQLite"], fix: "An unrelated repository entry." }, "other-project");

  const local = payload(invoke(fx.store.db, "search", { query: "SQLite write lock", scope: "project", limit: 10 }));
  assert.ok((local.results as Array<Record<string, unknown>>).every((item) => item.project === PROJECT));
  const both = payload(invoke(fx.store.db, "search", { query: "SQLITE_BUSY SQLite", scope: "both", limit: 10 }));
  const results = both.results as Array<Record<string, unknown>>;
  assert.deepEqual(results.map((item) => item.source_scope), ["PROJECT", "GLOBAL"]);
  assert.equal(results[0]?.why_matched && (results[0].why_matched as Record<string, unknown>).engine, "FTS5 + Ranking V3");
  assert.equal(results.some((item) => item.project === "other-project"), false);
  assert.equal(errorCode(invoke(fx.store.db, "search", { query: "SQLite", scope: "invalid" })), "SCOPE_INVALID");
});

test("search ignores common-word-only matches from FTS OR queries", (t) => {
  const fx = fixture(t, "search-signal");
  const sqlite = save(fx.store.db, {
    symptoms: ["SQLite database is locked during write"],
    error_code: "SQLITE_BUSY",
    cause: "A long write transaction holds the lock",
    state: "FIXED_UNVERIFIED",
    fix: "Shorten the write transaction and retry SQLITE_BUSY with bounded backoff.",
  });
  save(fx.store.db, {
    symptoms: ["provider responds 429 Too Many Requests"],
    error_code: "HTTP_429",
    technology: ["HTTP", "LLM provider"],
    state: "FIXED_UNVERIFIED",
    fix: "Respect Retry-After and keep retries bounded.",
  });

  const result = payload(invoke(fx.store.db, "search", { query: "writer lock held too long", limit: 5 }));
  const results = result.results as Array<Record<string, unknown>>;
  assert.deepEqual(results.map((item) => item.id), [sqlite.id]);
  assert.deepEqual((results[0]?.why_matched as { terms: string[] }).terms, ["lock", "long"]);
});

test("search retains stale records and labels their freshness", (t) => {
  const fx = fixture(t, "stale-search");
  const record = save(fx.store.db, {
    symptoms: ["SQLite lock timeout during stale writer cleanup"],
    error_code: "SQLITE_BUSY",
    state: "FIXED_UNVERIFIED",
    fix: "Bound the write transaction and retry after release.",
  });
  fx.store.db.prepare("UPDATE records SET updated_at=? WHERE id=?").run("2026-08-01T00:00:00.000Z", record.id);

  const result = payload(invoke(fx.store.db, "search", { query: "SQLITE_BUSY lock timeout", limit: 5 }));
  const hit = (result.results as Array<Record<string, unknown>>).find((item) => item.id === record.id);
  assert.ok(hit, "age alone must not hide an otherwise matching record");
  assert.equal(hit.freshness, "stale");
});

test("search filters low-signal candidates across the full bounded candidate pool", (t) => {
  const fx = fixture(t, "candidate-pool");
  const lowSignalQuery = "error failure test problem for from how in is it of on or the this that to too was were with before during as at be by and are";
  for (let index = 0; index < 50; index += 1) {
    saveRecord(fx.store.db, {
      title: `Unrelated background note ${index}`,
      body: `Background material for vector catalog item ${index}.`,
      kind: "fact",
      project: PROJECT,
    });
  }
  const noiseIds: string[] = [];
  for (let index = 0; index < 20; index += 1) {
    const noise = save(fx.store.db, {
      symptoms: [`${lowSignalQuery} diagnostic marker${index}`],
      state: "FIXED_UNVERIFIED",
      fix: `Apply diagnostic correction ${index}.`,
    });
    const confirmed = payload(invoke(fx.store.db, "confirm", {
      record_id: noise.id,
      test_command: "node --test tests/error-memory.test.ts",
      test_result: "1 passed, 0 failed",
      evidence: "Observed test output: 1 passed, 0 failed",
      evidence_kind: "test_run",
    }));
    noiseIds.push(String(confirmed.id));
  }
  const target = save(fx.store.db, {
    symptoms: ["SQLite lock timeout redwood target"],
    error_code: "SQLITE_BUSY",
    context: Array.from({ length: 85 }, () => "diagnostic").join(" "),
    state: "FIXED_UNVERIFIED",
    fix: Array.from({ length: 120 }, () => "remediation").join(" "),
  });
  fx.store.db.prepare("UPDATE records SET updated_at=? WHERE id=?").run("2026-08-01T00:00:00.000Z", target.id);

  const raw = retrieve(fx.store.db, {
    query: `${lowSignalQuery} lock`,
    project: PROJECT,
    kind: "failure",
    scope: "project",
    limit: 50,
    poolSize: 50,
    now: NOW.toISOString(),
    metaEquals: { path: "$.error_memory.version", value: 1 },
  });
  const eligible = raw.diagnostics.explanations.filter((item) => item.kept);
  const targetPosition = eligible.findIndex((candidate) => candidate.id === target.id);
  assert.ok(targetPosition >= 20, `target should follow at least 20 kept generic candidates, got ${targetPosition}`);
  assert.equal(eligible.slice(0, 20).filter((candidate) => noiseIds.includes(candidate.id)).length, 20);

  const result = payload(invoke(fx.store.db, "search", { query: `${lowSignalQuery} lock`, limit: 5 }));
  const hits = result.results as Array<Record<string, unknown>>;
  assert.equal(hits[0]?.id, target.id, "filtered generic matches must not hide a later qualified record");
  assert.equal(hits[0]?.freshness, "stale");
});

test("credentials in diagnostic fields are redacted before body, metadata, and tool output are stored", (t) => {
  const fx = fixture(t, "redaction");
  const secret = "sk-proj-EMV1-SECRET-CANARY";
  const created = save(fx.store.db, {
    symptoms: [`api_key=${secret} rejected by provider`],
    context: `Authorization: Bearer ${secret}`,
  });
  const stored = getRecord(fx.store.db, String(created.id));
  assert.ok(stored);
  const serialized = JSON.stringify({ title: stored.title, body: stored.body, meta: stored.meta });
  assert.equal(serialized.includes(secret), false);
  assert.equal(JSON.stringify(created).includes(secret), false);
  const lookup = invoke(fx.store.db, "get", { record_id: created.id });
  assert.equal(JSON.stringify(lookup.structuredContent).includes(secret), false);
});

test("generic failure records do not enter the structured Error Memory result set", (t) => {
  const fx = fixture(t, "namespace");
  saveRecord(fx.store.db, {
    title: "Generic failure note",
    body: "The generic failure note mentions SQLITE_BUSY and a lock timeout.",
    kind: "failure",
    project: PROJECT,
  });
  const result = payload(invoke(fx.store.db, "search", { query: "SQLITE_BUSY lock timeout", limit: 10 }));
  assert.equal((result.results as unknown[]).length, 0);
});

test("code references require an explicit root and a current Codebase Map confirmation", (t) => {
  const fx = fixture(t, "code-refs");
  const root = join(fx.dir, "target-repo");
  const cache = join(fx.dir, "code-map-cache");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "lock.ts"), "export function releaseWriteLock() { return true; }\n", "utf8");
  const previousCache = process.env.BBDB_CODEBASE_MAP_DIR;
  try {
    process.env.BBDB_CODEBASE_MAP_DIR = cache;
    refreshCodebaseMap(root);
    assert.equal(errorCode(invoke(fx.store.db, "save", {
      symptoms: ["writer lock remains held after failure"],
      code_refs: [{ path: "src/lock.ts", symbol: "releaseWriteLock" }],
    })), "ERROR_MEMORY_CODEBASE_ROOT_REQUIRED");
    const created = payload(invoke(fx.store.db, "save", {
      symptoms: ["unexpected cleanup transition remains"],
      codebase_root: root,
      code_refs: [{ path: "src/lock.ts", symbol: "releaseWriteLock" }],
    }));
    const record = getRecord(fx.store.db, String(created.id));
    assert.deepEqual((record?.meta["error_memory"] as { code_refs: unknown[] }).code_refs, [
      { path: "src/lock.ts", symbol: "releaseWriteLock", verified_by: CODEBASE_MAP_ANALYZER_VERSION },
    ]);
    for (const query of ["releaseWriteLock", "src/lock.ts"]) {
      const raw = retrieve(fx.store.db, {
        query,
        project: PROJECT,
        kind: "failure",
        scope: "project",
        limit: 20,
        poolSize: 50,
        now: NOW.toISOString(),
        metaEquals: { path: "$.error_memory.version", value: 1 },
      });
      assert.ok(
        raw.diagnostics.explanations.some((candidate) => candidate.id === created.id && candidate.kept),
        `Ranking V3 should retrieve the code reference for ${query}`,
      );
      const search = payload(invoke(fx.store.db, "search", { query, limit: 10 }));
      const hit = (search.results as Array<Record<string, unknown>>).find((item) => item.id === created.id);
      assert.ok(hit, `Error Memory should retain a code-reference-only match for ${query}`);
      assert.ok(
        ((hit.why_matched as { fields: string[] }).fields).includes("code_refs"),
        `the explanation should name code_refs for ${query}`,
      );
    }
  } finally {
    if (previousCache === undefined) delete process.env.BBDB_CODEBASE_MAP_DIR;
    else process.env.BBDB_CODEBASE_MAP_DIR = previousCache;
  }
});

test("records survive reopen and a search remains stable without new writes", (t) => {
  const fx = fixture(t, "reopen");
  const created = save(fx.store.db, { state: "FIXED_UNVERIFIED", fix: "Use a bounded retry." });
  const query = { operation: "search", query: "SQLite busy timeout write", limit: 10 };
  const before = JSON.stringify(invoke(fx.store.db, "search", { query: query.query, limit: query.limit }).structuredContent);
  fx.store.close();
  const reopened = openMigratedStore({ path: fx.path });
  fx.store = reopened;
  const read = payload(invoke(reopened.db, "get", { record_id: created.id }));
  assert.equal(read.state, "FIXED_UNVERIFIED");
  const after = JSON.stringify(invoke(reopened.db, "search", { query: query.query, limit: query.limit }).structuredContent);
  assert.equal(after, before);
});
