import { createHash, randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage, type Server as HttpServer } from "node:http";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import type { ServerOptions as TlsServerOptions } from "node:https";
import type { DatabaseSync } from "node:sqlite";
import type { StoredRecord } from "./records.ts";
import { deriveAgentId } from "./sync-state.ts";
import { isoTimestamp } from "./text.ts";
import { openStore, SCHEMA_VERSION, withTransaction, type Store } from "./store.ts";
import { createDatabaseSnapshot, restoreDatabaseSnapshotFile, type DatabaseSnapshot, type SnapshotManifest } from "./db-snapshot.ts";
import { recordDependencyMutationIfAvailable } from "./revision-dependencies.ts";

export type SyncOperation = "CREATE" | "UPDATE" | "DELETE";
export interface ChangeEvent {
  log_seq?: string;
  event_id: string;
  node_id: string;
  entity_id: string;
  revision: string;
  origin_node: string;
  operation: SyncOperation;
  payload: StoredRecord | null;
  metadata?: { record_meta: unknown | null; provenance: unknown[]; links: unknown[] };
  payload_hash: string;
  created_at: string;
}
export interface SyncConfig { url: string; token?: string; timeoutMs?: number; batchSize?: number; peerId?: string; ca?: string | Buffer; expectedRemoteNodeId?: string; }

export interface SnapshotBootstrapConfig extends SyncConfig {
  targetPath: string;
  targetNodeId?: string;
  maxSnapshotBytes?: number;
  chunkBytes?: number;
}

export interface RemoteServerOptions {
  token?: string;
  maxBytes?: number;
  maxSnapshotBytes?: number;
  maxActiveRequests?: number;
  maxConnections?: number;
  requestTimeoutMs?: number;
  snapshotTtlMs?: number;
  tls?: Pick<TlsServerOptions, "key" | "cert" | "ca">;
  /** Per-client request budget. Disabled only when explicitly set to 0. */
  rateLimitPerMinute?: number;
  /** Per-client byte budget for authenticated snapshot range reads. */
  snapshotRangeBytesPerMinute?: number;
  maxSnapshotTransfers?: number;
}

const payloadHash = (value: unknown, metadata?: ChangeEvent["metadata"]): string => createHash("sha256").update(JSON.stringify(metadata === undefined ? value : { record: value, metadata })).digest("hex");
const bounded = (value: unknown, fallback: number, max: number): number => {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback;
  return Math.max(1, Math.min(max, n));
};

function nodeId(db: DatabaseSync, path?: string): string {
  // Older/read-only migration fixtures can legitimately use records without
  // replication metadata. CRUD must retain its historical behaviour there.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='bb_node_identity'").get()) {
    return path ? deriveAgentId(path) : "agent_local";
  }
  const existing = db.prepare("SELECT node_id FROM bb_node_identity WHERE singleton = 1").get() as { node_id: string } | undefined;
  if (existing) {
    db.prepare("UPDATE bb_node_identity SET last_seen_at = ? WHERE singleton = 1").run(isoTimestamp());
    return existing.node_id;
  }
  const id = path ? deriveAgentId(path) : `node_${randomUUID().replaceAll("-", "")}`;
  const now = isoTimestamp();
  db.prepare("INSERT INTO bb_node_identity(singleton,node_id,created_at,last_seen_at) VALUES(1,?,?,?)").run(id, now, now);
  return id;
}

export function ensureNodeId(db: DatabaseSync, path?: string): string { return nodeId(db, path); }

