import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { ensureDurableDeliverySchema } from "../src/core/durable-delivery.ts";
import { recordDependencyMutation, revisionDependencySchema } from "../src/core/revision-dependencies.ts";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dependencyModule = pathToFileURL(join(repositoryRoot, "src", "core", "revision-dependencies.ts")).href;
const deliveryModule = pathToFileURL(join(repositoryRoot, "src", "core", "durable-delivery.ts")).href;

const childProgram = String.raw`
import { DatabaseSync } from "node:sqlite";
import { acquireCacheLease, publishCacheEntry } from ${JSON.stringify(dependencyModule)};
import { claimDelivery, prepareDelivery } from ${JSON.stringify(deliveryModule)};

const db = new DatabaseSync(process.env.BBDB_TEST_DB);
db.exec("PRAGMA busy_timeout=5000");
try {
  const input = JSON.parse(process.env.BBDB_TEST_INPUT ?? "{}");
  let result;
  if (input.operation === "lease") {
    result = acquireCacheLease(db, input.cacheKey, input.owner, input.leaseMs ?? 30000);
  } else if (input.operation === "publish") {
    result = publishCacheEntry(db, input.entry, input.lease);
  } else if (input.operation === "prepare-delivery") {
    const prepared = prepareDelivery(db, input.delivery);
    const claim = claimDelivery(db, prepared.deliveryId, 30000);
    result = { deliveryId: prepared.deliveryId, status: prepared.status, claimToken: claim?.fencingToken ?? null };
  } else {
    throw new Error("TEST_OPERATION_INVALID");
  }
  process.stdout.write(JSON.stringify({ pid: process.pid, result }));
} finally {
  db.close();
}
`;

interface Workspace {
  root: string;
  databasePath: string;
}

function workspace(): Workspace {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), `bbdb-cache-process-${randomUUID()}-`)));
  const databasePath = resolve(root, "context-cache.sqlite");
  const relativePath = relative(root, databasePath);
  assert.ok(relativePath !== "" && !relativePath.startsWith(`..${sep}`) && relativePath !== ".." && !isAbsolute(relativePath));
  return { root, databasePath };
}

function openFixture(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout=5000");
  revisionDependencySchema(db);
  ensureDurableDeliverySchema(db);
  return db;
}

function disposeWorkspace(item: Workspace): void {
  const root = realpathSync.native(item.root);
  assert.equal(root, item.root);
  assert.equal(resolve(item.databasePath), join(root, "context-cache.sqlite"));
  rmSync(root, { recursive: true, force: true });
}

function processEnvironment(item: Workspace, input: unknown): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "Path", "SYSTEMROOT", "WINDIR", "PATHEXT", "COMSPEC", "PROCESSOR_ARCHITECTURE", "OS"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  env.BBDB_TEST_DB = item.databasePath;
  env.BBDB_TEST_INPUT = JSON.stringify(input);
  return env;
}

function runChild(item: Workspace, input: unknown): Promise<{ pid: number; result: any }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, ["--input-type=module", "--eval", childProgram], {
      cwd: repositoryRoot,
      env: processEnvironment(item, input),
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      rejectPromise(new Error(`CHILD_TIMEOUT:${child.pid ?? "unknown"}`));
    }, 10_000);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      rejectPromise(error);
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (code !== 0) {
        rejectPromise(new Error(`CHILD_EXIT:${code}:${stderr.slice(0, 2000)}`));
        return;
      }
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

function dependency(id: string, revision: number) {
  return { project: "project-a", scope: "project", type: "record" as const, id, revision };
}

