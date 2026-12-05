import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import test from "node:test";

import {
  createCoordinationTask,
  deriveCoordinationProjectIdentity,
  ensureCoordinationControlPlaneSchema,
  finishCoordinationSession,
  getCoordinationSession,
  getCoordinationSnapshot,
  heartbeatCoordinationSession,
  listCoordinationSessions,
  listCoordinationTasks,
  publishCoordinationWarning,
  readCoordinationEvents,
  registerCoordinationSession,
  updateCoordinationTask,
  updateCoordinationSession,
} from "../src/core/coordination-control-plane.ts";

const BASE_TIME = Date.parse("2026-01-01T00:00:00.000Z");

interface Fixture {
  dir: string;
  db: DatabaseSync;
  roots: Record<string, string>;
  close(): void;
}

function fixture(label: string): Fixture {
  const dir = mkdtempSync(join(tmpdir(), `bbdb-coordination-${label}-`));
  const roots: Record<string, string> = {};
  for (const name of ["Hub-Thunder", "BlackBirdDB", "Skyrim"]) {
    roots[name] = join(dir, name);
    mkdirSync(roots[name], { recursive: true });
  }
  const db = new DatabaseSync(join(dir, "coordination.db"));
  db.exec("PRAGMA busy_timeout=5000");
  ensureCoordinationControlPlaneSchema(db);
  return {
    dir,
    db,
    roots,
    close(): void {
      db.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    },
  };
}

function project(root: string, label: string) {
  return deriveCoordinationProjectIdentity(root, label);
}

function register(db: DatabaseSync, identity: ReturnType<typeof project>, sessionId: string, now = BASE_TIME, ttlMs = 30_000) {
  return registerCoordinationSession(db, identity, { session_id: sessionId, ttl_ms: ttlMs }, now);
}

function workerRegistration(dbPath: string, identity: ReturnType<typeof project>, sessionId: string): Promise<string> {
  const moduleUrl = new URL("../src/core/coordination-control-plane.ts", import.meta.url).href;
  const workerCode = `
    const { parentPort, workerData } = require("node:worker_threads");
    (async () => {
      let db;
      try {
        const { DatabaseSync } = require("node:sqlite");
        const core = await import(workerData.moduleUrl);
        db = new DatabaseSync(workerData.dbPath);
        db.exec("PRAGMA busy_timeout=5000");
        const result = core.registerCoordinationSession(db, workerData.identity, { session_id: workerData.sessionId, ttl_ms: 30000 }, workerData.now);
        parentPort.postMessage({ session_id: result.session.session_id });
      } catch (error) {
        parentPort.postMessage({ error: String(error && error.stack || error) });
      } finally {
        db && db.close();
      }
    })();
  `;
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerCode, {
      eval: true,
      workerData: { moduleUrl, dbPath, identity, sessionId, now: BASE_TIME },
      execArgv: ["--experimental-strip-types"],
    });
    worker.once("message", (message: { session_id?: string; error?: string }) => {
      if (message.error !== undefined) reject(new Error(message.error));
      else resolve(String(message.session_id));
    });
    worker.once("error", reject);
  });
}

test("project identity uses canonical roots, not declared project labels", () => {
  const f = fixture("identity");
  try {
    const hub = project(f.roots["Hub-Thunder"]!, "OpenCode-Test");
    const hubAlias = project(f.roots["Hub-Thunder"]!, "Hub Thunder");
    const bbdb = project(f.roots["BlackBirdDB"]!, "OpenCode-Test");
    const skyrim = project(f.roots["Skyrim"]!, "OpenCode-Test");
    assert.equal(hub.project_id, hubAlias.project_id);
    assert.equal(new Set([hub.project_id, bbdb.project_id, skyrim.project_id]).size, 3);
    assert.equal(hub.declared_project, "OpenCode-Test");
    const expectedHubRoot = f.roots["Hub-Thunder"]!.replace(/\\/gu, "/");
    assert.equal(hub.canonical_project_root, process.platform === "win32" ? expectedHubRoot.toLocaleLowerCase("en-US") : expectedHubRoot);
    register(f.db, hub, "hub-session");
    register(f.db, bbdb, "bbdb-session");
    register(f.db, skyrim, "skyrim-session");
    assert.deepEqual(listCoordinationSessions(f.db, { canonical_project_root: hub.canonical_project_root }).map((row) => row["session_id"]), ["hub-session"]);
    assert.deepEqual(listCoordinationSessions(f.db, { project_id: bbdb.project_id }).map((row) => row["session_id"]), ["bbdb-session"]);
    assert.deepEqual(listCoordinationSessions(f.db, { canonical_project_root: skyrim.canonical_project_root }).map((row) => row["session_id"]), ["skyrim-session"]);
    assert.throws(() => deriveCoordinationProjectIdentity(join(f.dir, "missing"), "OpenCode-Test"), { code: "COORDINATION_PROJECT_ROOT_INVALID" });
  } finally { f.close(); }
});

