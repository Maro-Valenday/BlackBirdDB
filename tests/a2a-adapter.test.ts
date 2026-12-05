import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { A2AAdapter, buildAgentCard, type A2AIdentity } from "../src/a2a/adapter.ts";
import { createCoordinationTaskStatusReader } from "../src/a2a/coordination-reader.ts";
import { startA2AHttpServer, type A2AHttpHandle } from "../src/a2a/http.ts";
import { createObservabilityRuntime } from "../src/core/observability-runtime.ts";
import {
  createCoordinationTask,
  deriveCoordinationProjectIdentity,
  ensureCoordinationControlPlaneSchema,
  registerCoordinationSession,
} from "../src/core/coordination-control-plane.ts";

const roots: string[] = [];
const handles: A2AHttpHandle[] = [];
const databases: DatabaseSync[] = [];
afterEach(async () => { for (const handle of handles.splice(0)) await handle.close(); for (const db of databases.splice(0)) { try { db.close(); } catch { /* already closed */ } } for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(): { db: DatabaseSync; identity: A2AIdentity; taskId: string; coordinationIdentity: ReturnType<typeof deriveCoordinationProjectIdentity> } {
  const root = mkdtempSync(join(tmpdir(), "bbdb-a2a-")); roots.push(root);
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  ensureCoordinationControlPlaneSchema(db);
  const project = deriveCoordinationProjectIdentity(root, "fixture-project");
  const sessionId = "session-a";
  registerCoordinationSession(db, project, { session_id: sessionId, declared_task: "fixture", ttl_ms: 60_000, idempotency_key: "fixture-session" });
  const created = createCoordinationTask(db, project, sessionId, {
    title: "secret title",
    description: "private description",
    status: "COMPLETED",
    idempotency_key: "fixture-task",
  });
  const taskId = String((created.task as Record<string, unknown>).task_id);
  return { db, identity: { agentId: "agent-a", projectId: project.project_id, sessionId }, taskId, coordinationIdentity: project };
}

async function serverFor(f = fixture(), runtime = createObservabilityRuntime({ enabled: true, exporter: undefined })) {
  const adapter = new A2AAdapter({ reader: createCoordinationTaskStatusReader(f.db), resolveIdentity: (request) => request.headers.authorization === "Bearer fixture-token" ? f.identity : null, runtimeObservability: runtime });
  const handle = await startA2AHttpServer({ adapter, enabled: true, host: "127.0.0.1", port: 0 }); handles.push(handle); return { ...f, handle, runtime };
}

test("Agent Card is v1.0 read-only and contains no private identifiers", () => {
  const card = buildAgentCard("http://127.0.0.1:1234/a2a");
  assert.equal(card.supportedInterfaces[0]?.protocolVersion, "1.0");
  assert.equal(card.supportedInterfaces[0]?.protocolBinding, "JSONRPC");
  assert.equal(card.capabilities.streaming, false);
  assert.equal(card.capabilities.pushNotifications, false);
  assert.equal(card.skills.length, 1);
  assert.doesNotMatch(JSON.stringify(card), /session-a|project-a|secret|password|token\s*:/iu);
});

test("real HTTP client discovers card and reads authorized task status without writes", async () => {
  const f = await serverFor(); const before = Number(f.db.prepare("SELECT COUNT(*) AS count FROM coordination_tasks").get().count);
  const origin = new URL(f.handle.url!).origin;
  const cardResponse = await fetch(`${origin}/.well-known/agent-card.json`); assert.equal(cardResponse.status, 200); const card = await cardResponse.json() as Record<string, unknown>;
  assert.equal((card.supportedInterfaces as Array<Record<string, unknown>>)[0]?.protocolVersion, "1.0");
  const response = await fetch(f.handle.url!, { method: "POST", headers: { authorization: "Bearer fixture-token", "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: f.taskId, historyLength: 0 } }) });
  assert.equal(response.status, 200); const payload = await response.json() as Record<string, any>; assert.equal(payload.result.id, f.taskId); assert.equal(payload.result.status.state, "TASK_STATE_COMPLETED");
  assert.equal(payload.result.history.length, 0); assert.equal(payload.result.artifacts.length, 0); assert.equal(payload.result.metadata.category, "coordination_status"); assert.doesNotMatch(JSON.stringify(payload), /secret title|private description|fingerprint|session-a|project-a/iu);
  assert.equal(Number(f.db.prepare("SELECT COUNT(*) AS count FROM coordination_tasks").get().count), before);
});

test("coordination status states map to safe A2A states without exposing task fields", () => {
  const f = fixture();
  const reader = createCoordinationTaskStatusReader(f.db);
  for (const [status, expected] of [["ACTIVE", "TASK_STATE_WORKING"], ["BLOCKED", "TASK_STATE_INPUT_REQUIRED"], ["FAILED", "TASK_STATE_FAILED"]] as const) {
    const created = createCoordinationTask(f.db, f.coordinationIdentity, f.identity.sessionId, {
      title: `synthetic ${status.toLowerCase()}`,
      description: "fixture-only private description",
      status,
      idempotency_key: `state-${status.toLowerCase()}`,
    });
    const taskId = String((created.task as Record<string, unknown>).task_id);
    const safe = reader.read(taskId, f.identity);
    assert.equal(safe?.state, expected);
    assert.equal(safe?.category, "coordination_status");
    assert.equal("title" in (safe ?? {}), false);
    assert.equal("description" in (safe ?? {}), false);
  }
});

test("missing, cross-project, cross-session and unknown IDs fail closed with one generic error", async () => {
  const f = fixture(); const adapter = new A2AAdapter({ reader: createCoordinationTaskStatusReader(f.db), resolveIdentity: () => ({ agentId: "agent-b", projectId: "project-b", sessionId: "session-b" }) });
  const handle = await startA2AHttpServer({ adapter, enabled: true, host: "127.0.0.1", port: 0 }); handles.push(handle);
  for (const headers of [{}, { authorization: "Bearer wrong" }]) {
    const response = await fetch(handle.url!, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: f.taskId } }) });
    const payload = await response.json() as Record<string, any>; assert.equal(response.status, 404); assert.equal(payload.error.code, -32001); assert.equal(payload.error.data?.[0]?.reason, "TASK_NOT_FOUND"); assert.match(payload.error.message, /not found or inaccessible/iu);
  }
  const unknown = await fetch(handle.url!, { method: "POST", headers: { authorization: "Bearer wrong", "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "GetTask", params: { id: "other-task" } }) });
  assert.deepEqual((await unknown.json() as any).error, { code: -32001, message: "task not found or inaccessible", data: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "TASK_NOT_FOUND", domain: "a2a-protocol.org" }] });
});

test("server-side identities isolate two disposable project scopes", async () => {
  const f = fixture();
  const secondRoot = mkdtempSync(join(tmpdir(), "bbdb-a2a-second-")); roots.push(secondRoot);
  const secondProject = deriveCoordinationProjectIdentity(secondRoot, "fixture-project-b");
  const secondSession = "session-b";
  registerCoordinationSession(f.db, secondProject, { session_id: secondSession, declared_task: "fixture-b", ttl_ms: 60_000, idempotency_key: "fixture-session-b" });
  const secondCreated = createCoordinationTask(f.db, secondProject, secondSession, {
    title: "private project b title", description: "private project b description", status: "COMPLETED", idempotency_key: "fixture-task-b",
  });
  const secondTaskId = String((secondCreated.task as Record<string, unknown>).task_id);
  const identities: Record<string, A2AIdentity> = {
    a: f.identity,
    b: { agentId: "agent-b", projectId: secondProject.project_id, sessionId: secondSession },
  };
  const adapter = new A2AAdapter({
    reader: createCoordinationTaskStatusReader(f.db),
    resolveIdentity: (request) => identities[request.headers.authorization === "Bearer fixture-a" ? "a" : request.headers.authorization === "Bearer fixture-b" ? "b" : ""] ?? null,
  });
  const handle = await startA2AHttpServer({ adapter, enabled: true, host: "127.0.0.1", port: 0 }); handles.push(handle);
  const read = async (token: string, taskId: string) => {
    const response = await fetch(handle.url!, { method: "POST", headers: { authorization: token, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: taskId } }) });
    return { status: response.status, payload: await response.json() as Record<string, any> };
  };
  const aReadsA = await read("Bearer fixture-a", f.taskId);
  const bDeniedA = await read("Bearer fixture-b", f.taskId);
  const bReadsB = await read("Bearer fixture-b", secondTaskId);
  const aDeniedB = await read("Bearer fixture-a", secondTaskId);
  assert.equal(aReadsA.payload.result?.id, f.taskId);
  assert.equal(bDeniedA.payload.error?.code, -32001);
  assert.equal(bReadsB.payload.result?.id, secondTaskId);
  assert.equal(aDeniedB.payload.error?.code, -32001);
  assert.doesNotMatch(JSON.stringify(bDeniedA.payload), /private project b title|private project b description/iu);
});

