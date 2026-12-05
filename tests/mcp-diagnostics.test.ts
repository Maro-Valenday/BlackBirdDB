import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

type DiagnosticCheck = {
  check_id: string;
  status: string;
  details?: Record<string, unknown>;
  trace_id?: string;
};
type DiagnosticReport = {
  schema_version: string;
  mode: string;
  checks: DiagnosticCheck[];
  cleanup: { status: string };
  summary: Record<string, number>;
};

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const runner = join(repoRoot, "scripts", "mcp-diagnostics.ts");

function run(mode: string, extraEnv: Record<string, string> = {}): { exitCode: number; report: DiagnosticReport; stderr: string } {
  const result = spawnSync(process.execPath, [runner, "--mode", mode, "--json"], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, BBDB_OTEL_ENABLED: "false", ...extraEnv },
  });
  assert.equal(result.error, undefined, result.error?.message);
  // STDIO MCP diagnostics may write sanitized operational logs to stderr. The
  // protocol/report channel is stdout, so validate that channel by parsing the
  // complete JSON report and keep stderr available for callers that want to
  // inspect it without treating expected diagnostics as a protocol failure.
  const report = JSON.parse(result.stdout) as DiagnosticReport;
  return { exitCode: result.status ?? -1, report, stderr: result.stderr };
}

function check(report: DiagnosticReport, id: string): DiagnosticCheck {
  const value = report.checks.find((entry) => entry.check_id === id);
  assert.ok(value, `missing diagnostic check ${id}`);
  return value;
}

test("static diagnostics detect no current contract/runtime drift", () => {
  const { exitCode, report } = run("static");
  assert.equal(exitCode, 0);
  assert.equal(report.schema_version, "1.0.0");
  assert.equal(report.mode, "static");
  const surface = check(report, "contract.runtime_surface");
  assert.equal(surface.status, "PASS");
  assert.equal(surface.details?.missing instanceof Array ? surface.details.missing.length : -1, 0);
  assert.equal(surface.details?.extra instanceof Array ? surface.details.extra.length : -1, 0);
  assert.equal(surface.details?.drift instanceof Array ? surface.details.drift.length : -1, 0);
  assert.equal(surface.details?.handlers_missing instanceof Array ? surface.details.handlers_missing.length : -1, 0);
  const manifest = check(report, "contract.tool_diagnostic_manifest").details?.tools as Array<Record<string, unknown>>;
  assert.equal(manifest.find((entry) => entry.tool_name === "engineering_invariants")?.tested_status, "SKIPPED");
  assert.equal(manifest.find((entry) => entry.tool_name === "memory_save")?.risk_classification, "PRODUCTION_MUTATING");
  assert.equal(manifest.find((entry) => entry.tool_name === "memory_save")?.tested_status, "SKIPPED");
  assert.equal(manifest.find((entry) => entry.tool_name === "ai_panic")?.risk_classification, "EXTERNAL_ACTION");
  assert.equal(report.cleanup.status, "PASS");
});

test("isolated diagnostics exercise real protocol and observability correlation", () => {
  const { exitCode, report } = run("isolated");
  assert.equal(exitCode, 0);
  for (const id of [
    "protocol.initialize",
    "protocol.capability_negotiation",
    "protocol.initialized_notification",
    "protocol.ping",
    "protocol.tools_list",
    "protocol.safe_tool_call",
    "protocol.unknown_method",
    "protocol.parse_error",
    "protocol.invalid_params",
    "observability.lifecycle_spans",
    "observability.shutdown_span",
  ]) assert.equal(check(report, id).status, "PASS", id);
  const safeCall = check(report, "protocol.safe_tool_call");
  assert.match(safeCall.trace_id ?? "", /^[0-9a-f]{32}$/u);
  assert.equal(report.cleanup.status, "PASS");
});

test("security diagnostics stay isolated and do not emit raw payloads", () => {
  const { exitCode, report, stderr } = run("security");
  assert.equal(exitCode, 0);
  assert.equal(check(report, "security.isolated_database").status, "PASS");
  assert.equal(check(report, "security.session_private_isolation").status, "PASS");
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes("Authorization"), false);
  assert.equal(serialized.includes("password="), false);
  assert.equal(stderr.includes("Authorization"), false);
  assert.equal(stderr.includes("password="), false);
  assert.equal(report.cleanup.status, "PASS");
});