test("real Git checkout identity uses the repository root, not its .git directory", () => {
  const identity = deriveCoordinationProjectIdentity(process.cwd(), "OpenCode-Test");
  const expectedRootRaw = realpathSync(process.cwd()).replace(/\\/gu, "/").replace(/\/$/u, "");
  const expectedRoot = process.platform === "win32" ? expectedRootRaw.toLocaleLowerCase("en-US") : expectedRootRaw;
  assert.equal(identity.canonical_project_root, expectedRoot);
  assert.equal(identity.canonical_project_root.endsWith("/.git"), false);
  assert.ok(identity.repository_identity === null || identity.repository_identity.length > 0);
});

test("project identity normalizes Windows root casing", () => {
  const f = fixture("identity-casing");
  try {
    const root = f.roots["Hub-Thunder"]!;
    const variant = process.platform === "win32" ? root.toUpperCase() : root;
    const first = project(root, "Hub Thunder");
    const second = project(variant, "Hub Thunder");
    assert.equal(second.canonical_project_root, first.canonical_project_root);
    assert.equal(second.project_id, first.project_id);
  } finally { f.close(); }
});

test("forged project identity cannot reuse a project id for another canonical root", () => {
  const f = fixture("forged-identity");
  try {
    const real = project(f.roots["Hub-Thunder"]!, "Hub Thunder");
    const forged = { ...real, canonical_project_root: project(f.roots["BlackBirdDB"]!, "BlackBirdDB").canonical_project_root };
    register(f.db, real, "real-session");
    assert.throws(() => registerCoordinationSession(f.db, forged, { session_id: "forged-session" }, BASE_TIME + 1), {
      code: "COORDINATION_PROJECT_IDENTITY_CONFLICT",
    });
    assert.equal((f.db.prepare("SELECT count(*) AS count FROM coordination_sessions").get() as { count: number }).count, 1);
    assert.equal(getCoordinationSession(f.db, "forged-session", BASE_TIME + 1), null);
  } finally { f.close(); }
});

test("eight sessions share a bounded registry and registration retries are idempotent", () => {
  const f = fixture("eight-sessions");
  try {
    const identity = project(f.roots["Hub-Thunder"]!, "OpenCode-Test");
    for (let index = 0; index < 8; index += 1) {
      const result = register(f.db, identity, `session-${index}`);
      assert.equal(result.session.status, "ACTIVE");
      assert.equal(result.deduplicated, false);
    }
    const repeated = registerCoordinationSession(f.db, identity, { session_id: "session-0", ttl_ms: 30_000 }, BASE_TIME + 1);
    assert.equal(repeated.deduplicated, true);
    assert.equal(listCoordinationSessions(f.db, { project_id: identity.project_id }, BASE_TIME + 1).length, 8);
    const blocked = updateCoordinationSession(f.db, identity, "session-0", { status: "BLOCKED", blockers: ["waiting for review"], idempotency_key: "status-1" }, BASE_TIME + 2);
    const statusRetry = updateCoordinationSession(f.db, identity, "session-0", { status: "BLOCKED", blockers: ["different retry payload"], idempotency_key: "status-1" }, BASE_TIME + 3);
    assert.deepEqual(statusRetry["blockers"], blocked["blockers"]);
    assert.equal(statusRetry["generation"], blocked["generation"]);
    assert.equal((f.db.prepare("SELECT count(*) AS count FROM coordination_events WHERE event_type='SESSION_REGISTERED'").get() as { count: number }).count, 8);
  } finally { f.close(); }
});