test("malformed, unsupported and notification requests are bounded and side-effect free", async () => {
  const f = await serverFor();
  const send = (body: string) => fetch(f.handle.url!, { method: "POST", headers: { authorization: "Bearer fixture-token", "content-type": "application/json" }, body });
  const unsupportedContentType = await fetch(f.handle.url!, { method: "POST", headers: { authorization: "Bearer fixture-token", "content-type": "text/plain" }, body: "{}" }); const unsupportedContentTypePayload = await unsupportedContentType.json() as any; assert.equal(unsupportedContentType.status, 400); assert.equal(unsupportedContentTypePayload.error.code, -32005); assert.equal(unsupportedContentTypePayload.error.data?.[0]?.reason, "CONTENT_TYPE_NOT_SUPPORTED");
  assert.equal((await (await send("{" )).json() as any).error.code, -32700);
  assert.equal((await (await send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: "x", tenant: "remote" } }))).json() as any).error.code, -32602);
  const unsupported = await send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "SendMessage", params: {} })); const unsupportedPayload = await unsupported.json() as any; assert.equal(unsupported.status, 400); assert.equal(unsupportedPayload.error.code, -32004); assert.equal(unsupportedPayload.error.data?.[0]?.reason, "UNSUPPORTED_OPERATION");
  const notification = await send(JSON.stringify({ jsonrpc: "2.0", method: "GetTask", params: { id: f.taskId } })); assert.equal(notification.status, 204);
  assert.equal((await (await send(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "NoSuchMethod", params: {} }))).json() as any).error.code, -32601);
});

