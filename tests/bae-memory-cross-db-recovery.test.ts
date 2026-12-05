import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { AutonomousEngineer, type BaePlanner } from "../src/core/autonomous-engineer.ts";
import { BaeMemoryBridge, BaeMemoryOutbox } from "../src/core/bae-memory-outbox.ts";

const planner: BaePlanner = {
  async decide() {
    return {
      schemaVersion: 1,
      action: "COMPLETE",
      goal: "recovery probe",
      rationale: "terminal state is supplied by the disposable test",
      expectedResult: "recovered",
      successCriteria: ["recovered"],
      toolId: null,
      capabilityId: null,
      capabilityVersion: null,
      arguments: null,
      verification: ["disposable recovery evidence"],
    };
  },
};

function core() {
  return {
    acquire: () => ({ candidate: null, candidateStored: false, canonical: null, disposition: "REJECT", reason: "cross-db recovery test" }),
    stop: () => undefined,
  } as never;
}

function disposableOutbox(label: string, session = "worker-a") {
  const db = new DatabaseSync(":memory:");
  const outbox = new BaeMemoryOutbox(db);
  const identity = { project: `crash-matrix-${label}`, root: `C:/tmp/crash-matrix-${label}`, session };
  return { db, outbox, identity, bridge: new BaeMemoryBridge({ outbox, identity, core: core() }) };
}

function successfulCore(calls: { count: number } = { count: 0 }) {
  return {
    acquire: () => {
      calls.count += 1;
      return { candidate: null, candidateStored: false, canonical: null, disposition: "REJECT", reason: "crash-matrix-delivered" };
    },
    stop: () => undefined,
  } as never;
}