test("heartbeat expiry emits stale once and a heartbeat recovers the session", () => {
  const f = fixture("heartbeat");
  try {
    const identity = project(f.roots["BlackBirdDB"]!, "BBDB");
    register(f.db, identity, "session-stale", BASE_TIME, 1_000);
    const staleEvents = readCoordinationEvents(f.db, { project_id: identity.project_id, after_cursor: 1, now: BASE_TIME + 1_001 });
    assert.equal(staleEvents[0]?.["event_type"], "SESSION_STALE");
    const stale = getCoordinationSession(f.db, "session-stale", BASE_TIME + 1_001);
    assert.equal(stale?.["status"], "STALE");
    getCoordinationSession(f.db, "session-stale", BASE_TIME + 1_002);
    assert.equal((f.db.prepare("SELECT count(*) AS count FROM coordination_events WHERE event_type='SESSION_STALE'").get() as { count: number }).count, 1);
    const recovered = heartbeatCoordinationSession(f.db, identity, "session-stale", { ttl_ms: 5_000, idempotency_key: "pulse-1" }, BASE_TIME + 2_000);
    assert.equal(recovered["status"], "ACTIVE");
    assert.equal(recovered["last_heartbeat"], new Date(BASE_TIME + 2_000).toISOString());
    const heartbeatRetry = heartbeatCoordinationSession(f.db, identity, "session-stale", { ttl_ms: 5_000, idempotency_key: "pulse-1" }, BASE_TIME + 2_100);
    assert.equal(heartbeatRetry["last_heartbeat"], recovered["last_heartbeat"]);
    assert.equal(heartbeatRetry["generation"], recovered["generation"]);
    assert.ok(readCoordinationEvents(f.db, { project_id: identity.project_id }).some((event) => event["event_type"] === "SESSION_HEARTBEAT"));
    finishCoordinationSession(f.db, identity, "session-stale", "COMPLETED", BASE_TIME + 2_100);
    assert.equal(getCoordinationSession(f.db, "session-stale", BASE_TIME + 2_101)?.["status"], "COMPLETED");
    assert.throws(() => heartbeatCoordinationSession(f.db, identity, "session-stale", {}, BASE_TIME + 2_200), { code: "COORDINATION_SESSION_TERMINAL" });
  } finally { f.close(); }
});

test("heartbeat expiry is stale at the exact expires_at boundary", () => {
  const f = fixture("heartbeat-boundary");
  try {
    const identity = project(f.roots["BlackBirdDB"]!, "BBDB");
    register(f.db, identity, "session-boundary", BASE_TIME, 1_000);
    const atExpiry = getCoordinationSession(f.db, "session-boundary", BASE_TIME + 1_000);
    assert.equal(atExpiry?.["status"], "STALE");
    assert.deepEqual(listCoordinationSessions(f.db, { project_id: identity.project_id }, BASE_TIME + 1_000).map((row) => row["status"]), ["STALE"]);
  } finally { f.close(); }
});

test("finishing after expiry records STALE before SESSION_FINISHED", () => {
  const f = fixture("finish-after-expiry");
  try {
    const identity = project(f.roots["BlackBirdDB"]!, "BBDB");
    register(f.db, identity, "session-finish-expired", BASE_TIME, 1_000);
    const finished = finishCoordinationSession(f.db, identity, "session-finish-expired", "COMPLETED", BASE_TIME + 1_001);
    assert.equal(finished["status"], "COMPLETED");
    const events = readCoordinationEvents(f.db, { project_id: identity.project_id, after_cursor: 0, now: BASE_TIME + 1_001 });
    const lifecycle = events.filter((event) => event["session_id"] === "session-finish-expired");
    assert.deepEqual(lifecycle.map((event) => event["event_type"]), ["SESSION_REGISTERED", "SESSION_STALE", "SESSION_FINISHED"]);
    assert.equal(lifecycle.filter((event) => event["event_type"] === "SESSION_STALE").length, 1);
    assert.equal(lifecycle.filter((event) => event["event_type"] === "SESSION_FINISHED").length, 1);
  } finally { f.close(); }
});

