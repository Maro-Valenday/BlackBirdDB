import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { ensureDurableDeliverySchema } from "../src/core/durable-delivery.ts";
import { revisionDependencySchema } from "../src/core/revision-dependencies.ts";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const deliveryModule = pathToFileURL(join(repositoryRoot, "src", "core", "durable-delivery.ts")).href;
const revisionModule = pathToFileURL(join(repositoryRoot, "src", "core", "revision-dependencies.ts")).href;

// The child exits after its durable boundary. A subsequent independent process
// must recover the same SQLite state and fencing must reject the stale owner.
const childProgram = String.raw`
import { DatabaseSync } from "node:sqlite";
import { claimDelivery, inspectRecoverableDeliveries, prepareDelivery, transitionDelivery } from ${JSON.stringify(deliveryModule)};
import { acquireCacheLease, publishCacheEntry } from ${JSON.stringify(revisionModule)};

const db = new DatabaseSync(process.env.BBDB_TEST_DB);
db.exec("PRAGMA busy_timeout=5000");
try {
  const input = JSON.parse(process.env.BBDB_TEST_INPUT ?? "{}");
  let result;
  if (input.operation === "prepare-claim") {
    const prepared = prepareDelivery(db, input.delivery, input.now);
    const claimed = claimDelivery(db, prepared.deliveryId, input.leaseMs, input.now);
    result = { deliveryId: prepared.deliveryId, status: prepared.status, fencingToken: claimed?.fencingToken ?? null };
  } else if (input.operation === "inspect") {
    result = inspectRecoverableDeliveries(db, input.now);
  } else if (input.operation === "reclaim") {
    result = claimDelivery(db, input.deliveryId, input.leaseMs, input.now);
  } else if (input.operation === "stale-transition") {
    try {
      result = transitionDelivery(db, { deliveryId: input.deliveryId, fencingToken: input.fencingToken, status: "SUBMITTED", now: input.now });
    } catch (error) {
      result = { error: error instanceof Error ? error.message : String(error) };
    }
  } else if (input.operation === "lease") {
    result = acquireCacheLease(db, input.cacheKey, input.owner, input.leaseMs);
  } else if (input.operation === "publish") {
    result = publishCacheEntry(db, input.entry, input.lease);
  } else if (input.operation === "hold-lease") {
    result = acquireCacheLease(db, input.cacheKey, input.owner, input.leaseMs);
    process.stdout.write(JSON.stringify({ pid: process.pid, result }) + "\nREADY\n");
    // Keep the disposable worker alive while the parent simulates a crash.
    setInterval(() => {}, 1_000);
    await new Promise(() => {});
  } else {
    throw new Error("TEST_OPERATION_INVALID");
  }
  process.stdout.write(JSON.stringify({ pid: process.pid, result }));
} finally {
  db.close();
}
`;

interface Workspace { root: string; databasePath: string; }

function workspace(): Workspace {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), `bbdb-process-recovery-${randomUUID()}-`)));
  return { root, databasePath: join(root, "recovery.sqlite") };
}

function openFixture(databasePath: string): DatabaseSync {
  const db = new DatabaseSync(databasePath);
  db.exec("PRAGMA busy_timeout=5000");
  revisionDependencySchema(db);
  ensureDurableDeliverySchema(db);
  return db;
}

function runChild(item: Workspace, input: unknown): Promise<{ pid: number; result: any }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, ["--input-type=module", "--eval", childProgram], {
      cwd: repositoryRoot,
      env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, BBDB_TEST_DB: item.databasePath, BBDB_TEST_INPUT: JSON.stringify(input) },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => {
      child.kill();
      rejectPromise(new Error(`CHILD_TIMEOUT:${child.pid ?? "unknown"}`));
    }, 10_000);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", (error) => { clearTimeout(timeout); rejectPromise(error); });
    child.once("close", (code) => {
      clearTimeout(timeout);
      if (code !== 0) { rejectPromise(new Error(`CHILD_EXIT:${code}:${stderr.slice(0, 2000)}`)); return; }
      try {
        const output = JSON.parse(stdout) as { pid: number; result: unknown };
        assert.equal(output.pid, child.pid);
        resolvePromise(output as { pid: number; result: any });
      } catch (error) {
        rejectPromise(new Error(`CHILD_OUTPUT_INVALID:${stdout.slice(0, 2000)}:${String(error)}`));
      }
    });
  });
}

function dispose(item: Workspace): void {
  const root = realpathSync.native(item.root);
  assert.equal(root, item.root);
  rmSync(root, { recursive: true, force: true });
}