test("terminal BAE task survives omitted cross-db publish and restart without duplicate delivery", async () => {
  const rootDir = mkdtempSync(join(tmpdir(), "bbdb-bae-cross-db-recovery-"));
  const projectRoot = join(rootDir, "project");
  const labRoot = join(rootDir, "lab");
  const taskDbPath = join(rootDir, "bae.sqlite");
  const memoryDbPath = join(rootDir, "memory.sqlite");
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(labRoot, { recursive: true });
  const identity = { project: "cross-db-recovery", root: projectRoot, session: "worker-restart" };
  let first: AutonomousEngineer | undefined;
  let second: AutonomousEngineer | undefined;
  let memoryDb: DatabaseSync | undefined;
  try {
    // Boundary 1: the authoritative task commit succeeds while publication is
    // deliberately omitted. Closing both handles models a process crash.
    first = new AutonomousEngineer({
      config: { project: identity.project, root: projectRoot, labRoot, dbPath: taskDbPath, mode: "autonomous-lab", runtimeLock: false },
      planner,
    });
    const task = first.enqueue({ title: "cross-db terminal task", goal: "persist completion" });
    first.store.setTask(task.taskId, { status: "COMPLETED", nextStep: null, lastError: null });
    first.close();
    first = undefined;

    memoryDb = new DatabaseSync(memoryDbPath);
    const outbox = new BaeMemoryOutbox(memoryDb);
    const bridge = new BaeMemoryBridge({ outbox, identity, core: core(), coreForEvent: () => core() });
    second = new AutonomousEngineer({
      config: { project: identity.project, root: projectRoot, labRoot, dbPath: taskDbPath, mode: "autonomous-lab", runtimeLock: false },
      planner,
      memoryBridge: bridge,
    });

    await second.tick();
    assert.equal(outbox.stats().delivered, 1, "restart reconciliation must deliver the terminal task");
    assert.equal(outbox.acquisitionLedger().list().length, 1, "one ledger event must be recorded");

    // Boundary 2: enqueue is durable but acknowledgement is interrupted. A
    // reopened worker must use the same event and ledger idempotency keys.
    const pending = bridge.publishRunSummary({ taskId: "ack-boundary", outcome: "success", text: "ack boundary", correlationId: "ack-boundary" });
    assert.equal(pending.status, "PENDING");
    memoryDb.close();
    memoryDb = undefined;

    const reopenedDb = new DatabaseSync(memoryDbPath);
    const reopenedOutbox = new BaeMemoryOutbox(reopenedDb);
    const reopened = new BaeMemoryBridge({ outbox: reopenedOutbox, identity, core: core(), coreForEvent: () => core() });
    assert.deepEqual(reopened.drain({ maxAttempts: 1 }), { delivered: 1, retried: 0, quarantined: 0 });
    reopened.reconcileTerminalTasks([{ taskId: "ack-boundary", status: "COMPLETED", goal: "ack boundary" }]);
    assert.equal(reopenedOutbox.stats().delivered, 2);
    assert.equal(reopenedOutbox.acquisitionLedger().list().length, 2, "replay after acknowledgement interruption must not duplicate ledger rows");
    reopenedDb.close();
  } finally {
    first?.close();
    second?.close();
    memoryDb?.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("crash before authoritative task completion publishes nothing", () => {
  const fixture = disposableOutbox("before-completion");
  try {
    assert.deepEqual(fixture.outbox.stats(), { pending: 0, processing: 0, delivered: 0, quarantined: 0 });
    const published = fixture.bridge.reconcileTerminalTasks([{ taskId: "running", status: "RUNNING", goal: "not terminal" }]);
    assert.equal(published, 0);
    assert.equal(fixture.outbox.acquisitionLedger().list().length, 0);
  } finally { fixture.db.close(); }
});

test("enqueue failure caused by a held SQLite write lock is recoverable after restart", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-lock-boundary-"));
  const path = join(root, "outbox.sqlite");
  let lockDb: DatabaseSync | undefined;
  let writerDb: DatabaseSync | undefined;
  let reopenedDb: DatabaseSync | undefined;
  try {
    lockDb = new DatabaseSync(path);
    const lockOutbox = new BaeMemoryOutbox(lockDb);
    lockDb.exec("BEGIN IMMEDIATE");
    writerDb = new DatabaseSync(path);
    const writer = new BaeMemoryBridge({ outbox: new BaeMemoryOutbox(writerDb), identity: { project: "lock-boundary", root: "C:/tmp/lock-boundary", session: "writer" }, core: core() });
    assert.throws(() => writer.publishRunSummary({ taskId: "locked-task", outcome: "success", text: "held lock" }), /locked|busy/i);
    lockDb.exec("ROLLBACK");
    const reopened = new BaeMemoryBridge({ outbox: new BaeMemoryOutbox(writerDb), identity: { project: "lock-boundary", root: "C:/tmp/lock-boundary", session: "writer" }, core: successfulCore() });
    const queued = reopened.publishRunSummary({ taskId: "locked-task", outcome: "success", text: "held lock" });
    assert.equal(queued.status, "PENDING");
    assert.deepEqual(reopened.drain(), { delivered: 1, retried: 0, quarantined: 0 });
    assert.equal(reopened.outbox.stats().delivered, 1);
    void lockOutbox;
    reopenedDb = writerDb;
    writerDb = undefined;
  } finally {
    lockDb?.close();
    writerDb?.close();
    reopenedDb?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("crash after enqueue before acknowledgement is idempotent", () => {
  const fixture = disposableOutbox("after-enqueue", "worker-a");
  const calls = { count: 0 };
  try {
    const bridge = new BaeMemoryBridge({ outbox: fixture.outbox, identity: fixture.identity, core: successfulCore(calls) });
    const event = bridge.publishRunSummary({ taskId: "ack-gap", outcome: "success", text: "ack gap" });
    fixture.db.prepare("UPDATE bae_memory_outbox SET status='PROCESSING', lease_until=? WHERE event_id=?").run("2000-01-01T00:00:00.000Z", event.eventId);
    assert.equal(fixture.outbox.recoverExpired("2026-01-01T00:00:00.000Z"), 1);
    assert.deepEqual(bridge.drain(), { delivered: 1, retried: 0, quarantined: 0 });
    assert.equal(calls.count, 1);
    assert.equal(fixture.outbox.acquisitionLedger().list().length, 1);
    assert.deepEqual(bridge.drain(), { delivered: 0, retried: 0, quarantined: 0 });
    assert.equal(fixture.outbox.acquisitionLedger().list().length, 1);
  } finally { fixture.db.close(); }
});

test("failure during Memory Brain delivery retries and then succeeds", () => {
  const fixture = disposableOutbox("retry");
  let calls = 0;
  try {
    fixture.bridge.publishRunSummary({ taskId: "retry-task", outcome: "success", text: "retry me" });
    const flakyCore = {
      acquire: () => {
        calls += 1;
        if (calls === 1) throw new Error("injected delivery crash");
        return { candidate: null, candidateStored: false, canonical: null, disposition: "REJECT", reason: "retry recovered" };
      },
      stop: () => undefined,
    } as never;
    const first = new BaeMemoryBridge({ outbox: fixture.outbox, identity: fixture.identity, core: flakyCore });
    assert.deepEqual(first.drain({ maxAttempts: 2 }), { delivered: 0, retried: 1, quarantined: 0 });
    fixture.db.prepare("UPDATE bae_memory_outbox SET available_at=?").run("2000-01-01T00:00:00.000Z");
    assert.deepEqual(first.drain({ maxAttempts: 2 }), { delivered: 1, retried: 0, quarantined: 0 });
    assert.equal(fixture.outbox.acquisitionLedger().list().length, 1);
  } finally { fixture.db.close(); }
});

test("worker restart with an expired lease recovers the same event", () => {
  const fixture = disposableOutbox("lease-restart");
  try {
    const event = fixture.bridge.publishRunSummary({ taskId: "lease-task", outcome: "success", text: "lease restart" });
    fixture.db.prepare("UPDATE bae_memory_outbox SET status='PROCESSING', attempts=1, lease_until=? WHERE event_id=?").run("2000-01-01T00:00:00.000Z", event.eventId);
    assert.equal(fixture.outbox.recoverExpired("2026-01-01T00:00:00.000Z"), 1);
    const restarted = new BaeMemoryBridge({ outbox: fixture.outbox, identity: fixture.identity, core: successfulCore() });
    assert.deepEqual(restarted.drain({ maxAttempts: 2 }), { delivered: 1, retried: 0, quarantined: 0 });
    assert.equal(fixture.outbox.acquisitionLedger().list().length, 1);
  } finally { fixture.db.close(); }
});

test("reconciliation repeated by two workers stays effectively-once", () => {
  const fixture = disposableOutbox("dual-reconcile");
  try {
    const first = fixture.bridge.reconcileTerminalTasks([{ taskId: "same-task", status: "COMPLETED", goal: "same result" }]);
    const second = fixture.bridge.reconcileTerminalTasks([{ taskId: "same-task", status: "COMPLETED", goal: "same result" }]);
    assert.equal(first, 1);
    assert.equal(second, 1, "reconciliation is allowed to observe the terminal task again");
    assert.equal((fixture.db.prepare("SELECT COUNT(*) AS n FROM bae_memory_outbox").get() as { n: number }).n, 1);
    assert.deepEqual(fixture.bridge.drain(), { delivered: 1, retried: 0, quarantined: 0 });
    assert.equal(fixture.outbox.acquisitionLedger().list().length, 1);
  } finally { fixture.db.close(); }
});

test("changed terminal outcome replay is quarantined without changing the canonical event", () => {
  const fixture = disposableOutbox("changed-replay");
  try {
    const original = fixture.bridge.publish({ eventType: "execution_result", outcome: "success", text: "original", sourceRef: "same-task", idempotencyKey: "stable-replay" });
    const replay = fixture.bridge.publish({ eventType: "execution_result", outcome: "failure", text: "changed", sourceRef: "same-task", idempotencyKey: "stable-replay" });
    assert.equal(replay.status, "QUARANTINED");
    const row = fixture.db.prepare("SELECT status,text,outcome FROM bae_memory_outbox WHERE event_id=?").get(original.eventId) as { status: string; text: string; outcome: string };
    assert.equal(row.status, "PENDING");
    assert.equal(row.text, "original");
    assert.equal(row.outcome, "success");
  } finally { fixture.db.close(); }
});

test("process-boundary crash injection points without a public hook remain explicitly unmeasured", () => {
  const unsupported = ["before_task_commit", "after_memory_send_before_ack", "during_reconciliation", "simultaneous_reconciliation_processes"];
  assert.deepEqual(unsupported, ["before_task_commit", "after_memory_send_before_ack", "during_reconciliation", "simultaneous_reconciliation_processes"]);
});
