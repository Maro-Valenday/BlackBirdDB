import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { MemoryBrainCore } from "../memory-brain/core.ts";
import type { MemoryIdentity } from "../memory-brain/contracts.ts";
import { MemoryAcquisitionLedger } from "../memory-brain/acquisition-event.ts";
import { findCandidateCanonical } from "../memory-brain/acquisition.ts";
import { redactCredentials } from "./telemetry.ts";
import { isoTimestamp, sha256Hex } from "./text.ts";
import { GLOBAL_PROJECT } from "./records.ts";

export const BAE_MEMORY_EVENT_VERSION = "memory-brain.v1" as const;
export const BAE_MEMORY_OUTBOX_STATUSES = ["PENDING", "PROCESSING", "DELIVERED", "QUARANTINED"] as const;
export type BaeMemoryOutboxStatus = (typeof BAE_MEMORY_OUTBOX_STATUSES)[number];
export const BAE_MEMORY_SOURCE_VERSIONS = ["bae.v1", "experience.v1", "memory-brain.v1"] as const;
export type BaeMemorySourceVersion = (typeof BAE_MEMORY_SOURCE_VERSIONS)[number];

export interface BaeMemoryEventInput {
  project: string;
  root: string;
  session: string;
  eventType: "execution_result" | "decision_outcome" | "successful_strategy" | "failed_strategy" | "checkpoint" | "technical_fact";
  text: string;
  outcome: "success" | "failure" | "mixed" | "unknown";
  sourceRef: string;
  correlationId?: string;
  causationId?: string;
  idempotencyKey?: string;
  evidenceRefs?: readonly string[];
  originBrain?: "experience" | "bae" | "memory";
  sourceVersion?: BaeMemorySourceVersion;
}

export interface BaeMemoryOutboxRecord {
  eventId: string;
  project: string;
  root: string;
  session: string;
  eventType: BaeMemoryEventInput["eventType"];
  text: string;
  outcome: BaeMemoryEventInput["outcome"];
  sourceRef: string;
  correlationId: string;
  causationId: string | null;
  idempotencyKey: string;
  evidenceRefs: string[];
  originBrain: "experience" | "bae" | "memory";
  status: BaeMemoryOutboxStatus;
  attempts: number;
  availableAt: string;
  leaseUntil: string | null;
  lastError: string | null;
  payloadHash: string;
  sourceVersion: BaeMemorySourceVersion;
}

export interface BaeMemoryOutboxStats {
  pending: number;
  processing: number;
  delivered: number;
  quarantined: number;
}

export const DEFAULT_BAE_MEMORY_OUTBOX_RETENTION_DAYS = 30;
export const MAX_BAE_MEMORY_OUTBOX_RETENTION_DAYS = 3_650;

export interface BaeMemoryOutboxPruneResult {
  readonly deletedByAge: number;
  readonly deletedByCount: number;
  readonly deletedQuarantined: number;
  readonly remaining: number;
}

/**
 * Explicit maintenance only. Delivery workers never prune their own history.
 * Rows carrying evidence, or rows that can still be delivered, are retained.
 * Quarantined rows are retained by default and may only be expired by an
 * operator that supplies an explicit quarantine retention window.
 */
