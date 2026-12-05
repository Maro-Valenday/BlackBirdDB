import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request as httpRequest } from "node:http";

import { createRuntimeTraceRecorder } from "../src/core/runtime-trace.ts";
import { attachProcess, recordEvent, registerRun } from "../src/core/agent-runtime-registry.ts";
import { createUiServer, type UiServerHandle } from "../src/ui/server.ts";
import { openMigratedStore } from "./support/migrated-store.ts";

async function listening(ui: UiServerHandle): Promise<void> {
  if (ui.server.listening) return;
  await new Promise<void>((resolve) => ui.server.once("listening", () => resolve()));
}

async function request(ui: UiServerHandle, path: string, init: RequestInit = {}): Promise<Response> {
  await listening(ui);
  const headers = new Headers(init.headers);
  if (!headers.has("host")) headers.set("host", `${ui.host}:${ui.port}`);
  return fetch(`http://${ui.host}:${ui.port}${path}`, { ...init, headers });
}

async function rawRequest(ui: UiServerHandle, path: string, headers: Record<string, string>): Promise<number> {
  await listening(ui);
  return new Promise<number>((resolve, reject) => {
    const req = httpRequest({ host: ui.host, port: ui.port, path, method: "GET", headers }, (res) => {
      res.resume();
      res.once("end", () => resolve(res.statusCode ?? 0));
    });
    req.once("error", reject);
    req.end();
  });
}

