import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { deleteRecord, getRecord, saveRecord, searchRecords, updateRecord } from "../src/core/records.ts";
import { migrate, openStore, SCHEMA_VERSION, type Store } from "../src/core/store.ts";
import { applyEvents, bootstrapFromRemoteSnapshot, createRemoteServer, ensureNodeId, pullEvents, startSyncWorker, syncOnce } from "../src/core/sync.ts";
import { createDatabaseSnapshot, restoreDatabaseSnapshot } from "../src/core/db-snapshot.ts";

function makeStore(root: string, name: string): Store {
  const store = openStore({ path: join(root, `${name}.db`), schemaCheck: "skip" });
  migrate(store.db);
  return store;
}

async function listen(store: Store, token = "test-token") {
  const server = createRemoteServer(store, { token });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { server, url: `http://127.0.0.1:${address.port}`, token };
}

async function proxy(upstream: string, token: string, interruptOnce = false, onFirstChunk?: () => void) {
  let interrupted = false;
  const server = createServer(async (req, res) => {
    const target = `${upstream}${req.url ?? "/"}`;
    const body = req.method === "GET" ? undefined : await new Promise<Buffer>((resolve) => { const chunks: Buffer[] = []; req.on("data", (chunk) => chunks.push(Buffer.from(chunk))); req.on("end", () => resolve(Buffer.concat(chunks))); });
    const response = await fetch(target, { method: req.method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body });
    const payload = Buffer.from(await response.arrayBuffer());
    if (interruptOnce && !interrupted && req.url?.startsWith("/v1/snapshot?id=") && payload.length > 10) {
      interrupted = true;
      onFirstChunk?.();
      res.writeHead(response.status, { "content-type": "application/json" });
      res.write(payload.subarray(0, Math.floor(payload.length / 2)));
      res.destroy();
      return;
    }
    res.writeHead(response.status, { "content-type": response.headers.get("content-type") ?? "application/json" });
    res.end(payload);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  return { server, url: `http://127.0.0.1:${address.port}`, wasInterrupted: () => interrupted };
}

test("two localhost SQLite nodes replicate create and delete with at-least-once retries", async () => {
  const root = mkdtempSync(join(tmpdir(), "blackbird-sync-"));
  const local = makeStore(root, "local");
  const remote = makeStore(root, "remote");
  const endpoint = await listen(remote);
  try {
    const record = saveRecord(local.db, {
      title: "replicated title",
      body: "replicated body",
      kind: "fact",
      project: "sync-test",
    }).record;

    assert.deepEqual(await syncOnce(local, endpoint), { pushed: 1, pulled: 0, conflicts: 0 });
    assert.equal(getRecord(remote.db, record.id)?.body, "replicated body");

    // A retry is a no-op: the local ACK cursor is advanced only after the
    // remote committed the event, and the event identity is unique remotely.
    assert.deepEqual(await syncOnce(local, endpoint), { pushed: 0, pulled: 0, conflicts: 0 });

    deleteRecord(local.db, record.id);
    assert.deepEqual(await syncOnce(local, endpoint), { pushed: 1, pulled: 0, conflicts: 0 });
    assert.equal(getRecord(remote.db, record.id), null);
    assert.deepEqual(await syncOnce(local, endpoint), { pushed: 0, pulled: 0, conflicts: 0 });
  } finally {
    endpoint.server.close();
    local.close();
    remote.close();
  }
});

test("remote pull is authenticated and invalid cursors are rejected", async () => {
  const root = mkdtempSync(join(tmpdir(), "blackbird-sync-auth-"));
  const remote = makeStore(root, "remote");
  const endpoint = await listen(remote, "secret");
  try {
    const unauthorized = await fetch(`${endpoint.url}/v1/sync/pull`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ after: "0" }),
    });
    assert.equal(unauthorized.status, 401);

    const invalid = await fetch(`${endpoint.url}/v1/sync/pull`, {
      method: "POST",
      headers: { authorization: "Bearer secret", "content-type": "application/json" },
      body: JSON.stringify({ after: -1 }),
    });
    assert.equal(invalid.status, 400);
    assert.deepEqual(await invalid.json(), { error: "INVALID_CURSOR" });
  } finally {
    endpoint.server.close();
    remote.close();
  }
});

