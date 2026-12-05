import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { getCodebaseFile, refreshCodebaseMap, searchCodebaseMap } from "../src/core/codebase-map.ts";
import { createExecutionBridge } from "../src/core/execution-bridge.ts";
import { evaluateRetrieval, evaluateToolSelection, unifiedEvaluationGate, type ToolSelectionCase, type ToolSelectionDecision } from "../src/core/evaluation.ts";
import { ingestExperienceEvent, readExperienceIngestStatus, updateExperienceIngestStatus } from "../src/core/experience-ingest.ts";
import { openExperienceStore } from "../src/core/experience.ts";
import { openAiPanicStore } from "../src/core/ai-panic.ts";
import { listExecutionEvents } from "../src/core/evidence-ledger.ts";
import { readHealthStatus } from "../src/core/health-status.ts";
import { applyMaintenancePatch, prepareMaintenancePatch, previewMaintenancePatch } from "../src/core/maintenance-apply.ts";
import { createObservabilityRecorder, readObservabilityRows } from "../src/core/observability.ts";
import { createServer } from "../src/mcp/server.ts";
import { createSyncManager } from "../src/core/sync-manager.ts";
import { migrate, openStore, type Store } from "../src/core/store.ts";
import { parseLanguageSource } from "../src/core/language-adapters.ts";

function temporary(label: string): string {
  return mkdtempSync(join(tmpdir(), `bbdb-foundation-${label}-`));
}