test("BBDB UI serves primary trace data with loopback token and read-only boundaries", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-ui-server-"));
  const dbPath = join(root, "blackbird.db");
  const store = openMigratedStore({ path: dbPath });
  const recorder = createRuntimeTraceRecorder(store.db);
  const started = recorder.start({
    eventId: "ui-test-event",
    traceId: "ui-test-trace",
    componentId: "integration.mcp",
    operation: "memory_search",
    sessionId: "ui-test-session",
    turnId: "ui-turn",
    taskId: "ui-task",
    investigationId: "ui-investigation",
    skillId: "ui-skill",
    projectScope: "ui-project",
    source: "test",
    safePreview: { tool: "memory_search" },
  });
  assert.ok(started);
  recorder.finish(started.event_id, { status: "SUCCEEDED", durationMs: 2, finishedAt: new Date().toISOString(), outputCount: 1 });
  recorder.record({
    eventId: "ui-test-handler",
    traceId: "ui-test-trace",
    parentEventId: "ui-test-event",
    componentId: "memory.retrieval",
    operation: "handler:memory_search",
    sessionId: "ui-test-session",
    status: "SUCCEEDED",
    outputCount: 1,
    source: "test",
  });
  recorder.record({
    eventId: "ui-test-context",
    traceId: "ui-test-trace",
    componentId: "memory.context",
    operation: "context_delivery",
    sessionId: "ui-test-session",
    status: "SUCCEEDED",
    outputCount: 1,
    source: "codex-context",
  });
  recorder.record({
    eventId: "ui-test-coordination",
    traceId: "ui-test-trace",
    componentId: "coordination.workspace",
    operation: "handoff_offer",
    sessionId: "ui-test-session",
    status: "SUCCEEDED",
    outputCount: 1,
    source: "coordination-hook",
  });
  recorder.record({
    eventId: "ui-test-health",
    traceId: "ui-test-trace",
    componentId: "core.health-status",
    operation: "health.read",
    sessionId: "ui-test-session",
    status: "SUCCEEDED",
    outputCount: 1,
    source: "health-status",
  });
  const agentRun = registerRun(store.db, {
    runId: "ui-agent-run",
    runtime: "Codex",
    workingDirectory: root,
    projectRoot: root,
    sessionId: "ui-agent-session",
    status: "STARTING",
    source: "TEST_HARNESS",
    confidence: 1,
  });
  attachProcess(store.db, agentRun.run_id, {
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
    runId: agentRun.run_id,
    eventType: "FILE_MODIFIED",
    source: "TEST_HARNESS",
    confidence: 1,
    toolName: "apply_patch",
    filePath: "src/example.ts",
    idempotencyKey: "ui-agent-file-change",
  });
  const privateRun = registerRun(store.db, {
    runId: "ui-private-agent-run",
    runtime: "Codex",
    workingDirectory: join(root, "private-project"),
    projectRoot: join(root, "private-project"),
    sessionId: "ui-private-agent-session",
    visibility: "SESSION_PRIVATE",
    status: "RUNNING",
    source: "TEST_HARNESS",
    confidence: 1,
  });
  attachProcess(store.db, privateRun.run_id, {
    pid: 88_199,
    ppid: 88_100,
    processCreatedAt: "2026-11-17T09:01:00.000Z",
    executablePath: "C:\\Private\\codex.exe",
    workingDirectory: join(root, "private-project"),
    role: "AGENT",
    source: "TEST_HARNESS",
    confidence: 1,
  });
  attachProcess(store.db, privateRun.run_id, {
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
    runId: privateRun.run_id,
    eventType: "FILE_MODIFIED",
    source: "TEST_HARNESS",
    confidence: 1,
    toolName: "apply_patch",
    filePath: "private-secret.txt",
    idempotencyKey: "ui-private-agent-file-change",
  });
  store.db.exec("CREATE TABLE IF NOT EXISTS experience_rating_history (id TEXT PRIMARY KEY, precedent_id TEXT NOT NULL, project TEXT NOT NULL, trigger_feedback_id TEXT, score_v1 REAL NOT NULL, score_v3 REAL NOT NULL, weighted_observations REAL NOT NULL, explanation_json TEXT NOT NULL, calculated_at TEXT NOT NULL)");
  store.db.prepare("INSERT INTO experience_rating_history(id,precedent_id,project,trigger_feedback_id,score_v1,score_v3,weighted_observations,explanation_json,calculated_at) VALUES(?,?,?,?,?,?,?,?,?)").run("ui-experience-history", "ui-precedent", "ui-project", null, 0.5, 0.75, 1, "{}", "2026-11-13T00:00:00.000Z");
  store.close();

  const ui = createUiServer({ dbPath, root: process.cwd(), port: 0, token: "ui-test-token" });
  t.after(async () => {
    await ui.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });
  await listening(ui);
  assert.equal(ui.host, "127.0.0.1");
  assert.ok(ui.port > 0);
  const sameOrigin = `http://127.0.0.1:${ui.port}`;

  const noToken = await request(ui, "/api/health");
  assert.equal(noToken.status, 401);
  const wrongToken = await request(ui, "/api/health", { headers: { authorization: "Bearer wrong" } });
  assert.equal(wrongToken.status, 401);

  const page = await request(ui, `/?token=${encodeURIComponent(ui.token)}`);
  assert.equal(page.status, 200);
  const pageText = await page.text();
  assert.match(pageText, /BBDB Observatory/);
  assert.match(pageText, /Architecture Visualizer/);
  assert.match(pageText, /Brain Inspector/);
  assert.match(pageText, /Memory Explorer/);
  assert.match(pageText, /Coordination Monitor/);
  assert.match(pageText, /Agent Runs/);
  assert.match(pageText, /\/api\/architecture/);
  assert.match(pageText, /\/api\/sessions/);
  assert.match(pageText, /\/api\/component\//);

  const agentRunsPage = await request(ui, `/agent-runs?token=${encodeURIComponent(ui.token)}`);
  assert.equal(agentRunsPage.status, 200);
  const agentRunsHtml = await agentRunsPage.text();
  assert.match(agentRunsHtml, /Agent Runs/);
  assert.match(agentRunsHtml, /\/api\/agent-runs/);
  const agentRuns = await request(ui, "/api/agent-runs?limit=10", { headers: { authorization: `Bearer ${ui.token}` } });
  assert.equal(agentRuns.status, 200);
  const agentRunsBody = await agentRuns.json() as { state?: string; source?: string; runs?: Array<{ run_id?: string; runtime?: string; status?: string }> };
  assert.equal(agentRunsBody.state, "OBSERVED");
  assert.equal(agentRunsBody.source, "primary.agent_runs");
  assert.ok(agentRunsBody.runs?.some((run) => run.run_id === "ui-agent-run" && run.runtime === "Codex"));
  assert.ok(!agentRunsBody.runs?.some((run) => run.run_id === "ui-private-agent-run"));
  const agentProcesses = await request(ui, "/api/agent-processes?limit=10", { headers: { authorization: `Bearer ${ui.token}` } });
  assert.equal(agentProcesses.status, 200);
  const agentProcessesBody = await agentProcesses.json() as { processes?: Array<{ pid?: number; run_links?: Array<{ run_id?: string }> }> };
  assert.ok(agentProcessesBody.processes?.some((process) => process.pid === 88_120
    && process.run_links?.some((link) => link.run_id === "ui-agent-run")
    && !process.run_links?.some((link) => link.run_id === "ui-private-agent-run")));
  assert.ok(!agentProcessesBody.processes?.some((process) => process.pid === 88_199));
  assert.ok(!JSON.stringify(agentProcessesBody).includes("C:\\Private\\codex.exe"));
  const agentDetail = await request(ui, "/api/agent-runs/ui-agent-run", { headers: { authorization: `Bearer ${ui.token}` } });
  assert.equal(agentDetail.status, 200);
  const agentDetailBody = await agentDetail.json() as { run?: { processes?: Array<{ pid?: number }> } };
  assert.equal(agentDetailBody.run?.processes?.[0]?.pid, 88_120);
  const agentActivity = await request(ui, "/api/agent-runs/ui-agent-run/activity", { headers: { authorization: `Bearer ${ui.token}` } });
  assert.equal(agentActivity.status, 200);
  const agentActivityBody = await agentActivity.json() as { events?: Array<{ event_type?: string; file_path?: string }> };
  assert.ok(agentActivityBody.events?.some((event) => event.event_type === "FILE_MODIFIED" && event.file_path === "src/example.ts"));
  for (const route of ["/api/agent-runs/ui-private-agent-run", "/api/agent-runs/ui-private-agent-run/events", "/api/agent-runs/ui-private-agent-run/activity"]) {
    const hidden = await request(ui, route, { headers: { authorization: `Bearer ${ui.token}` } });
    assert.equal(hidden.status, 404, route);
    assert.deepEqual(await hidden.json(), { error: "AGENT_RUN_NOT_FOUND" });
  }
  const agentMutation = await request(ui, "/api/agent-runs", { method: "POST", headers: { authorization: `Bearer ${ui.token}`, origin: sameOrigin } });
  assert.equal(agentMutation.status, 405);

  const health = await request(ui, "/api/health", { headers: { authorization: `Bearer ${ui.token}` } });
  assert.equal(health.status, 200);
  const healthBody = await health.json() as { runtime_trace?: { state?: string }; subsystem_storage?: { experience?: { status?: string; source?: string; tables?: Array<{ table?: string; count?: number }> }; ai_panic?: { status?: string; source?: string } } };
  assert.equal(healthBody.runtime_trace?.state, "HEALTHY");
  assert.equal(healthBody.subsystem_storage?.experience?.status, "OBSERVED");
  assert.equal(healthBody.subsystem_storage?.experience?.source, "primary.sqlite");
  assert.ok(healthBody.subsystem_storage?.experience?.tables?.some((table) => table.table === "experience_rating_history" && table.count === 1));
  assert.equal(healthBody.subsystem_storage?.ai_panic?.source, "primary.sqlite");

  const traces = await request(ui, "/api/traces?session=ui-test-session", { headers: { authorization: `Bearer ${ui.token}` } });
  assert.equal(traces.status, 200);
  const traceBody = await traces.json() as { source?: string; events?: Array<{ trace_id?: string; status?: string }> };
  assert.equal(traceBody.source, "primary.runtime_trace_events");
  assert.ok(traceBody.events?.some((event) => event.trace_id === "ui-test-trace" && event.status === "SUCCEEDED"));

  const filtered = await request(ui, "/api/traces?project=ui-project&turn=ui-turn&operation=memory_search", { headers: { authorization: `Bearer ${ui.token}` } });
  assert.equal(filtered.status, 200);
  const filteredBody = await filtered.json() as { events?: Array<{ project_scope?: string; turn_id?: string; operation?: string }> };
  assert.ok(filteredBody.events?.every((event) => event.project_scope === "ui-project" && event.turn_id === "ui-turn" && event.operation === "memory_search"));

  const subsystems = await request(ui, "/api/subsystems", { headers: { authorization: `Bearer ${ui.token}` } });
  assert.equal(subsystems.status, 200);
  const subsystemBody = await subsystems.json() as { source?: string; subsystems?: { experience?: { status?: string; source?: string; tables?: Array<{ latest?: Array<Record<string, unknown>> }> }; memory?: { status?: string }; maintenance?: { tables?: Array<{ latest?: Array<Record<string, unknown>> }> }; archives?: { status?: string; reason?: string } } };
  assert.equal(subsystemBody.source, "primary.sqlite");
  assert.equal(subsystemBody.subsystems?.experience?.status, "OBSERVED");
  assert.equal(subsystemBody.subsystems?.experience?.source, "primary.sqlite");
  assert.ok(subsystemBody.subsystems?.experience?.tables?.some((table) => table.latest?.some((row) => row.id === "ui-experience-history")));
  assert.equal(subsystemBody.subsystems?.memory?.status, "OBSERVED");
  assert.ok(subsystemBody.subsystems?.maintenance?.tables?.some((table) => table.latest?.some((row) => row.id === "ui-test-event" || row.event_id === "ui-test-event")));
  assert.equal(subsystemBody.subsystems?.archives?.status, "UNKNOWN");
  assert.match(String(subsystemBody.subsystems?.archives?.reason), /filesystem_artifact/);

  const components = await request(ui, "/api/components", { headers: { authorization: `Bearer ${ui.token}` } });
  assert.equal(components.status, 200);
  const matrixBody = await components.json() as { validation?: unknown[]; matrix?: Array<{ componentId?: string; invoked?: string; executed?: string; output_delivered?: string }> };
  assert.deepEqual(matrixBody.validation, []);
  const mcp = matrixBody.matrix?.find((row) => row.componentId === "integration.mcp");
  assert.equal(mcp?.invoked, "INVOKED");
  assert.equal(mcp?.executed, "EXECUTED");
  assert.equal(mcp?.output_delivered, "OUTPUT_DELIVERED");
  const healthMatrix = matrixBody.matrix?.find((row) => row.componentId === "core.health-status");
  assert.equal(healthMatrix?.executed, "EXECUTED");
  assert.equal(healthMatrix?.output_delivered, "UNKNOWN");
  const contextMatrix = matrixBody.matrix?.find((row) => row.componentId === "memory.context");
  assert.equal(contextMatrix?.output_delivered, "OUTPUT_DELIVERED");
  const filteredComponents = await request(ui, "/api/components?project=ui-project&turn=ui-turn&operation=memory_search", { headers: { authorization: `Bearer ${ui.token}` } });
  assert.equal(filteredComponents.status, 200);
  const filteredComponentBody = await filteredComponents.json() as { matrix?: Array<{ componentId?: string; invoked?: string }> };
  assert.equal(filteredComponentBody.matrix?.find((row) => row.componentId === "integration.mcp")?.invoked, "INVOKED");
  const matrixHtml = await pageText;
  assert.match(matrixHtml, /Known limitations/);

  const architecture = await request(ui, "/api/architecture?session=ui-test-session", { headers: { authorization: `Bearer ${ui.token}` } });
  assert.equal(architecture.status, 200);
  const architectureBody = await architecture.json() as { edges?: Array<{ type?: string; source?: string; target?: string; event_id?: string; provenance?: string }> };
  assert.ok(architectureBody.edges?.some((edge) => edge.type === "runtime_invocation" && edge.source === "integration.mcp" && edge.target === "memory.retrieval" && edge.provenance === "primary.runtime_trace_events"));
  assert.ok(architectureBody.edges?.some((edge) => edge.type === "static_dependency" && edge.provenance === "component_registry.dependencies"));
  assert.ok(architectureBody.edges?.some((edge) => edge.type === "context_delivery" && edge.source === "memory.context" && edge.target === "host.codex-hooks"));
  assert.ok(architectureBody.edges?.some((edge) => edge.type === "inter_agent_exchange" && edge.source === "coordination.workspace" && edge.target === "host.codex-hooks"));
  assert.ok(architectureBody.edges?.some((edge) => edge.type === "storage_interaction" && edge.target === "core.sqlite-store"));
  assert.ok(!architectureBody.edges?.some((edge) => edge.type === "storage_interaction" && edge.source === "core.health-status" && edge.event_id === "ui-test-health"));

  const sessions = await request(ui, "/api/sessions?session=ui-test-session", { headers: { authorization: `Bearer ${ui.token}` } });
  assert.equal(sessions.status, 200);
  const sessionsBody = await sessions.json() as { sessions?: Array<{ session_id?: string }> };
  assert.equal(sessionsBody.sessions?.[0]?.session_id, "ui-test-session");
  const sessionRow = sessionsBody.sessions?.[0] as { project_scopes?: string[]; turn_ids?: string[]; task_ids?: string[]; investigation_ids?: string[]; skill_ids?: string[] };
  assert.deepEqual(sessionRow.project_scopes, ["ui-project"]);
  assert.deepEqual(sessionRow.turn_ids, ["ui-turn"]);
  assert.deepEqual(sessionRow.task_ids, ["ui-task"]);
  assert.deepEqual(sessionRow.investigation_ids, ["ui-investigation"]);
  assert.deepEqual(sessionRow.skill_ids, ["ui-skill"]);

  const component = await request(ui, "/api/component/integration.mcp", { headers: { authorization: `Bearer ${ui.token}` } });
  assert.equal(component.status, 200);
  const componentBody = await component.json() as { component?: { sourceFiles?: string[] }; events?: unknown[] };
  assert.deepEqual(componentBody.component?.sourceFiles, ["src/mcp/server.ts", "src/mcp/tools.ts"]);
  assert.ok((componentBody.events?.length ?? 0) > 0);

  const badHost = await rawRequest(ui, "/api/health", { authorization: `Bearer ${ui.token}`, host: "example.com" });
  assert.equal(badHost, 403);
  const badOrigin = await request(ui, "/api/health", { headers: { authorization: `Bearer ${ui.token}`, origin: "https://example.com" } });
  assert.equal(badOrigin.status, 403);
  const post = await request(ui, "/api/health", { method: "POST", headers: { authorization: `Bearer ${ui.token}`, origin: sameOrigin } });
  assert.equal(post.status, 405);
  const missingOrigin = await request(ui, "/api/maintenance/prune-trace", { method: "POST", headers: { authorization: `Bearer ${ui.token}`, "content-type": "application/json" }, body: JSON.stringify({ operation: "prune_trace", confirmation: "CONFIRM-PRUNE-TRACE" }) });
  assert.equal(missingOrigin.status, 403);
  const missingConfirmation = await request(ui, "/api/maintenance/prune-trace", { method: "POST", headers: { authorization: `Bearer ${ui.token}`, origin: sameOrigin, "content-type": "application/json" }, body: JSON.stringify({ operation: "prune_trace" }) });
  assert.equal(missingConfirmation.status, 400);
  const missingRollbackConfirmation = await request(ui, "/api/management/rollback-policy", { method: "POST", headers: { authorization: `Bearer ${ui.token}`, origin: sameOrigin, "content-type": "application/json" }, body: JSON.stringify({ operation: "rollback_policy", project: "ui-project", root: process.cwd() }) });
  assert.equal(missingRollbackConfirmation.status, 400);
  const rollback = await request(ui, "/api/management/rollback-policy", { method: "POST", headers: { authorization: `Bearer ${ui.token}`, origin: sameOrigin, "content-type": "application/json" }, body: JSON.stringify({ operation: "rollback_policy", confirmation: "CONFIRM-ROLLBACK-POLICY", project: "ui-project", root: process.cwd(), task: "ui rollback", reason: "ui test" }) });
  assert.ok([200, 409].includes(rollback.status));
  const rollbackBody = await rollback.json() as { operation?: string };
  assert.equal(rollbackBody.operation, "rollback_policy");
  const wrongSkillConfirmation = await request(ui, "/api/management/accept-skill-evolution", { method: "POST", headers: { authorization: `Bearer ${ui.token}`, origin: sameOrigin, "content-type": "application/json" }, body: JSON.stringify({ operation: "accept_skill_evolution", confirmation: "wrong", candidate_id: "candidate", project: "ui-project", root: process.cwd() }) });
  assert.equal(wrongSkillConfirmation.status, 400);
  const prune = await request(ui, "/api/maintenance/prune-trace", { method: "POST", headers: { authorization: `Bearer ${ui.token}`, origin: sameOrigin, "content-type": "application/json" }, body: JSON.stringify({ operation: "prune_trace", confirmation: "CONFIRM-PRUNE-TRACE" }) });
  assert.equal(prune.status, 200);
  const pruneBody = await prune.json() as { status?: string; operation?: string };
  assert.equal(pruneBody.status, "SUCCEEDED");
  assert.equal(pruneBody.operation, "prune_trace");
});

test("BBDB UI fails closed on an old schema without mutating it", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-ui-old-schema-"));
  const dbPath = join(root, "blackbird.db");
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
  db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES(?, ?)").run(20, "2026-11-17T00:00:00.000Z");
  const before = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name,tbl_name,sql").all();
  db.close();

  const ui = createUiServer({ dbPath, root, port: 0, token: "old-schema-token" });
  t.after(async () => {
    await ui.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });
  const response = await request(ui, "/api/agent-runs", { headers: { authorization: "Bearer old-schema-token" } });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { state: "UNKNOWN", error: "AGENT_REGISTRY_UNAVAILABLE" });

  const afterDb = new DatabaseSync(dbPath);
  const after = afterDb.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name,tbl_name,sql").all();
  afterDb.close();
  assert.deepEqual(after, before);
});