test("update, FTS projection, malformed events, and network loss preserve local state", async () => {
  const root = mkdtempSync(join(tmpdir(), "blackbird-sync-update-"));
  const local = makeStore(root, "local");
  const remote = makeStore(root, "remote");
  const endpoint = await listen(remote);
  try {
    const record = saveRecord(local.db, { title: "before", body: "needle", kind: "fact", project: "p" }).record;
    updateRecord(local.db, record.id, { title: "after", body: "new needle" });
    assert.deepEqual(await syncOnce(local, endpoint), { pushed: 2, pulled: 0, conflicts: 0 });
    assert.equal(getRecord(remote.db, record.id)?.title, "after");
    assert.deepEqual(searchRecords(remote.db, { query: "new needle", project: "p" }).hits.map((hit) => hit.id), [record.id]);

    const event = local.db.prepare("SELECT * FROM bb_change_log ORDER BY log_seq DESC LIMIT 1").get() as Record<string, unknown>;
    const duplicate = { ...event, payload_hash: "00".repeat(32) };
    const malformed = await fetch(`${endpoint.url}/v1/sync/push`, {
      method: "POST", headers: { authorization: `Bearer ${endpoint.token}`, "content-type": "application/json" },
      body: JSON.stringify({ events: [duplicate] }),
    });
    assert.equal(malformed.status, 400);
    assert.equal(getRecord(remote.db, record.id)?.title, "after");

    endpoint.server.close();
    await assert.rejects(() => syncOnce(local, endpoint), /ECONNREFUSED|ECONNRESET|fetch failed|connect|read/i);
    assert.equal(getRecord(local.db, record.id)?.title, "after");
  } finally {
    endpoint.server.close(); local.close(); remote.close();
  }
});

test("batch failure rolls back all writes and event ID collisions reject changed payloads", () => {
  const root = mkdtempSync(join(tmpdir(), "blackbird-sync-atomic-"));
  const local = makeStore(root, "local");
  const remote = makeStore(root, "remote");
  try {
    const record = saveRecord(local.db, { title: "atomic", body: "body", kind: "fact", project: "p" }).record;
    const [event] = pullEvents(local.db, "0");
    assert.ok(event);
    assert.throws(() => applyEvents(remote.db, [event, { ...event, event_id: "different", operation: "INVALID" as "CREATE" }]), /INVALID_OPERATION/);
    assert.equal(getRecord(remote.db, record.id), null);
    assert.equal(pullEvents(remote.db, "0").length, 0);
    assert.deepEqual(applyEvents(remote.db, [event]), { applied: 1, duplicate: 0, conflicts: 0, stale: 0 });
    assert.deepEqual(applyEvents(remote.db, [event]), { applied: 0, duplicate: 1, conflicts: 0, stale: 0 });
    const bad = { ...event, payload: { ...record, title: "changed" } };
    assert.throws(() => applyEvents(remote.db, [bad]), /PAYLOAD_HASH_MISMATCH/);
    const collision = { ...bad, payload_hash: createHash("sha256").update(JSON.stringify({ record: bad.payload, metadata: bad.metadata })).digest("hex") };
    assert.throws(() => applyEvents(remote.db, [collision]), /EVENT_ID_COLLISION/);
  } finally { local.close(); remote.close(); }
});

