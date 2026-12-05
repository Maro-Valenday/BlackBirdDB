import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./store.ts";

/** Primary-database runtime trace storage. No sidecar database is involved. */
export const MIGRATION_V16: Migration = {
  version: 16,
  name: "runtime_trace_events",
  up(db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS runtime_trace_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        trace_id TEXT NOT NULL,
        parent_event_id TEXT,
        component_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        session_id TEXT,
        turn_id TEXT,
        tool_use_id TEXT,
        task_id TEXT,
        investigation_id TEXT,
        skill_id TEXT,
        project_scope TEXT,
        workspace_scope TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        duration_ms REAL,
        status TEXT NOT NULL CHECK(status IN ('STARTED','SUCCEEDED','FAILED','SKIPPED','BLOCKED','TIMEOUT','NOT_APPLICABLE','UNKNOWN')),
        source TEXT NOT NULL,
        input_count INTEGER,
        output_count INTEGER,
        context_size INTEGER,
        source_refs_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(source_refs_json)),
        reason TEXT,
        safe_preview TEXT,
        payload_hash TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_runtime_trace_trace ON runtime_trace_events(trace_id, id);
      CREATE INDEX IF NOT EXISTS idx_runtime_trace_session ON runtime_trace_events(session_id, id);
      CREATE INDEX IF NOT EXISTS idx_runtime_trace_component ON runtime_trace_events(component_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_runtime_trace_time ON runtime_trace_events(created_at);
      CREATE INDEX IF NOT EXISTS idx_runtime_trace_status ON runtime_trace_events(status, created_at);
    `);
  },
};