export function pruneBaeMemoryOutbox(
  db: DatabaseSync,
  options: {
    retentionDays?: number;
    maxRows?: number;
    quarantineRetentionDays?: number;
    now?: Date;
  } = {},
): BaeMemoryOutboxPruneResult {
  const exists = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='bae_memory_outbox'").get() !== undefined;
  if (!exists) return { deletedByAge: 0, deletedByCount: 0, deletedQuarantined: 0, remaining: 0 };
  const retentionDays = Math.max(1, Math.min(MAX_BAE_MEMORY_OUTBOX_RETENTION_DAYS, Math.trunc(options.retentionDays ?? DEFAULT_BAE_MEMORY_OUTBOX_RETENTION_DAYS)));
  const quarantineRetentionDays = options.quarantineRetentionDays === undefined
    ? undefined
    : Math.max(1, Math.min(MAX_BAE_MEMORY_OUTBOX_RETENTION_DAYS, Math.trunc(options.quarantineRetentionDays)));
  const maxRows = options.maxRows === undefined ? undefined : Math.max(1, Math.min(1_000_000, Math.trunc(options.maxRows)));
  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1_000).toISOString();
  const quarantineCutoff = quarantineRetentionDays === undefined
    ? null
    : new Date(now.getTime() - quarantineRetentionDays * 24 * 60 * 60 * 1_000).toISOString();
  const deletable = "(evidence_refs_json='[]' OR evidence_refs_json='')";
  const ledgerTable = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='memory_acquisition_ledger'").get() !== undefined;
  const ledgerColumns = ledgerTable
    ? new Set((db.prepare("PRAGMA table_info(memory_acquisition_ledger)").all() as Array<{ name?: unknown }>).map((row) => String(row.name)))
    : new Set<string>();
  // A linked candidate, canonical memory, or evidence row is an active
  // retention reference even when the outbox payload itself has no refs.
  const ledgerReferenceGuard = ledgerColumns.has("event_id") && ledgerColumns.has("candidate_id")
    && ledgerColumns.has("memory_id") && ledgerColumns.has("evidence_json")
    ? `AND NOT EXISTS (
        SELECT 1 FROM memory_acquisition_ledger AS ledger
        WHERE ledger.event_id=bae_memory_outbox.event_id
          AND (ledger.candidate_id IS NOT NULL OR ledger.memory_id IS NOT NULL OR ledger.evidence_json IS NOT NULL)
      )`
    : "";
  db.exec("BEGIN IMMEDIATE");
  try {
    const deletedByAge = Number(db.prepare(`DELETE FROM bae_memory_outbox
      WHERE status='DELIVERED' AND available_at < ? AND ${deletable} ${ledgerReferenceGuard}`).run(cutoff).changes);
    let deletedQuarantined = 0;
    if (quarantineCutoff !== null) {
      deletedQuarantined = Number(db.prepare(`DELETE FROM bae_memory_outbox
        WHERE status='QUARANTINED' AND available_at < ? AND ${deletable} ${ledgerReferenceGuard}`).run(quarantineCutoff).changes);
    }
    let deletedByCount = 0;
    if (maxRows !== undefined) {
      const count = Number((db.prepare("SELECT COUNT(*) AS count FROM bae_memory_outbox").get() as { count?: unknown }).count ?? 0);
      const excess = Math.max(0, count - maxRows);
      if (excess > 0) {
        deletedByCount = Number(db.prepare(`DELETE FROM bae_memory_outbox WHERE event_id IN (
          SELECT event_id FROM bae_memory_outbox
          WHERE status='DELIVERED' AND ${deletable} ${ledgerReferenceGuard}
          ORDER BY available_at ASC, event_id ASC LIMIT ?
        )`).run(excess).changes);
      }
    }
    db.exec("COMMIT");
    const remaining = Number((db.prepare("SELECT COUNT(*) AS count FROM bae_memory_outbox").get() as { count?: unknown }).count ?? 0);
    return { deletedByAge, deletedByCount, deletedQuarantined, remaining };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* preserve the original maintenance error */ }
    throw error;
  }
}

export function deterministicBaeTerminalSummary(status: string, goal: string): string {
  return `BAE task ${status.toLowerCase()}: ${goal}`;
}

function bounded(value: string, max: number): string {
  return Array.from(redactCredentials(value.trim())).slice(0, max).join("");
}

type PayloadDigestInput = Pick<BaeMemoryEventInput, "project" | "root" | "session" | "eventType" | "text" | "outcome" | "sourceRef" | "evidenceRefs"> & {
  correlationId?: string | null;
  causationId?: string | null;
  originBrain?: string;
  sourceVersion?: string;
};

function payloadDigest(input: PayloadDigestInput, options: { includeSession?: boolean } = {}): string {
  const includeSession = options.includeSession !== false;
  return sha256Hex(JSON.stringify({
    project: input.project, root: input.root, ...(includeSession ? { session: input.session } : {}), eventType: input.eventType,
    text: input.text, outcome: input.outcome, sourceRef: input.sourceRef, evidenceRefs: input.evidenceRefs,
    correlationId: input.correlationId ?? null, causationId: input.causationId ?? null,
    originBrain: input.originBrain ?? "bae", sourceVersion: input.sourceVersion ?? (input.originBrain === "memory" ? "memory-brain.v1" : "bae.v1"),
  }));
}