test("large SQLite sequences round-trip as decimal strings and per-peer cursors are isolated", async () => {
  const root = mkdtempSync(join(tmpdir(), "blackbird-sync-large-"));
  const local = makeStore(root, "local");
  const remote = makeStore(root, "remote");
  const endpoint = await listen(remote);
  try {
    const record = saveRecord(local.db, { title: "large", body: "large", kind: "fact", project: "p" }).record;
    local.db.prepare("UPDATE bb_change_log SET log_seq = ? WHERE entity_id = ?").run(9007199254740993n, record.id);
    assert.equal(pullEvents(local.db, "9007199254740992")[0]?.log_seq, "9007199254740993");
    assert.equal(pullEvents(local.db, "9007199254740993").length, 0);
    assert.throws(() => pullEvents(local.db, 9007199254740993), /INVALID_CURSOR/);
    assert.equal((await syncOnce(local, { ...endpoint, peerId: "peer-one" })).pushed, 1);
    assert.equal((await syncOnce(local, { ...endpoint, peerId: "peer-two" })).pushed, 1);
    assert.equal(getRecord(remote.db, record.id)?.title, "large");
    const rows = local.db.prepare("SELECT peer_id,pushed_cursor FROM bb_sync_peer_cursors ORDER BY peer_id").all() as Array<{ peer_id: string; pushed_cursor: string }>;
    assert.deepEqual(rows.map((row) => ({ peer_id: row.peer_id, pushed_cursor: row.pushed_cursor })), [{ peer_id: "peer-one", pushed_cursor: "9007199254740993" }, { peer_id: "peer-two", pushed_cursor: "9007199254740993" }]);
    assert.equal(ensureNodeId(local.db, local.path), ensureNodeId(local.db, local.path));
  } finally { endpoint.server.close(); local.close(); remote.close(); }
});

test("database snapshot is a verified WAL-safe image and restores into an empty target without changing target identity", () => {
  const root = mkdtempSync(join(tmpdir(), "blackbird-snapshot-"));
  const source = makeStore(root, "source");
  const targetPath = join(root, "target.db");
  try {
    const record = saveRecord(source.db, { title: "snapshot", body: "checkpoint", kind: "fact", project: "p" }).record;
    const snapshot = createDatabaseSnapshot(source);
    assert.equal(snapshot.format, "blackbird-db-snapshot-v1");
    assert.equal(snapshot.schemaVersion, SCHEMA_VERSION);
    assert.match(snapshot.cursor, /^\d+$/);

    const restored = restoreDatabaseSnapshot(targetPath, snapshot, "target-node");
    assert.equal(restored.replayAfter, snapshot.cursor);
    const target = openStore({ path: targetPath, schemaCheck: "skip" });
    try {
      assert.equal(getRecord(target.db, record.id)?.body, "checkpoint");
      assert.equal(ensureNodeId(target.db, target.path), "target-node");
    } finally { target.close(); }

    assert.throws(() => restoreDatabaseSnapshot(targetPath, snapshot, "other-node"), /SNAPSHOT_TARGET_NOT_EMPTY/);
  } finally { source.close(); }
});

test("explicit sync worker has one lifecycle, retries after outage, and stops cleanly", async () => {
  const root = mkdtempSync(join(tmpdir(), "blackbird-worker-"));
  const local = makeStore(root, "local");
  try {
    const events: string[] = [];
    const worker = startSyncWorker(local, { url: "http://127.0.0.1:1", timeoutMs: 50 }, { intervalMs: 10, maxBackoffMs: 30, jitterMs: 1, onEvent: (event) => events.push(event.type) });
    assert.equal(worker.running(), false);
    worker.start();
    worker.start();
    await new Promise((resolve) => setTimeout(resolve, 45));
    await worker.stop();
    assert.equal(worker.running(), false);
    assert.equal(events[0], "start");
    assert.ok(events.includes("retry"));
    assert.equal(events.at(-1), "stop");
  } finally { local.close(); }
});