test("quoted sensitive payload keys are rejected before coordination writes", () => {
  const f = fixture("payload-secrets");
  try {
    const identity = project(f.roots["BlackBirdDB"]!, "BBDB");
    assert.throws(
      () => registerCoordinationSession(f.db, identity, { session_id: "secret-session", metadata: { password: "secret" } }, BASE_TIME),
      { code: "COORDINATION_PAYLOAD_REJECTED" },
    );
    assert.equal((f.db.prepare("SELECT count(*) AS count FROM coordination_sessions").get() as { count: number }).count, 0);

    assert.throws(
      () => registerCoordinationSession(f.db, identity, { session_id: "secret-key-session", metadata: { secret: "short" } }, BASE_TIME),
      { code: "COORDINATION_PAYLOAD_REJECTED" },
    );
    assert.equal((f.db.prepare("SELECT count(*) AS count FROM coordination_sessions").get() as { count: number }).count, 0);

    assert.throws(
      () => registerCoordinationSession(f.db, identity, { session_id: "secret-task-session", declared_task: "access_token=do-not-share" }, BASE_TIME),
      { code: "COORDINATION_PAYLOAD_REJECTED" },
    );
    assert.equal((f.db.prepare("SELECT count(*) AS count FROM coordination_sessions").get() as { count: number }).count, 0);

    register(f.db, identity, "warning-session");
    assert.throws(
      () => publishCoordinationWarning(f.db, identity, "warning-session", { message: "access_token=do-not-share" }, BASE_TIME + 1),
      { code: "COORDINATION_PAYLOAD_REJECTED" },
    );
    assert.equal((f.db.prepare("SELECT count(*) AS count FROM coordination_events WHERE event_type='COORDINATION_WARNING'").get() as { count: number }).count, 0);
    assert.throws(
      () => updateCoordinationSession(f.db, identity, "warning-session", { declared_task: "password=do-not-share" }, BASE_TIME + 1),
      { code: "COORDINATION_PAYLOAD_REJECTED" },
    );
    assert.throws(
      () => updateCoordinationSession(f.db, identity, "warning-session", { blockers: ["authorization: bearer do-not-share"] }, BASE_TIME + 1),
      { code: "COORDINATION_PAYLOAD_REJECTED" },
    );
    const unchanged = getCoordinationSession(f.db, "warning-session", BASE_TIME + 1);
    assert.equal(unchanged?.["status"], "ACTIVE");
    assert.deepEqual(unchanged?.["blockers"], []);

    register(f.db, identity, "task-secret-session");
    assert.throws(
      () => createCoordinationTask(f.db, identity, "task-secret-session", {
        title: "Share a safe task",
        description: "access_token: do-not-share",
      }, BASE_TIME + 2),
      { code: "COORDINATION_PAYLOAD_REJECTED" },
    );
    assert.equal((f.db.prepare("SELECT count(*) AS count FROM coordination_tasks").get() as { count: number }).count, 0);
    const safeTask = createCoordinationTask(f.db, identity, "task-secret-session", { title: "Safe task" }, BASE_TIME + 3);
    const safeTaskId = String((safeTask["task"] as Record<string, unknown>)["task_id"]);
    assert.throws(
      () => updateCoordinationTask(f.db, identity, "task-secret-session", safeTaskId, { description: "password=do-not-share" }, BASE_TIME + 4),
      { code: "COORDINATION_PAYLOAD_REJECTED" },
    );
    assert.equal(
      (f.db.prepare("SELECT description FROM coordination_tasks WHERE task_id=?").get(safeTaskId) as { description: string }).description,
      "",
    );
  } finally { f.close(); }
});