/** Must be called inside the caller's mutation transaction. */
export function appendChange(db: DatabaseSync, record: StoredRecord, operation: SyncOperation, originPath?: string, eventId = randomUUID()): ChangeEvent {
  // A caller may deliberately operate a pre-sync schema fixture (or a
  // read-only migration boundary).  Replication is additive and must not make
  // ordinary CRUD fail merely because its metadata tables are absent.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='bb_change_log'").get()) {
    return {
      event_id: eventId, node_id: nodeId(db, originPath), entity_id: record.id,
      revision: "0", origin_node: nodeId(db, originPath), operation, payload: record,
      payload_hash: payloadHash(record), created_at: isoTimestamp(),
    };
  }
  const origin = nodeId(db, originPath);
  const metadata = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('record_meta','record_provenance','record_links')").all().length === 3
    ? {
        record_meta: db.prepare("SELECT * FROM record_meta WHERE record_id = ?").get(record.id) ?? null,
        provenance: db.prepare("SELECT * FROM record_provenance WHERE record_id = ? ORDER BY source_type, source_ref").all(record.id),
        links: db.prepare("SELECT * FROM record_links WHERE from_id = ? OR to_id = ? ORDER BY from_id, to_id, relation").all(record.id, record.id),
      }
    : undefined;
  const previous = db.prepare("SELECT CAST(MAX(revision) AS TEXT) AS revision FROM bb_change_log WHERE entity_id = ? AND origin_node = ?").get(record.id, origin) as { revision: string | null };
  const revision = (BigInt(previous.revision ?? 0) + 1n).toString();
  const event: ChangeEvent = {
    event_id: eventId, node_id: origin, entity_id: record.id, revision, origin_node: origin,
    operation, payload: record, metadata, payload_hash: payloadHash(record, metadata), created_at: isoTimestamp(),
  };
  db.prepare(`INSERT INTO bb_change_log(event_id,node_id,entity_id,revision,origin_node,operation,payload,payload_hash,created_at,metadata_json)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(event.event_id, event.node_id, event.entity_id, event.revision, event.origin_node, event.operation, JSON.stringify(event.payload), event.payload_hash, event.created_at, metadata ? JSON.stringify(metadata) : null);
  if (operation === "DELETE") db.prepare("INSERT OR REPLACE INTO bb_tombstones(entity_id,revision,origin_node,deleted_at,event_id) VALUES(?,?,?,?,?)").run(record.id, revision, origin, event.created_at, event.event_id);
  return event;
}

function decode(row: Record<string, unknown>): ChangeEvent {
  return {
    log_seq: row.log_seq === undefined || row.log_seq === null ? undefined : String(row.log_seq), event_id: String(row.event_id), node_id: String(row.node_id), entity_id: String(row.entity_id),
    revision: String(row.revision), origin_node: String(row.origin_node), operation: String(row.operation) as SyncOperation,
    payload: row.payload === null || row.payload === "null" ? null : JSON.parse(String(row.payload)) as StoredRecord,
    payload_hash: String(row.payload_hash), created_at: String(row.created_at), metadata: row.metadata_json ? JSON.parse(String(row.metadata_json)) : undefined,
  };
}

export function pullEvents(db: DatabaseSync, after: string | number | bigint, limit = 100, origin?: string): ChangeEvent[] {
  const take = bounded(limit, 100, 1000);
  const cursor = cursorText(after);
  const predicate = "(length(log_seq_text) > length(?) OR (length(log_seq_text) = length(?) AND log_seq_text > ?))";
  const source = "SELECT log_seq_text AS log_seq, event_id,node_id,entity_id,CAST(revision AS TEXT) AS revision,origin_node,operation,payload,payload_hash,created_at,metadata_json FROM (SELECT CAST(log_seq AS TEXT) AS log_seq_text, * FROM bb_change_log)";
  const rows = origin === undefined
    ? db.prepare(`${source} WHERE ${predicate} ORDER BY CAST(log_seq_text AS INTEGER) LIMIT ?`).all(cursor, cursor, cursor, take)
    : db.prepare(`${source} WHERE ${predicate} AND origin_node = ? ORDER BY CAST(log_seq_text AS INTEGER) LIMIT ?`).all(cursor, cursor, cursor, origin, take);
  return (rows as Array<Record<string, unknown>>).map(decode);
}

function cursorText(value: string | number | bigint): string {
  if (typeof value === "bigint") {
    if (value < 0n) throw new Error("INVALID_CURSOR");
    return value.toString();
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error("INVALID_CURSOR");
    return String(value);
  }
  if (!/^\d+$/.test(value)) throw new Error("INVALID_CURSOR");
  return BigInt(value).toString();
}

function rememberEvent(db: DatabaseSync, event: ChangeEvent): void {
  db.prepare(`INSERT OR IGNORE INTO bb_change_log(event_id,node_id,entity_id,revision,origin_node,operation,payload,payload_hash,created_at,metadata_json)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(event.event_id, event.node_id, event.entity_id, event.revision, event.origin_node, event.operation, JSON.stringify(event.payload), event.payload_hash, event.created_at, event.metadata ? JSON.stringify(event.metadata) : null);
}

function validateEvent(event: ChangeEvent): void {
  if (event === null || typeof event !== "object" || Array.isArray(event)) throw new Error("INVALID_EVENT");
  if (["event_id", "node_id", "entity_id", "origin_node", "created_at"].some((key) => typeof (event as unknown as Record<string, unknown>)[key] !== "string" || !(event as unknown as Record<string, string>)[key])) throw new Error("INVALID_EVENT");
  if (typeof event.revision !== "string" || !/^\d+$/.test(event.revision) || BigInt(event.revision) < 1n) throw new Error("INVALID_REVISION");
  if (typeof event.payload_hash !== "string" || !/^[a-f0-9]{64}$/.test(event.payload_hash) || !Object.hasOwn(event, "payload") || (payloadHash(event.payload, event.metadata) !== event.payload_hash && !(event.metadata === undefined && payloadHash(event.payload) === event.payload_hash))) throw new Error("PAYLOAD_HASH_MISMATCH");
  if (!/^(CREATE|UPDATE|DELETE)$/.test(event.operation)) throw new Error("INVALID_OPERATION");
  if (event.payload === null || typeof event.payload !== "object" || Array.isArray(event.payload) || event.payload.id !== event.entity_id) throw new Error("INVALID_RECORD_PAYLOAD");
  if (event.node_id !== event.origin_node) throw new Error("INVALID_ORIGIN");
}