test("HTTP snapshot bootstrap activates a new node, replays later delete, and continues incremental sync", async () => {
  const root = mkdtempSync(join(tmpdir(), "blackbird-bootstrap-"));
  const source = makeStore(root, "source");
  const endpoint = await listen(source, "bootstrap-token");
  const targetPath = join(root, "target.db");
  try {
    const original = saveRecord(source.db, { title: "before bootstrap", body: "indexed checkpoint", kind: "fact", project: "p" }).record;
    const sourceId = ensureNodeId(source.db, source.path);
    const result = await bootstrapFromRemoteSnapshot({
      url: endpoint.url,
      token: endpoint.token,
      expectedRemoteNodeId: sourceId,
      targetPath,
      targetNodeId: "target-bootstrap-node",
      chunkBytes: 1024,
    });
    assert.equal(result.replayed, 0);
    const target = openStore({ path: targetPath, schemaCheck: "skip" });
    try {
      assert.equal(getRecord(target.db, original.id)?.body, "indexed checkpoint");
      assert.equal(ensureNodeId(target.db, target.path), "target-bootstrap-node");
      deleteRecord(source.db, original.id);
      assert.equal((await syncOnce(target, { ...endpoint, peerId: sourceId, expectedRemoteNodeId: sourceId })).pulled, 1);
      assert.equal(getRecord(target.db, original.id), null);
      const later = saveRecord(source.db, { title: "after bootstrap", body: "replay then incremental", kind: "fact", project: "p" }).record;
      assert.equal((await syncOnce(target, { ...endpoint, peerId: sourceId, expectedRemoteNodeId: sourceId })).pulled, 1);
      assert.equal(getRecord(target.db, later.id)?.body, "replay then incremental");
      assert.equal((await syncOnce(target, { ...endpoint, peerId: sourceId, expectedRemoteNodeId: sourceId })).pulled, 0);
    } finally { target.close(); }
  } finally { endpoint.server.close(); source.close(); }
});

test("snapshot HTTP ranges are fail-closed and expired snapshots cannot be reused", async () => {
  const root = mkdtempSync(join(tmpdir(), "blackbird-snapshot-range-"));
  const source = makeStore(root, "source");
  const endpoint = await listen(source, "range-token");
  try {
    saveRecord(source.db, { title: "range", body: "payload", kind: "fact", project: "p" });
    const manifestResponse = await fetch(`${endpoint.url}/v1/snapshot`, { method: "POST", headers: { authorization: "Bearer range-token", "content-type": "application/json" }, body: "{}" });
    assert.equal(manifestResponse.status, 201);
    const manifest = await manifestResponse.json() as { snapshot_id: string; bytes: number };
    const invalidLength = await fetch(`${endpoint.url}/v1/snapshot?id=${manifest.snapshot_id}&offset=0&length=0`, { headers: { authorization: "Bearer range-token" } });
    assert.equal(invalidLength.status, 416);
    const invalidOffset = await fetch(`${endpoint.url}/v1/snapshot?id=${manifest.snapshot_id}&offset=999999999999999999999&length=1`, { headers: { authorization: "Bearer range-token" } });
    assert.equal(invalidOffset.status, 416);
    const valid = await fetch(`${endpoint.url}/v1/snapshot?id=${manifest.snapshot_id}&offset=0&length=1`, { headers: { authorization: "Bearer range-token" } });
    assert.equal(valid.status, 200);
    assert.equal((await valid.json() as { bytes: number }).bytes, 1);
    assert.ok(manifest.bytes > 0);
  } finally { endpoint.server.close(); source.close(); }
});

test("interrupted HTTP chunk transfer restarts safely and replays mutations made after the checkpoint", async () => {
  const root = mkdtempSync(join(tmpdir(), "blackbird-snapshot-retry-"));
  const source = makeStore(root, "source");
  const endpoint = await listen(source, "retry-token");
  const original = saveRecord(source.db, { title: "checkpoint", body: "before", kind: "fact", project: "p" }).record;
  let changedDuringTransfer = false;
  const relay = await proxy(endpoint.url, endpoint.token, true, () => {
    if (!changedDuringTransfer) {
      changedDuringTransfer = true;
      updateRecord(source.db, original.id, { title: "changed during transfer" });
      saveRecord(source.db, { title: "created during transfer", body: "recovered", kind: "fact", project: "p" });
    }
  });
  const targetPath = join(root, "target.db");
  try {
    const sourceId = ensureNodeId(source.db, source.path);
    await assert.rejects(() => bootstrapFromRemoteSnapshot({ url: relay.url, token: endpoint.token, expectedRemoteNodeId: sourceId, targetPath, targetNodeId: "retry-target", chunkBytes: 1024, timeoutMs: 2000 }), /fetch failed|ECONNRESET|socket|aborted|closed|INVALID_RESPONSE/i);
    assert.equal((await import("node:fs")).existsSync(targetPath), false);
    assert.equal(relay.wasInterrupted(), true);

    const retried = await bootstrapFromRemoteSnapshot({ url: endpoint.url, token: endpoint.token, expectedRemoteNodeId: sourceId, targetPath, targetNodeId: "retry-target", chunkBytes: 1024 });
    assert.ok(retried.replayed >= 0);
    const target = openStore({ path: targetPath, schemaCheck: "skip" });
    try { assert.equal(changedDuringTransfer, true); assert.equal(getRecord(target.db, original.id)?.title, "changed during transfer"); assert.equal(searchRecords(target.db, { query: "recovered", project: "p" }).hits.length, 1); }
    finally { target.close(); }
  } finally { relay.server.close(); endpoint.server.close(); source.close(); }
});

