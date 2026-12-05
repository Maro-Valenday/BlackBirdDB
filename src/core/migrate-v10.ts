import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./store.ts";
import { ensureCoordinationControlPlaneSchema } from "./coordination-schema.ts";

/**
 * Multi-agent workspace coordination state. Scope is always the tuple
 * (workspace_id, project_id, root_key). Canonical and working roots are stored
 * as bounded presence metadata for inspection; remote URLs are never stored.
 */
export const MIGRATION_V10: Migration = {
  version: 10,
  name: "coordination_workspace_awareness",
  up(db: DatabaseSync): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS bb_coordination_presence (
        presence_id       TEXT PRIMARY KEY,
        workspace_id       TEXT NOT NULL,
        project_id         TEXT NOT NULL,
        root_key           TEXT NOT NULL,
        branch             TEXT,
        revision           TEXT,
        canonical_root     TEXT,
        working_directory  TEXT,
        session_id         TEXT NOT NULL,
        agent_id           TEXT NOT NULL,
        status             TEXT NOT NULL,
        visibility         TEXT NOT NULL DEFAULT 'workspace',
        payload_json       TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload_json) AND length(payload_json) <= 65536),
        observed_at        TEXT NOT NULL,
        expires_at         TEXT,
        created_at         TEXT NOT NULL,
        updated_at         TEXT NOT NULL,
        UNIQUE (workspace_id, project_id, root_key, session_id, agent_id)
      );
      CREATE INDEX IF NOT EXISTS idx_coordination_presence_scope
        ON bb_coordination_presence(workspace_id, project_id, root_key, status, expires_at);
      CREATE INDEX IF NOT EXISTS idx_coordination_presence_lease
        ON bb_coordination_presence(expires_at, status);

      CREATE TABLE IF NOT EXISTS bb_coordination_sequences (
        workspace_id       TEXT NOT NULL,
        project_id         TEXT NOT NULL,
        root_key           TEXT NOT NULL,
        next_sequence      INTEGER NOT NULL DEFAULT 1 CHECK (next_sequence >= 1),
        updated_at         TEXT NOT NULL,
        PRIMARY KEY (workspace_id, project_id, root_key)
      );

      CREATE TABLE IF NOT EXISTS bb_coordination_events (
        event_id           TEXT PRIMARY KEY,
        workspace_id       TEXT NOT NULL,
        project_id         TEXT NOT NULL,
        root_key           TEXT NOT NULL,
        branch             TEXT,
        revision           TEXT,
        sequence           INTEGER NOT NULL CHECK (sequence >= 1),
        session_id         TEXT NOT NULL,
        agent_id           TEXT NOT NULL,
        event_type         TEXT NOT NULL,
        dedupe_key         TEXT NOT NULL,
        status             TEXT NOT NULL,
        visibility         TEXT NOT NULL DEFAULT 'workspace',
        payload_json       TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload_json) AND length(payload_json) <= 131072),
        version            INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
        created_at         TEXT NOT NULL,
        expires_at         TEXT,
        UNIQUE (workspace_id, project_id, root_key, sequence),
        UNIQUE (workspace_id, project_id, root_key, dedupe_key)
      );
      CREATE INDEX IF NOT EXISTS idx_coordination_events_scope_sequence
        ON bb_coordination_events(workspace_id, project_id, root_key, sequence);
      CREATE INDEX IF NOT EXISTS idx_coordination_events_dedupe
        ON bb_coordination_events(workspace_id, project_id, root_key, dedupe_key);

      CREATE TABLE IF NOT EXISTS bb_coordination_claims (
        claim_id           TEXT PRIMARY KEY,
        workspace_id       TEXT NOT NULL,
        project_id         TEXT NOT NULL,
        root_key           TEXT NOT NULL,
        claim_key          TEXT NOT NULL,
        branch             TEXT,
        revision           TEXT,
        session_id         TEXT NOT NULL,
        agent_id           TEXT NOT NULL,
        status             TEXT NOT NULL,
        visibility         TEXT NOT NULL DEFAULT 'workspace',
        payload_json       TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload_json) AND length(payload_json) <= 65536),
        lease_expires_at   TEXT,
        created_at         TEXT NOT NULL,
        updated_at         TEXT NOT NULL,
        UNIQUE (workspace_id, project_id, root_key, claim_key)
      );
      CREATE INDEX IF NOT EXISTS idx_coordination_claims_scope_status
        ON bb_coordination_claims(workspace_id, project_id, root_key, status);
      CREATE INDEX IF NOT EXISTS idx_coordination_claims_lease
        ON bb_coordination_claims(workspace_id, project_id, root_key, lease_expires_at, status);

      CREATE TABLE IF NOT EXISTS bb_coordination_handoffs (
        handoff_id         TEXT PRIMARY KEY,
        workspace_id       TEXT NOT NULL,
        project_id         TEXT NOT NULL,
        root_key           TEXT NOT NULL,
        branch             TEXT,
        revision           TEXT,
        from_session_id    TEXT NOT NULL,
        from_agent_id      TEXT NOT NULL,
        to_session_id      TEXT,
        to_agent_id        TEXT,
        dedupe_key         TEXT NOT NULL,
        status             TEXT NOT NULL,
        visibility         TEXT NOT NULL DEFAULT 'workspace',
        payload_json       TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload_json) AND length(payload_json) <= 131072),
        created_at         TEXT NOT NULL,
        updated_at         TEXT NOT NULL,
        expires_at         TEXT,
        UNIQUE (workspace_id, project_id, root_key, dedupe_key)
      );
      CREATE INDEX IF NOT EXISTS idx_coordination_handoffs_scope_status
        ON bb_coordination_handoffs(workspace_id, project_id, root_key, status, updated_at);
      CREATE INDEX IF NOT EXISTS idx_coordination_handoffs_expiry
        ON bb_coordination_handoffs(workspace_id, project_id, root_key, expires_at, status);
    `);
    const handoffColumns = db.prepare("PRAGMA table_info(bb_coordination_handoffs)").all() as Array<{ name?: string }>;
    if (!handoffColumns.some((column) => column.name === "version")) {
      db.exec("ALTER TABLE bb_coordination_handoffs ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1)");
    }
    const presenceColumns = db.prepare("PRAGMA table_info(bb_coordination_presence)").all() as Array<{ name?: string }>;
    if (!presenceColumns.some((column) => column.name === "canonical_root")) {
      db.exec("ALTER TABLE bb_coordination_presence ADD COLUMN canonical_root TEXT");
    }
    if (!presenceColumns.some((column) => column.name === "working_directory")) {
      db.exec("ALTER TABLE bb_coordination_presence ADD COLUMN working_directory TEXT");
    }
    ensureCoordinationControlPlaneSchema(db);
  },
};
