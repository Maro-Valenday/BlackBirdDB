import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./store.ts";

function validateExistingCollectiveTable(db: DatabaseSync): void {
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='experience_brain_collective_events'").get() as { sql?: string } | undefined;
  if (table === undefined) return;
  const columns = new Set((db.prepare("PRAGMA table_info(experience_brain_collective_events)").all() as Array<{ name?: unknown }>).map((row) => String(row.name ?? "")));
  const requiredColumns = [
    "collective_id", "source_event_id", "source_ref", "category", "source_session_id", "participant_roles_json",
    "workspace_id", "project_id", "root_key", "canonical_root", "evidence_refs_json", "confidence", "status",
    "visibility", "fusion_key", "payload_json", "provenance_json", "created_at", "updated_at",
  ];
  const missing = requiredColumns.filter((column) => !columns.has(column));
  if (missing.length > 0) throw new Error(`existing collective table is missing required columns: ${missing.join(", ")}`);

  const sql = String(table.sql ?? "").replace(/[\s"`\[\]]+/gu, "").toUpperCase();
  const requiredConstraints = [
    "CHECK(CATEGORYIN('OBSERVATION','DISCOVERY','DECISION','EXECUTION','VERIFICATION','SKILL_RESULT','HANDOFF_RESULT','CONFLICT'))",
    "CHECK(JSON_VALID(PARTICIPANT_ROLES_JSON))",
    "CHECK(JSON_VALID(EVIDENCE_REFS_JSON))",
    "CHECK(STATUSIN('ACTIVE','FUSED','CONTESTED','SUPERSEDED','EXPIRED','REVOKED'))",
    "CHECK(VISIBILITYIN('PROJECT_SHARED'))",
    "CHECK(JSON_VALID(PAYLOAD_JSON)ANDLENGTH(PAYLOAD_JSON)<=12000)",
    "CHECK(JSON_VALID(PROVENANCE_JSON)ANDLENGTH(PROVENANCE_JSON)<=12000)",
    "UNIQUE(SOURCE_EVENT_ID,SOURCE_REF)",
  ];
  const missingConstraints = requiredConstraints.filter((constraint) => !sql.includes(constraint));
  if (missingConstraints.length > 0) {
    throw new Error("existing collective table does not satisfy V15 constraints; refusing to preserve an unconstrained schema");
  }
}

/**
 * Bounded collective-experience projection.  Coordination events remain the
 * source of truth; this table stores only provenance, identity, evidence and
 * attribution needed for safe cross-session activation and learning.
 */
export const MIGRATION_V15: Migration = {
  version: 15,
  name: "experience_brain_collective_experience",
  up(db: DatabaseSync) {
    validateExistingCollectiveTable(db);
    db.exec(`
      CREATE TABLE IF NOT EXISTS experience_brain_collective_events (
        collective_id TEXT PRIMARY KEY,
        source_event_id TEXT NOT NULL,
        source_ref TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL CHECK(category IN ('OBSERVATION','DISCOVERY','DECISION','EXECUTION','VERIFICATION','SKILL_RESULT','HANDOFF_RESULT','CONFLICT')),
        source_session_id TEXT NOT NULL,
        source_agent_id TEXT,
        executor_session_id TEXT,
        executor_agent_id TEXT,
        verifier_session_id TEXT,
        verifier_agent_id TEXT,
        participant_roles_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(participant_roles_json)),
        workspace_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        root_key TEXT NOT NULL,
        canonical_root TEXT NOT NULL,
        branch TEXT,
        revision TEXT,
        task_id TEXT,
        investigation_id TEXT,
        source_tool TEXT,
        evidence_refs_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(evidence_refs_json)),
        confidence TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK(status IN ('ACTIVE','FUSED','CONTESTED','SUPERSEDED','EXPIRED','REVOKED')),
        visibility TEXT NOT NULL CHECK(visibility IN ('PROJECT_SHARED')),
        strategy TEXT,
        outcome TEXT,
        attribution_method TEXT,
        attribution_confidence TEXT,
        fusion_key TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(payload_json) AND length(payload_json)<=12000),
        provenance_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(provenance_json) AND length(provenance_json)<=12000),
        revoked_at TEXT,
        revocation_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(source_event_id, source_ref)
      );
      CREATE INDEX IF NOT EXISTS idx_collective_scope
        ON experience_brain_collective_events(workspace_id,project_id,root_key,status,updated_at);
      CREATE INDEX IF NOT EXISTS idx_collective_fusion
        ON experience_brain_collective_events(fusion_key,status);
      CREATE INDEX IF NOT EXISTS idx_collective_source
        ON experience_brain_collective_events(source_event_id,source_ref);
      INSERT OR REPLACE INTO experience_brain_meta(key,value)
        VALUES ('collective_schema_version','1');
    `);
  },
};
