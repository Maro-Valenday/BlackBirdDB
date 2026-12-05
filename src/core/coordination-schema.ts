import type { DatabaseSync } from "node:sqlite";

/** Schema shared by the legacy coordination API and workspace awareness. */
export function ensureCoordinationControlPlaneSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS coordination_projects (
      project_id TEXT PRIMARY KEY,
      declared_project TEXT NOT NULL,
      canonical_project_root TEXT NOT NULL,
      repository_identity TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_coordination_projects_root_identity
      ON coordination_projects(canonical_project_root, ifnull(repository_identity, ''));
    CREATE TABLE IF NOT EXISTS coordination_sessions (
      session_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES coordination_projects(project_id),
      canonical_project_root TEXT NOT NULL,
      repository_identity TEXT,
      declared_task TEXT,
      current_task_id TEXT,
      status TEXT NOT NULL CHECK(status IN ('ACTIVE','BLOCKED','COMPLETED','FAILED','STALE')),
      blockers_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(blockers_json) AND length(blockers_json) <= 16384),
      started_at TEXT NOT NULL,
      last_heartbeat TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      generation INTEGER NOT NULL CHECK(generation >= 1),
      metadata_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(metadata_json) AND length(metadata_json) <= 8192),
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_coordination_sessions_project_status
      ON coordination_sessions(project_id,status,expires_at,session_id);
    CREATE INDEX IF NOT EXISTS idx_coordination_sessions_root_status
      ON coordination_sessions(canonical_project_root,status,expires_at,session_id);
    CREATE TABLE IF NOT EXISTS coordination_tasks (
      task_id TEXT PRIMARY KEY,
      owner_session_id TEXT NOT NULL REFERENCES coordination_sessions(session_id),
      project_id TEXT NOT NULL REFERENCES coordination_projects(project_id),
      title TEXT NOT NULL CHECK(length(title) <= 500),
      description TEXT NOT NULL DEFAULT '' CHECK(length(description) <= 10000),
      status TEXT NOT NULL CHECK(status IN ('ACTIVE','BLOCKED','COMPLETED','FAILED')),
      dependencies_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(dependencies_json) AND length(dependencies_json) <= 16384),
      affected_components_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(affected_components_json) AND length(affected_components_json) <= 16384),
      declared_file_scope_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(declared_file_scope_json) AND length(declared_file_scope_json) <= 16384),
      fingerprint TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(owner_session_id,project_id,fingerprint)
    );
    CREATE INDEX IF NOT EXISTS idx_coordination_tasks_project_status
      ON coordination_tasks(project_id,status,updated_at,task_id);
    CREATE INDEX IF NOT EXISTS idx_coordination_tasks_fingerprint
      ON coordination_tasks(project_id,fingerprint,created_at,task_id);
    CREATE TABLE IF NOT EXISTS coordination_events (
      cursor INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      project_id TEXT NOT NULL REFERENCES coordination_projects(project_id),
      session_id TEXT,
      task_id TEXT,
      event_type TEXT NOT NULL CHECK(event_type IN (
        'SESSION_REGISTERED','SESSION_HEARTBEAT','SESSION_STATUS_CHANGED','TASK_CREATED','TASK_UPDATED',
        'TASK_COMPLETED','TASK_BLOCKED','TASK_FAILED','SESSION_FINISHED','SESSION_STALE','COORDINATION_WARNING'
      )),
      timestamp TEXT NOT NULL,
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json) AND length(payload_json) <= 16384),
      deduplication_key TEXT NOT NULL UNIQUE,
      evidence_classification TEXT NOT NULL CHECK(evidence_classification IN (
        'AGENT_CLAIM','OBSERVED','TEST_RESULT','INDEPENDENT_VERIFICATION','SYSTEM_DERIVED'
      ))
    );
    CREATE INDEX IF NOT EXISTS idx_coordination_events_project_cursor
      ON coordination_events(project_id,cursor);
    CREATE INDEX IF NOT EXISTS idx_coordination_events_session_cursor
      ON coordination_events(session_id,cursor);
  `);
}
