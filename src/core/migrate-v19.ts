import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./store.ts";

/** BAE queue, execution and capability state in the unified primary store. */
export const MIGRATION_V19: Migration = {
  version: 19,
  name: "bae_primary_state",
  up(db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS bae_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS bae_tasks (
        task_id TEXT PRIMARY KEY, project TEXT NOT NULL, title TEXT NOT NULL, goal TEXT NOT NULL,
        evidence_json TEXT NOT NULL, hypotheses_json TEXT NOT NULL, status TEXT NOT NULL,
        mode TEXT NOT NULL, priority INTEGER NOT NULL, step_count INTEGER NOT NULL DEFAULT 0,
        model_calls INTEGER NOT NULL DEFAULT 0, max_steps INTEGER NOT NULL, max_model_calls INTEGER NOT NULL,
        cancel_requested INTEGER NOT NULL DEFAULT 0, next_step TEXT, last_error TEXT, source TEXT NOT NULL,
        linked_ai_panic_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deadline_at INTEGER,
        provider TEXT, provider_reason TEXT NOT NULL DEFAULT 'runtime selection', task_fingerprint TEXT,
        cooldown_until TEXT, attempt_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS bae_tasks_queue ON bae_tasks(project,status,priority,created_at);
      CREATE INDEX IF NOT EXISTS bae_tasks_fingerprint ON bae_tasks(project,task_fingerprint,status);
      CREATE TABLE IF NOT EXISTS bae_steps (
        step_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES bae_tasks(task_id) ON DELETE CASCADE,
        sequence INTEGER NOT NULL, decision_json TEXT, tool_id TEXT, result_json TEXT, status TEXT NOT NULL,
        created_at TEXT NOT NULL, UNIQUE(task_id,sequence)
      );
      CREATE TABLE IF NOT EXISTS bae_observations (
        observation_id TEXT PRIMARY KEY, project TEXT NOT NULL, source TEXT NOT NULL, evidence_json TEXT NOT NULL,
        category TEXT NOT NULL, severity TEXT NOT NULL, impact TEXT NOT NULL, task_id TEXT, status TEXT NOT NULL,
        occurred_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS bae_observations_queue ON bae_observations(project,status,occurred_at);
      CREATE TABLE IF NOT EXISTS bae_capabilities (
        capability_id TEXT PRIMARY KEY, project TEXT NOT NULL, name TEXT NOT NULL, version TEXT NOT NULL,
        status TEXT NOT NULL, contract_json TEXT NOT NULL, checks_json TEXT NOT NULL, permissions_json TEXT NOT NULL,
        known_limits_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(project,name,version)
      );
      CREATE TABLE IF NOT EXISTS bae_experiments (
        experiment_id TEXT PRIMARY KEY, project TEXT NOT NULL, hypothesis TEXT NOT NULL, expected_result TEXT NOT NULL,
        baseline_json TEXT NOT NULL, candidate_json TEXT, criteria_json TEXT NOT NULL, criteria_hash TEXT NOT NULL,
        status TEXT NOT NULL, result_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bae_experiment_snapshots (
        experiment_id TEXT PRIMARY KEY REFERENCES bae_experiments(experiment_id) ON DELETE CASCADE,
        lab_root TEXT NOT NULL, snapshot_json TEXT NOT NULL, snapshot_hash TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bae_events (
        event_id TEXT PRIMARY KEY, project TEXT NOT NULL, task_id TEXT, event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bae_model_calls (
        call_id TEXT PRIMARY KEY, project TEXT NOT NULL, task_id TEXT NOT NULL, sequence INTEGER NOT NULL,
        provider_id TEXT NOT NULL, model TEXT, duration_ms INTEGER NOT NULL, input_tokens INTEGER,
        output_tokens INTEGER, outcome TEXT NOT NULL, error_code TEXT, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS bae_model_calls_task ON bae_model_calls(project,task_id,created_at);
      CREATE TABLE IF NOT EXISTS bae_apply_backups (
        backup_id TEXT PRIMARY KEY, project TEXT NOT NULL, task_id TEXT NOT NULL, path TEXT NOT NULL,
        previous_sha256 TEXT NOT NULL, previous_content TEXT NOT NULL, applied_sha256 TEXT NOT NULL,
        restored INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, restored_at TEXT
      );
      CREATE INDEX IF NOT EXISTS bae_apply_backups_project ON bae_apply_backups(project,created_at);
      CREATE TABLE IF NOT EXISTS bae_task_provider_state (
        task_id TEXT PRIMARY KEY REFERENCES bae_tasks(task_id) ON DELETE CASCADE,
        provider TEXT NOT NULL, state_json TEXT, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bae_observer_state (source TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      INSERT OR REPLACE INTO bae_meta(key,value) VALUES('schema_version','2');
    `);
  },
};