function applyEvent(db: DatabaseSync, event: ChangeEvent): "applied" | "duplicate" | "conflict" | "stale" {
  validateEvent(event);
  const seen = db.prepare("SELECT payload_hash,node_id,entity_id,CAST(revision AS TEXT) AS revision,origin_node,operation,created_at,metadata_json FROM bb_change_log WHERE event_id = ?").get(event.event_id) as Record<string, unknown> | undefined;
  if (seen) {
    if (["payload_hash", "node_id", "entity_id", "revision", "origin_node", "operation", "created_at"].some((key) => String(seen[key]) !== String(event[key as keyof ChangeEvent]))) throw new Error("EVENT_ID_COLLISION");
    return "duplicate";
  }
  // Revision is per origin.  The origin/event tie-break makes concurrent
  // writes converge without using wall-clock time: every node chooses the
  // same winner for the same set of events.
  const latest = db.prepare("SELECT *, CAST(revision AS TEXT) AS revision_text FROM bb_change_log WHERE entity_id = ? ORDER BY revision DESC, origin_node DESC, event_id DESC LIMIT 1").get(event.entity_id) as Record<string, unknown> | undefined;
  const sameRevision = latest && String(latest.revision_text) === event.revision && String(latest.origin_node) !== event.origin_node;
  const incomingLoses = latest && (BigInt(String(latest.revision_text)) > BigInt(event.revision) ||
    (String(latest.revision_text) === event.revision && `${String(latest.origin_node)}\u0000${String(latest.event_id)}` >= `${event.origin_node}\u0000${event.event_id}`));
  if (latest && incomingLoses) {
    db.prepare(`INSERT OR IGNORE INTO bb_sync_conflicts(conflict_id,entity_id,local_event_id,remote_event_id,local_revision,remote_revision,local_payload,remote_payload,detected_at)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(randomUUID(), event.entity_id, String(latest.event_id), event.event_id, String(latest.revision_text), event.revision, String(latest.payload), JSON.stringify(event.payload), isoTimestamp());
    rememberEvent(db, event);
    if (sameRevision) {
      return "conflict";
    }
    rememberEvent(db, event);
    return "stale";
  }
    const r = event.payload;
    if (sameRevision) db.prepare(`INSERT OR IGNORE INTO bb_sync_conflicts(conflict_id,entity_id,local_event_id,remote_event_id,local_revision,remote_revision,local_payload,remote_payload,detected_at)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(randomUUID(), event.entity_id, String(latest!.event_id), event.event_id, event.revision, event.revision, String(latest!.payload), JSON.stringify(event.payload), isoTimestamp());
    if (event.operation === "DELETE") {
      db.prepare("DELETE FROM records WHERE id = ?").run(event.entity_id);
      db.prepare("INSERT OR REPLACE INTO bb_tombstones(entity_id,revision,origin_node,deleted_at,event_id) VALUES(?,?,?,?,?)").run(event.entity_id, event.revision, event.origin_node, event.created_at, event.event_id);
    } else if (r) {
      db.prepare(`INSERT INTO records(id,kind,project,session_id,title,body,meta,status,supersedes,superseded_by,content_hash,created_at,updated_at,stability,source)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,project=excluded.project,session_id=excluded.session_id,title=excluded.title,body=excluded.body,meta=excluded.meta,status=excluded.status,supersedes=excluded.supersedes,superseded_by=excluded.superseded_by,content_hash=excluded.content_hash,created_at=excluded.created_at,updated_at=excluded.updated_at,stability=excluded.stability,source=excluded.source`)
         .run(r.id,r.kind,r.project,r.session_id,r.title,r.body,JSON.stringify(r.meta),r.status,r.supersedes,r.superseded_by,r.content_hash,r.created_at,r.updated_at,r.stability,r.source);
      applyMetadata(db, r.id, event.metadata);
    }
    rememberEvent(db, event);
    // Remote synchronization is an authoritative record writer too. Keep the
    // revision dependency ledger in the same transaction so a pulled record
    // cannot become visible while its cache dependency remains unchanged.
    const project = r !== null && typeof r.project === "string" ? r.project : null;
    if (project !== null && project.trim() !== "") {
      const payload = r === null ? { record_id: event.entity_id, operation: event.operation } : {
        record_id: r.id,
        content_hash: r.content_hash,
        status: r.status,
        superseded_by: r.superseded_by,
        updated_at: r.updated_at,
      };
      recordDependencyMutationIfAvailable(db, {
        eventId: `sync:record:${event.event_id}`,
        project,
        scope: "project",
        type: "record",
        id: event.entity_id,
        operation: event.operation,
        payload,
        at: event.created_at,
      });
      recordDependencyMutationIfAvailable(db, {
        eventId: `sync:project:${event.event_id}`,
        project,
        scope: "project",
        type: "project",
        id: "records",
        operation: "UPDATE",
        payload: { record_id: event.entity_id, operation: event.operation, updated_at: event.created_at },
        at: event.created_at,
      });
    }
  return "applied";
}

function applyMetadata(db: DatabaseSync, recordId: string, metadata: ChangeEvent["metadata"]): void {
  if (!metadata) return;
  const has = (name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  if (metadata.record_meta && has("record_meta")) {
    const row = metadata.record_meta as Record<string, unknown>;
    db.prepare(`INSERT INTO record_meta(record_id,last_verified_at,valid_from,valid_until,importance,declared_confidence,lifecycle_status,tier,canonical_id,cluster_id)
      VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(record_id) DO UPDATE SET last_verified_at=excluded.last_verified_at,valid_from=excluded.valid_from,valid_until=excluded.valid_until,importance=excluded.importance,declared_confidence=excluded.declared_confidence,lifecycle_status=excluded.lifecycle_status,tier=excluded.tier,canonical_id=excluded.canonical_id,cluster_id=excluded.cluster_id`)
      .run(recordId,row.last_verified_at ?? null,row.valid_from ?? null,row.valid_until ?? null,row.importance ?? 0.5,row.declared_confidence ?? 0.5,row.lifecycle_status ?? "ACTIVE",row.tier ?? "L1",row.canonical_id ?? recordId,row.cluster_id ?? recordId);
  }
  if (has("record_provenance")) for (const row of metadata.provenance as Array<Record<string, unknown>>) {
    db.prepare(`INSERT INTO record_provenance(record_id,source_type,source_ref,verified_at,evidence_strength) VALUES(?,?,?,?,?) ON CONFLICT(record_id,source_type,source_ref) DO UPDATE SET verified_at=excluded.verified_at,evidence_strength=excluded.evidence_strength`)
      .run(recordId,row.source_type,row.source_ref ?? null,row.verified_at ?? null,row.evidence_strength ?? 0);
  }
  if (has("record_links")) for (const row of metadata.links as Array<Record<string, unknown>>) {
    db.prepare(`INSERT OR IGNORE INTO record_links(from_id,to_id,relation,reason,created_at) VALUES(?,?,?,?,?)`)
      .run(row.from_id,row.to_id,row.relation,row.reason ?? null,row.created_at);
  }
}

export function applyEvents(db: DatabaseSync, events: ChangeEvent[]): { applied: number; duplicate: number; conflicts: number; stale: number } {
  const out = { applied: 0, duplicate: 0, conflicts: 0, stale: 0 };
  for (const event of events) validateEvent(event);
  withTransaction(db, () => {
    for (const event of events) { const result = applyEvent(db, event); out[result] += 1; }
  });
  return out;
}

async function jsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  let size = 0; const chunks: Buffer[] = [];
  for await (const chunk of req) { const part = Buffer.from(chunk); size += part.length; if (size > maxBytes) throw new Error("REQUEST_TOO_LARGE"); chunks.push(part); }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { throw new Error("INVALID_JSON"); }
}
function authorized(req: IncomingMessage, token?: string): boolean {
  const address = req.socket.remoteAddress ?? "";
  const loopback = address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
  // A bearer token is mandatory once the listener is reachable beyond a local
  // process. This prevents an accidentally exposed unauthenticated listener.
  if (token === undefined && !loopback) return false;
  return token === undefined || req.headers.authorization === `Bearer ${token}`;
}
function isLoopbackUrl(url: URL): boolean {
  return url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1";
}
function validateTransport(url: URL): void {
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("UNSUPPORTED_PROTOCOL");
  if (url.protocol === "http:" && !isLoopbackUrl(url)) throw new Error("INSECURE_REMOTE_TRANSPORT");
}
function reply(res: import("node:http").ServerResponse, status: number, body: unknown): void { res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(body)); }

export function createRemoteServer(store: Store, options: RemoteServerOptions = {}): HttpServer {
  const maxBytes = options.maxBytes ?? 2_000_000;
  const maxSnapshotBytes = options.maxSnapshotBytes ?? 64_000_000;
  const maxActiveRequests = options.maxActiveRequests ?? 32;
  const maxConnections = options.maxConnections ?? 64;
  let activeRequests = 0;
  let activeSnapshotTransfers = 0;
  const rateLimit = options.rateLimitPerMinute === 0 ? 0 : bounded(options.rateLimitPerMinute, 1_000, 100_000);
  const snapshotRangeBytesPerMinute = options.snapshotRangeBytesPerMinute === 0
    ? 0
    : bounded(options.snapshotRangeBytesPerMinute, maxSnapshotBytes, 256_000_000);
  const rateWindows = new Map<string, { started: number; count: number }>();
  const snapshotByteWindows = new Map<string, { started: number; bytes: number }>();
  let snapshot: { id: string; value: DatabaseSnapshot; expiresAt: number } | undefined;
  const handler = async (req: IncomingMessage, res: import("node:http").ServerResponse) => {
    if (activeRequests >= maxActiveRequests) return reply(res, 503, { error: "OVERLOADED" });
    activeRequests += 1;
    try {
      req.setTimeout(options.requestTimeoutMs ?? 15_000, () => req.destroy(new Error("REQUEST_TIMEOUT")));
      if (req.headers["content-length"] !== undefined && (!/^\d+$/.test(String(req.headers["content-length"])) || Number(req.headers["content-length"]) > maxBytes)) {
        return reply(res, 413, { error: "REQUEST_TOO_LARGE" });
      }
      if (!authorized(req, options.token)) return reply(res, 401, { error: "UNAUTHORIZED" });
      const requestUrl = new URL(req.url ?? "/", "http://localhost");
      const path = requestUrl.pathname;
      // A snapshot is already bounded by maxSnapshotTransfers, maxSnapshotBytes,
      // and the connection limit. Do not spend the ordinary API request budget
      // on each authenticated range chunk of one transfer; small test chunks
      // and real resumable downloads can legitimately require many requests.
      const isSnapshotRange = req.method === "GET" && path === "/v1/snapshot" && requestUrl.searchParams.has("id");
      const rateKey = req.socket.remoteAddress ?? "unknown";
      if (rateLimit > 0 && !isSnapshotRange) {
        const now = Date.now(); const window = rateWindows.get(rateKey);
        const current = !window || now - window.started >= 60_000 ? { started: now, count: 0 } : window;
        current.count += 1; rateWindows.set(rateKey, current);
        if (current.count > rateLimit) return reply(res, 429, { error: "RATE_LIMITED" });
      }
      if (isSnapshotRange && snapshotRangeBytesPerMinute > 0) {
        const requestedLength = Number(requestUrl.searchParams.get("length") ?? 64 * 1024);
        const charge = Number.isSafeInteger(requestedLength) && requestedLength > 0 ? Math.min(requestedLength, 64 * 1024) : 0;
        const now = Date.now();
        const window = snapshotByteWindows.get(rateKey);
        const current = !window || now - window.started >= 60_000 ? { started: now, bytes: 0 } : window;
        if (charge > 0 && current.bytes + charge > snapshotRangeBytesPerMinute) return reply(res, 429, { error: "SNAPSHOT_RANGE_RATE_LIMITED" });
        current.bytes += charge;
        snapshotByteWindows.set(rateKey, current);
      }
      if (req.method === "GET" && path === "/health") return reply(res, 200, { ok: true });
      if (req.method === "GET" && path === "/v1/node") return reply(res, 200, { node_id: ensureNodeId(store.db, store.path) });
      if (req.method === "POST" && path === "/v1/snapshot") {
        const value = createDatabaseSnapshot(store);
        if (value.bytes > maxSnapshotBytes) return reply(res, 413, { error: "SNAPSHOT_TOO_LARGE" });
         snapshot = { id: randomUUID(), value, expiresAt: Date.now() + bounded(options.snapshotTtlMs, 15 * 60_000, 24 * 60 * 60_000) };
        return reply(res, 201, { snapshot_id: snapshot.id, format: value.format, schema_version: value.schemaVersion, source_node_id: value.sourceNodeId, cursor: value.cursor, sha256: value.sha256, bytes: value.bytes, chunk_bytes: 64 * 1024 });
      }
      if (req.method === "GET" && path === "/v1/snapshot") {
        if (activeSnapshotTransfers >= (options.maxSnapshotTransfers ?? 4)) return reply(res, 503, { error: "SNAPSHOT_BUSY" });
        activeSnapshotTransfers += 1;
        try {
        if (!snapshot || snapshot.expiresAt <= Date.now()) { snapshot = undefined; return reply(res, 404, { error: "SNAPSHOT_NOT_FOUND" }); }
        const id = new URL(req.url ?? "/", "http://localhost").searchParams.get("id");
        const offsetText = new URL(req.url ?? "/", "http://localhost").searchParams.get("offset") ?? "0";
        const lengthText = new URL(req.url ?? "/", "http://localhost").searchParams.get("length") ?? String(64 * 1024);
         if (id !== snapshot.id || !/^\d+$/.test(offsetText) || !/^\d+$/.test(lengthText)) return reply(res, 400, { error: "INVALID_SNAPSHOT_RANGE" });
         const offsetBig = BigInt(offsetText); const lengthBig = BigInt(lengthText);
         if (lengthBig < 1n || lengthBig > 64n * 1024n || offsetBig > BigInt(Number.MAX_SAFE_INTEGER)) return reply(res, 416, { error: "INVALID_SNAPSHOT_RANGE" });
         const offset = Number(offsetBig); const length = Number(lengthBig);
        const bytes = Buffer.from(snapshot.value.databaseBase64, "base64");
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > bytes.length) return reply(res, 416, { error: "INVALID_SNAPSHOT_RANGE" });
        const chunk = bytes.subarray(offset, Math.min(bytes.length, offset + length));
        return reply(res, 200, { snapshot_id: snapshot.id, offset, bytes: chunk.length, sha256: createHash("sha256").update(chunk).digest("hex"), data: chunk.toString("base64"), done: offset + chunk.length === bytes.length });
        } finally { activeSnapshotTransfers -= 1; }
      }
      if (req.method === "GET" && path === "/v1/sync/state") {
        const row = store.db.prepare("SELECT CAST(COALESCE(MAX(log_seq),0) AS TEXT) AS cursor FROM bb_change_log").get() as { cursor: string };
        return reply(res, 200, { cursor: String(row.cursor) });
      }
      if (req.method !== "POST" || (path !== "/v1/sync/pull" && path !== "/v1/sync/push")) return reply(res, 404, { error: "NOT_FOUND" });
      const body = await jsonBody(req, maxBytes) as Record<string, unknown>;
      if (path === "/v1/sync/pull") {
        if (body === null || typeof body !== "object" || Array.isArray(body)) throw new Error("INVALID_REQUEST");
        const after = body.after ?? "0";
        if (typeof after !== "string" || !/^\d+$/.test(after)) throw new Error("INVALID_CURSOR");
        const events = pullEvents(store.db, after, bounded(body.limit, 100, 1000));
        return reply(res, 200, { events, cursor: events.length ? events.at(-1)!.log_seq : after });
      }
       if (body === null || typeof body !== "object" || Array.isArray(body) || !Array.isArray(body.events) || body.events.length > 1000) throw new Error("INVALID_EVENTS");
      const result = applyEvents(store.db, body.events as ChangeEvent[]);
       const cursor = String((store.db.prepare("SELECT CAST(COALESCE(MAX(log_seq),0) AS TEXT) AS cursor FROM bb_change_log").get() as { cursor: string }).cursor);
      return reply(res, 200, { ok: true, cursor, ...result });
    } catch (error) {
      const message = error instanceof Error ? error.message : "BAD_REQUEST";
      const safe = new Set(["REQUEST_TOO_LARGE", "INVALID_JSON", "INVALID_REQUEST", "INVALID_CURSOR", "INVALID_EVENTS", "INVALID_EVENT", "INVALID_OPERATION", "INVALID_RECORD_PAYLOAD", "PAYLOAD_HASH_MISMATCH", "EVENT_ID_COLLISION", "REQUEST_TIMEOUT"]);
      return reply(res, message === "REQUEST_TOO_LARGE" ? 413 : message === "REQUEST_TIMEOUT" ? 408 : 400, { error: safe.has(message) ? message : "BAD_REQUEST" });
    } finally { activeRequests -= 1; }
  };
  const server = options.tls ? createHttpsServer(options.tls, handler) : createHttpServer(handler);
  server.maxConnections = maxConnections;
  return server;
}

