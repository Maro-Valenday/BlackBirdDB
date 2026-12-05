import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./store.ts";

export const V24_SCHEMA_TABLES = {
  bb_temporal_events: ["event_id", "project", "root", "session", "event_type", "entity_id", "payload_json", "payload_hash", "valid_at", "observed_at", "recorded_at", "time_basis", "source", "evidence_state", "provenance_json", "correlation_id", "causation_id", "idempotency_key", "status", "revision", "superseded_by"],
  bb_temporal_relations: ["relation_id", "project", "root", "session", "relation_type", "from_entity", "to_entity", "valid_from", "valid_until", "observed_at", "recorded_at", "time_basis", "evidence_state", "provenance_json", "source_event_id", "causation_id", "evidence_ref", "idempotency_key", "status", "revision", "superseded_by"],
} as const;
export const V24_SCHEMA_INDEXES = [
  { name: "bb_temporal_events_scope", table: "bb_temporal_events", columns: ["project", "root", "session", "recorded_at"] },
  { name: "bb_temporal_events_entity", table: "bb_temporal_events", columns: ["project", "root", "session", "entity_id", "recorded_at"] },
  { name: "bb_temporal_relations_scope", table: "bb_temporal_relations", columns: ["project", "root", "session", "recorded_at"] },
  { name: "bb_temporal_relations_from", table: "bb_temporal_relations", columns: ["project", "root", "session", "from_entity", "recorded_at"] },
  { name: "bb_temporal_relations_to", table: "bb_temporal_relations", columns: ["project", "root", "session", "to_entity", "recorded_at"] },
] as const;

export const MIGRATION_V24: Migration = {
  version: 24,
  name: "temporal_knowledge_rehearsal",
  up(db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS bb_temporal_events (
      event_id TEXT PRIMARY KEY, project TEXT NOT NULL, root TEXT NOT NULL, session TEXT NOT NULL,
      event_type TEXT NOT NULL, entity_id TEXT NOT NULL, payload_json TEXT NOT NULL, payload_hash TEXT NOT NULL,
      valid_at TEXT, observed_at TEXT, recorded_at TEXT NOT NULL, time_basis TEXT NOT NULL,
      source TEXT NOT NULL, evidence_state TEXT NOT NULL, provenance_json TEXT NOT NULL,
      correlation_id TEXT, causation_id TEXT, idempotency_key TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, superseded_by TEXT
    );
    CREATE TABLE IF NOT EXISTS bb_temporal_relations (
      relation_id TEXT PRIMARY KEY, project TEXT NOT NULL, root TEXT NOT NULL, session TEXT NOT NULL,
      relation_type TEXT NOT NULL, from_entity TEXT NOT NULL, to_entity TEXT NOT NULL,
      valid_from TEXT, valid_until TEXT, observed_at TEXT, recorded_at TEXT NOT NULL, time_basis TEXT NOT NULL,
      evidence_state TEXT NOT NULL, provenance_json TEXT NOT NULL, source_event_id TEXT, causation_id TEXT,
      evidence_ref TEXT, idempotency_key TEXT NOT NULL UNIQUE, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, superseded_by TEXT
    );
    CREATE INDEX IF NOT EXISTS bb_temporal_events_scope ON bb_temporal_events(project,root,session,recorded_at);
    CREATE INDEX IF NOT EXISTS bb_temporal_events_entity ON bb_temporal_events(project,root,session,entity_id,recorded_at);
    CREATE INDEX IF NOT EXISTS bb_temporal_relations_scope ON bb_temporal_relations(project,root,session,recorded_at);
    CREATE INDEX IF NOT EXISTS bb_temporal_relations_from ON bb_temporal_relations(project,root,session,from_entity,recorded_at);
    CREATE INDEX IF NOT EXISTS bb_temporal_relations_to ON bb_temporal_relations(project,root,session,to_entity,recorded_at);`);
  },
};
