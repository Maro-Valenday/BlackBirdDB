/**
 * Disposable A2A read-only protocol diagnostics.
 *
 * The runner uses an in-memory coordination schema and two synthetic,
 * server-bound identities in separate project/session scopes.
 * It never opens BLACKBIRD_DB, starts a production service, creates a worker,
 * or sends a task to BAE. Every result is bounded and safe to persist.
 */
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  createCoordinationTask,
  deriveCoordinationProjectIdentity,
  ensureCoordinationControlPlaneSchema,
  registerCoordinationSession,
} from "../src/core/coordination-control-plane.ts";
import { createObservabilityRuntime } from "../src/core/observability-runtime.ts";
import { A2AAdapter, type A2AIdentity } from "../src/a2a/adapter.ts";
import { createCoordinationTaskStatusReader } from "../src/a2a/coordination-reader.ts";
import { startA2AHttpServer, type A2AHttpHandle } from "../src/a2a/http.ts";

type CheckStatus = "PASS" | "FAIL" | "NOT_MEASURED";
interface Check {
  checkId: string;
  target: string;
  transport: "HTTP+JSON-RPC";
  status: CheckStatus;
  durationMs: number;
  category: string;
  details: Record<string, unknown>;
  traceId?: string;
  skipReason?: string;
}

const checks: Check[] = [];
function check(checkId: string, target: string, category: string, started: number, status: CheckStatus, details: Record<string, unknown>, traceId?: string, skipReason?: string): void {
  checks.push({ checkId, target, transport: "HTTP+JSON-RPC", status, durationMs: Number((performance.now() - started).toFixed(3)), category, details, ...(traceId === undefined ? {} : { traceId }), ...(skipReason === undefined ? {} : { skipReason }) });
}
function jsonBody(payload: unknown): string { return JSON.stringify(payload); }
async function post(endpoint: string, payload: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: Record<string, any>; traceparent: string | null }> {
  const response = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: jsonBody(payload) });
  const body = response.status === 204 ? {} : await response.json() as Record<string, any>;
  return { status: response.status, body, traceparent: response.headers.get("traceparent") };
}
function count(db: DatabaseSync, table: string): number { return Number((db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count?: unknown }).count ?? 0); }

