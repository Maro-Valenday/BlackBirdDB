import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { createObservabilityRecorder, observabilityEnabled, readObservabilityRows, buildObservabilityReport, clearObservability } from "../src/core/observability.ts";
import { migrate, openStore, type Store } from "../src/core/store.ts";
import { createServer, type Server } from "../src/mcp/server.ts";
import { fileURLToPath } from "node:url";

const OBSERVABILITY_CLI = fileURLToPath(new URL("../scripts/memory-observability.ts", import.meta.url));

const ROOT = join(process.cwd());
const LAB = join(ROOT, "scripts", "memory-observability-lab.ts");

function call(server: Server, id: number, name: string, args: Record<string, unknown>): Record<string, unknown> {
  const line = server.handleLine(JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args, _meta: { "ai.opencode/sessionID": "observability-test-session" } },
  }));
  assert.notEqual(line, null);
  return JSON.parse(line!) as Record<string, unknown>;
}

interface Fixture {
  root: string;
  dbPath: string;
  obsPath: string;
  store: Store;
  server: Server;
  recorder: ReturnType<typeof createObservabilityRecorder>;
}

function fixture(label: string, enabled: boolean, options: { maxEvents?: number; path?: string } = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), `bbdb-observability-test-${label}-`));
  const dbPath = join(root, "memory.db");
  const obsPath = options.path ?? join(root, "observability.db");
  const store = openStore({ path: dbPath, schemaCheck: "skip" });
  migrate(store.db);
  const recorder = createObservabilityRecorder({ enabled, path: obsPath, maxEvents: options.maxEvents ?? 5000 });
  const server = createServer({ openStore: () => store, defaultProject: "observability-test-project", observability: recorder, log: () => {} });
  return { root, dbPath, obsPath, store, server, recorder };
}

function closeFixture(fx: Fixture): void {
  fx.server.close();
  fx.store.close();
  rmSync(fx.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
}

test("observability is disabled by default and creates no store", (t) => {
  assert.equal(observabilityEnabled({}), false);
  const fx = fixture("off", false);
  t.after(() => closeFixture(fx));
  call(fx.server, 1, "memory_search", { query: "nothing" });
  fx.server.close();
  assert.equal(existsSync(fx.obsPath), false);
});

test("observability records real tool outcomes without memory content or secrets", (t) => {
  const fx = fixture("privacy", true);
  t.after(() => closeFixture(fx));
  const secret = "OBSERVABILITY-PRIVATE-CANARY-4F8D";
  const body = `temporary body ${secret}`;
  const saved = call(fx.server, 1, "memory_save", { title: "Private observability anchor", body, kind: "fact", evidence: "test evidence" });
  const structured = (saved.result as Record<string, unknown>).structuredContent as Record<string, unknown>;
  const id = structured.id;
  assert.equal(typeof id, "string");
  call(fx.server, 2, "memory_search", { query: "Private observability anchor", view: "compact" });
  call(fx.server, 3, "memory_get", { id });
  call(fx.server, 4, "memory_get", { id });
  call(fx.server, 5, "memory_search", { query: "zzzxylophoneq" });
  call(fx.server, 6, "memory_search", { query: "zzzxylophoneq" });
  const invalid = call(fx.server, 7, "memory_search", { query: "boolean", include_history: "true" });
  assert.equal((invalid.result as Record<string, unknown>).isError, true);
  call(fx.server, 8, "memory_lifecycle", { operation: "reinforce", record_id: id, source_type: "test", source_ref: "observability" });
  fx.server.close();

  const rows = readObservabilityRows(fx.obsPath);
  assert.equal(rows.length, 8);
  assert.ok(rows.some((row) => row.tool === "memory_search" && row.view_mode === "compact"));
  assert.ok(rows.some((row) => row.tool === "memory_search" && row.empty_result === true));
  assert.ok(rows.some((row) => row.tool === "memory_get" && row.repeat_kind === "get_after_search"));
  assert.ok(rows.some((row) => row.tool === "memory_get" && row.repeat_kind === "same_get"));
  assert.ok(rows.some((row) => row.search_get_overlap_records === 1 && (row.search_get_overlap_tokens ?? 0) > 0));
  assert.ok(rows.some((row) => row.error_code === "ARG_INVALID" && !row.success));
  assert.ok(rows.some((row) => row.tool === "memory_lifecycle" && row.operation === "reinforce"));
  const serialized = JSON.stringify(rows);
  assert.equal(serialized.includes(secret), false);
  assert.equal(serialized.includes(body), false);
  assert.equal(serialized.includes("Private observability anchor"), false);
  assert.equal(serialized.includes(String(id)), false);
  assert.equal(serialized.includes("observability-test-project"), false);
  const report = buildObservabilityReport(rows);
  assert.equal(report.empty_searches, 2);
  assert.equal(report.status, "MEASURED");
});

test("observability retention and clear keep a bounded local store", (t) => {
  const fx = fixture("retention", true, { maxEvents: 3 });
  t.after(() => closeFixture(fx));
  const recorder = fx.recorder;
  assert.ok(recorder !== null);
  for (let i = 0; i < 5; i += 1) {
    recorder.record({
      tool: "memory_search",
      args: { query: `retention-${i}` },
      result: { content: [{ type: "text", text: "{\"hits\":[]}" }], structuredContent: { hits: [] } },
      sessionId: null,
      durationMs: i + 1,
    });
  }
  recorder.close();
  assert.equal(readObservabilityRows(fx.obsPath).length, 3);
  assert.equal(clearObservability(fx.obsPath), 3);
  assert.deepEqual(readObservabilityRows(fx.obsPath), []);
});

test("observability CLI clear requires confirmation and disposable attestation", (t) => {
  const fx = fixture("clear-cli", true);
  t.after(() => closeFixture(fx));
  fx.recorder?.record({ tool: "memory_search", args: { query: "clear-cli" }, result: { structuredContent: { hits: [] } }, sessionId: null, durationMs: 1 });
  fx.recorder?.close();
  const missingConfirm = spawnSync(process.execPath, [OBSERVABILITY_CLI, "--clear", "--disposable", "--path", fx.obsPath], { cwd: ROOT, encoding: "utf8", windowsHide: true });
  assert.notEqual(missingConfirm.status, 0);
  assert.match(`${missingConfirm.stdout}\n${missingConfirm.stderr}`, /--confirm/iu);
  const missingAttestationEnv = { ...process.env };
  delete missingAttestationEnv.BBDB_DIAGNOSTIC_MODE;
  delete missingAttestationEnv.BBDB_DIAGNOSTIC_ROOT;
  delete missingAttestationEnv.BBDB_DIAGNOSTIC_PRODUCTION_DB;
  const missingAttestation = spawnSync(process.execPath, [OBSERVABILITY_CLI, "--clear", "--confirm", "--path", fx.obsPath], {
    cwd: ROOT,
    env: missingAttestationEnv,
    encoding: "utf8",
    windowsHide: true,
  });
  assert.notEqual(missingAttestation.status, 0);
  assert.match(`${missingAttestation.stdout}\n${missingAttestation.stderr}`, /--disposable|diagnostic attestation/iu);
  const accepted = spawnSync(process.execPath, [OBSERVABILITY_CLI, "--clear", "--confirm", "--disposable", "--path", fx.obsPath], { cwd: ROOT, encoding: "utf8", windowsHide: true });
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /cleared_events:/u);
  assert.deepEqual(readObservabilityRows(fx.obsPath), []);
});

