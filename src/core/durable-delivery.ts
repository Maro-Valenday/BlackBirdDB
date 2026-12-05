import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export const DURABLE_DELIVERY_STATUSES = ["PREPARED", "SUBMITTED", "ACCEPTED", "COMPLETED", "FAILED", "UNKNOWN"] as const;
export type DurableDeliveryStatus = (typeof DURABLE_DELIVERY_STATUSES)[number];

export interface DurableDeliveryInput {
  deliveryId?: string;
  idempotencyKey: string;
  project: string;
  root: string;
  session: string;
  requestId: string;
  snapshotId: string;
  memoryRevision: string;
  codeRevision: string;
  payloadDigest: string;
}

export interface DurableDeliveryRecord extends DurableDeliveryInput {
  deliveryId: string;
  status: DurableDeliveryStatus;
  fencingToken: string | null;
  leaseExpiresAt: string | null;
  attempts: number;
  preparedAt: string;
  submittedAt: string | null;
  acceptedAt: string | null;
  completedAt: string | null;
  failedAt: string | null;
  unknownAt: string | null;
  failureReason: string | null;
  updatedAt: string;
}

export interface DeliveryTransitionInput {
  deliveryId: string;
  status: DurableDeliveryStatus;
  fencingToken: string;
  reason?: string | null;
  now?: string;
}

/**
 * Recovery is intentionally advisory. There is no atomic SQLite + upstream
 * boundary, so even PREPARED rows must not be blindly re-submitted after a
 * process crash. SUBMITTED/ACCEPTED/UNKNOWN rows require provider-side
 * idempotency or reconciliation before another attempt.
 */
export type DurableDeliveryRecoveryDisposition = "REVIEW_BEFORE_SUBMIT" | "RECONCILE_PROVIDER";

export interface DurableDeliveryRecoveryItem extends DurableDeliveryRecord {
  recoveryDisposition: DurableDeliveryRecoveryDisposition;
}

const MAX_TEXT = 512;
const MAX_REASON = 512;
/**
 * Delivery writes are synchronous and already run on a connection with a
 * bounded SQLite busy timeout.  A second attempt is enough to cover a lock
 * that was released between statements while keeping a request from turning
 * into an unbounded retry loop.
 */
const MAX_SQLITE_ATTEMPTS = 2;

export type DurableDeliveryDatabaseErrorCode = "DATABASE_BUSY" | "DATABASE_LOCKED";

/** A bounded, privacy safe classification for transient SQLite lock failures. */
export class DurableDeliveryDatabaseError extends Error {
  readonly code: DurableDeliveryDatabaseErrorCode;
  readonly sqliteCode: string | null;

  constructor(code: DurableDeliveryDatabaseErrorCode, cause: unknown) {
    super(code);
    this.name = "DurableDeliveryDatabaseError";
    this.code = code;
    const candidate = cause as { code?: unknown } | null;
    this.sqliteCode = typeof candidate?.code === "string" ? candidate.code : null;
  }
}

/**
 * Distinguish SQLite's BUSY (another connection may release the writer slot)
 * from LOCKED (the requested table/schema is locked).  Node's DatabaseSync
 * exposes the symbolic code on most versions, while older builds only include
 * the diagnostic text, so both forms are handled without persisting the raw
 * message.
 */
export function classifyDurableDeliveryDatabaseError(error: unknown): DurableDeliveryDatabaseErrorCode | null {
  if (error instanceof DurableDeliveryDatabaseError) return error.code;
  const candidate = error as { code?: unknown } | null;
  const code = typeof candidate?.code === "string" ? candidate.code.toUpperCase() : "";
  const message = error instanceof Error ? error.message : String(error);
  if (code.includes("LOCKED") || /(?:SQLITE_LOCKED|database (?:table|schema) is locked)/iu.test(message)) return "DATABASE_LOCKED";
  if (code.includes("BUSY") || /(?:SQLITE_BUSY|database is busy|database is locked)/iu.test(message)) return "DATABASE_BUSY";
  return null;
}

function withBoundedSqliteRetry<T>(operation: (attempt: number) => T): T {
  let lastLock: DurableDeliveryDatabaseErrorCode | null = null;
  for (let attempt = 0; attempt < MAX_SQLITE_ATTEMPTS; attempt += 1) {
    try {
      return operation(attempt);
    } catch (error) {
      const category = classifyDurableDeliveryDatabaseError(error);
      if (category === null) throw error;
      lastLock = category;
      if (attempt + 1 >= MAX_SQLITE_ATTEMPTS) throw new DurableDeliveryDatabaseError(category, error);
    }
  }
  // The loop always returns or throws. Keep a defensive branch for type
  // narrowing if the attempt budget is changed in a future edit.
  throw new DurableDeliveryDatabaseError(lastLock ?? "DATABASE_BUSY", new Error("DELIVERY_SQLITE_RETRY_EXHAUSTED"));
}

