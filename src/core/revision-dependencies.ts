import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isoTimestamp } from "./text.ts";

export type DependencyType = "record" | "evidence" | "conflict" | "relation" | "project" | "retrieval_config" | "compiler_config";
export type CacheEntryStatus = "CURRENT" | "DIRTY" | "REBUILDING" | "FAILED";

export interface DependencyRef {
  project: string;
  scope: string;
  type: DependencyType;
  id: string;
  revision?: number;
  children?: readonly DependencyRef[];
}

export interface MutationInput {
  eventId?: string;
  project: string;
  scope: string;
  type: DependencyType;
  id: string;
  operation: "CREATE" | "UPDATE" | "DELETE";
  payload?: unknown;
  at?: string;
}

export interface MutationResult {
  eventId: string;
  revision: number;
  duplicate: boolean;
}

export interface CacheEntryInput {
  cacheKeyHash: string;
  project: string;
  root: string;
  session: string;
  dependencies: readonly DependencyRef[];
  sourceDigest?: string;
  at?: string;
}

export interface Lease {
  cacheKeyHash: string;
  owner: string;
  fencingToken: number;
  leaseUntil: string;
}

export interface DirtyNotification {
  eventId: string;
  project: string;
  scope: string;
  type: DependencyType;
  id: string;
  revision: number;
  createdAt: string;
  processedAt: string | null;
}

const MAX_TEXT = 512;
const MAX_PAYLOAD = 16_384;
const MAX_DEPENDENCIES = 256;

function text(value: unknown, field: string, max = MAX_TEXT): string {
  if (typeof value !== "string") throw new TypeError(`${field}_INVALID`);
  const result = value.trim();
  if (result === "" || result.length > max) throw new TypeError(`${field}_INVALID`);
  return result;
}

function dependencyKey(input: Pick<DependencyRef, "project" | "scope" | "type" | "id">): string {
  return `${input.project}\u0000${input.scope}\u0000${input.type}\u0000${input.id}`;
}

function payloadHash(payload: unknown): string {
  const json = JSON.stringify(payload ?? null);
  if (json.length > MAX_PAYLOAD) throw new RangeError("DEPENDENCY_PAYLOAD_TOO_LARGE");
  return createHash("sha256").update(json).digest("hex");
}

function now(value?: string): string { return value === undefined ? isoTimestamp() : text(value, "timestamp", 64); }

function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* preserve the mutation error */ }
    throw error;
  }
}