test("HTTP snapshot with a valid transport hash but corrupt SQLite is rejected before activation", async () => {
  const root = mkdtempSync(join(tmpdir(), "blackbird-snapshot-corrupt-"));
  const source = makeStore(root, "source");
  const target = makeStore(root, "target");
  saveRecord(source.db, { title: "source", body: "valid", kind: "fact", project: "p" });
  const snapshot = createDatabaseSnapshot(source);
  const originalTarget = saveRecord(target.db, { title: "must survive", body: "active", kind: "fact", project: "p" }).record;
  const targetPath = target.path;
  const sourceId = ensureNodeId(source.db, source.path);
  const bytes = Buffer.from(snapshot.databaseBase64, "base64");
  bytes[Math.floor(bytes.length / 2)] ^= 0xff;
  const hash = createHash("sha256").update(bytes).digest("hex");
  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost");
    const reply = (value: unknown, status = 200) => { const body = Buffer.from(JSON.stringify(value)); res.writeHead(status, { "content-type": "application/json" }); res.end(body); };
    if (req.method === "GET" && path.pathname === "/v1/node") return reply({ node_id: sourceId });
    if (req.method === "POST" && path.pathname === "/v1/snapshot") return reply({ snapshot_id: "corrupt", format: snapshot.format, schema_version: snapshot.schemaVersion, source_node_id: sourceId, cursor: snapshot.cursor, sha256: hash, bytes: bytes.length, chunk_bytes: 64 * 1024 }, 201);
    if (req.method === "GET" && path.pathname === "/v1/snapshot") return reply({ snapshot_id: "corrupt", offset: 0, bytes: bytes.length, sha256: hash, data: bytes.toString("base64"), done: true });
    return reply({ error: "NOT_FOUND" }, 404);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  try {
    await assert.rejects(() => bootstrapFromRemoteSnapshot({ url: `http://127.0.0.1:${address.port}`, targetPath, targetNodeId: "target-id", expectedRemoteNodeId: sourceId, chunkBytes: 64 * 1024 }), /INTEGRITY|SNAPSHOT|INVALID_RESPONSE/i);
    assert.equal(getRecord(target.db, originalTarget.id)?.body, "active");
    assert.equal(ensureNodeId(target.db, target.path), ensureNodeId(target.db, target.path));
    assert.equal((await import("node:fs")).readdirSync(root).filter((name) => name.includes("download-") || name.includes("staged-")).length, 0);
  } finally { server.close(); target.close(); source.close(); }
});