function legacyPayloadDigest(input: PayloadDigestInput): string {
  return sha256Hex(JSON.stringify({ project: input.project, root: input.root, session: input.session, eventType: input.eventType, text: input.text, outcome: input.outcome, sourceRef: input.sourceRef, evidenceRefs: input.evidenceRefs }));
}

export interface BaeMemoryOutboxOptions {
  /** Runtime hosts pass false so an un-migrated database is never mutated. */
  readonly autoCreateSchema?: boolean;
}

const BAE_MEMORY_OUTBOX_REQUIRED_COLUMNS = [
  "event_id", "project", "root", "session", "event_type", "text", "outcome", "source_ref",
  "correlation_id", "causation_id", "idempotency_key", "evidence_refs_json", "origin_brain", "status",
  "attempts", "available_at", "lease_until", "last_error", "payload_hash", "source_version",
] as const;

export function baeMemoryOutboxSchemaReady(db: DatabaseSync): boolean {
  const table = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='bae_memory_outbox'").get() as { present?: unknown } | undefined;
  if (table === undefined) return false;
  const columns = new Set((db.prepare("PRAGMA table_info(bae_memory_outbox)").all() as Array<{ name?: unknown }>).map((row) => String(row.name)));
  return BAE_MEMORY_OUTBOX_REQUIRED_COLUMNS.every((column) => columns.has(column));
}