function requestJson(url: string, body: unknown, token: string | undefined, timeoutMs: number, ca?: string | Buffer, maxResponseBytes = 2_000_000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    try { validateTransport(target); } catch (error) { return reject(error); }
    const requestFn = target.protocol === "https:" ? httpsRequest : httpRequest;
    const request = requestFn({ protocol: target.protocol, hostname: target.hostname, port: target.port, path: target.pathname + target.search, method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), }, timeout: timeoutMs, ...(target.protocol === "https:" ? { ca, rejectUnauthorized: true } : {}) }, (res) => {
      const chunks: Buffer[] = []; let size = 0; res.on("data", (chunk) => { size += chunk.length; if (size > maxResponseBytes) { request.destroy(new Error("RESPONSE_TOO_LARGE")); return; } chunks.push(Buffer.from(chunk)); }); res.on("end", () => { let value: Record<string, unknown>; try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>; } catch { reject(new Error("INVALID_RESPONSE")); return; } if ((res.statusCode ?? 500) >= 400) reject(new Error(String(value.error ?? `HTTP_${res.statusCode}`))); else resolve(value); });
    });
    request.on("timeout", () => request.destroy(new Error("TIMEOUT"))); request.on("error", reject); request.end(JSON.stringify(body));
  });
}

function requestJsonGet(url: string, token: string | undefined, timeoutMs: number, ca?: string | Buffer, maxResponseBytes = 2_000_000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    try { validateTransport(target); } catch (error) { return reject(error); }
    const requestFn = target.protocol === "https:" ? httpsRequest : httpRequest;
    const request = requestFn({ protocol: target.protocol, hostname: target.hostname, port: target.port, path: target.pathname + target.search, method: "GET", headers: token ? { authorization: `Bearer ${token}` } : {}, timeout: timeoutMs, ...(target.protocol === "https:" ? { ca, rejectUnauthorized: true } : {}) }, (res) => {
       const chunks: Buffer[] = []; let size = 0;
       res.on("data", (chunk) => { size += chunk.length; if (size > maxResponseBytes) { request.destroy(new Error("RESPONSE_TOO_LARGE")); return; } chunks.push(Buffer.from(chunk)); });
      res.on("end", () => {
        try {
          const value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          if ((res.statusCode ?? 500) >= 400) reject(new Error(String(value.error ?? `HTTP_${res.statusCode}`))); else resolve(value);
        } catch { reject(new Error("INVALID_RESPONSE")); }
      });
    });
    request.on("timeout", () => request.destroy(new Error("TIMEOUT")));
    request.on("error", reject);
    request.end();
  });
}