/** Additive schema used by the revision-aware cache. The migration owns when this is run. */
export function revisionDependencySchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS bb_context_dependency_revisions (
      project TEXT NOT NULL,
      scope TEXT NOT NULL,
      dependency_type TEXT NOT NULL,
      dependency_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(project, scope, dependency_type, dependency_id)
    );
    CREATE TABLE IF NOT EXISTS bb_context_mutation_events (
      event_id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      scope TEXT NOT NULL,
      dependency_type TEXT NOT NULL,
      dependency_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      operation TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS bb_context_mutation_dependency_event
      ON bb_context_mutation_events(project, scope, dependency_type, dependency_id, event_id);
    CREATE TABLE IF NOT EXISTS bb_context_dirty_notifications (
      event_id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      scope TEXT NOT NULL,
      dependency_type TEXT NOT NULL,
      dependency_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      processed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS bb_context_dirty_ready
      ON bb_context_dirty_notifications(processed_at, created_at);
    CREATE TABLE IF NOT EXISTS bb_context_cache_entries (
      cache_key_hash TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      root TEXT NOT NULL,
      session TEXT NOT NULL,
      status TEXT NOT NULL,
      source_digest TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      invalidated_at TEXT,
      invalidation_reason TEXT
    );
    CREATE INDEX IF NOT EXISTS bb_context_cache_entries_scope
      ON bb_context_cache_entries(project, root, session, status);
    CREATE TABLE IF NOT EXISTS bb_context_cache_dependencies (
      cache_key_hash TEXT NOT NULL,
      project TEXT NOT NULL,
      scope TEXT NOT NULL,
      dependency_type TEXT NOT NULL,
      dependency_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      PRIMARY KEY(cache_key_hash, scope, dependency_type, dependency_id),
      FOREIGN KEY(cache_key_hash) REFERENCES bb_context_cache_entries(cache_key_hash) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS bb_context_cache_dependencies_lookup
      ON bb_context_cache_dependencies(project, scope, dependency_type, dependency_id, cache_key_hash);
    CREATE TABLE IF NOT EXISTS bb_context_cache_leases (
      cache_key_hash TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      fencing_token INTEGER NOT NULL,
      lease_until TEXT NOT NULL
    );
  `);
}

/**
 * Runtime writers use this capability check before publishing a dependency
 * event.  The check is deliberately read-only: V23 provisioning remains
 * migration-owned and a legacy V22 handle must keep its historical behavior.
 */
export function hasRevisionDependencySchema(db: DatabaseSync): boolean {
  const required = [
    "bb_context_dependency_revisions",
    "bb_context_mutation_events",
    "bb_context_dirty_notifications",
  ];
  return required.every((table) => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) !== undefined);
}

function normalizeDependency(input: DependencyRef): DependencyRef {
  const project = text(input.project, "project");
  const scope = text(input.scope, "scope");
  const id = text(input.id, "dependency_id");
  if (!["record", "evidence", "conflict", "relation", "project", "retrieval_config", "compiler_config"].includes(input.type)) throw new TypeError("DEPENDENCY_TYPE_INVALID");
  if (input.revision !== undefined && (!Number.isSafeInteger(input.revision) || input.revision < 1)) throw new TypeError("DEPENDENCY_REVISION_INVALID");
  return { project, scope, type: input.type, id, ...(input.revision === undefined ? {} : { revision: input.revision }), ...(input.children === undefined ? {} : { children: input.children }) };
}

/** Flatten optional dependency edges while bounding work and avoiding cycles. */
export function dependencyClosure(input: readonly DependencyRef[], maxNodes = MAX_DEPENDENCIES): DependencyRef[] {
  if (!Number.isSafeInteger(maxNodes) || maxNodes < 1 || maxNodes > MAX_DEPENDENCIES) throw new RangeError("DEPENDENCY_LIMIT_INVALID");
  const result: DependencyRef[] = [];
  const queue = [...input];
  const seen = new Set<string>();
  while (queue.length > 0 && result.length < maxNodes) {
    const candidate = normalizeDependency(queue.shift()!);
    const key = dependencyKey(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(candidate);
    if (candidate.children !== undefined) queue.push(...candidate.children);
  }
  return result;
}

export function readDependencyRevision(db: DatabaseSync, dependency: DependencyRef): number | null {
  const normalized = normalizeDependency(dependency);
  const row = db.prepare(`SELECT revision FROM bb_context_dependency_revisions WHERE project=? AND scope=? AND dependency_type=? AND dependency_id=?`)
    .get(normalized.project, normalized.scope, normalized.type, normalized.id) as { revision?: unknown } | undefined;
  return row === undefined ? null : Number(row.revision);
}

function recordMutationInTransaction(db: DatabaseSync, input: MutationInput): MutationResult {
  const eventId = input.eventId === undefined ? randomUUID() : text(input.eventId, "event_id", 128);
  const project = text(input.project, "project");
  const scope = text(input.scope, "scope");
  const id = text(input.id, "dependency_id");
  if (!["record", "evidence", "conflict", "relation", "project", "retrieval_config", "compiler_config"].includes(input.type)) throw new TypeError("DEPENDENCY_TYPE_INVALID");
  if (!["CREATE", "UPDATE", "DELETE"].includes(input.operation)) throw new TypeError("MUTATION_OPERATION_INVALID");
  const hash = payloadHash(input.payload);
  const existing = db.prepare("SELECT revision,payload_hash,project,scope,dependency_type,dependency_id,operation FROM bb_context_mutation_events WHERE event_id=?").get(eventId) as Record<string, unknown> | undefined;
  if (existing !== undefined) {
    if (String(existing.payload_hash) !== hash || String(existing.project) !== project || String(existing.scope) !== scope || String(existing.dependency_type) !== input.type || String(existing.dependency_id) !== id || String(existing.operation) !== input.operation) throw new Error("MUTATION_EVENT_COLLISION");
    return { eventId, revision: Number(existing.revision), duplicate: true };
  }
  const current = readDependencyRevision(db, { project, scope, type: input.type, id }) ?? 0;
  const revision = current + 1;
  const timestamp = now(input.at);
  db.prepare(`INSERT INTO bb_context_dependency_revisions(project,scope,dependency_type,dependency_id,revision,updated_at) VALUES(?,?,?,?,?,?)
    ON CONFLICT(project,scope,dependency_type,dependency_id) DO UPDATE SET revision=excluded.revision,updated_at=excluded.updated_at`)
    .run(project, scope, input.type, id, revision, timestamp);
  db.prepare("INSERT INTO bb_context_mutation_events(event_id,project,scope,dependency_type,dependency_id,revision,operation,payload_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?)")
    .run(eventId, project, scope, input.type, id, revision, input.operation, hash, timestamp);
  db.prepare("INSERT INTO bb_context_dirty_notifications(event_id,project,scope,dependency_type,dependency_id,revision,created_at) VALUES(?,?,?,?,?,?,?)")
    .run(eventId, project, scope, input.type, id, revision, timestamp);
  markDependentEntriesInTransaction(db, { project, scope, type: input.type, id }, `mutation:${eventId}`, timestamp);
  return { eventId, revision, duplicate: false };
}

export function recordDependencyMutation(db: DatabaseSync, input: MutationInput): MutationResult {
  return withTransaction(db, () => recordMutationInTransaction(db, input));
}

/** Use when the caller already owns the authoritative mutation transaction. */
export function recordDependencyMutationInTransaction(db: DatabaseSync, input: MutationInput): MutationResult {
  return recordMutationInTransaction(db, input);
}

/**
 * Publish a dependency event only when the additive V23 tables are already
 * present.  This keeps older isolated fixtures and pre-migration databases
 * compatible without silently creating schema or dropping the event.
 */
export function recordDependencyMutationIfAvailable(db: DatabaseSync, input: MutationInput): MutationResult | null {
  return hasRevisionDependencySchema(db) ? recordMutationInTransaction(db, input) : null;
}

export function registerCacheEntry(db: DatabaseSync, input: CacheEntryInput): void {
  const cacheKeyHash = text(input.cacheKeyHash, "cache_key_hash", 128);
  const project = text(input.project, "project");
  const root = text(input.root, "root", 2048);
  const session = text(input.session, "session");
  const dependencies = dependencyClosure(input.dependencies);
  if (dependencies.length === 0) throw new TypeError("CACHE_DEPENDENCIES_REQUIRED");
  withTransaction(db, () => {
    const at = now(input.at);
    db.prepare(`INSERT INTO bb_context_cache_entries(cache_key_hash,project,root,session,status,source_digest,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(cache_key_hash) DO UPDATE SET project=excluded.project,root=excluded.root,session=excluded.session,status='CURRENT',source_digest=excluded.source_digest,updated_at=excluded.updated_at,invalidated_at=NULL,invalidation_reason=NULL`)
      .run(cacheKeyHash, project, root, session, "CURRENT", input.sourceDigest ?? null, at, at);
    db.prepare("DELETE FROM bb_context_cache_dependencies WHERE cache_key_hash=?").run(cacheKeyHash);
    for (const dependency of dependencies) {
      // Re-read inside the write transaction even when the caller supplied a
      // captured revision. A mutation can race the caller between dependency
      // collection and this registration; publishing that old tuple as
      // CURRENT would create a stale durable entry until the next lookup.
      const currentRevision = readDependencyRevision(db, dependency);
      if (currentRevision === null || (dependency.revision !== undefined && currentRevision !== dependency.revision)) throw new Error("DEPENDENCY_REVISION_MISMATCH");
      const revision = currentRevision;
      if (revision === null || revision === undefined) throw new Error("DEPENDENCY_REVISION_UNAVAILABLE");
      db.prepare("INSERT INTO bb_context_cache_dependencies(cache_key_hash,project,scope,dependency_type,dependency_id,revision) VALUES(?,?,?,?,?,?)")
        .run(cacheKeyHash, dependency.project, dependency.scope, dependency.type, dependency.id, revision);
    }
  });
}

function markDependentEntriesInTransaction(
  db: DatabaseSync,
  dependency: Pick<DependencyRef, "project" | "scope" | "type" | "id">,
  reason: string,
  at: string,
): string[] {
  const keys = (db.prepare(`SELECT cache_key_hash FROM bb_context_cache_dependencies WHERE project=? AND scope=? AND dependency_type=? AND dependency_id=?`)
    .all(dependency.project, dependency.scope, dependency.type, dependency.id) as Array<{ cache_key_hash: string }>).map((row) => row.cache_key_hash);
  if (keys.length === 0) return [];
  const update = db.prepare("UPDATE bb_context_cache_entries SET status='DIRTY',updated_at=?,invalidated_at=?,invalidation_reason=? WHERE cache_key_hash=? AND status<>'DIRTY'");
  for (const key of keys) update.run(at, at, text(reason, "reason", 256), key);
  return keys;
}

export function invalidateByDependency(db: DatabaseSync, dependency: DependencyRef, reason = "dependency_changed"): string[] {
  const normalized = normalizeDependency(dependency);
  const at = isoTimestamp();
  return withTransaction(db, () => markDependentEntriesInTransaction(db, normalized, reason, at));
}

export function listDirtyNotifications(db: DatabaseSync, limit = 100): DirtyNotification[] {
  const take = Math.max(1, Math.min(1000, Math.trunc(limit)));
  const rows = db.prepare("SELECT event_id,project,scope,dependency_type,dependency_id,revision,created_at,processed_at FROM bb_context_dirty_notifications ORDER BY created_at,event_id LIMIT ?").all(take) as Array<Record<string, unknown>>;
  return rows.map((row) => ({ eventId: String(row.event_id), project: String(row.project), scope: String(row.scope), type: String(row.dependency_type) as DependencyType, id: String(row.dependency_id), revision: Number(row.revision), createdAt: String(row.created_at), processedAt: row.processed_at === null ? null : String(row.processed_at) }));
}

export function acknowledgeDirtyNotification(db: DatabaseSync, eventId: string, at = isoTimestamp()): boolean {
  const result = db.prepare("UPDATE bb_context_dirty_notifications SET processed_at=? WHERE event_id=? AND processed_at IS NULL").run(text(at, "timestamp", 64), text(eventId, "event_id", 128));
  return Number(result.changes) === 1;
}

export function validateCacheEntry(db: DatabaseSync, cacheKeyHash: string): boolean {
  const key = text(cacheKeyHash, "cache_key_hash", 128);
  // Keep the status/dependency read and any invalidation in one write
  // transaction. Without this boundary a validator can read an older
  // dependency set, let another process publish a newer CURRENT snapshot,
  // then mark that newer publication DIRTY with an unconditional UPDATE.
  // BEGIN IMMEDIATE serializes the validator with publication/mutation
  // writers while preserving the fail-closed result for a genuinely stale
  // entry.
  return withTransaction(db, () => {
    const entry = db.prepare("SELECT status FROM bb_context_cache_entries WHERE cache_key_hash=?").get(key) as { status?: unknown } | undefined;
    if (entry === undefined || entry.status !== "CURRENT") return false;
    const dependencies = db.prepare("SELECT project,scope,dependency_type AS type,dependency_id AS id,revision FROM bb_context_cache_dependencies WHERE cache_key_hash=?").all(key) as Array<DependencyRef>;
    for (const dependency of dependencies) {
      const current = readDependencyRevision(db, dependency);
      if (current === null || current !== Number(dependency.revision)) {
        const at = isoTimestamp();
        db.prepare("UPDATE bb_context_cache_entries SET status='DIRTY',updated_at=?,invalidated_at=?,invalidation_reason=? WHERE cache_key_hash=? AND status='CURRENT'").run(at, at, "revision_mismatch", key);
        return false;
      }
    }
    return dependencies.length > 0;
  });
}

export function acquireCacheLease(db: DatabaseSync, cacheKeyHash: string, owner: string, leaseMs = 30_000): Lease | null {
  const key = text(cacheKeyHash, "cache_key_hash", 128);
  const holder = text(owner, "lease_owner", 256);
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > 300_000) throw new RangeError("LEASE_DURATION_INVALID");
  return withTransaction(db, () => {
    const current = db.prepare("SELECT owner,fencing_token,lease_until FROM bb_context_cache_leases WHERE cache_key_hash=?").get(key) as { owner: string; fencing_token: number; lease_until: string } | undefined;
    const at = Date.now();
    if (current !== undefined && Date.parse(current.lease_until) > at && current.owner !== holder) return null;
    const token = current === undefined ? 1 : Number(current.fencing_token) + 1;
    const until = new Date(at + leaseMs).toISOString();
    db.prepare("INSERT INTO bb_context_cache_leases(cache_key_hash,owner,fencing_token,lease_until) VALUES(?,?,?,?) ON CONFLICT(cache_key_hash) DO UPDATE SET owner=excluded.owner,fencing_token=excluded.fencing_token,lease_until=excluded.lease_until")
      .run(key, holder, token, until);
    return { cacheKeyHash: key, owner: holder, fencingToken: token, leaseUntil: until };
  });
}

export function publishCacheEntry(db: DatabaseSync, input: CacheEntryInput, lease: Lease): boolean {
  if (lease.cacheKeyHash !== input.cacheKeyHash) return false;
  const dependencies = dependencyClosure(input.dependencies);
  return withTransaction(db, () => {
    const currentLease = db.prepare("SELECT owner,fencing_token,lease_until FROM bb_context_cache_leases WHERE cache_key_hash=?").get(lease.cacheKeyHash) as { owner: string; fencing_token: number; lease_until: string } | undefined;
    if (currentLease === undefined || currentLease.owner !== lease.owner || Number(currentLease.fencing_token) !== lease.fencingToken || Date.parse(currentLease.lease_until) <= Date.now()) return false;
    for (const dependency of dependencies) {
      const current = readDependencyRevision(db, dependency);
      if (current === null || current !== dependency.revision) {
        db.prepare("UPDATE bb_context_cache_entries SET status='DIRTY',updated_at=?,invalidated_at=?,invalidation_reason=? WHERE cache_key_hash=?").run(isoTimestamp(), isoTimestamp(), "publication_revision_mismatch", lease.cacheKeyHash);
        return false;
      }
    }
    registerCacheEntryInTransaction(db, input, dependencies);
    return true;
  });
}

function registerCacheEntryInTransaction(db: DatabaseSync, input: CacheEntryInput, dependencies: readonly DependencyRef[]): void {
  const at = now(input.at);
  db.prepare(`INSERT INTO bb_context_cache_entries(cache_key_hash,project,root,session,status,source_digest,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(cache_key_hash) DO UPDATE SET status='CURRENT',source_digest=excluded.source_digest,updated_at=excluded.updated_at,invalidated_at=NULL,invalidation_reason=NULL`)
    .run(input.cacheKeyHash, input.project, input.root, input.session, "CURRENT", input.sourceDigest ?? null, at, at);
  db.prepare("DELETE FROM bb_context_cache_dependencies WHERE cache_key_hash=?").run(input.cacheKeyHash);
  for (const dependency of dependencies) db.prepare("INSERT INTO bb_context_cache_dependencies(cache_key_hash,project,scope,dependency_type,dependency_id,revision) VALUES(?,?,?,?,?,?)").run(input.cacheKeyHash, dependency.project, dependency.scope, dependency.type, dependency.id, dependency.revision);
}

export function releaseCacheLease(db: DatabaseSync, lease: Lease): boolean {
  const result = db.prepare("DELETE FROM bb_context_cache_leases WHERE cache_key_hash=? AND owner=? AND fencing_token=?").run(lease.cacheKeyHash, lease.owner, lease.fencingToken);
  return Number(result.changes) === 1;
}