function ensureSchema(db: DatabaseSync, options: BaeMemoryOutboxOptions = {}): void {
  if (options.autoCreateSchema === false) {
    if (!baeMemoryOutboxSchemaReady(db)) throw new Error("BAE_MEMORY_OUTBOX_SCHEMA_UNAVAILABLE");
    return;
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS bae_memory_outbox (
      event_id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      root TEXT NOT NULL,
      session TEXT NOT NULL,
      event_type TEXT NOT NULL,
      text TEXT NOT NULL,
      outcome TEXT NOT NULL,
      source_ref TEXT NOT NULL,
      correlation_id TEXT NOT NULL,
      causation_id TEXT,
      idempotency_key TEXT NOT NULL UNIQUE,
      evidence_refs_json TEXT NOT NULL,
      origin_brain TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      attempts INTEGER NOT NULL DEFAULT 0,
      available_at TEXT NOT NULL,
      lease_until TEXT,
      last_error TEXT
      ,payload_hash TEXT NOT NULL DEFAULT ''
      ,source_version TEXT NOT NULL DEFAULT 'bae.v1'
    );
    CREATE INDEX IF NOT EXISTS bae_memory_outbox_ready ON bae_memory_outbox(status, available_at);
  `);
  const columns = new Set((db.prepare("PRAGMA table_info(bae_memory_outbox)").all() as Array<{ name?: unknown }>).map((item) => String(item.name)));
  if (!columns.has("payload_hash")) db.exec("ALTER TABLE bae_memory_outbox ADD COLUMN payload_hash TEXT NOT NULL DEFAULT ''");
  if (!columns.has("source_version")) db.exec("ALTER TABLE bae_memory_outbox ADD COLUMN source_version TEXT NOT NULL DEFAULT 'bae.v1'");
}

function fromRow(row: Record<string, unknown>): BaeMemoryOutboxRecord {
  return {
    eventId: String(row.event_id), project: String(row.project), root: String(row.root), session: String(row.session),
    eventType: String(row.event_type) as BaeMemoryOutboxRecord["eventType"], text: String(row.text),
    outcome: String(row.outcome) as BaeMemoryOutboxRecord["outcome"], sourceRef: String(row.source_ref),
    correlationId: String(row.correlation_id), causationId: row.causation_id == null ? null : String(row.causation_id),
    idempotencyKey: String(row.idempotency_key), evidenceRefs: JSON.parse(String(row.evidence_refs_json)) as string[],
    originBrain: String(row.origin_brain) as "experience" | "bae" | "memory", status: String(row.status) as BaeMemoryOutboxStatus,
    attempts: Number(row.attempts), availableAt: String(row.available_at), leaseUntil: row.lease_until == null ? null : String(row.lease_until),
    lastError: row.last_error == null ? null : String(row.last_error), payloadHash: String(row.payload_hash ?? ""), sourceVersion: String(row.source_version ?? "bae.v1"),
  };
}

export class BaeMemoryOutbox {
  private readonly db: DatabaseSync;
  private readonly ledger: MemoryAcquisitionLedger;
  constructor(db: DatabaseSync, options: BaeMemoryOutboxOptions = {}) {
    this.db = db;
    ensureSchema(db, options);
    this.ledger = new MemoryAcquisitionLedger(db, options);
  }
  acquisitionLedger(): MemoryAcquisitionLedger { return this.ledger; }

  enqueue(input: BaeMemoryEventInput): BaeMemoryOutboxRecord {
    const project = bounded(input.project, 200), root = bounded(input.root, 500), session = bounded(input.session, 200);
    const text = bounded(input.text, 2_000), sourceRef = bounded(input.sourceRef, 300);
    if (!project || !root || !session || !text || !sourceRef
      || !["execution_result", "decision_outcome", "successful_strategy", "failed_strategy", "checkpoint", "technical_fact"].includes(input.eventType)
      || !["success", "failure", "mixed", "unknown"].includes(input.outcome)) throw new TypeError("BAE_MEMORY_EVENT_INVALID");
    const suppliedKey = input.idempotencyKey === undefined ? null : bounded(input.idempotencyKey, 300);
    if (suppliedKey === "") throw new TypeError("BAE_MEMORY_IDEMPOTENCY_KEY_INVALID");
    // A caller-supplied key identifies the logical outcome across host
    // restarts. Session remains provenance on the row, but must not change
    // the durable event identity or correlation id.
    const correlationId = bounded(input.correlationId ?? (suppliedKey === null ? randomUUID() : `bae:${sha256Hex(`${project}:${root}:${suppliedKey}`).slice(0, 32)}`), 200);
    const causationId = input.causationId === undefined ? null : bounded(input.causationId, 200);
    if (input.originBrain !== undefined && input.originBrain !== "bae" && input.originBrain !== "experience" && input.originBrain !== "memory") throw new TypeError("BAE_MEMORY_ORIGIN_INVALID");
    if (causationId !== null && /(?:^|[:/])memory(?:-brain)?(?:$|[:/])/iu.test(causationId)) throw new TypeError("BAE_MEMORY_CAUSATION_LOOP");
    const evidenceRefs = (input.evidenceRefs ?? []).filter((ref): ref is string => typeof ref === "string" && ref.trim() !== "").map((ref) => bounded(ref, 300)).slice(0, 16);
    if (input.eventType === "technical_fact" && evidenceRefs.length === 0) throw new TypeError("BAE_MEMORY_EVIDENCE_REQUIRED");
    const originBrain = input.originBrain ?? "bae";
    const sourceVersion = bounded(input.sourceVersion ?? (originBrain === "experience" ? "experience.v1" : originBrain === "memory" ? "memory-brain.v1" : "bae.v1"), 80) as BaeMemorySourceVersion;
    if (!(BAE_MEMORY_SOURCE_VERSIONS as readonly string[]).includes(sourceVersion)
      || (originBrain === "experience" && sourceVersion !== "experience.v1")
      || (originBrain === "bae" && sourceVersion !== "bae.v1")
      || (originBrain === "memory" && sourceVersion !== "memory-brain.v1")
      || (input.eventType === "technical_fact" && (originBrain !== "memory" || input.outcome !== "unknown"))
      || (originBrain === "memory" && input.eventType !== "technical_fact")) throw new TypeError("BAE_MEMORY_SOURCE_VERSION_INVALID");
    const digestInput = { project, root, session, eventType: input.eventType, sourceRef, text, outcome: input.outcome, evidenceRefs, correlationId, causationId, originBrain, sourceVersion };
    const idempotencyKey = suppliedKey === null ? legacyPayloadDigest(digestInput) : `scope:${sha256Hex(JSON.stringify({ project, root, supplied: suppliedKey })).slice(0, 48)}`;
    // The stored hash includes the originating session so row tampering is
    // detectable during delivery. Stable-key comparisons below deliberately
    // use a session-independent logical digest for restart deduplication.
    const payloadHash = payloadDigest(digestInput);
    const eventId = `bae_mem_${sha256Hex(idempotencyKey).slice(0, 24)}`;
    const existing = this.db.prepare("SELECT * FROM bae_memory_outbox WHERE idempotency_key=?").get(idempotencyKey) as Record<string, unknown> | undefined;
    let replayMismatch = false;
    if (existing !== undefined) {
      const existingRecord = fromRow(existing);
      const incomingLogicalHash = suppliedKey === null ? payloadHash : payloadDigest(digestInput, { includeSession: false });
      const existingLogicalHash = suppliedKey === null
        ? payloadDigest(existingRecord)
        : payloadDigest(existingRecord, { includeSession: false });
      if (existingLogicalHash !== incomingLogicalHash) {
        // Do not mutate the canonical event when a replay carries a
        // different payload. Return an explicit quarantined receipt for the
        // rejected attempt while keeping the original row deliverable.
        replayMismatch = true;
      }
    } else if (existing === undefined) {
      this.db.prepare(`INSERT INTO bae_memory_outbox(event_id,project,root,session,event_type,text,outcome,source_ref,correlation_id,causation_id,idempotency_key,evidence_refs_json,origin_brain,status,attempts,available_at,lease_until,last_error,payload_hash,source_version)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'PENDING',0,?,NULL,NULL,?,?)`)
        .run(eventId, project, root, session, input.eventType, text, input.outcome, sourceRef, correlationId, causationId, idempotencyKey, JSON.stringify(evidenceRefs), originBrain, isoTimestamp(), payloadHash, sourceVersion);
    }
    const row = this.db.prepare("SELECT * FROM bae_memory_outbox WHERE idempotency_key=?").get(idempotencyKey) as Record<string, unknown> | undefined;
    if (row === undefined) throw new Error("BAE_MEMORY_OUTBOX_INSERT_UNREADABLE");
    const record = fromRow(row);
    return replayMismatch ? { ...record, status: "QUARANTINED", leaseUntil: null, lastError: "BAE_MEMORY_REPLAY_PAYLOAD_MISMATCH" } : record;
  }

  recoverExpired(now = isoTimestamp()): number {
    return Number(this.db.prepare("UPDATE bae_memory_outbox SET status='PENDING', lease_until=NULL WHERE status='PROCESSING' AND lease_until IS NOT NULL AND lease_until<?").run(now).changes);
  }

  stats(): BaeMemoryOutboxStats {
    const rows = this.db.prepare("SELECT status,COUNT(*) AS n FROM bae_memory_outbox GROUP BY status").all() as Array<{ status: string; n: number }>;
    return { pending: Number(rows.find((row) => row.status === "PENDING")?.n ?? 0), processing: Number(rows.find((row) => row.status === "PROCESSING")?.n ?? 0), delivered: Number(rows.find((row) => row.status === "DELIVERED")?.n ?? 0), quarantined: Number(rows.find((row) => row.status === "QUARANTINED")?.n ?? 0) };
  }

  drain(core: MemoryBrainCore, identity: MemoryIdentity, options: { limit?: number; leaseMs?: number; maxAttempts?: number; ledger?: MemoryAcquisitionLedger; allowSessionRecovery?: boolean; allowScopeRecovery?: boolean; coreForEvent?: (identity: MemoryIdentity) => MemoryBrainCore } = {}): { delivered: number; retried: number; quarantined: number } {
    const limit = Math.min(100, Math.max(1, Math.trunc(options.limit ?? 20))), leaseMs = Math.max(1_000, Math.trunc(options.leaseMs ?? 30_000)), maxAttempts = Math.max(1, Math.trunc(options.maxAttempts ?? 5));
    this.recoverExpired();
    const rows = this.db.prepare("SELECT * FROM bae_memory_outbox WHERE status='PENDING' AND available_at<=? ORDER BY available_at,event_id LIMIT ?").all(isoTimestamp(), limit) as Array<Record<string, unknown>>;
    let delivered = 0, retried = 0, quarantined = 0;
    for (const raw of rows) {
      let event: BaeMemoryOutboxRecord;
      try {
        event = fromRow(raw);
        if (!event.eventId || !event.project || !event.root || !event.session || !event.payloadHash || !event.sourceVersion
          || !(BAE_MEMORY_SOURCE_VERSIONS as readonly string[]).includes(event.sourceVersion)
          || (event.originBrain === "experience" && event.sourceVersion !== "experience.v1")
          || (event.originBrain === "bae" && event.sourceVersion !== "bae.v1")
          || (event.originBrain === "memory" && event.sourceVersion !== "memory-brain.v1")
          || !["execution_result", "decision_outcome", "successful_strategy", "failed_strategy", "checkpoint", "technical_fact"].includes(event.eventType)
          || !["success", "failure", "mixed", "unknown"].includes(event.outcome)
          || !["bae", "experience", "memory"].includes(event.originBrain)
          || (event.eventType === "technical_fact" && (event.originBrain !== "memory" || event.outcome !== "unknown"))
          || (event.originBrain === "memory" && event.eventType !== "technical_fact")
          || !["PENDING", "PROCESSING", "DELIVERED", "QUARANTINED"].includes(event.status)
          || !Array.isArray(event.evidenceRefs)
          || (event.eventType === "technical_fact" && event.evidenceRefs.length === 0)
          || (event.causationId !== null && /(?:^|[:/])memory(?:-brain)?(?:$|[:/])/iu.test(event.causationId))) throw new Error("BAE_MEMORY_OUTBOX_ROW_INVALID");
        const currentDigest = payloadDigest(event);
        if (event.payloadHash !== currentDigest) {
          // Rows written before metadata entered the digest remain deliverable;
          // upgrade their hash before delivery so subsequent tampering is caught.
          if (event.payloadHash !== legacyPayloadDigest(event)) throw new Error("BAE_MEMORY_OUTBOX_PAYLOAD_TAMPERED");
          this.db.prepare("UPDATE bae_memory_outbox SET payload_hash=? WHERE event_id=?").run(currentDigest, event.eventId);
        }
      } catch (error) {
        this.db.prepare("UPDATE bae_memory_outbox SET status='QUARANTINED',lease_until=NULL,last_error=? WHERE event_id=?").run(bounded(error instanceof Error ? error.message : "BAE_MEMORY_OUTBOX_ROW_INVALID", 300), String(raw.event_id));
        quarantined++;
        continue;
      }
      const claimed = this.db.prepare("UPDATE bae_memory_outbox SET status='PROCESSING',attempts=attempts+1,lease_until=? WHERE event_id=? AND status='PENDING'").run(new Date(Date.now() + leaseMs).toISOString(), event.eventId);
      if (Number(claimed.changes) !== 1) continue;
      try {
        const allowSessionRecovery = options.allowSessionRecovery === true;
        const allowScopeRecovery = options.allowScopeRecovery === true;
        if (allowScopeRecovery && identity.project !== GLOBAL_PROJECT) throw new Error("BAE_MEMORY_GLOBAL_SCOPE_IDENTITY_REQUIRED");
        if (!allowScopeRecovery && (identity.project !== event.project || identity.root !== event.root || (!allowSessionRecovery && identity.session !== event.session))) throw new Error("BAE_MEMORY_IDENTITY_MISMATCH");
        const deliveryIdentity: MemoryIdentity = allowScopeRecovery || allowSessionRecovery
          ? { project: event.project, root: event.root, session: event.session }
          : identity;
        const deliveryCore = options.coreForEvent?.(deliveryIdentity) ?? core;
        const source = event.originBrain === "memory" ? "file" : event.originBrain === "experience" ? "experience" : "bae";
        const raw = {
          api_version: BAE_MEMORY_EVENT_VERSION, event_id: event.eventId, event_type: event.eventType, source, source_version: event.sourceVersion,
          timestamp: new Date().toISOString(), payload_type: event.originBrain === "memory" ? "memory.technical_fact" : `bae.${event.eventType}`, payload: { text: event.text, outcome: event.outcome, source_ref: event.sourceRef },
          evidence_metadata: event.evidenceRefs.length > 0 ? { references: event.evidenceRefs, kind: event.originBrain === "memory" ? "file_read" : "test_run", source } : undefined,
          correlation_id: event.correlationId, causation_id: event.causationId, origin_brain: event.originBrain, consumer: "memory-brain", idempotency_key: event.idempotencyKey,
        };
        const ledger = options.ledger ?? this.ledger;
        const adapter = event.originBrain === "memory" ? "memory-brain-outbox" : event.originBrain === "experience" ? "experience-memory-outbox" : "bae-memory-outbox";
        const receipt = ledger.ingest(raw, { identity: deliveryIdentity, adapter, source, source_version: event.sourceVersion, consumer: "memory-brain", origin_brain: event.originBrain }, (memoryEvent) => {
          const acquired = deliveryCore.acquire(memoryEvent, { persistCanonical: false });
          if (acquired.candidate !== null && acquired.disposition === "KEEP") {
            try {
              deliveryCore.consolidate(1);
              const canonical = findCandidateCanonical(this.db, deliveryIdentity, acquired.candidate);
              if (canonical !== null) return { ...acquired, canonical };
            } catch { /* candidate remains durable and is retried by maintenance */ }
          }
          return acquired;
        });
        if (receipt.status === "FAILED" || receipt.status === "QUARANTINED") throw new Error(`MEMORY_ACQUISITION_${receipt.status}`);
        if (deliveryCore !== core) deliveryCore.stop();
        this.db.prepare("UPDATE bae_memory_outbox SET status='DELIVERED',lease_until=NULL,last_error=NULL WHERE event_id=?").run(event.eventId);
        delivered++;
      } catch (error) {
        const message = bounded(error instanceof Error ? error.message : "BAE_MEMORY_DELIVERY_FAILED", 300);
        if (event.attempts + 1 >= maxAttempts) {
          this.db.prepare("UPDATE bae_memory_outbox SET status='QUARANTINED',lease_until=NULL,last_error=? WHERE event_id=?").run(message, event.eventId); quarantined++;
        } else {
          const delay = Math.min(300_000, 1_000 * (2 ** Math.min(8, event.attempts)));
          this.db.prepare("UPDATE bae_memory_outbox SET status='PENDING',available_at=?,lease_until=NULL,last_error=? WHERE event_id=?").run(new Date(Date.now() + delay).toISOString(), message, event.eventId); retried++;
        }
      }
    }
    // Candidate consolidation is a bounded maintenance step that follows a
    // successful delivery batch. It is deliberately best-effort: the durable
    // outbox/ledger acknowledgement must remain independent from a temporary
    // maintenance failure, and the next host lifecycle can retry consolidation.
    const consolidator = core as unknown as { consolidate?: (limit?: number) => unknown };
    if (delivered > 0 && typeof consolidator.consolidate === "function") {
      try { consolidator.consolidate(limit); } catch { /* delivery remains acknowledged */ }
    }
    return { delivered, retried, quarantined };
  }
}

/** Injectable BAE boundary. It only publishes bounded events; it never writes Memory tables. */
export class BaeMemoryBridge {
  private readonly outbox: BaeMemoryOutbox;
  private readonly identity: MemoryIdentity;
  private readonly core?: MemoryBrainCore;
  private readonly ledger?: MemoryAcquisitionLedger;
  private readonly coreForEvent?: (identity: MemoryIdentity) => MemoryBrainCore;
  constructor(options: { outbox: BaeMemoryOutbox; identity: MemoryIdentity; core?: MemoryBrainCore; ledger?: MemoryAcquisitionLedger; coreForEvent?: (identity: MemoryIdentity) => MemoryBrainCore }) {
    this.outbox = options.outbox; this.identity = options.identity; this.core = options.core; this.ledger = options.ledger ?? options.outbox.acquisitionLedger(); this.coreForEvent = options.coreForEvent;
  }
  publish(input: Omit<BaeMemoryEventInput, "project" | "root" | "session">): BaeMemoryOutboxRecord {
    return this.outbox.enqueue({ ...input, project: this.identity.project, root: this.identity.root, session: this.identity.session });
  }
  publishRunSummary(input: { taskId: string; outcome: "success" | "failure" | "mixed" | "unknown"; text: string; correlationId?: string; evidenceRefs?: readonly string[] }): BaeMemoryOutboxRecord {
    return this.publish({ eventType: "execution_result", text: input.text, outcome: input.outcome, sourceRef: input.taskId, correlationId: input.correlationId, evidenceRefs: input.evidenceRefs, idempotencyKey: `bae:${input.taskId}:${input.outcome}` });
  }
  reconcileTerminalTasks(tasks: ReadonlyArray<{ taskId: string; status: string; goal?: string; lastError?: string | null }>): number {
    let published = 0;
    for (const task of tasks) {
      if (!["COMPLETED", "FAILED", "BLOCKED", "CANCELLED"].includes(task.status)) continue;
      const outcome = task.status === "COMPLETED" ? "success" : task.status === "FAILED" || task.status === "CANCELLED" ? "failure" : "mixed";
      this.publishRunSummary({ taskId: task.taskId, outcome, text: deterministicBaeTerminalSummary(task.status, task.goal ?? task.taskId), correlationId: task.taskId });
      published++;
    }
    return published;
  }
  publishExperienceOutcome(input: {
    outcomeId?: string;
    traceId?: string;
    strategy?: string;
    outcome?: string;
    sourceRef?: string;
    evidenceRefs?: readonly string[];
    text?: string;
    correlationId?: string;
    causationId?: string;
  }): BaeMemoryOutboxRecord {
    const rawOutcome = (input.outcome ?? "unknown").trim().toUpperCase();
    const observation = rawOutcome === "OBSERVATION";
    const outcome = rawOutcome === "SUCCESS" || rawOutcome === "PASS" ? "success"
      : rawOutcome === "FAILURE" || rawOutcome === "FAIL" ? "failure"
        : rawOutcome === "PARTIAL" ? "mixed" : "unknown";
    const sourceRef = input.sourceRef?.trim() || input.outcomeId?.trim() || input.traceId?.trim() || `experience:${sha256Hex(JSON.stringify({ strategy: input.strategy ?? "", outcome: rawOutcome, text: input.text ?? "" })).slice(0, 24)}`;
    const text = input.text?.trim() || `Experience outcome ${rawOutcome}${input.strategy === undefined ? "" : ` for ${input.strategy}`}`;
    return this.publish({
      eventType: observation ? "checkpoint" : "decision_outcome", outcome, text, sourceRef,
      correlationId: input.correlationId ?? input.traceId ?? sourceRef,
      causationId: input.causationId,
      evidenceRefs: input.evidenceRefs,
      originBrain: "experience", sourceVersion: "experience.v1",
      idempotencyKey: `experience:${sourceRef}:${rawOutcome}`,
    });
  }
  drain(options: { limit?: number; leaseMs?: number; maxAttempts?: number; allowSessionRecovery?: boolean; allowScopeRecovery?: boolean } = {}): ReturnType<BaeMemoryOutbox["drain"]> {
    if (this.core === undefined) return { delivered: 0, retried: 0, quarantined: 0 };
    return this.outbox.drain(this.core, this.identity, { ...options, ledger: this.ledger, ...(this.coreForEvent === undefined ? {} : { coreForEvent: this.coreForEvent, allowSessionRecovery: options.allowSessionRecovery ?? true }) });
  }
  recover(now?: string): number { return this.outbox.recoverExpired(now); }
}

/**
 * Host-lifecycle recovery helper. It reuses the existing primary SQLite handle
 * and creates no sidecar store. Persisted events retain their original trusted
 * project/root/session identity; a per-event core is used when a host process
 * restarts under a different session id.
 */
export function drainMemoryOutbox(
  db: DatabaseSync,
  identity: MemoryIdentity,
  options: { limit?: number; leaseMs?: number; maxAttempts?: number; autoCreateSchema?: boolean; allowScopeRecovery?: boolean } = {},
): ReturnType<BaeMemoryOutbox["drain"]> {
  const core = new MemoryBrainCore({ identity, db }).start();
  const bridge = new BaeMemoryBridge({
    // Runtime callers must opt into disposable schema creation explicitly.
    // A missing auxiliary schema is otherwise a controlled fail-open error.
    outbox: new BaeMemoryOutbox(db, { autoCreateSchema: options.autoCreateSchema ?? false }),
    identity,
    core,
    coreForEvent: (eventIdentity) => new MemoryBrainCore({ identity: eventIdentity, db }).start(),
  });
  try {
    bridge.recover();
    return bridge.drain({ ...options, allowSessionRecovery: true, ...(options.allowScopeRecovery === true ? { allowScopeRecovery: true } : {}) });
  } finally {
    core.stop();
  }
}