/** End-to-end manifest/chunk download. The returned file is only a staging artifact. */
export async function downloadSnapshot(config: SnapshotBootstrapConfig): Promise<{ manifest: Record<string, unknown>; stagedPath: string }> {
  const timeout = bounded(config.timeoutMs, 5000, 120000);
  const maxBytes = config.maxSnapshotBytes ?? 64_000_000;
  const node = await requestJsonGet(config.url.replace(/\/$/, "") + "/v1/node", config.token, timeout, config.ca);
  if (config.expectedRemoteNodeId !== undefined && node.node_id !== config.expectedRemoteNodeId) throw new Error("REMOTE_IDENTITY_MISMATCH");
  const manifest = await requestJson(config.url.replace(/\/$/, "") + "/v1/snapshot", {}, config.token, timeout, config.ca);
  if (typeof manifest.snapshot_id !== "string" || !manifest.snapshot_id || manifest.format !== "blackbird-db-snapshot-v1" || manifest.schema_version !== SCHEMA_VERSION || typeof manifest.source_node_id !== "string" || !/^\d+$/.test(String(manifest.cursor)) || typeof manifest.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(manifest.sha256) || !Number.isSafeInteger(manifest.bytes) || manifest.bytes < 1 || manifest.bytes > maxBytes || manifest.chunk_bytes !== 64 * 1024) throw new Error("INVALID_SNAPSHOT_MANIFEST");
  const stagedPath = `${config.targetPath}.download-${randomUUID()}`;
  const { openSync, closeSync, writeSync, unlinkSync } = await import("node:fs");
  const fd = openSync(stagedPath, "wx");
  let offset = 0;
  const chunkSize = bounded(config.chunkBytes, 64 * 1024, 64 * 1024);
  try {
    while (offset < manifest.bytes) {
      const chunk = await requestJsonGet(config.url.replace(/\/$/, "") + `/v1/snapshot?id=${encodeURIComponent(manifest.snapshot_id)}&offset=${offset}&length=${chunkSize}`, config.token, timeout, config.ca);
      if (chunk.snapshot_id !== manifest.snapshot_id || chunk.offset !== offset || typeof chunk.data !== "string") throw new Error("SNAPSHOT_CHUNK_SEQUENCE");
       if (!/^[A-Za-z0-9+/]*={0,2}$/.test(chunk.data) || chunk.data.length % 4 !== 0) throw new Error("SNAPSHOT_CHUNK_INVALID");
       const data = Buffer.from(chunk.data, "base64");
      if (!data.length || data.length > chunkSize || typeof chunk.bytes !== "number" || chunk.bytes !== data.length) throw new Error("SNAPSHOT_CHUNK_INVALID");
      if (typeof chunk.sha256 !== "string" || createHash("sha256").update(data).digest("hex") !== chunk.sha256) throw new Error("SNAPSHOT_CHUNK_HASH_MISMATCH");
      writeSync(fd, data, 0, data.length, offset);
      offset += data.length;
      if (chunk.done !== (offset === manifest.bytes)) throw new Error("SNAPSHOT_CHUNK_COMPLETION");
    }
     if (offset !== manifest.bytes) throw new Error("SNAPSHOT_SIZE_MISMATCH");
     const stagedBytes = (await import("node:fs")).readFileSync(stagedPath);
     if (createHash("sha256").update(stagedBytes).digest("hex") !== manifest.sha256) throw new Error("SNAPSHOT_CHECKSUM_MISMATCH");
     return { manifest, stagedPath };
  } catch (error) { try { closeSync(fd); unlinkSync(stagedPath); } catch {} throw error; }
  finally { try { closeSync(fd); } catch {} }
}