test("tasks preserve ownership, detect stable duplicates, and emit typed events", () => {
  const f = fixture("tasks");
  try {
    const identity = project(f.roots["BlackBirdDB"]!, "BBDB");
    register(f.db, identity, "owner-a");
    register(f.db, identity, "owner-b");
    const input = {
      title: "Inspect the resolver",
      description: "Check the route resolution behavior",
      dependencies: ["task-prerequisite"],
      affected_components: ["src/core", "tests"],
      declared_file_scope: ["src/core", "tests"],
    };
    const first = createCoordinationTask(f.db, identity, "owner-a", input, BASE_TIME + 10);
    const duplicate = createCoordinationTask(f.db, identity, "owner-b", input, BASE_TIME + 11);
    assert.equal(duplicate["duplicate_of"], (first["task"] as Record<string, unknown>)["task_id"]);
    assert.equal(duplicate["deduplicated"], false);
    assert.equal((duplicate["task"] as Record<string, unknown>)["owner_session_id"], "owner-b");
    const retry = createCoordinationTask(f.db, identity, "owner-a", input, BASE_TIME + 12);
    assert.equal(retry["deduplicated"], true);
    assert.equal(listCoordinationTasks(f.db, { canonical_project_root: identity.canonical_project_root }).length, 2);
    const taskId = String((first["task"] as Record<string, unknown>)["task_id"]);
    updateCoordinationTask(f.db, identity, "owner-a", taskId, { status: "BLOCKED" }, BASE_TIME + 20);
    assert.throws(() => updateCoordinationTask(f.db, identity, "owner-b", taskId, { status: "COMPLETED" }, BASE_TIME + 21), { code: "COORDINATION_TASK_OWNERSHIP_REQUIRED" });
    const updated = updateCoordinationTask(f.db, identity, "owner-a", taskId, { title: "Inspect the route resolver", idempotency_key: "task-update-1" }, BASE_TIME + 22);
    const updateRetry = updateCoordinationTask(f.db, identity, "owner-a", taskId, { title: "ignored retry payload", idempotency_key: "task-update-1" }, BASE_TIME + 23);
    assert.equal((updateRetry["task"] as Record<string, unknown>)["title"], "Inspect the route resolver");
    assert.equal(updateRetry["event_cursor"], updated["event_cursor"]);
    updateCoordinationTask(f.db, identity, "owner-a", taskId, { status: "COMPLETED" }, BASE_TIME + 24);
    const ownerAfterCompletion = getCoordinationSession(f.db, "owner-a", BASE_TIME + 24);
    assert.equal(ownerAfterCompletion?.["current_task_id"], null);
    assert.equal(ownerAfterCompletion?.["declared_task"], null);
    updateCoordinationTask(f.db, identity, "owner-b", String((duplicate["task"] as Record<string, unknown>)["task_id"]), { status: "FAILED" }, BASE_TIME + 25);
    publishCoordinationWarning(f.db, identity, "owner-a", { message: "Review duplicate task overlap", idempotency_key: "warning-1" }, BASE_TIME + 26);
    publishCoordinationWarning(f.db, identity, "owner-a", { message: "Ignored retry", idempotency_key: "warning-1" }, BASE_TIME + 27);
    const events = readCoordinationEvents(f.db, { project_id: identity.project_id });
    assert.ok(events.some((event) => event["event_type"] === "TASK_CREATED"));
    assert.ok(events.some((event) => event["event_type"] === "TASK_BLOCKED"));
    assert.ok(events.some((event) => event["event_type"] === "TASK_COMPLETED"));
    assert.ok(events.some((event) => event["event_type"] === "TASK_FAILED"));
    assert.ok(events.some((event) => event["event_type"] === "TASK_UPDATED"));
    assert.ok(events.some((event) => event["event_type"] === "COORDINATION_WARNING"));
    assert.ok(events.every((event) => typeof event["evidence_classification"] === "string"));
  } finally { f.close(); }
});

test("no-op idempotency keys replay without applying changed retries", () => {
  const f = fixture("noop-idempotency");
  try {
    const identity = project(f.roots["BlackBirdDB"]!, "BBDB");
    register(f.db, identity, "noop-owner");
    const sessionFirst = updateCoordinationSession(f.db, identity, "noop-owner", { declared_task: "same", idempotency_key: "session-noop" }, BASE_TIME + 1);
    const sessionRetry = updateCoordinationSession(f.db, identity, "noop-owner", { declared_task: "changed", idempotency_key: "session-noop" }, BASE_TIME + 2);
    assert.equal(sessionFirst["declared_task"], "same");
    assert.equal(sessionRetry["declared_task"], "same");
    const task = createCoordinationTask(f.db, identity, "noop-owner", { title: "No-op task", description: "details" }, BASE_TIME + 3);
    const taskId = String((task["task"] as Record<string, unknown>)["task_id"]);
    const taskFirst = updateCoordinationTask(f.db, identity, "noop-owner", taskId, { description: "details", idempotency_key: "task-noop" }, BASE_TIME + 4);
    const taskRetry = updateCoordinationTask(f.db, identity, "noop-owner", taskId, { description: "changed", idempotency_key: "task-noop" }, BASE_TIME + 5);
    assert.equal((taskFirst["task"] as Record<string, unknown>)["description"], "details");
    assert.equal((taskRetry["task"] as Record<string, unknown>)["description"], "details");
    const unkeyed = createCoordinationTask(f.db, identity, "noop-owner", { title: "Keyed reservation" }, BASE_TIME + 6);
    const keyed = createCoordinationTask(f.db, identity, "noop-owner", { title: "Keyed reservation", idempotency_key: "create-reserve" }, BASE_TIME + 7);
    const keyedRetry = createCoordinationTask(f.db, identity, "noop-owner", { title: "Changed retry", idempotency_key: "create-reserve" }, BASE_TIME + 8);
    assert.equal((keyed["task"] as Record<string, unknown>)["task_id"], (unkeyed["task"] as Record<string, unknown>)["task_id"]);
    assert.equal((keyedRetry["task"] as Record<string, unknown>)["task_id"], (unkeyed["task"] as Record<string, unknown>)["task_id"]);
  } finally { f.close(); }
});