test("observability CLI clear rejects the repository production path before delete", () => {
  const result = spawnSync(process.execPath, [OBSERVABILITY_CLI, "--clear", "--confirm", "--disposable", "--path", "data/blackbird-observability.db"], { cwd: ROOT, encoding: "utf8", windowsHide: true });
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}\n${result.stderr}`, /repository production observability/iu);
});

test("observability write failures do not fail a memory operation", (t) => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-observability-failure-"));
  const badPath = join(root, "not-a-file");
  mkdirSync(badPath);
  const fx = fixture("failure", true, { path: badPath });
  t.after(() => {
    closeFixture(fx);
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });
  const response = call(fx.server, 1, "memory_search", { query: "failure-isolated" });
  assert.notEqual((response.result as Record<string, unknown>).isError, true);
  fx.server.close();
  assert.ok((fx.recorder?.writeFailures ?? 0) >= 1);
});

test("non-applicable fields stay N/A instead of becoming zeroes", (t) => {
  const fx = fixture("na", true);
  t.after(() => closeFixture(fx));
  call(fx.server, 1, "memory_save", { title: "N/A metrics", body: "body", kind: "fact" });
  fx.server.close();
  const rows = readObservabilityRows(fx.obsPath);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.result_count, null);
  assert.equal(rows[0]!.empty_result, null);
  assert.equal(rows[0]!.view_mode, null);
  assert.equal(rows[0]!.scope_category, null);
  assert.equal(buildObservabilityReport(rows).empty_searches, null);
});

test("overhead lab uses temporary databases and records every attempted tool call", (t) => {
  const outDir = mkdtempSync(join(tmpdir(), "bbdb-observability-lab-report-"));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  const output = execFileSync(process.execPath, [LAB, "--rounds", "2", "--out-dir", outDir], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 2 * 1024 * 1024,
  });
  const report = JSON.parse(output) as { status: string; baseline: { event_count: number; observability_file_created: boolean }; candidate: { calls: number; event_count: number; dropped_events: number }; overhead: { elapsed_delta_ms: number | null } };
  assert.equal(report.status, "PASS");
  assert.equal(report.baseline.event_count, 0);
  assert.equal(report.baseline.observability_file_created, false);
  assert.equal(report.candidate.event_count, report.candidate.calls);
  assert.equal(report.candidate.dropped_events, 0);
  assert.equal(typeof report.overhead.elapsed_delta_ms, "number");
});