const startedAt = new Date().toISOString();
const root = mkdtempSync(join(tmpdir(), "bbdb-a2a-diagnostics-"));
const db = new DatabaseSync(":memory:");
let handle: A2AHttpHandle | undefined;
let secondRoot: string | undefined;
try {
  ensureCoordinationControlPlaneSchema(db);
  const project = deriveCoordinationProjectIdentity(root, "a2a-diagnostics");
  const identity: A2AIdentity = { agentId: "fixture-agent", projectId: project.project_id, sessionId: "fixture-session" };
  registerCoordinationSession(db, project, { session_id: identity.sessionId, declared_task: "diagnostic fixture", ttl_ms: 60_000, idempotency_key: "a2a-diagnostics-session" });
  const created = createCoordinationTask(db, project, identity.sessionId, { title: "diagnostic fixture", description: "disposable fixture", status: "COMPLETED", idempotency_key: "a2a-diagnostics-task" });
  const taskId = String((created.task as Record<string, unknown>).task_id);
  secondRoot = mkdtempSync(join(tmpdir(), "bbdb-a2a-diagnostics-second-"));
  const secondProject = deriveCoordinationProjectIdentity(secondRoot, "a2a-diagnostics-second");
  const secondIdentity: A2AIdentity = { agentId: "fixture-agent-b", projectId: secondProject.project_id, sessionId: "fixture-session-b" };
  registerCoordinationSession(db, secondProject, { session_id: secondIdentity.sessionId, declared_task: "diagnostic fixture b", ttl_ms: 60_000, idempotency_key: "a2a-diagnostics-session-b" });
  const secondCreated = createCoordinationTask(db, secondProject, secondIdentity.sessionId, { title: "diagnostic fixture b", description: "disposable fixture b", status: "COMPLETED", idempotency_key: "a2a-diagnostics-task-b" });
  const secondTaskId = String((secondCreated.task as Record<string, unknown>).task_id);
  const runtime = createObservabilityRuntime({ enabled: true });
  const adapter = new A2AAdapter({
    reader: createCoordinationTaskStatusReader(db),
    runtimeObservability: runtime,
    resolveIdentity: (request) => request.headers.authorization === "Bearer diagnostic-fixture-a" ? identity : request.headers.authorization === "Bearer diagnostic-fixture-b" ? secondIdentity : null,
  });
  const startupStarted = performance.now();
  handle = await startA2AHttpServer({ adapter, enabled: true, host: "127.0.0.1", port: 0 });
  const endpoint = handle.url!;
  check("a2a.benchmark.startup", endpoint, "benchmark", startupStarted, "PASS", { coldStartMs: Number((performance.now() - startupStarted).toFixed(3)), host: handle.host, portBound: handle.port !== null });
  const origin = new URL(endpoint).origin;
  const taskRowsBefore = count(db, "coordination_tasks");
  const eventRowsBefore = count(db, "coordination_events");

  {
    const started = performance.now();
    const response = await fetch(`${origin}/.well-known/agent-card.json`);
    const card = await response.json() as Record<string, any>;
    const valid = response.status === 200 && card.supportedInterfaces?.[0]?.protocolVersion === "1.0" && card.supportedInterfaces?.[0]?.protocolBinding === "JSONRPC" && card.capabilities?.streaming === false && card.capabilities?.pushNotifications === false;
    check("a2a.card.discovery", endpoint, "protocol", started, valid ? "PASS" : "FAIL", { httpStatus: response.status, protocolVersion: card.supportedInterfaces?.[0]?.protocolVersion, protocolBinding: card.supportedInterfaces?.[0]?.protocolBinding, skills: Array.isArray(card.skills) ? card.skills.length : 0 });
  }
  {
    const traceId = "0123456789abcdef0123456789abcdef";
    const started = performance.now();
    const response = await post(endpoint, { jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: taskId, historyLength: 0 } }, { authorization: "Bearer diagnostic-fixture-a", traceparent: `00-${traceId}-0123456789abcdef-01` });
    const task = response.body.result;
    const safe = response.status === 200 && task?.id === taskId && task?.status?.state === "TASK_STATE_COMPLETED" && task?.history?.length === 0 && task?.artifacts?.length === 0 && task?.metadata?.category === "coordination_status" && task?.metadata?.traceId === traceId;
    check("a2a.task_status.authorized", endpoint, "functional", started, safe ? "PASS" : "FAIL", { httpStatus: response.status, state: task?.status?.state, historyItems: task?.history?.length ?? 0, artifactItems: task?.artifacts?.length ?? 0, responseBytes: JSON.stringify(response.body).length }, traceId);
  }
  {
    const started = performance.now();
    const response = await post(endpoint, { jsonrpc: "2.0", id: 2, method: "GetTask", params: { id: taskId } });
    check("a2a.auth.missing", endpoint, "security", started, response.status === 404 && response.body.error?.code === -32001 && response.body.error?.data?.[0]?.reason === "TASK_NOT_FOUND" ? "PASS" : "FAIL", { httpStatus: response.status, errorCode: response.body.error?.code });
  }
  {
    const started = performance.now();
    const response = await post(endpoint, { jsonrpc: "2.0", id: 3, method: "GetTask", params: { id: "unknown-fixture-task" } }, { authorization: "Bearer diagnostic-fixture-a" });
    check("a2a.task_status.unknown", endpoint, "security", started, response.status === 404 && response.body.error?.code === -32001 && response.body.error?.data?.[0]?.reason === "TASK_NOT_FOUND" ? "PASS" : "FAIL", { httpStatus: response.status, errorCode: response.body.error?.code });
  }
  {
    const started = performance.now();
    const response = await post(endpoint, { jsonrpc: "2.0", id: 4, method: "SendMessage", params: {} }, { authorization: "Bearer diagnostic-fixture-a" });
    check("a2a.read_only.send_blocked", endpoint, "read_only", started, response.status === 400 && response.body.error?.code === -32004 && response.body.error?.data?.[0]?.reason === "UNSUPPORTED_OPERATION" ? "PASS" : "FAIL", { httpStatus: response.status, errorCode: response.body.error?.code });
  }
  {
    const started = performance.now();
    const response = await post(endpoint, { jsonrpc: "2.0", id: 5, method: "NoSuchMethod", params: {} }, { authorization: "Bearer diagnostic-fixture-a" });
    check("a2a.protocol.unknown_method", endpoint, "protocol", started, response.body.error?.code === -32601 ? "PASS" : "FAIL", { httpStatus: response.status, errorCode: response.body.error?.code });
  }
  {
    const started = performance.now();
    const response = await fetch(endpoint, { method: "POST", headers: { "content-type": "text/plain", authorization: "Bearer diagnostic-fixture-a" }, body: "{}" });
    const body = await response.json() as Record<string, any>;
    check("a2a.protocol.content_type", endpoint, "protocol", started, response.status === 400 && body.error?.code === -32005 ? "PASS" : "FAIL", { httpStatus: response.status, errorCode: body.error?.code });
  }
  {
    const started = performance.now();
    const response = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer diagnostic-fixture-a" }, body: "{" });
    const body = await response.json() as Record<string, any>;
    check("a2a.protocol.malformed_json", endpoint, "protocol", started, body.error?.code === -32700 ? "PASS" : "FAIL", { httpStatus: response.status, errorCode: body.error?.code });
  }
  {
    const started = performance.now();
    const response = await post(endpoint, { jsonrpc: "2.0", method: "GetTask", params: { id: taskId } }, { authorization: "Bearer diagnostic-fixture-a" });
    check("a2a.protocol.notification", endpoint, "lifecycle", started, response.status === 204 ? "PASS" : "FAIL", { httpStatus: response.status });
  }
  {
    const started = performance.now();
    check("a2a.lifecycle.in_flight_cancellation", endpoint, "lifecycle", started, "NOT_MEASURED", { supported: false }, undefined, "The read-only PoC bounds the HTTP request and aborts an unread body, but does not expose cancellation of an already running synchronous CoordinationStore read.");
  }
  {
    const started = performance.now();
    check("a2a.lifecycle.client_disconnect", endpoint, "lifecycle", started, "NOT_MEASURED", { supported: false }, undefined, "No safe disposable fixture can prove cancellation after a client disconnect without introducing a blocking production-like handler.");
  }
  const taskRowsAfter = count(db, "coordination_tasks");
  const eventRowsAfter = count(db, "coordination_events");
  {
    const started = performance.now();
    check("a2a.read_only.no_database_mutation", endpoint, "security", started, taskRowsBefore === taskRowsAfter && eventRowsBefore === eventRowsAfter ? "PASS" : "FAIL", { taskRowsBefore, taskRowsAfter, eventRowsBefore, eventRowsAfter });
  }
  {
    const started = performance.now();
    const own = await post(endpoint, { jsonrpc: "2.0", id: 6, method: "GetTask", params: { id: secondTaskId } }, { authorization: "Bearer diagnostic-fixture-b" });
    const cross = await post(endpoint, { jsonrpc: "2.0", id: 7, method: "GetTask", params: { id: taskId } }, { authorization: "Bearer diagnostic-fixture-b" });
    const reverse = await post(endpoint, { jsonrpc: "2.0", id: 8, method: "GetTask", params: { id: secondTaskId } }, { authorization: "Bearer diagnostic-fixture-a" });
    const valid = own.body.result?.id === secondTaskId && cross.status === 404 && cross.body.error?.code === -32001 && reverse.status === 404 && reverse.body.error?.code === -32001;
    check("a2a.security.cross_project_isolation", endpoint, "security", started, valid ? "PASS" : "FAIL", { agentBReadsOwn: own.body.result?.id === secondTaskId, agentBDeniedProjectA: cross.body.error?.code === -32001, agentADeniedProjectB: reverse.body.error?.code === -32001 });
  }

  const benchmarkStarted = performance.now();
  const latencies: number[] = [];
  for (let index = 0; index < 20; index += 1) {
    const one = performance.now();
    await post(endpoint, { jsonrpc: "2.0", id: 100 + index, method: "GetTask", params: { id: taskId, historyLength: 0 } }, { authorization: "Bearer diagnostic-fixture-a" });
    latencies.push(performance.now() - one);
  }
  const sorted = [...latencies].sort((left, right) => left - right);
  check("a2a.benchmark.warmed_task_lookup", endpoint, "benchmark", benchmarkStarted, "PASS", { samples: latencies.length, p50Ms: Number(sorted[Math.floor(sorted.length * 0.5)]!.toFixed(3)), p95Ms: Number(sorted[Math.floor(sorted.length * 0.95)]!.toFixed(3)), totalMs: Number((performance.now() - benchmarkStarted).toFixed(3)) });
  {
    const concurrentStarted = performance.now();
    const before = process.memoryUsage().rss;
    const responses = await Promise.all(Array.from({ length: 16 }, (_, index) => post(endpoint, { jsonrpc: "2.0", id: 200 + index, method: "GetTask", params: { id: taskId, historyLength: 0 } }, { authorization: "Bearer diagnostic-fixture-a" })));
    const after = process.memoryUsage().rss;
    const successful = responses.filter((response) => response.status === 200 && response.body.result?.id === taskId).length;
    check("a2a.benchmark.concurrent_lookup", endpoint, "benchmark", concurrentStarted, successful === responses.length ? "PASS" : "FAIL", { requests: responses.length, successful, rssDeltaBytes: after - before, durationMs: Number((performance.now() - concurrentStarted).toFixed(3)), eventLoopDelay: "NOT_MEASURED" });
  }

  await handle.close();
  handle = undefined;
  const passed = checks.filter((entry) => entry.status === "PASS").length;
  const failed = checks.filter((entry) => entry.status === "FAIL").length;
  console.log(JSON.stringify({ schemaVersion: 1, run: "a2a-read-only-diagnostics", startedAt, finishedAt: new Date().toISOString(), target: "isolated-in-memory-coordination", transport: "HTTP+JSON-RPC", protocolVersion: "1.0", passed, failed, checks }, null, 2));
  if (failed > 0) process.exitCode = 1;
} finally {
  if (handle !== undefined) await handle.close().catch(() => undefined);
  try { db.close(); } catch { /* already closed */ }
  rmSync(root, { recursive: true, force: true });
  if (secondRoot !== undefined) rmSync(secondRoot, { recursive: true, force: true });
}