function text(value: string, max = MAX_TEXT): string {
  const normalized = value.replace(/[\u0000-\u001f\u007f]/gu, " ").trim();
  if (normalized === "") throw new TypeError("DELIVERY_TEXT_REQUIRED");
  return normalized.slice(0, max);
}

function reason(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const normalized = value.replace(/[\u0000-\u001f\u007f]/gu, " ").trim();
  return normalized === "" ? null : normalized.slice(0, MAX_REASON);
}

function iso(now?: string): string {
  if (now === undefined) return new Date().toISOString();
  const parsed = new Date(now);
  if (Number.isNaN(parsed.getTime())) throw new TypeError("DELIVERY_TIME_INVALID");
  return parsed.toISOString();
}

function tableExists(db: DatabaseSync): boolean {
  return db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='bb_durable_deliveries'").get() !== undefined;
}

/** Explicit provisioning for a sanctioned migration or isolated fixture. */
export function ensureDurableDeliverySchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS bb_durable_deliveries (
      delivery_id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL,
      project TEXT NOT NULL,
      root TEXT NOT NULL,
      session TEXT NOT NULL,
      request_id TEXT NOT NULL,
      snapshot_id TEXT NOT NULL,
      memory_revision TEXT NOT NULL,
      code_revision TEXT NOT NULL,
      payload_digest TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('PREPARED','SUBMITTED','ACCEPTED','COMPLETED','FAILED','UNKNOWN')),
      fencing_token TEXT,
      lease_expires_at TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      prepared_at TEXT NOT NULL,
      submitted_at TEXT,
      accepted_at TEXT,
      completed_at TEXT,
      failed_at TEXT,
      unknown_at TEXT,
      failure_reason TEXT,
      updated_at TEXT NOT NULL,
      UNIQUE(project, root, session, idempotency_key)
    );
    CREATE INDEX IF NOT EXISTS idx_bb_durable_deliveries_scope
      ON bb_durable_deliveries(project, root, session, updated_at);
    CREATE INDEX IF NOT EXISTS idx_bb_durable_deliveries_recovery
      ON bb_durable_deliveries(status, lease_expires_at, updated_at);
  `);
}

function decode(row: Record<string, unknown>): DurableDeliveryRecord {
  return {
    deliveryId: String(row.delivery_id), idempotencyKey: String(row.idempotency_key), project: String(row.project),
    root: String(row.root), session: String(row.session), requestId: String(row.request_id), snapshotId: String(row.snapshot_id),
    memoryRevision: String(row.memory_revision), codeRevision: String(row.code_revision), payloadDigest: String(row.payload_digest),
    status: String(row.status) as DurableDeliveryStatus, fencingToken: row.fencing_token === null ? null : String(row.fencing_token),
    leaseExpiresAt: row.lease_expires_at === null ? null : String(row.lease_expires_at), attempts: Number(row.attempts),
    preparedAt: String(row.prepared_at), submittedAt: row.submitted_at === null ? null : String(row.submitted_at),
    acceptedAt: row.accepted_at === null ? null : String(row.accepted_at), completedAt: row.completed_at === null ? null : String(row.completed_at),
    failedAt: row.failed_at === null ? null : String(row.failed_at), unknownAt: row.unknown_at === null ? null : String(row.unknown_at),
    failureReason: row.failure_reason === null ? null : String(row.failure_reason), updatedAt: String(row.updated_at),
  };
}

function getById(db: DatabaseSync, deliveryId: string): DurableDeliveryRecord | null {
  const row = db.prepare("SELECT * FROM bb_durable_deliveries WHERE delivery_id=?").get(deliveryId) as Record<string, unknown> | undefined;
  return row === undefined ? null : decode(row);
}

function getByIdempotency(db: DatabaseSync, input: DurableDeliveryInput): DurableDeliveryRecord | null {
  const row = db.prepare("SELECT * FROM bb_durable_deliveries WHERE project=? AND root=? AND session=? AND idempotency_key=?")
    .get(input.project, input.root, input.session, input.idempotencyKey) as Record<string, unknown> | undefined;
  return row === undefined ? null : decode(row);
}

function assertCompatible(existing: DurableDeliveryRecord, input: DurableDeliveryInput): void {
  const fields: Array<keyof DurableDeliveryInput> = ["project", "root", "session", "requestId", "snapshotId", "memoryRevision", "codeRevision", "payloadDigest"];
  for (const field of fields) {
    const actual = field === "requestId" ? existing.requestId : field === "snapshotId" ? existing.snapshotId : field === "memoryRevision" ? existing.memoryRevision : field === "codeRevision" ? existing.codeRevision : field === "payloadDigest" ? existing.payloadDigest : existing[field];
    if (actual !== input[field]) throw new Error("DELIVERY_IDEMPOTENCY_COLLISION");
  }
}

export function prepareDelivery(db: DatabaseSync, raw: DurableDeliveryInput, now?: string): DurableDeliveryRecord {
  const input: DurableDeliveryInput = {
    deliveryId: raw.deliveryId === undefined ? undefined : text(raw.deliveryId, 160), idempotencyKey: text(raw.idempotencyKey, 240),
    project: text(raw.project), root: text(raw.root, 2_000), session: text(raw.session, 240), requestId: text(raw.requestId, 240),
    snapshotId: text(raw.snapshotId, 240), memoryRevision: text(raw.memoryRevision, 240), codeRevision: text(raw.codeRevision, 240), payloadDigest: text(raw.payloadDigest, 128),
  };
  const timestamp = iso(now);
  const deliveryId = input.deliveryId ?? `delivery_${randomUUID().replaceAll("-", "")}`;
  return withBoundedSqliteRetry(() => {
    if (!tableExists(db)) throw new Error("DELIVERY_SCHEMA_UNAVAILABLE");
    const existing = getByIdempotency(db, input);
    if (existing !== null) { assertCompatible(existing, input); return existing; }
    try {
      db.prepare(`INSERT INTO bb_durable_deliveries
        (delivery_id,idempotency_key,project,root,session,request_id,snapshot_id,memory_revision,code_revision,payload_digest,status,prepared_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?, 'PREPARED',?,?)`).run(deliveryId, input.idempotencyKey, input.project, input.root, input.session, input.requestId, input.snapshotId, input.memoryRevision, input.codeRevision, input.payloadDigest, timestamp, timestamp);
    } catch (error) {
      const retry = getByIdempotency(db, input);
      if (retry !== null) { assertCompatible(retry, input); return retry; }
      throw error;
    }
    return getById(db, deliveryId)!;
  });
}

export function claimDelivery(db: DatabaseSync, deliveryId: string, leaseMs = 30_000, now?: string): DurableDeliveryRecord | null {
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > 86_400_000) throw new TypeError("DELIVERY_LEASE_INVALID");
  const timestamp = iso(now);
  const expires = new Date(Date.parse(timestamp) + leaseMs).toISOString();
  const token = randomUUID();
  return withBoundedSqliteRetry(() => {
    if (!tableExists(db)) throw new Error("DELIVERY_SCHEMA_UNAVAILABLE");
    // If a previous attempt completed the update but failed while reading its
    // result, recognize the same fencing token and return the existing claim
    // instead of incrementing attempts a second time.
    const current = getById(db, deliveryId);
    if (current === null) return null;
    if (current.fencingToken === token) return current;
    if (current.leaseExpiresAt !== null && current.leaseExpiresAt > timestamp) return null;
    const result = db.prepare(`UPDATE bb_durable_deliveries SET fencing_token=?, lease_expires_at=?, attempts=attempts+1, updated_at=?
      WHERE delivery_id=? AND status IN ('PREPARED','SUBMITTED','ACCEPTED','UNKNOWN')
        AND (lease_expires_at IS NULL OR lease_expires_at <= ?)`)
      .run(token, expires, timestamp, deliveryId, timestamp);
    if (Number(result.changes) === 0) return null;
    return getById(db, deliveryId);
  });
}

const ALLOWED: Record<DurableDeliveryStatus, readonly DurableDeliveryStatus[]> = {
  PREPARED: ["PREPARED", "SUBMITTED", "FAILED", "UNKNOWN"],
  SUBMITTED: ["SUBMITTED", "ACCEPTED", "FAILED", "UNKNOWN"],
  ACCEPTED: ["ACCEPTED", "COMPLETED", "FAILED", "UNKNOWN"],
  COMPLETED: ["COMPLETED"], FAILED: ["FAILED"], UNKNOWN: ["UNKNOWN", "SUBMITTED", "FAILED"],
};

export function transitionDelivery(db: DatabaseSync, input: DeliveryTransitionInput): DurableDeliveryRecord {
  const target = input.status;
  if (!DURABLE_DELIVERY_STATUSES.includes(target)) throw new TypeError("DELIVERY_STATUS_INVALID");
  const timestamp = iso(input.now);
  return withBoundedSqliteRetry((attempt) => {
    if (!tableExists(db)) throw new Error("DELIVERY_SCHEMA_UNAVAILABLE");
    const current = getById(db, input.deliveryId);
    if (current === null) throw new Error("DELIVERY_NOT_FOUND");
    if (!ALLOWED[current.status].includes(target)) throw new Error("DELIVERY_TRANSITION_INVALID");
    // A retry after a successful write must be idempotent. Terminal states
    // already had this behavior; extend it to an in-flight state held by the
    // same fencing token so a post-write read lock cannot duplicate timestamps.
    if (attempt > 0 && target === current.status && (current.status === "PREPARED" || current.status === "SUBMITTED" || current.status === "ACCEPTED" || current.status === "UNKNOWN") && current.fencingToken === input.fencingToken) return current;
    if (target === current.status && current.status !== "PREPARED" && current.status !== "SUBMITTED" && current.status !== "ACCEPTED" && current.status !== "UNKNOWN") return current;
    const failureReason = target === "FAILED" || target === "UNKNOWN" ? reason(input.reason) : current.failureReason;
    const changes: Record<string, string | null> = { submitted_at: target === "SUBMITTED" && current.submittedAt === null ? timestamp : current.submittedAt, accepted_at: target === "ACCEPTED" && current.acceptedAt === null ? timestamp : current.acceptedAt, completed_at: target === "COMPLETED" && current.completedAt === null ? timestamp : current.completedAt, failed_at: target === "FAILED" && current.failedAt === null ? timestamp : current.failedAt, unknown_at: target === "UNKNOWN" && current.unknownAt === null ? timestamp : current.unknownAt };
    const nextLease = target === "FAILED" || target === "UNKNOWN" || target === "COMPLETED" ? null : current.leaseExpiresAt;
    const result = db.prepare(`UPDATE bb_durable_deliveries SET status=?, submitted_at=?, accepted_at=?, completed_at=?, failed_at=?, unknown_at=?, failure_reason=?, lease_expires_at=?, updated_at=?
      WHERE delivery_id=? AND fencing_token=? AND status=? AND lease_expires_at IS NOT NULL AND lease_expires_at > ?`)
      .run(target, changes.submitted_at, changes.accepted_at, changes.completed_at, changes.failed_at, changes.unknown_at, failureReason, nextLease, timestamp, input.deliveryId, input.fencingToken, current.status, timestamp);
    if (Number(result.changes) === 0) {
      const after = getById(db, input.deliveryId);
      if (after !== null && after.status === target) return after;
      throw new Error("DELIVERY_FENCING_REJECTED");
    }
    return getById(db, input.deliveryId)!;
  });
}

export function listRecoverableDeliveries(db: DatabaseSync, now?: string, limit = 100): DurableDeliveryRecord[] {
  if (!tableExists(db)) throw new Error("DELIVERY_SCHEMA_UNAVAILABLE");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) throw new TypeError("DELIVERY_LIMIT_INVALID");
  const timestamp = iso(now);
  return (db.prepare(`SELECT * FROM bb_durable_deliveries WHERE status IN ('PREPARED','SUBMITTED','ACCEPTED','UNKNOWN')
    AND (lease_expires_at IS NULL OR lease_expires_at <= ?) ORDER BY updated_at, delivery_id LIMIT ?`).all(timestamp, limit) as Array<Record<string, unknown>>).map(decode);
}

/**
 * Read-only recovery inventory. This helper deliberately performs no claims,
 * status transitions, retries, or provider calls.
 */
export function inspectRecoverableDeliveries(db: DatabaseSync, now?: string, limit = 100): DurableDeliveryRecoveryItem[] {
  return listRecoverableDeliveries(db, now, limit).map((record) => ({
    ...record,
    recoveryDisposition: record.status === "PREPARED" ? "REVIEW_BEFORE_SUBMIT" : "RECONCILE_PROVIDER",
  }));
}

export function getDurableDelivery(db: DatabaseSync, deliveryId: string): DurableDeliveryRecord | null {
  if (!tableExists(db)) throw new Error("DELIVERY_SCHEMA_UNAVAILABLE");
  return getById(db, deliveryId);
}