test("health status reads optional ingest state without initializing its table", () => {
  const root = temporary("health");
  const primaryPath = join(root, "primary.sqlite");
  const experiencePath = join(root, "experience.sqlite");
  const mapRoot = join(root, "map-project");
  const mapCache = join(root, "map-cache");
  const primary = openStore({ path: primaryPath, schemaCheck: "skip" });
  migrate(primary.db);
  const experience = openExperienceStore({ path: experiencePath });
  try {
    mkdirSync(mapRoot, { recursive: true });
    writeFileSync(join(mapRoot, "main.ts"), "export function healthFixture() { return true; }\n", "utf8");
    assert.equal(refreshCodebaseMap(mapRoot, { cacheDir: mapCache, rebuild: true }).status, "PASS");
    const before = experience.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='experience_ingest_events'").get();
    assert.equal(before, undefined);
    const report = readHealthStatus({ dbPath: primaryPath, mapRoot, mapCacheDir: mapCache, experienceStore: experience });
    assert.equal(report.codebase_map.state, "HEALTHY");
    assert.equal(report.experience.state, "UNKNOWN");
    assert.equal((report.experience.checks.ingest_schema as string), "ABSENT");
    const after = experience.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='experience_ingest_events'").get();
    assert.equal(after, undefined);
  } finally {
    experience.close();
    primary.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("experience ingestion preserves provenance, deduplicates delivery, and enforces status transitions", () => {
  const root = temporary("ingest");
  const store = openExperienceStore({ path: join(root, "experience.sqlite") });
  try {
    const input = {
      project: "foundation-project", root, sourceType: "test" as const, sourceRef: "run:42",
      eventType: "test.completed", evidenceLevel: "independently_observed" as const,
      payload: { outcome: "PASS", command_hash: "hash-42" }, dedupeKey: "event-42",
    };
    const first = ingestExperienceEvent(store, input);
    const duplicate = ingestExperienceEvent(store, input);
    assert.equal(first.status, "UNCONFIRMED");
    assert.equal(first.status_reason, null);
    assert.equal(duplicate.deduplicated, true);
    assert.equal(duplicate.event_id, first.event_id);
    const rejected = updateExperienceIngestStatus(store, { eventId: first.event_id, status: "REJECTED", reason: "test fixture was superseded" });
    assert.equal(rejected.status, "REJECTED");
    assert.equal(rejected.status_reason, "test fixture was superseded");
    const same = updateExperienceIngestStatus(store, { eventId: first.event_id, status: "REJECTED", reason: "ignored replacement reason" });
    assert.equal(same.status_reason, "test fixture was superseded");
    assert.throws(() => updateExperienceIngestStatus(store, { eventId: first.event_id, status: "CONFIRMED" }), /cannot transition ingestion/);
    assert.throws(() => updateExperienceIngestStatus(store, { eventId: first.event_id, status: "SUPERSEDED" }), /cannot transition ingestion/);
    const status = readExperienceIngestStatus(store, "foundation-project");
    assert.equal(status?.total, 1);
    assert.equal(status?.unconfirmed, 0);

    const otherProject = ingestExperienceEvent(store, { ...input, project: "other-project" });
    assert.notEqual(otherProject.event_id, first.event_id);
    assert.equal(readExperienceIngestStatus(store, "other-project")?.total, 1);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("execution bridge records only actual wrapper boundaries and rejects out-of-order completion", async () => {
  const root = temporary("execution-bridge");
  const primaryPath = join(root, "primary.sqlite");
  const store = openAiPanicStore({ path: join(root, "panic.sqlite"), env: { BLACKBIRD_DB: primaryPath }, cwd: root });
  const bridge = createExecutionBridge(store, { project: "foundation-project", planId: "plan-1", taskId: "task-1", revision: 1, runId: "run-1" });
  try {
    const success = await bridge.executeTool({ toolName: "fixture.success", correlationId: "exec-success", attempt: 0 }, async () => "ok", () => ({ status: "passed", checkCount: 1 }));
    assert.equal(success, "ok");
    const failedHandle = bridge.startTool({ toolName: "fixture.failure", correlationId: "exec-failure", attempt: 0 });
    bridge.failTool(failedHandle, new Error("fixture failure"));
    const retryHandle = bridge.startTool({ toolName: "fixture.failure", correlationId: "exec-failure", attempt: 1 });
    bridge.completeTool(retryHandle, { status: "passed", retry: true });
    const cancelHandle = bridge.startTool({ toolName: "fixture.cancel", correlationId: "exec-cancel", attempt: 0 });
    bridge.cancelTool(cancelHandle, "fixture cancellation");
    assert.throws(() => bridge.completeTool(cancelHandle), (error: unknown) => (error as { code?: string }).code === "EXECUTION_ORDER_INVALID");
    const events = listExecutionEvents(store.db, { project: "foundation-project", limit: 50 }).results as Array<Record<string, unknown>>;
    assert.ok(events.some((event) => event.event_type === "TOOL_EXECUTION_COMPLETED" && event.category === "OBSERVED"));
    assert.ok(events.some((event) => event.event_type === "TOOL_EXECUTION_FAILED" && event.category === "OBSERVED"));
    assert.ok(events.some((event) => event.event_type === "TOOL_EXECUTION_CANCELLED" && event.category === "OBSERVED"));
    assert.ok(events.every((event) => event.source === "bbdb.execution-bridge"));
    assert.equal(bridge.activeExecutions(), 0);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("sync manager is opt-in, bounded on failures, and stops without a worker leak", async () => {
  const root = temporary("sync-manager");
  const store = openStore({ path: join(root, "primary.sqlite"), schemaCheck: "skip" });
  migrate(store.db);
  const events: string[] = [];
  const manager = createSyncManager(store, { url: "http://127.0.0.1:1", timeoutMs: 10, peerId: "fixture-peer" }, { enabled: true, maxAttempts: 2, intervalMs: 10, maxBackoffMs: 20, onEvent: (event) => events.push(event.type) });
  const dryRunManager = createSyncManager(store, { url: "http://127.0.0.1:1", timeoutMs: 10, peerId: "dry-run-peer" }, { enabled: true, dryRun: true, intervalMs: 10, maxBackoffMs: 20 });
  try {
    assert.equal(manager.status().state, "STOPPED");
    const first = await manager.runOnce();
    assert.equal(first.state, "DEGRADED");
    const second = await manager.runOnce();
    assert.equal(second.state, "BLOCKED");
    const blocked = await manager.runOnce();
    assert.equal(blocked.attempts, second.attempts);
    await manager.stop();
    assert.equal(manager.status().running, false);
    manager.start();
    await new Promise((resolve) => setTimeout(resolve, 40));
    await manager.stop();
    assert.ok(manager.status().attempts > second.attempts, "an explicit stop/start must reset the blocked retry budget");
    dryRunManager.start();
    await new Promise((resolve) => setTimeout(resolve, 25));
    await dryRunManager.stop();
    assert.equal(dryRunManager.status().dry_run, true);
    assert.equal(dryRunManager.status().last_result, null);
    assert.ok(events.includes("retry") && events.includes("blocked"));
  } finally {
    await manager.stop();
    await dryRunManager.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("health reports malformed telemetry as blocked without throwing", () => {
  const root = temporary("health-malformed-telemetry");
  const primaryPath = join(root, "primary.sqlite");
  const telemetryPath = join(root, "telemetry.sqlite");
  const primary = openStore({ path: primaryPath, schemaCheck: "skip" });
  migrate(primary.db);
  writeFileSync(telemetryPath, "not sqlite", "utf8");
  try {
    const report = readHealthStatus({ dbPath: primaryPath, observabilityPath: telemetryPath });
    assert.equal(report.telemetry.state, "BLOCKED");
  } finally {
    primary.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("maintenance refuses a parent symlink escape", (t) => {
  const root = temporary("maintenance");
  const outside = temporary("maintenance-outside");
  try {
    const link = join(root, "linked");
    try { symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir"); }
    catch (error) { t.skip(`directory links are unavailable: ${String(error)}`); return; }
    writeFileSync(join(outside, "escape.txt"), "before\n", "utf8");
    assert.throws(
      () => prepareMaintenancePatch({ root, relativePath: "linked/escape.txt", before: "before\n", after: "after\n", recommendationId: "rec-1" }),
      (error: unknown) => (error as { code?: string }).code === "PATH_LINK_INVALID",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("maintenance requires preview and confirmation, rejects stale source, and applies a fixture atomically", () => {
  const root = temporary("maintenance-apply");
  const target = join(root, "config.txt");
  const before = "before\n";
  const after = "after\n";
  writeFileSync(target, before, "utf8");
  try {
    const patch = prepareMaintenancePatch({ root, relativePath: "config.txt", before, after, recommendationId: "fixture-recommendation" });
    assert.match(previewMaintenancePatch(patch, before, after), /--- config\.txt/);
    const dryRun = applyMaintenancePatch(patch, before, patch.confirmation_token, after, { dryRun: true });
    assert.equal(dryRun.status, "PREVIEW");
    assert.equal(readFileSync(target, "utf8"), before);
    assert.throws(() => applyMaintenancePatch(patch, before, "wrong-confirmation", after), (error: unknown) => (error as { code?: string }).code === "CONFIRMATION_REQUIRED");
    writeFileSync(target, "changed-after-review\n", "utf8");
    assert.throws(() => applyMaintenancePatch(patch, before, patch.confirmation_token, after), (error: unknown) => (error as { code?: string }).code === "SOURCE_CHANGED");
    writeFileSync(target, before, "utf8");
    const applied = applyMaintenancePatch(patch, before, patch.confirmation_token, after);
    assert.equal(applied.status, "APPLIED");
    assert.equal(applied.verification, "HASH_MATCH");
    assert.equal(readFileSync(target, "utf8"), after);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("MCP request replay is one observability event and validation families are classified", () => {
  const root = temporary("observability");
  const primaryPath = join(root, "primary.sqlite");
  const observationPath = join(root, "observability.sqlite");
  const store = openStore({ path: primaryPath, schemaCheck: "skip" });
  migrate(store.db);
  const recorder = createObservabilityRecorder({ enabled: true, path: observationPath });
  const server = createServer({ openStore: () => store, defaultProject: "foundation-project", observability: recorder, log: () => {} });
  const frame = (id: string | number, args: Record<string, unknown>): Record<string, unknown> => JSON.parse(server.handleLine(JSON.stringify({
    jsonrpc: "2.0", id, method: "tools/call", params: { name: "memory_search", arguments: args, _meta: { "ai.opencode/sessionID": "foundation-session" } },
  }))!) as Record<string, unknown>;
  try {
    frame("replay-1", { query: "dedupe" });
    frame("replay-1", { query: "dedupe" });
    frame("invalid-1", { query: "dedupe", scope: "invalid" });
    server.close();
    const rows = readObservabilityRows(observationPath);
    assert.equal(rows.filter((row) => row.event_id.startsWith("mcp_rpc_")).length, 2);
    const replay = rows.filter((row) => row.event_id.startsWith("mcp_rpc_") && row.error_code === null);
    assert.equal(replay.length, 1);
    const invalid = rows.find((row) => row.error_code === "SCOPE_INVALID");
    assert.equal(invalid?.outcome, "VALIDATION_FAILURE");
    assert.equal(invalid?.error_type, "validation");
  } finally {
    try { server.close(); } catch {}
    try { store.close(); } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});

test("foundation integration path connects MCP, execution, ingest, health, and offline evaluation", async () => {
  const root = temporary("integration-path");
  const primaryPath = join(root, "primary.sqlite");
  const observabilityPath = join(root, "observability.sqlite");
  const experiencePath = join(root, "experience.sqlite");
  const aiPanicPath = join(root, "ai-panic.sqlite");
  const store = openStore({ path: primaryPath, schemaCheck: "skip" });
  migrate(store.db);
  const experience = openExperienceStore({ path: experiencePath });
  const aiPanic = openAiPanicStore({ path: aiPanicPath, env: { BLACKBIRD_DB: primaryPath }, cwd: root });
  const recorder = createObservabilityRecorder({ enabled: true, path: observabilityPath });
  const server = createServer({
    openStore: () => store,
    defaultProject: "integration-project",
    observability: recorder,
    openExperienceStore: () => experience,
    openAiPanicStore: () => aiPanic,
    log: () => {},
  });
  const bridge = createExecutionBridge(aiPanic, { project: "integration-project", planId: "integration-plan", taskId: "integration-task", revision: 1, runId: "integration-run" });
  try {
    const executionResult = await bridge.executeTool({ toolName: "mcp.memory_save", correlationId: "integration-execution", attempt: 0 }, async () => {
      const response = server.handleLine(JSON.stringify({
        jsonrpc: "2.0", id: "integration-save", method: "tools/call",
        params: { name: "memory_save", arguments: { title: "Integration fact", body: "Observed through the foundation path.", kind: "fact" }, _meta: { "ai.opencode/sessionID": "integration-session" } },
      }));
      const frame = JSON.parse(response ?? "") as { result?: { isError?: boolean; structuredContent?: Record<string, unknown> }; error?: unknown };
      assert.equal(frame.error, undefined);
      assert.notEqual(frame.result?.isError, true);
      return frame;
    }, () => ({ status: "passed", checkCount: 1 }));
    assert.equal((executionResult as { result?: unknown }).result !== undefined, true);
    const observed = ingestExperienceEvent(experience, {
      project: "integration-project",
      root,
      sourceType: "test",
      sourceRef: "execution:integration-execution",
      eventType: "test.completed",
      evidenceLevel: "independently_observed",
      payload: { status: "PASS", test_count: 1, passed: 1, failed: 0 },
      correlationId: "integration-execution",
      dedupeKey: "integration-execution-complete",
    });
    assert.equal(observed.status, "UNCONFIRMED");
    const executionEvents = listExecutionEvents(aiPanic.db, { project: "integration-project", limit: 20 }).results as Array<Record<string, unknown>>;
    assert.ok(executionEvents.some((event) => event.event_type === "TOOL_EXECUTION_COMPLETED" && event.category === "OBSERVED"));
    const retrieval = evaluateRetrieval([{ id: "integration-case", query: "integration", relevant: ["saved-record"], ranked: ["saved-record"] }], { corpusId: "integration-heldout-v1", corpusKind: "synthetic" });
    assert.equal(retrieval.status, "PASS");
    server.close();
    const rows = readObservabilityRows(observabilityPath);
    assert.ok(rows.some((row) => row.tool === "memory_save" && row.outcome === "EXECUTED_SUCCESS"));
    const health = readHealthStatus({ dbPath: primaryPath, observabilityPath, experiencePath, aiPanicPath, evaluationStatus: "BLOCKED" });
    assert.equal(health.read_only, true);
    assert.equal(health.telemetry.state, "HEALTHY");
    assert.equal(health.experience.state, "HEALTHY");
    assert.equal(health.ai_panic.state, "HEALTHY");
    assert.equal(health.evaluations.state, "BLOCKED");
  } finally {
    try { server.close(); } catch {}
    try { experience.close(); } catch {}
    try { aiPanic.close(); } catch {}
    try { store.close(); } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});

test("offline evaluation gate requires complete held-out pairs and rejects metric regressions", () => {
  const retrievalCases = [{ id: "r1", query: "retry", relevant: ["good"], ranked: ["good", "other"] }];
  const baselineRetrieval = evaluateRetrieval(retrievalCases, { corpusId: "retrieval-v1", corpusKind: "synthetic" });
  const candidateRetrieval = evaluateRetrieval([{ ...retrievalCases[0]!, ranked: ["good", "other", "candidate-extra"] }], { corpusId: "retrieval-v1", corpusKind: "synthetic" });
  assert.equal(candidateRetrieval.corpus_sha256, baselineRetrieval.corpus_sha256, "candidate output must not change held-out corpus identity");
  const selectionCases: ToolSelectionCase[] = [{ id: "s1", allowedTools: ["memory_search", "memory_get"], minimumCalls: 1, maximumCalls: 2, expectedOrder: ["memory_search"], constraintsSatisfied: true, outcomeQuality: 1, groundTruth: { source: "fixture", reference: "selection-fixture-v1" } }];
  const baselineSelection = evaluateToolSelection(selectionCases, [{ caseId: "s1", calls: ["memory_search", "memory_get"], constraintsSatisfied: true, outcomeQuality: 1 }], { corpusId: "selection-v1" });
  const candidateSelection = evaluateToolSelection(selectionCases, [{ caseId: "s1", calls: ["memory_search"], constraintsSatisfied: true, outcomeQuality: 1 }], { corpusId: "selection-v1" });
  const pass = unifiedEvaluationGate({ baselineRetrieval, candidateRetrieval, heldOutMatch: true });
  assert.equal(pass.status, "PASS");
  assert.equal(pass.production_action, "KEEP_BASELINE");
  const providerBlocked = unifiedEvaluationGate({ baselineRetrieval, candidateRetrieval, baselineSelection, candidateSelection, heldOutMatch: true });
  assert.equal(providerBlocked.status, "BLOCKED");
  assert.equal(unifiedEvaluationGate({ baselineRetrieval, heldOutMatch: true }).status, "INCONCLUSIVE");
  const mismatched = unifiedEvaluationGate({ baselineRetrieval, candidateRetrieval: { ...candidateRetrieval, corpus_sha256: "wrong" }, heldOutMatch: true });
  assert.equal(mismatched.status, "INCONCLUSIVE");
  const regressed = unifiedEvaluationGate({
    baselineRetrieval, candidateRetrieval: { ...candidateRetrieval, metrics: { ...candidateRetrieval.metrics, recall_at_5: 0 } },
    heldOutMatch: true,
  });
  assert.equal(regressed.status, "FAIL");
  assert.equal(regressed.production_action, "NO_CHANGE");
  const failedSelection = evaluateToolSelection(selectionCases, [{ caseId: "s1", calls: ["memory_get", "memory_search"], constraintsSatisfied: true, outcomeQuality: 0 }], { corpusId: "selection-v1" });
  assert.equal(failedSelection.status, "FAIL");
  assert.equal(failedSelection.metrics.order_accuracy, 0);
  assert.equal(failedSelection.metrics.outcome_quality, 0);
  const repeatedSelection = evaluateToolSelection([
    { ...selectionCases[0]!, allowedTools: ["memory_search"], maximumCalls: 2, expectedOrder: ["memory_search"] },
  ], [{ caseId: "s1", calls: ["memory_search", "memory_search"], constraintsSatisfied: true, outcomeQuality: 1 }], { corpusId: "selection-v1" });
  assert.equal(repeatedSelection.status, "FAIL");
  assert.equal(repeatedSelection.metrics.extra_call_rate, 1);
  const justifiedRepeat = evaluateToolSelection([
    { ...selectionCases[0]!, allowedTools: ["memory_search"], maximumCalls: 2, expectedOrder: ["memory_search", "memory_search"] },
  ], [{ caseId: "s1", calls: ["memory_search", "memory_search"], constraintsSatisfied: true, outcomeQuality: 1 }], { corpusId: "selection-v1" });
  assert.equal(justifiedRepeat.status, "PASS");
});

test("bounded language adapters integrate into the existing map with explicit heuristic edges", () => {
  const python = parseLanguageSource("from .util import helper\n\ndef run_task(value):\n    return helper(value)\n", "src/app.py");
  const rust = parseLanguageSource("pub fn run_task() {}\nuse crate::util;\n", "src/lib.rs");
  const go = parseLanguageSource("package main\n\nfunc RunTask() {}\nimport \"./util\"\n", "src/main.go");
  assert.equal(python?.language, "python");
  assert.ok(python?.symbols.some((item) => item.name === "run_task"));
  assert.equal(python?.imports[0]?.specifier, "./util");
  assert.ok(rust?.symbols.some((item) => item.name === "run_task" && item.exported));
  assert.ok(go?.symbols.some((item) => item.name === "RunTask" && item.exported));
  assert.equal(parseLanguageSource("@decorator\n???\n", "src/unknown.py")?.symbols.length, 0);

  const root = temporary("language-map");
  const cache = join(root, "..", "language-map-cache");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "util.py"), "def helper(value):\n    return value\n", "utf8");
  writeFileSync(join(root, "src", "app.py"), "from .util import helper\ndef run_task(value):\n    return helper(value)\n", "utf8");
  writeFileSync(join(root, "src", "lib.rs"), "pub fn rust_task() {}\n", "utf8");
  writeFileSync(join(root, "src", "main.go"), "package main\nfunc GoTask() {}\n", "utf8");
  writeFileSync(join(root, "src", "ts.ts"), "export function tsTask() { return true; }\n", "utf8");
  try {
    const refreshed = refreshCodebaseMap(root, { cacheDir: cache, rebuild: true });
    assert.equal(refreshed.status, "PASS");
    const app = getCodebaseFile(root, "src/app.py", { cacheDir: cache });
    const file = app.file as Record<string, unknown>;
    assert.ok((file.symbols as Array<Record<string, unknown>>).some((item) => item.name === "run_task"));
    const relations = ((file.relations as Record<string, unknown>).imports_and_reexports ?? []) as Array<Record<string, unknown>>;
    assert.ok(relations.some((item) => item.path === "src/util.py" && item.confidence === "heuristic"));
    const ts = searchCodebaseMap(root, "tsTask", { cacheDir: cache });
    assert.ok((ts.results as Array<Record<string, unknown>>).some((item) => item.path === "src/ts.ts"));
    writeFileSync(join(root, "src", "app.py"), "from .util import helper\ndef renamed_task(value):\n    return helper(value)\n", "utf8");
    const incremental = refreshCodebaseMap(root, { cacheDir: cache });
    assert.equal(incremental.changes.updated, 1);
    assert.equal((searchCodebaseMap(root, "run_task", { cacheDir: cache }).results as unknown[]).length, 0);
    assert.ok((searchCodebaseMap(root, "renamed_task", { cacheDir: cache }).results as Array<Record<string, unknown>>).some((item) => item.path === "src/app.py"));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(cache, { recursive: true, force: true });
  }
});
