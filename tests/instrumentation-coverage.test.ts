import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { auditInstrumentationCoverage, type ModuleCoverage } from "../src/core/instrumentation-coverage.ts";

function moduleFor(report: ReturnType<typeof auditInstrumentationCoverage>, sourceFile: string): ModuleCoverage {
  const module = report.discoveredModules.find((item) => item.sourceFile === sourceFile);
  assert.ok(module, `expected ${sourceFile} in production coverage audit`);
  return module;
}

test("coverage audit discovers production catalogs but excludes tests, docs and scripts", () => {
  const report = auditInstrumentationCoverage(process.cwd());
  assert.ok(report.discoveredModules.length > 40);
  assert.ok(report.discoveredModules.some((item) => item.sourceFile === "src/central/content.ts"));
  assert.ok(report.discoveredModules.some((item) => item.sourceFile === "src/codex/automatic-context-hook.ts"));
  assert.equal(report.discoveredModules.some((item) => item.sourceFile.startsWith("tests/")), false);
  assert.equal(report.discoveredModules.some((item) => item.sourceFile.startsWith("docs/")), false);
  assert.equal(report.discoveredModules.some((item) => item.sourceFile.startsWith("scripts/")), false);
  assert.ok(report.excludedLayers.includes("scripts (CLI entrypoints audited separately)"));
});

test("registered module with no runtime events stays UNKNOWN, not zero usage", () => {
  const report = auditInstrumentationCoverage(process.cwd(), []);
  const mcp = moduleFor(report, "src/mcp/server.ts");
  assert.equal(mcp.registryCoverage, "COVERED");
  assert.equal(mcp.entrypointCoverage, "COVERED");
  assert.equal(mcp.instrumentationCoverage, "UNKNOWN");
  assert.equal(mcp.observedCalls, 0);
  assert.ok(mcp.blindSpots.some((reason) => /no observed runtime event/i.test(reason)));
});

test("observed trace events update execution coverage and last activity", () => {
  const report = auditInstrumentationCoverage(process.cwd(), [{
    id: 1,
    event_id: "evt_1",
    trace_id: "trace_1",
    parent_event_id: null,
    component_id: "integration.mcp",
    operation: "mcp.call.complete",
    session_id: "session_1",
    turn_id: "turn_1",
    tool_use_id: "tool_1",
    task_id: null,
    investigation_id: null,
    skill_id: null,
    project_scope: "coverage-test",
    workspace_scope: null,
    started_at: "2026-11-14T10:00:00.000Z",
    finished_at: "2026-11-14T10:00:00.020Z",
    duration_ms: 20,
    status: "SUCCEEDED",
    source: "test",
    input_count: 1,
    output_count: 1,
    context_size: null,
    source_refs: [],
    reason: null,
    safe_preview: null,
    payload_hash: null,
    created_at: "2026-11-14T10:00:00.020Z",
  }]);
  const mcp = moduleFor(report, "src/mcp/server.ts");
  assert.equal(mcp.instrumentationCoverage, "PARTIAL");
  assert.equal(mcp.observedCalls, 1);
  assert.equal(mcp.lastObservedExecution, "2026-11-14T10:00:00.020Z");
  assert.deepEqual(mcp.observedEvents, ["mcp.call.complete"]);
});

test("instrumentation coverage ignores unrelated component events", () => {
  const report = auditInstrumentationCoverage(process.cwd(), [{
    event_id: "unrelated-event",
    trace_id: "trace-unrelated",
    parent_event_id: null,
    component_id: "core.sqlite-store",
    operation: "bogus.event",
    session_id: null,
    turn_id: null,
    tool_use_id: null,
    task_id: null,
    investigation_id: null,
    skill_id: null,
    project_scope: null,
    workspace_scope: null,
    started_at: "2026-11-14T10:00:00.000Z",
    finished_at: "2026-11-14T10:00:00.010Z",
    duration_ms: 10,
    status: "SUCCEEDED",
    source: "fixture",
    result_count: 0,
    output_count: 0,
    context_records_found: 0,
    context_records_included: 0,
    context_bytes: 0,
    source_refs_json: null,
    reason: null,
    safe_preview: null,
    payload_hash: null,
    created_at: "2026-11-14T10:00:00.010Z",
  }]);
  const store = moduleFor(report, "src/core/store.ts");
  assert.equal(store.instrumentationCoverage, "UNKNOWN");
  assert.deepEqual(store.observedEvents, ["bogus.event"]);
});

test("unregistered or boundaryless source is explicit about blind spots", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-coverage-unregistered-"));
  mkdirSync(join(root, "src", "central"), { recursive: true });
  writeFileSync(join(root, "src", "central", "unregistered.ts"), "export function unregisteredHelper(): string { return 'fixture'; }\n", "utf8");
  try {
    const report = auditInstrumentationCoverage(root, [], { sourceFiles: ["src/central/unregistered.ts"] });
    const module = moduleFor(report, "src/central/unregistered.ts");
    assert.equal(module.sourceDiscovered, true);
    assert.equal(module.registryCoverage, "MISSING");
    assert.equal(module.instrumentationCoverage, "NOT_OBSERVABLE");
    assert.ok(module.blindSpots.includes("source is not represented by a registered component"));
    assert.ok(module.blindSpots.includes("no declared runtime boundary"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("missing entrypoints and callers are reported without inferring a call graph", () => {
  const report = auditInstrumentationCoverage(process.cwd(), [], {
    sourceFiles: ["src/core/store.ts"],
  });
  assert.equal(report.status, "PASS");
  const store = moduleFor(report, "src/core/store.ts");
  assert.equal(store.registryCoverage, "COVERED");
  assert.ok(["COVERED", "PARTIAL", "MISSING"].includes(store.entrypointCoverage));
  assert.ok(Array.isArray(store.discoveredCallerFiles));
  assert.ok(store.callerCoverage !== "UNKNOWN");
});

test("coverage audit blocks paths and catalogs outside the selected root", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-coverage-root-"));
  const outside = mkdtempSync(join(tmpdir(), "bbdb-coverage-outside-"));
  const sentinel = join(outside, "secret.ts");
  writeFileSync(sentinel, "export const sentinel = 'must not be read';\n", "utf8");
  try {
    const report = auditInstrumentationCoverage(root, [], {
      sourceFiles: ["../" + sentinel.split(/[/\\]/u).pop(), sentinel],
      catalogs: ["../outside", "src/core"],
    });
    assert.equal(report.status, "BLOCKED");
    assert.ok(report.invalidInputs.some((value) => value.startsWith("sourceFile:")));
    assert.ok(report.invalidInputs.some((value) => value.startsWith("catalog:")));
    assert.equal(report.discoveredModules.some((item) => item.sourceFile.includes("secret.ts")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

