import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./store.ts";

/**
 * The V22 exchange shape is shared by migration-time and runtime validation.
 * Keeping the required names beside the DDL prevents a shallow table-name
 * sentinel from accepting a hand-replaced table that the worker cannot use.
 */
export const V22_SCHEMA_TABLES = {
  memory_acquisition_ledger: [
    "event_id", "idempotency_key", "api_version", "event_type", "source", "source_version",
    "project", "root", "session", "timestamp", "payload_type", "payload_json", "evidence_json",
    "correlation_id", "causation_id", "origin_brain", "consumer", "payload_hash", "status", "reason",
    "candidate_id", "memory_id", "attempts", "created_at", "updated_at",
  ],
  bae_memory_outbox: [
    "event_id", "project", "root", "session", "event_type", "text", "outcome", "source_ref",
    "correlation_id", "causation_id", "idempotency_key", "evidence_refs_json", "origin_brain", "status",
    "attempts", "available_at", "lease_until", "last_error", "payload_hash", "source_version",
  ],
} as const;

export const V22_SCHEMA_INDEXES = [
  { name: "memory_acquisition_ledger_scope", table: "memory_acquisition_ledger", columns: ["project", "root", "session", "created_at"] },
  { name: "memory_acquisition_ledger_idempotency", table: "memory_acquisition_ledger", columns: ["idempotency_key", "project", "root", "session"] },
  { name: "memory_acquisition_ledger_status", table: "memory_acquisition_ledger", columns: ["status", "updated_at"] },
  { name: "bae_memory_outbox_ready", table: "bae_memory_outbox", columns: ["status", "available_at"] },
] as const;

/** Provision the durable Experience -> Memory Brain exchange tables. */
export const MIGRATION_V22: Migration = {
  version: 22,
  name: "memory_brain_acquisition_exchange",
  up(db: DatabaseSync) {
    // The migration runner wraps each migration in a transaction. IF NOT
    // EXISTS also makes pre-provisioned disposable schemas idempotent.
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_acquisition_ledger (
        event_id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL,
        api_version TEXT NOT NULL,
        event_type TEXT NOT NULL,
        source TEXT NOT NULL,
        source_version TEXT NOT NULL,
        project TEXT NOT NULL,
        root TEXT NOT NULL,
        session TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        payload_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        evidence_json TEXT,
        correlation_id TEXT NOT NULL,
        causation_id TEXT,
        origin_brain TEXT NOT NULL,
        consumer TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        reason TEXT NOT NULL,
        candidate_id TEXT,
        memory_id TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS memory_acquisition_ledger_scope
        ON memory_acquisition_ledger(project, root, session, created_at);
      CREATE INDEX IF NOT EXISTS memory_acquisition_ledger_idempotency
        ON memory_acquisition_ledger(idempotency_key, project, root, session);
      CREATE INDEX IF NOT EXISTS memory_acquisition_ledger_status
        ON memory_acquisition_ledger(status, updated_at);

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
        last_error TEXT,
        payload_hash TEXT NOT NULL DEFAULT '',
        source_version TEXT NOT NULL DEFAULT 'bae.v1'
      );
      CREATE INDEX IF NOT EXISTS bae_memory_outbox_ready
        ON bae_memory_outbox(status, available_at);
    `);
  },
};