test("independent process restart recovers durable delivery and fences stale owner", async () => {
  const item = workspace();
  const db = openFixture(item.databasePath);
  const now = new Date().toISOString();
  const delivery = {
    idempotencyKey: "recovery-process-idem",
    project: "project-a",
    root: "C:/fixture/project-a",
    session: "session-a",
    requestId: "request-recovery",
    snapshotId: "snapshot-recovery",
    memoryRevision: "memory-r1",
    codeRevision: "code-r1",
    payloadDigest: "digest-recovery",
  };
  try {
    const lost = await runChild(item, { operation: "prepare-claim", delivery, now, leaseMs: 1 });
    assert.equal(lost.result.status, "PREPARED");
    assert.equal(typeof lost.result.fencingToken, "string");

    const recoveryNow = new Date(Date.parse(now) + 5_000).toISOString();
    const inspected = await runChild(item, { operation: "inspect", now: recoveryNow });
    assert.equal(inspected.result.length, 1);
    assert.equal(inspected.result[0].status, "PREPARED");
    assert.equal(inspected.result[0].recoveryDisposition, "REVIEW_BEFORE_SUBMIT");

    const reclaimed = await runChild(item, { operation: "reclaim", deliveryId: lost.result.deliveryId, leaseMs: 30_000, now: recoveryNow });
    assert.ok(reclaimed.result);
    assert.notEqual(reclaimed.result.fencingToken, lost.result.fencingToken);

    const stale = await runChild(item, { operation: "stale-transition", deliveryId: lost.result.deliveryId, fencingToken: lost.result.fencingToken, now: recoveryNow });
    assert.equal(stale.result.error, "DELIVERY_FENCING_REJECTED");
    const row = db.prepare("SELECT status, attempts FROM bb_durable_deliveries WHERE delivery_id=?").get(lost.result.deliveryId) as { status: string; attempts: number };
    assert.equal(row.status, "PREPARED");
    assert.equal(row.attempts, 2);
  } finally {
    db.close();
    dispose(item);
  }
});

test("independent process exit leaves stale cache lease unable to publish after reclaim", async () => {
  const item = workspace();
  const db = openFixture(item.databasePath);
  try {
    const first = await runChild(item, { operation: "lease", cacheKey: "recovery-cache", owner: "crashed-worker", leaseMs: 1 });
    assert.ok(first.result);
    const second = await runChild(item, { operation: "lease", cacheKey: "recovery-cache", owner: "restarted-worker", leaseMs: 30_000 });
    assert.ok(second.result);
    assert.notEqual(second.result.fencingToken, first.result.fencingToken);

    const stale = await runChild(item, {
      operation: "publish",
      entry: { cacheKeyHash: "recovery-cache", project: "project-a", root: "C:/fixture/project-a", session: "session-a", dependencies: [] },
      lease: first.result,
    });
    assert.equal(stale.result, false);
  } finally {
    db.close();
    dispose(item);
  }
});

test("killed lease owner cannot publish after an independent process reclaims the lease", async () => {
  const item = workspace();
  const db = openFixture(item.databasePath);
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const output = await new Promise<{ pid: number; result: any }>((resolvePromise, rejectPromise) => {
      child = spawn(process.execPath, ["--input-type=module", "--eval", childProgram], {
        cwd: repositoryRoot,
        env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, BBDB_TEST_DB: item.databasePath, BBDB_TEST_INPUT: JSON.stringify({ operation: "hold-lease", cacheKey: "killed-cache", owner: "killed-worker", leaseMs: 50 }) },
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      const timeout = setTimeout(() => { child?.kill(); rejectPromise(new Error("HOLD_LEASE_READY_TIMEOUT")); }, 10_000);
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
        if (!stdout.includes("\nREADY\n")) return;
        clearTimeout(timeout);
        const firstLine = stdout.split(/\r?\n/u)[0] ?? "";
        try { resolvePromise(JSON.parse(firstLine) as { pid: number; result: any }); }
        catch (error) { rejectPromise(new Error(`HOLD_LEASE_OUTPUT_INVALID:${firstLine}:${String(error)}`)); }
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
      child.once("error", (error) => { clearTimeout(timeout); rejectPromise(error); });
      child.once("close", (code) => {
        if (!stdout.includes("\nREADY\n")) { clearTimeout(timeout); rejectPromise(new Error(`HOLD_LEASE_EXIT:${code}:${stderr.slice(0, 500)}`)); }
      });
    });
    assert.equal(output.pid, child!.pid);
    assert.ok(output.result);
    const staleLease = output.result;
    assert.equal(child!.kill(), true);
    await new Promise<void>((resolvePromise) => child!.once("close", () => resolvePromise()));

    // The old owner is gone and its short lease has expired before reclaim.
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    const recovered = await runChild(item, { operation: "lease", cacheKey: "killed-cache", owner: "restarted-worker", leaseMs: 30_000 });
    assert.ok(recovered.result);
    assert.notEqual(recovered.result.fencingToken, staleLease.fencingToken);

    const stalePublication = await runChild(item, {
      operation: "publish",
      entry: { cacheKeyHash: "killed-cache", project: "project-a", root: "C:/fixture/project-a", session: "session-a", dependencies: [] },
      lease: staleLease,
    });
    assert.equal(stalePublication.result, false);
  } finally {
    if (child !== undefined && child.exitCode === null && !child.killed) child.kill();
    db.close();
    dispose(item);
  }
});