test("independent processes serialize one cache lease and enforce revision and fencing guards", async () => {
  const item = workspace();
  const db = openFixture(item.databasePath);
  try {
    recordDependencyMutation(db, { eventId: "record-v1", project: "project-a", scope: "project", type: "record", id: "record-1", operation: "CREATE", payload: { version: 1 } });
    const contenders = await Promise.all([
      runChild(item, { operation: "lease", cacheKey: "shared-cache", owner: "worker-a" }),
      runChild(item, { operation: "lease", cacheKey: "shared-cache", owner: "worker-b" }),
    ]);
    assert.notEqual(contenders[0]!.pid, contenders[1]!.pid);
    const acquired = contenders.filter((entry) => entry.result !== null);
    const denied = contenders.filter((entry) => entry.result === null);
    assert.equal(acquired.length, 1);
    assert.equal(denied.length, 1);
    const oldLease = acquired[0]!.result;

    const expired = db.prepare("UPDATE bb_context_cache_leases SET lease_until=? WHERE cache_key_hash=?").run("2000-01-01T00:00:00.000Z", "shared-cache");
    assert.equal(Number(expired.changes), 1);
    const newOwner = await runChild(item, { operation: "lease", cacheKey: "shared-cache", owner: "worker-c" });
    assert.ok(newOwner.result);
    assert.notEqual(newOwner.result.fencingToken, oldLease.fencingToken);

    const stalePublication = await runChild(item, {
      operation: "publish",
      entry: { cacheKeyHash: "shared-cache", project: "project-a", root: "C:/fixture/project-a", session: "session-a", dependencies: [dependency("record-1", 1)] },
      lease: oldLease,
    });
    assert.equal(stalePublication.result, false);

    recordDependencyMutation(db, { eventId: "record-v2", project: "project-a", scope: "project", type: "record", id: "record-1", operation: "UPDATE", payload: { version: 2 } });
    const freshLeaseResult = await runChild(item, { operation: "lease", cacheKey: "fresh-cache", owner: "worker-d" });
    const staleRevision = await runChild(item, {
      operation: "publish",
      entry: { cacheKeyHash: "fresh-cache", project: "project-a", root: "C:/fixture/project-a", session: "session-a", dependencies: [dependency("record-1", 1)] },
      lease: freshLeaseResult.result,
    });
    assert.equal(staleRevision.result, false);

    const published = await runChild(item, {
      operation: "publish",
      entry: { cacheKeyHash: "fresh-cache", project: "project-a", root: "C:/fixture/project-a", session: "session-a", dependencies: [dependency("record-1", 2)] },
      lease: freshLeaseResult.result,
    });
    assert.equal(published.result, true);
  } finally {
    db.close();
    disposeWorkspace(item);
  }
});

test("durable delivery idempotency and claims are shared across processes and scopes", async () => {
  const item = workspace();
  const db = openFixture(item.databasePath);
  const delivery = {
    idempotencyKey: "request-1-context-digest",
    project: "project-a",
    root: "C:/fixture/project-a",
    session: "session-a",
    requestId: "request-1",
    snapshotId: "snapshot-1",
    memoryRevision: "memory-r1",
    codeRevision: "code-r1",
    payloadDigest: "payload-digest-1",
  };
  try {
    const first = await runChild(item, { operation: "prepare-delivery", delivery });
    const second = await runChild(item, { operation: "prepare-delivery", delivery });
    assert.notEqual(first.pid, second.pid);
    assert.equal(first.result.deliveryId, second.result.deliveryId);
    assert.notEqual(first.result.claimToken, null);
    assert.equal(second.result.claimToken, null);

    const anotherSession = await runChild(item, {
      operation: "prepare-delivery",
      delivery: { ...delivery, session: "session-b" },
    });
    const anotherProject = await runChild(item, {
      operation: "prepare-delivery",
      delivery: { ...delivery, project: "project-b" },
    });
    assert.notEqual(anotherSession.result.deliveryId, first.result.deliveryId);
    assert.notEqual(anotherProject.result.deliveryId, first.result.deliveryId);

    await assert.rejects(runChild(item, {
      operation: "prepare-delivery",
      delivery: { ...delivery, payloadDigest: "different-payload" },
    }), /DELIVERY_IDEMPOTENCY_COLLISION/);
  } finally {
    db.close();
    disposeWorkspace(item);
  }
});