test("Inspector mode reports availability honestly without becoming a runtime dependency", () => {
  const { exitCode, report } = run("inspector");
  assert.equal(exitCode, 0);
  const inspector = report.checks.find((entry) => entry.check_id === "inspector.execution" || entry.check_id === "inspector.availability");
  assert.ok(inspector, "missing Inspector diagnostic check");
  assert.ok(["PASS", "NOT_MEASURED", "BLOCKED"].includes(inspector.status));
  assert.equal(report.cleanup.status, "PASS");
});

test("Inspector mode executes list, safe call and error probes from an explicit command template", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-mcp-inspector-test-"));
  const fake = join(root, "fake-inspector.mjs");
  writeFileSync(fake, [
    "const args = process.argv.slice(2);",
    "const method = args[args.indexOf('--method') + 1];",
    "const tool = args[args.indexOf('--tool-name') + 1];",
    "if (method === 'tools/list') process.stdout.write(JSON.stringify({ result: { tools: Array.from({ length: 11 }, (_, i) => ({ name: `fixture_${i}` })) } }));",
    "else if (tool === '__bbdb_diagnostic_missing_tool__') { process.stderr.write(JSON.stringify({ error: { code: 'tool_not_found', message: 'fixture tool not found' } })); process.exitCode = 5; }",
    "else process.stdout.write(JSON.stringify({ result: { content: [{ type: 'text', text: 'fixture' }] } }));",
  ].join("\n"), "utf8");
  try {
    const template = `node \"${fake}\" --method {method} {tool_flag} {tool_args_flags} {server}`;
    const { exitCode, report } = run("inspector", { BBDB_MCP_INSPECTOR_COMMAND: template });
    assert.equal(exitCode, 0);
    assert.equal(check(report, "inspector.tools_list").status, "PASS");
    assert.equal(check(report, "inspector.safe_tool_call").status, "PASS");
    assert.equal(check(report, "inspector.error_handling").status, "PASS");
    assert.equal(check(report, "inspector.execution").status, "PASS");
    assert.equal(check(report, "inspector.tools_list").details?.tools_count, 11);
    assert.equal(check(report, "inspector.safe_tool_call").details?.safe_call_succeeded, true);
    assert.equal(check(report, "inspector.error_handling").details?.expected_error_observed, true);
    assert.equal(report.cleanup.status, "PASS");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("full diagnostics has bounded machine-readable cleanup result", () => {
  const { exitCode, report } = run("full");
  assert.equal(exitCode, 0);
  assert.equal(report.cleanup.status, "PASS");
  assert.equal(report.summary.FAIL, 0);
  const manifest = check(report, "contract.tool_diagnostic_manifest").details?.tools as Array<Record<string, unknown>>;
  assert.equal(manifest.find((entry) => entry.tool_name === "engineering_invariants")?.tested_status, "PASS");
  assert.equal(manifest.find((entry) => entry.tool_name === "memory_save")?.tested_status, "PASS");
  assert.equal(manifest.find((entry) => entry.tool_name === "memory_save")?.risk_classification, "PRODUCTION_MUTATING");
  assert.equal(manifest.find((entry) => entry.tool_name === "memory_save")?.test_execution_classification, "CONTROLLED_WRITE_DISPOSABLE");
  assert.equal(manifest.find((entry) => entry.tool_name === "memory_search")?.tested_status, "PASS");
  assert.equal(manifest.find((entry) => entry.tool_name === "ai_panic")?.risk_classification, "EXTERNAL_ACTION");
  assert.equal(manifest.find((entry) => entry.tool_name === "ai_panic")?.tested_status, "SKIPPED");
  assert.equal(manifest.find((entry) => entry.tool_name === "coordination")?.tested_status, "SKIPPED");
  assert.equal(manifest.find((entry) => entry.tool_name === "coordination")?.test_execution_classification, "NONE");
  assert.match(String(manifest.find((entry) => entry.tool_name === "coordination")?.skipped_reason), /does not declare event_publish\/event_feed/u);
  assert.equal(check(report, "security.session_private_isolation").status, "PASS");
  assert.ok(report.checks.length >= 9);
  for (const entry of report.checks) {
    assert.ok(entry.check_id.length <= 120);
    assert.ok(entry.status.length <= 32);
    assert.ok((entry.details === undefined || JSON.stringify(entry.details).length <= 4_000));
  }
});