test("create task idempotency keys replay the original task despite changed retries", () => {
  const f = fixture("task-idempotency");
  try {
    const identity = project(f.roots["BlackBirdDB"]!, "BBDB");
    register(f.db, identity, "owner-idempotent");
    const first = createCoordinationTask(f.db, identity, "owner-idempotent", {
      title: "Original task",
      description: "Original description",
      idempotency_key: "create-1",
    }, BASE_TIME + 1);
    const retry = createCoordinationTask(f.db, identity, "owner-idempotent", {
      title: "Changed retry payload",
      description: "This must not create a second task",
      idempotency_key: "create-1",
    }, BASE_TIME + 2);
    assert.equal(retry["deduplicated"], true);
    assert.equal((retry["task"] as Record<string, unknown>)["task_id"], (first["task"] as Record<string, unknown>)["task_id"]);
    assert.equal((retry["task"] as Record<string, unknown>)["title"], "Original task");
    assert.equal((f.db.prepare("SELECT count(*) AS count FROM coordination_tasks").get() as { count: number }).count, 1);
    assert.equal((f.db.prepare("SELECT count(*) AS count FROM coordination_events WHERE event_type='TASK_CREATED'").get() as { count: number }).count, 1);
  } finally { f.close(); }
});

test("oversized serialized task scopes fail before writing coordination rows", () => {
  const f = fixture("bounded-lists");
  try {
    const identity = project(f.roots["BlackBirdDB"]!, "BlackBirdDB");
    register(f.db, identity, "scope-owner", BASE_TIME);
    const oversizedScope = Array.from({ length: 40 }, (_, index) => `src/${index}-${"x".repeat(500)}`);
    assert.throws(
      () => createCoordinationTask(f.db, identity, "scope-owner", { title: "Bound task scope", declared_file_scope: oversizedScope }, BASE_TIME + 1),
      { code: "COORDINATION_INVALID_INPUT" },
    );
    assert.equal((f.db.prepare("SELECT count(*) AS count FROM coordination_tasks").get() as { count: number }).count, 0);
  } finally { f.close(); }
});

test("event cursors paginate deterministically and snapshots stay bounded", () => {
  const f = fixture("cursor");
  try {
    const identity = project(f.roots["Hub-Thunder"]!, "Hub Thunder");
    register(f.db, identity, "session-page-a", BASE_TIME);
    register(f.db, identity, "session-page-b", BASE_TIME);
    register(f.db, project(f.roots["Skyrim"]!, "Skyrim"), "session-other-project", BASE_TIME);
    const firstPage = readCoordinationEvents(f.db, { project_id: identity.project_id, after_cursor: 0, limit: 1, now: BASE_TIME + 1 });
    assert.equal(firstPage.length, 1);
    const secondPage = readCoordinationEvents(f.db, { project_id: identity.project_id, after_cursor: Number(firstPage[0]!["cursor"]), limit: 1, now: BASE_TIME + 1 });
    assert.equal(secondPage.length, 1);
    assert.ok(Number(secondPage[0]!["cursor"]) > Number(firstPage[0]!["cursor"]));
    assert.ok(secondPage.every((event) => event["project_id"] === identity.project_id));
    const snapshot = getCoordinationSnapshot(f.db, { project_id: identity.project_id, limit: 10, max_bytes: 4_096, now: new Date(BASE_TIME + 1) });
    assert.equal((snapshot["active_sessions"] as unknown[]).length, 2);
    assert.ok(Buffer.byteLength(JSON.stringify(snapshot), "utf8") <= 4_096);
  } finally { f.close(); }
});

