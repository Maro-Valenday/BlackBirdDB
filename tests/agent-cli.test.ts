import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { attachProcess, recordEvent, registerRun } from "../src/core/agent-runtime-registry.ts";
import { openMigratedStore } from "./support/migrated-store.ts";

function invokeAgentCli(args: string[], dbPath: string) {
  return spawnSync(process.execPath, [resolve("scripts/agent.ts"), ...args, "--db", dbPath], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: process.env,
  });
}

test("Agent CLI reads run, process, event, activity, and status rows from SQLite", (t) => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-agent-cli-"));
  const store = openMigratedStore({ path: join(root, "blackbird.db") });
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });

  const run = registerRun(store.db, {
    runId: "cli-agent-run",
    runtime: "Codex",
    workingDirectory: root,
    projectRoot: root,
    sessionId: "cli-agent-session",
    status: "RUNNING",
    source: "TEST_HARNESS",
    confidence: 1,
  });
  attachProcess(store.db, run.run_id, {
    pid: 88_120,
    ppid: 88_100,
    processCreatedAt: "2026-11-17T09:00:00.000Z",
    executablePath: "C:\\Test\\codex.exe",
    workingDirectory: root,
    role: "AGENT",
    source: "TEST_HARNESS",
    confidence: 1,
  });
  recordEvent(store.db, {
    runId: run.run_id,
    eventType: "FILE_MODIFIED",
    source: "TEST_HARNESS",
    confidence: 1,
    toolName: "apply_patch",
    filePath: "src/example.ts",
    idempotencyKey: "cli-agent-file-change",
  });

  const runs = invokeAgentCli(["runs"], store.path);
  assert.equal(runs.status, 0, runs.stderr);
  assert.match(runs.stdout, /Codex/u);
  assert.match(runs.stdout, /cli-agent/u);

  const detail = invokeAgentCli(["show", run.run_id, "--json"], store.path);
  assert.equal(detail.status, 0, detail.stderr);
  assert.equal(JSON.parse(detail.stdout).run.processes[0].pid, 88_120);

  const processes = invokeAgentCli(["processes"], store.path);
  assert.equal(processes.status, 0, processes.stderr);
  assert.match(processes.stdout, /88120/u);

  const events = invokeAgentCli(["events", run.run_id, "--json"], store.path);
  assert.equal(events.status, 0, events.stderr);
  assert.ok(JSON.parse(events.stdout).events.some((event: { event_type: string }) => event.event_type === "FILE_MODIFIED"));

  const activity = invokeAgentCli(["activity", run.run_id, "--json"], store.path);
  assert.equal(activity.status, 0, activity.stderr);
  assert.ok(JSON.parse(activity.stdout).events.some((event: { file_path: string }) => event.file_path === "src/example.ts"));

  const status = invokeAgentCli(["status", "--json"], store.path);
  assert.equal(status.status, 0, status.stderr);
  assert.ok(JSON.parse(status.stdout).run_counts.some((row: { status: string; count: number }) => row.status === "RUNNING" && row.count === 1));

  const reconcile = invokeAgentCli(["reconcile"], store.path);
  assert.equal(reconcile.status, 1);
  assert.match(reconcile.stderr, /RECONCILE_DISABLED_IN_TEST_HARNESS/u);
});

test("Agent CLI hides private run identity, process data, activity, and status counts", (t) => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-agent-cli-private-"));
  const store = openMigratedStore({ path: join(root, "blackbird.db") });
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });

  const privateRoot = join(root, "private-project");
  const run = registerRun(store.db, {
    runId: "cli-private-run",
    runtime: "Codex",
    workingDirectory: privateRoot,
    projectRoot: privateRoot,
    sessionId: "cli-private-session",
    visibility: "SESSION_PRIVATE",
    status: "RUNNING",
    source: "TEST_HARNESS",
    confidence: 1,
  });
  attachProcess(store.db, run.run_id, {
    pid: 99_111,
    ppid: 99_100,
    processCreatedAt: "2026-11-17T10:00:00.000Z",
    executablePath: "C:\\Private\\codex.exe",
    workingDirectory: privateRoot,
    role: "AGENT",
    source: "TEST_HARNESS",
    confidence: 1,
  });
  recordEvent(store.db, {
    runId: run.run_id,
    eventType: "FILE_MODIFIED",
    source: "TEST_HARNESS",
    confidence: 1,
    toolName: "apply_patch",
    filePath: "private/secret.ts",
    idempotencyKey: "cli-private-file-change",
  });

  const runs = invokeAgentCli(["runs", "--json"], store.path);
  assert.equal(runs.status, 0, runs.stderr);
  assert.deepEqual(JSON.parse(runs.stdout).runs, []);
  assert.doesNotMatch(runs.stdout, /cli-private-run|private-project|cli-private-session/u);

  const processes = invokeAgentCli(["processes", "--json"], store.path);
  assert.equal(processes.status, 0, processes.stderr);
  assert.deepEqual(JSON.parse(processes.stdout).processes, []);
  assert.doesNotMatch(processes.stdout, /99111|Private|private-project/u);

  const missingDetail = invokeAgentCli(["show", "missing-run", "--json"], store.path);
  const hiddenDetail = invokeAgentCli(["show", run.run_id, "--json"], store.path);
  assert.equal(hiddenDetail.status, missingDetail.status);
  assert.equal(hiddenDetail.stderr, missingDetail.stderr);
  assert.doesNotMatch(`${hiddenDetail.stdout}${hiddenDetail.stderr}`, /private-project|99111|secret\.ts/u);

  for (const command of ["events", "activity"]) {
    const missing = invokeAgentCli([command, "missing-run", "--json"], store.path);
    const hidden = invokeAgentCli([command, run.run_id, "--json"], store.path);
    assert.equal(hidden.status, missing.status);
    assert.equal(hidden.stdout, missing.stdout);
    assert.equal(hidden.stderr, missing.stderr);
    assert.doesNotMatch(`${hidden.stdout}${hidden.stderr}`, /private-project|99111|secret\.ts/u);
  }

  const status = invokeAgentCli(["status", "--json"], store.path);
  assert.equal(status.status, 0, status.stderr);
  const counts = JSON.parse(status.stdout) as { run_counts: Array<{ status: string; count: number }>; process_counts: Array<{ status: string; count: number }> };
  assert.deepEqual(counts.run_counts, []);
  assert.deepEqual(counts.process_counts, []);
});
