import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./store.ts";

export const MIGRATION_V12: Migration = {
  version: 12,
  name: "experience_brain_policy_state",
  up(db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS experience_brain_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS experience_brain_policies (
        scope TEXT NOT NULL CHECK(scope IN ('GLOBAL','PROJECT')),
        project TEXT NOT NULL,
        root_key TEXT NOT NULL,
        algorithm_version TEXT NOT NULL,
        policy_version INTEGER NOT NULL,
        weights_json TEXT NOT NULL,
        stats_json TEXT NOT NULL,
        checksum TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY(scope, project, root_key)
      );
      CREATE TABLE IF NOT EXISTS experience_brain_policy_history (
        history_id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        project TEXT NOT NULL,
        root_key TEXT NOT NULL,
        policy_version INTEGER NOT NULL,
        algorithm_version TEXT NOT NULL,
        weights_json TEXT NOT NULL,
        stats_json TEXT NOT NULL,
        checksum TEXT NOT NULL,
        reason TEXT NOT NULL,
        outcome_id TEXT,
        training_refs_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS experience_brain_recommendations (
        recommendation_id TEXT NOT NULL,
        scope TEXT NOT NULL CHECK(scope IN ('GLOBAL','PROJECT')),
        project TEXT NOT NULL,
        root_key TEXT NOT NULL,
        task_id TEXT,
        plan_id TEXT,
        strategy TEXT NOT NULL,
        revision TEXT,
        feature_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(recommendation_id,strategy)
      );
      CREATE TABLE IF NOT EXISTS experience_brain_outcomes (
        outcome_id TEXT PRIMARY KEY,
        dedupe_key TEXT NOT NULL UNIQUE,
        scope TEXT NOT NULL,
        project TEXT NOT NULL,
        root_key TEXT NOT NULL,
        origin_project TEXT NOT NULL DEFAULT 'unknown-project',
        origin_root_key TEXT NOT NULL DEFAULT '',
        strategy TEXT NOT NULL,
        outcome TEXT NOT NULL,
        accepted INTEGER NOT NULL,
        applied INTEGER NOT NULL DEFAULT 0,
        recommendation_id TEXT,
        source_evidence_id TEXT,
        task_id TEXT,
        plan_id TEXT,
        source_event_id TEXT,
        tool_use_id TEXT,
        source_ref TEXT,
        evidence_ref TEXT,
        evidence_kind TEXT,
        revision TEXT,
        feature_json TEXT NOT NULL,
        delta_json TEXT NOT NULL,
        reason TEXT NOT NULL,
        occurred_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS experience_brain_outcomes_lookup
        ON experience_brain_outcomes(scope,project,root_key,occurred_at);
      CREATE INDEX IF NOT EXISTS experience_brain_outcomes_batch
        ON experience_brain_outcomes(scope,project,root_key,accepted,applied,occurred_at);
      CREATE INDEX IF NOT EXISTS experience_brain_recommendations_lookup
        ON experience_brain_recommendations(scope,project,root_key,created_at);
      CREATE TABLE IF NOT EXISTS experience_brain_policy_training (
        history_id TEXT NOT NULL,
        outcome_id TEXT NOT NULL,
        PRIMARY KEY(history_id,outcome_id)
      );
      INSERT OR REPLACE INTO experience_brain_meta(key,value)
        VALUES ('schema_version','4'), ('algorithm_version','v2-contextual-batched-linear');
    `);
  },
};