/** Download, validate, activate and replay a complete remote checkpoint. */
export async function bootstrapFromRemoteSnapshot(config: SnapshotBootstrapConfig): Promise<{ replayed: number; checkpoint: string; stagedPath: string }> {
  const downloaded = await downloadSnapshot(config);
  const raw = downloaded.manifest;
  const manifest: SnapshotManifest = {
    format: raw.format as SnapshotManifest["format"],
    schemaVersion: Number(raw.schema_version),
    sourceNodeId: String(raw.source_node_id),
    cursor: String(raw.cursor),
    sha256: String(raw.sha256),
    bytes: Number(raw.bytes),
  };
  if (config.expectedRemoteNodeId !== undefined && manifest.sourceNodeId !== config.expectedRemoteNodeId) throw new Error("REMOTE_IDENTITY_MISMATCH");
  const targetNodeId = config.targetNodeId ?? `node_${randomUUID().replaceAll("-", "")}`;
  try {
    const restored = restoreDatabaseSnapshotFile(config.targetPath, manifest, downloaded.stagedPath, targetNodeId);
    const target = openStore({ path: config.targetPath, schemaCheck: "skip" });
    try {
      let cursor = restored.replayAfter;
      let replayed = 0;
      for (;;) {
        const pulled = await requestJson(config.url.replace(/\/$/, "") + "/v1/sync/pull", { after: cursor, limit: bounded(config.batchSize, 100, 1000) }, config.token, bounded(config.timeoutMs, 5000, 120000), config.ca);
        const events = (pulled.events ?? []) as ChangeEvent[];
        if (!events.length) break;
        const result = applyEvents(target.db, events);
        replayed += result.applied;
        const next = cursorText(String(pulled.cursor ?? cursor));
        if (next === cursor) throw new Error("SNAPSHOT_REPLAY_CURSOR_STALLED");
        cursor = next;
      }
      target.db.prepare("INSERT OR REPLACE INTO bb_sync_peer_cursors(peer_id,remote_cursor,pushed_cursor,sync_status,updated_at) VALUES(?,?,?,?,?)").run(config.peerId ?? manifest.sourceNodeId, cursor, "0", "HEALTHY", isoTimestamp());
      return { replayed, checkpoint: restored.replayAfter, stagedPath: downloaded.stagedPath };
    } finally { target.close(); }
  } finally {
    try { (await import("node:fs")).unlinkSync(downloaded.stagedPath); } catch {}
  }
}

