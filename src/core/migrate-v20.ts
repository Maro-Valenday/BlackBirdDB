import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./store.ts";

/** Local agent, process, and activity registry in the primary SQLite store. */
export const MIGRATION_V20: Migration = {
  version: 20,
  name: "local_agent_runtime_registry",
  up(db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_runs (
        run_id TEXT PRIMARY KEY,
        runtime TEXT NOT NULL,
        provider TEXT,
        model TEXT,
        pid INTEGER,
        ppid INTEGER,
        executable_path TEXT,
        process_created_at TEXT,
        started_at TEXT,
        ended_at TEXT,
        last_seen_at TEXT,
        exit_code INTEGER,
        status TEXT NOT NULL CHECK(status IN ('STARTING','RUNNING','COMPLETED','FAILED','INTERRUPTED','UNKNOWN','ATTACHED','STALE')),
        working_directory TEXT,
        project_root TEXT,
        git_root TEXT,
        git_branch TEXT,
        git_worktree TEXT,
        session_id TEXT,
        source TEXT NOT NULL,
        source_confidence REAL NOT NULL CHECK(source_confidence >= 0 AND source_confidence <= 1),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_runs_session_runtime
        ON agent_runs(runtime, session_id) WHERE session_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_agent_runs_status_seen ON agent_runs(status, last_seen_at);
      CREATE INDEX IF NOT EXISTS idx_agent_runs_project_started ON agent_runs(project_root, started_at);

      CREATE TABLE IF NOT EXISTS agent_processes (
        process_key TEXT PRIMARY KEY,
        pid INTEGER NOT NULL CHECK(pid > 0),
        process_created_at TEXT NOT NULL,
        ppid INTEGER,
        executable_path TEXT,
        working_directory TEXT,
        last_seen_at TEXT NOT NULL,
        ended_at TEXT,
        exit_code INTEGER,
        status TEXT NOT NULL CHECK(status IN ('RUNNING','EXITED','UNKNOWN','STALE')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(pid, process_created_at)
      );
      CREATE INDEX IF NOT EXISTS idx_agent_processes_pid ON agent_processes(pid, process_created_at);
      CREATE INDEX IF NOT EXISTS idx_agent_processes_status_seen ON agent_processes(status, last_seen_at);

      CREATE TABLE IF NOT EXISTS agent_run_processes (
        run_id TEXT NOT NULL REFERENCES agent_runs(run_id),
        process_key TEXT NOT NULL REFERENCES agent_processes(process_key),
        process_role TEXT NOT NULL CHECK(process_role IN ('AGENT','HOOK','TOOL','INFERENCE','UNKNOWN')),
        source TEXT NOT NULL,
        confidence REAL NOT NULL CHECK(confidence >= 0 AND confidence <= 1),
        created_at TEXT NOT NULL,
        PRIMARY KEY(run_id, process_key, process_role)
      );
      CREATE INDEX IF NOT EXISTS idx_agent_run_processes_process ON agent_run_processes(process_key, created_at);

      CREATE TABLE IF NOT EXISTS agent_run_events (
        event_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES agent_runs(run_id),
        event_type TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        source TEXT NOT NULL,
        confidence REAL NOT NULL CHECK(confidence >= 0 AND confidence <= 1),
        tool_name TEXT,
        file_path TEXT,
        operation TEXT,
        exit_code INTEGER,
        metadata_json TEXT NOT NULL CHECK(json_valid(metadata_json)),
        idempotency_key TEXT UNIQUE
      );
      CREATE INDEX IF NOT EXISTS idx_agent_run_events_run_time ON agent_run_events(run_id, timestamp, event_id);
      CREATE INDEX IF NOT EXISTS idx_agent_run_events_type_time ON agent_run_events(event_type, timestamp);

      CREATE TRIGGER IF NOT EXISTS agent_run_events_no_update
        BEFORE UPDATE ON agent_run_events BEGIN
          SELECT RAISE(ABORT, 'agent_run_events is append-only');
        END;
      CREATE TRIGGER IF NOT EXISTS agent_run_events_no_delete
        BEFORE DELETE ON agent_run_events BEGIN
          SELECT RAISE(ABORT, 'agent_run_events is append-only');
        END;
    `);
  },
};