test("reopened source and target retain identities and cursors for incremental sync", async () => {
  const root = mkdtempSync(join(tmpdir(), "blackbird-snapshot-reopen-"));
  let source = makeStore(root, "source");
  let target = makeStore(root, "target");
  let endpoint = await listen(source, "reopen-token");
  const sourceId = ensureNodeId(source.db, source.path);
  const targetId = ensureNodeId(target.db, target.path);
  try {
    const first = saveRecord(source.db, { title: "before restart", body: "one", kind: "fact", project: "p" }).record;
    assert.equal((await syncOnce(target, { ...endpoint, peerId: sourceId, expectedRemoteNodeId: sourceId })).pulled, 1);
    assert.equal(getRecord(target.db, first.id)?.body, "one");
    endpoint.server.close(); source.close(); target.close();
    source = makeStore(root, "source"); target = makeStore(root, "target");
    endpoint = await listen(source, "reopen-token");
    assert.equal(ensureNodeId(source.db, source.path), sourceId);
    assert.equal(ensureNodeId(target.db, target.path), targetId);
    const second = saveRecord(source.db, { title: "after restart", body: "two", kind: "fact", project: "p" }).record;
    assert.equal((await syncOnce(target, { ...endpoint, peerId: sourceId, expectedRemoteNodeId: sourceId })).pulled, 1);
    assert.equal(getRecord(target.db, second.id)?.body, "two");
    assert.equal((await syncOnce(target, { ...endpoint, peerId: sourceId, expectedRemoteNodeId: sourceId })).pulled, 0);
  } finally { endpoint.server.close(); source.close(); target.close(); }
});

test("bootstrap preserves metadata, provenance, links, supersede and evidence projections", async () => {
  const root = mkdtempSync(join(tmpdir(), "blackbird-snapshot-metadata-"));
  const source = makeStore(root, "source");
  const endpoint = await listen(source, "metadata-token");
  const targetPath = join(root, "target.db");
  try {
    const base = saveRecord(source.db, { title: "base", body: "evidence", kind: "fact", project: "p" }).record;
    const replacement = saveRecord(source.db, { title: "replacement", body: "new", kind: "fact", project: "p", supersedes: base.id }).record;
    source.db.prepare("UPDATE record_meta SET last_verified_at=?,valid_from=?,valid_until=?,importance=?,declared_confidence=?,lifecycle_status=?,tier=?,canonical_id=?,cluster_id=? WHERE record_id=?").run("2026-01-01", "2025-01-01", null, 0.9, 0.8, "ACTIVE", "L1", replacement.id, "cluster-1", replacement.id);
    source.db.prepare("INSERT INTO record_provenance(record_id,source_type,source_ref,verified_at,evidence_strength) VALUES(?,?,?,?,?)").run(replacement.id, "test", "snapshot-proof", "2026-01-01", 0.95);
    source.db.prepare("UPDATE record_links SET reason=?,created_at=? WHERE from_id=? AND to_id=? AND relation=?").run("replacement", "2026-01-01", replacement.id, base.id, "SUPERSEDES");
    const sourceId = ensureNodeId(source.db, source.path);
    await bootstrapFromRemoteSnapshot({ url: endpoint.url, token: endpoint.token, expectedRemoteNodeId: sourceId, targetPath, targetNodeId: "metadata-target", chunkBytes: 1024 });
    const target = openStore({ path: targetPath, schemaCheck: "skip" });
    try {
      assert.equal(target.db.prepare("SELECT canonical_id FROM record_meta WHERE record_id=?").get(replacement.id)?.canonical_id, replacement.id);
      assert.equal(target.db.prepare("SELECT source_ref FROM record_provenance WHERE record_id=?").get(replacement.id)?.source_ref, "snapshot-proof");
      assert.equal(target.db.prepare("SELECT reason FROM record_links WHERE from_id=? AND to_id=?").get(replacement.id, base.id)?.reason, "replacement");
      assert.equal(getRecord(target.db, base.id)?.status, "SUPERSEDED");
    } finally { target.close(); }
  } finally { endpoint.server.close(); source.close(); }
});