/** Pull remote log by remote cursor, then push only locally-originated events after the peer ACK. */
export async function syncOnce(store: Store, config: SyncConfig): Promise<{ pushed: number; pulled: number; conflicts: number }> {
  const batch = bounded(config.batchSize, 100, 1000); const timeout = bounded(config.timeoutMs, 5000, 120000);
  const peerId = config.peerId ?? new URL(config.url).origin;
  const remoteNode = await requestJsonGet(config.url.replace(/\/$/, "") + "/v1/node", config.token, timeout, config.ca);
  if (typeof remoteNode.node_id !== "string" || !remoteNode.node_id) throw new Error("INVALID_REMOTE_IDENTITY");
  if (config.expectedRemoteNodeId !== undefined && remoteNode.node_id !== config.expectedRemoteNodeId) throw new Error("REMOTE_IDENTITY_MISMATCH");
  const state = store.db.prepare("SELECT remote_cursor,pushed_cursor FROM bb_sync_peer_cursors WHERE peer_id = ?").get(peerId) as { remote_cursor: string; pushed_cursor: string } | undefined;
  if (!state) {
    store.db.prepare("INSERT OR IGNORE INTO bb_sync_peer_cursors(peer_id,updated_at) VALUES(?,?)").run(peerId, isoTimestamp());
  }
  const current = state ?? { remote_cursor: "0", pushed_cursor: "0" };
  const remoteCursor = cursorText(current.remote_cursor);
  const pulled = await requestJson(config.url.replace(/\/$/, "") + "/v1/sync/pull", { after: remoteCursor, limit: batch }, config.token, timeout, config.ca);
  const applied = applyEvents(store.db, (pulled.events ?? []) as ChangeEvent[]);
  const nextRemote = cursorText(String(pulled.cursor ?? remoteCursor));
  store.db.prepare("UPDATE bb_sync_peer_cursors SET remote_cursor=?,sync_status=?,updated_at=? WHERE peer_id=?").run(nextRemote, "HEALTHY", isoTimestamp(), peerId);
  const pushedCursor = cursorText(current.pushed_cursor);
  const local = pullEvents(store.db, pushedCursor, batch, ensureNodeId(store.db, store.path));
  const pushed = await requestJson(config.url.replace(/\/$/, "") + "/v1/sync/push", { events: local }, config.token, timeout, config.ca);
  const nextPushed = local.length ? String(local.at(-1)!.log_seq ?? pushedCursor) : pushedCursor;
  store.db.prepare("UPDATE bb_sync_peer_cursors SET pushed_cursor=?,updated_at=? WHERE peer_id=?").run(nextPushed, isoTimestamp(), peerId);
  return { pushed: local.length, pulled: applied.applied, conflicts: applied.conflicts + Number(pushed.conflicts ?? 0) };
}