test("trace context is validated, correlated and telemetry remains sanitized", async () => {
  const runtime = createObservabilityRuntime({ enabled: true }); const f = await serverFor(fixture(), runtime);
  const response = await fetch(f.handle.url!, { method: "POST", headers: { authorization: "Bearer fixture-token", traceparent: "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01", "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: f.taskId } }) });
  const payload = await response.json() as any; assert.equal(payload.result.metadata.traceId, "0123456789abcdef0123456789abcdef"); assert.match(response.headers.get("traceparent") ?? "", /^00-0123456789abcdef0123456789abcdef-/u);
  const malformed = await fetch(f.handle.url!, { method: "POST", headers: { authorization: "Bearer fixture-token", traceparent: "not-a-trace", "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "GetTask", params: { id: f.taskId } }) }); assert.equal(malformed.status, 200); assert.match(malformed.headers.get("traceparent") ?? "", /^00-[0-9a-f]{32}-[0-9a-f]{16}-/u);
  const snapshot = runtime.snapshot(); assert.ok(snapshot.spans.some((span) => span.name === "integration.a2a.request")); assert.doesNotMatch(JSON.stringify(snapshot), /Bearer|fixture-token|secret title|private description/iu);
  for (const name of ["integration.a2a.authentication", "integration.a2a.scope_validation", "integration.a2a.task_status_read", "integration.a2a.response_serialization"]) {
    assert.ok(snapshot.spans.some((span) => span.name === name), `missing span ${name}`);
  }
});

test("disabled mode does not bind; remote bind is rejected", async () => {
  const f = fixture(); const adapter = new A2AAdapter({ reader: createCoordinationTaskStatusReader(f.db) });
  const disabled = await startA2AHttpServer({ adapter, enabled: false }); assert.equal(disabled.enabled, false); assert.equal(disabled.url, null); await disabled.close();
  await assert.rejects(() => startA2AHttpServer({ adapter, enabled: true, host: "0.0.0.0", port: 0 }), /A2A_REMOTE_BIND_FORBIDDEN/u);
});

test("body and unknown route limits are enforced", async () => {
  const f = await serverFor(); const unknown = await fetch(new URL("/unknown", f.handle.url), { method: "GET" }); assert.equal(unknown.status, 404);
  const response = await fetch(f.handle.url!, { method: "POST", headers: { authorization: "Bearer fixture-token", "content-type": "application/json" }, body: "x".repeat(70_000) }); assert.equal(response.status, 413);
});