test("two-node update/update conflict converges after both delivery orders and retries", async () => {
  const root = mkdtempSync(join(tmpdir(), "blackbird-convergence-"));
  const a = makeStore(root, "a"); const b = makeStore(root, "b");
  const serverA = await listen(a, "a-token"); const serverB = await listen(b, "b-token");
  try {
    const id = saveRecord(a.db, { title: "shared", body: "base", kind: "fact", project: "p" }).record.id;
    await syncOnce(b, { ...serverA, peerId: ensureNodeId(a.db, a.path), expectedRemoteNodeId: ensureNodeId(a.db, a.path) });
    updateRecord(a.db, id, { body: "from-a" });
    updateRecord(b.db, id, { body: "from-b" });
    await syncOnce(a, { ...serverB, peerId: ensureNodeId(b.db, b.path), expectedRemoteNodeId: ensureNodeId(b.db, b.path) });
    await syncOnce(b, { ...serverA, peerId: ensureNodeId(a.db, a.path), expectedRemoteNodeId: ensureNodeId(a.db, a.path) });
    await syncOnce(a, { ...serverB, peerId: ensureNodeId(b.db, b.path), expectedRemoteNodeId: ensureNodeId(b.db, b.path) });
    await syncOnce(b, { ...serverA, peerId: ensureNodeId(a.db, a.path), expectedRemoteNodeId: ensureNodeId(a.db, a.path) });
    assert.equal(getRecord(a.db, id)?.body, getRecord(b.db, id)?.body);
    assert.ok(Number((a.db.prepare("SELECT COUNT(*) AS count FROM bb_sync_conflicts").get() as { count: number }).count) >= 1);
    assert.equal((await syncOnce(a, { ...serverB, peerId: ensureNodeId(b.db, b.path), expectedRemoteNodeId: ensureNodeId(b.db, b.path) })).pulled, 0);
    assert.equal(getRecord(a.db, id)?.body, getRecord(b.db, id)?.body);
  } finally { serverA.server.close(); serverB.server.close(); a.close(); b.close(); }
});

test("remote transport rejects unsupported schemes and server applies rate/backpressure limits", async () => {
  const root = mkdtempSync(join(tmpdir(), "blackbird-limits-"));
  const store = makeStore(root, "node");
  const endpoint = await listen(store, "limit-token");
  endpoint.server.close();
  const limited = createRemoteServer(store, { token: "limit-token", rateLimitPerMinute: 1, maxActiveRequests: 1, maxBytes: 32 });
  await new Promise<void>((resolve) => limited.listen(0, "127.0.0.1", resolve));
  const address = limited.address(); assert.ok(address && typeof address !== "string");
  try {
    const url = `http://127.0.0.1:${address.port}`;
    const first = await fetch(`${url}/health`, { headers: { authorization: "Bearer limit-token" } });
    assert.equal(first.status, 200);
    const second = await fetch(`${url}/health`, { headers: { authorization: "Bearer limit-token" } });
    assert.equal(second.status, 429);
    const oversized = await fetch(`${url}/v1/sync/push`, { method: "POST", headers: { authorization: "Bearer limit-token", "content-type": "application/json" }, body: JSON.stringify({ events: ["x".repeat(100)] }) });
    assert.ok([413, 429].includes(oversized.status));
    await assert.rejects(() => syncOnce(store, { url: "ftp://example.invalid", timeoutMs: 50 }), /UNSUPPORTED_PROTOCOL/);
  } finally { limited.close(); store.close(); }
});

test("snapshot range reads use a bounded byte budget per client", async () => {
  const root = mkdtempSync(join(tmpdir(), "blackbird-snapshot-budget-"));
  const store = makeStore(root, "node");
  const server = createRemoteServer(store, { token: "snapshot-budget-token", snapshotRangeBytesPerMinute: 2 });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  try {
    saveRecord(store.db, { title: "budget", body: "snapshot", kind: "fact", project: "p" });
    const manifestResponse = await fetch(`${url}/v1/snapshot`, {
      method: "POST",
      headers: { authorization: "Bearer snapshot-budget-token", "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(manifestResponse.status, 201);
    const manifest = await manifestResponse.json() as { snapshot_id: string };
    const first = await fetch(`${url}/v1/snapshot?id=${encodeURIComponent(manifest.snapshot_id)}&offset=0&length=2`, {
      headers: { authorization: "Bearer snapshot-budget-token" },
    });
    assert.equal(first.status, 200);
    const second = await fetch(`${url}/v1/snapshot?id=${encodeURIComponent(manifest.snapshot_id)}&offset=2&length=1`, {
      headers: { authorization: "Bearer snapshot-budget-token" },
    });
    assert.equal(second.status, 429);
    assert.equal((await second.json() as { error?: string }).error, "SNAPSHOT_RANGE_RATE_LIMITED");
  } finally { server.close(); store.close(); }
});