export interface SyncWorkerOptions {
  intervalMs?: number;
  maxBackoffMs?: number;
  jitterMs?: number;
  onEvent?: (event: { type: "start" | "success" | "retry" | "stop"; error?: string; delayMs?: number }) => void;
}

export interface SyncWorker {
  start(): void;
  stop(): Promise<void>;
  running(): boolean;
}

/** Explicit lifecycle only: importing sync.ts never starts background work. */
export function startSyncWorker(store: Store, config: SyncConfig, options: SyncWorkerOptions = {}): SyncWorker {
  const interval = bounded(options.intervalMs, 10_000, 86_400_000);
  const maxBackoff = bounded(options.maxBackoffMs, 300_000, 3_600_000);
  const jitter = bounded(options.jitterMs, 500, 30_000);
  let active = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | undefined;
  let backoff = interval;
  const emit = (event: Parameters<NonNullable<SyncWorkerOptions["onEvent"]>>[0]) => options.onEvent?.(event);
  const schedule = (delay: number) => { if (!stopped) timer = setTimeout(run, delay); };
  const run = async () => {
    if (stopped || inFlight) return;
    inFlight = syncOnce(store, config).then(() => {
      backoff = interval;
      emit({ type: "success" });
      schedule(interval);
    }).catch((error: unknown) => {
      const delay = Math.min(maxBackoff, backoff) + Math.floor(Math.random() * jitter);
      backoff = Math.min(maxBackoff, Math.max(interval, backoff * 2));
      emit({ type: "retry", error: error instanceof Error ? error.name : "SYNC_FAILED", delayMs: delay });
      schedule(delay);
    }).finally(() => { inFlight = undefined; });
    await inFlight;
  };
  return {
    start() { if (active) return; active = true; stopped = false; emit({ type: "start" }); void run(); },
    async stop() { if (!active) return; stopped = true; active = false; if (timer) clearTimeout(timer); timer = undefined; if (inFlight) await inFlight; emit({ type: "stop" }); },
    running: () => active,
  };
}