test("snapshots exclude terminal sessions and their tasks", () => {
  const f = fixture("snapshot-terminal");
  try {
    const identity = project(f.roots["BlackBirdDB"]!, "BBDB");
    register(f.db, identity, "active-owner");
    register(f.db, identity, "terminal-owner");
    const activeTask = createCoordinationTask(f.db, identity, "active-owner", { title: "Active task" }, BASE_TIME + 1);
    const completedTask = createCoordinationTask(f.db, identity, "active-owner", { title: "Completed task" }, BASE_TIME + 2);
    updateCoordinationTask(f.db, identity, "active-owner", String((completedTask["task"] as Record<string, unknown>)["task_id"]), { status: "COMPLETED" }, BASE_TIME + 3);
    const terminalTask = createCoordinationTask(f.db, identity, "terminal-owner", { title: "Terminal task" }, BASE_TIME + 2);
    finishCoordinationSession(f.db, identity, "terminal-owner", "COMPLETED", BASE_TIME + 4);
    const snapshot = getCoordinationSnapshot(f.db, { project_id: identity.project_id, limit: 20, max_bytes: 12_000, now: BASE_TIME + 5 });
    const activeSessions = snapshot["active_sessions"] as Array<Record<string, unknown>>;
    const staleSessions = snapshot["stale_sessions"] as Array<Record<string, unknown>>;
    const tasks = snapshot["tasks"] as Array<Record<string, unknown>>;
    const duplicateTasks = snapshot["duplicate_tasks"] as Array<Record<string, unknown>>;
    const recentEvents = snapshot["recent_events"] as Array<Record<string, unknown>>;
    assert.equal(activeSessions.some((row) => row["session_id"] === "terminal-owner"), false);
    assert.equal(staleSessions.some((row) => row["session_id"] === "terminal-owner"), false);
    assert.ok(tasks.some((row) => row["task_id"] === (activeTask["task"] as Record<string, unknown>)["task_id"]));
    assert.equal(tasks.some((row) => row["task_id"] === (completedTask["task"] as Record<string, unknown>)["task_id"]), false);
    assert.equal(tasks.some((row) => row["task_id"] === (terminalTask["task"] as Record<string, unknown>)["task_id"]), false);
    assert.equal(duplicateTasks.some((row) => row["task_id"] === (completedTask["task"] as Record<string, unknown>)["task_id"]), false);
    assert.ok(recentEvents.some((row) => row["task_id"] === (completedTask["task"] as Record<string, unknown>)["task_id"] && row["event_type"] === "TASK_COMPLETED"));
  } finally { f.close(); }
});

test("bounded simultaneous registrations use independent SQLite connections", async () => {
  const f = fixture("concurrent");
  try {
    const identity = project(f.roots["Skyrim"]!, "Skyrim");
    const dbPath = join(f.dir, "coordination.db");
    const results = await Promise.all(Array.from({ length: 8 }, (_, index) => workerRegistration(dbPath, identity, `parallel-${index}`)));
    assert.deepEqual(new Set(results), new Set(Array.from({ length: 8 }, (_, index) => `parallel-${index}`)));
    assert.equal(listCoordinationSessions(f.db, { project_id: identity.project_id }, BASE_TIME).length, 8);
  } finally { f.close(); }
});

test("missing session ids are rejected rather than stored as synthetic actors", () => {
  const f = fixture("missing-session");
  try {
    const identity = project(f.roots["Hub-Thunder"]!, "Hub Thunder");
    assert.throws(() => registerCoordinationSession(f.db, identity, { session_id: "" }, BASE_TIME), { code: "COORDINATION_INVALID_INPUT" });
    assert.equal((f.db.prepare("SELECT count(*) AS count FROM coordination_sessions").get() as { count: number }).count, 0);
    assert.equal((f.db.prepare("SELECT count(*) AS count FROM coordination_events").get() as { count: number }).count, 0);
  } finally { f.close(); }
});
