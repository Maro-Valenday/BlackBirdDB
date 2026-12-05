import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./store.ts";

/**
 * V1.1 decision attribution storage.  The trace is deliberately separate from
 * policy outcomes: PostToolUse appends bounded observations here, while only a
 * verified completion may create a trainable outcome.
 */
export const MIGRATION_V13: Migration = {
  version: 13,
  name: "experience_brain_decision_trace",
  up(db: DatabaseSync) {
    const columns = (table: string): Set<string> => new Set(
      (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>).map((row) => String(row.name)),
    );
    const addColumn = (table: string, name: string, definition: string): void => {
      if (!columns(table).has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    };

    addColumn("experience_brain_recommendations", "session_id", "TEXT");
    addColumn("experience_brain_recommendations", "turn_id", "TEXT");
    addColumn("experience_brain_recommendations", "investigation_id", "TEXT");
    addColumn("experience_brain_recommendations", "alternatives_json", "TEXT NOT NULL DEFAULT '[]'");
    addColumn("experience_brain_recommendations", "policy_version", "INTEGER NOT NULL DEFAULT 0");
    addColumn("experience_brain_recommendations", "evidence_refs_json", "TEXT NOT NULL DEFAULT '[]'");

    addColumn("experience_brain_outcomes", "trace_id", "TEXT");
    addColumn("experience_brain_outcomes", "session_id", "TEXT");
    addColumn("experience_brain_outcomes", "turn_id", "TEXT");
    addColumn("experience_brain_outcomes", "investigation_id", "TEXT");
    addColumn("experience_brain_outcomes", "agent_id", "TEXT");
    addColumn("experience_brain_outcomes", "recommended_strategy", "TEXT");
    addColumn("experience_brain_outcomes", "attribution_method", "TEXT NOT NULL DEFAULT 'UNKNOWN'");
    addColumn("experience_brain_outcomes", "attribution_confidence", "TEXT NOT NULL DEFAULT 'UNKNOWN'");
    addColumn("experience_brain_outcomes", "credit_json", "TEXT NOT NULL DEFAULT '{}'");
    addColumn("experience_brain_outcomes", "diagnostic_reasons_json", "TEXT NOT NULL DEFAULT '[]'");

    db.exec(`
      CREATE TABLE IF NOT EXISTS experience_brain_decision_traces (
        trace_id TEXT PRIMARY KEY,
        recommendation_id TEXT NOT NULL,
        scope TEXT NOT NULL CHECK(scope IN ('GLOBAL','PROJECT')),
        project TEXT NOT NULL,
        root_key TEXT NOT NULL,
        session_id TEXT NOT NULL DEFAULT '',
        turn_id TEXT,
        task_id TEXT,
        plan_id TEXT,
        investigation_id TEXT,
        agent_id TEXT,
        recommended_strategy TEXT NOT NULL,
        alternatives_json TEXT NOT NULL DEFAULT '[]',
        policy_version INTEGER NOT NULL DEFAULT 0,
        feature_json TEXT NOT NULL,
        actions_json TEXT NOT NULL DEFAULT '[]',
        tool_refs_json TEXT NOT NULL DEFAULT '[]',
        skill_refs_json TEXT NOT NULL DEFAULT '[]',
        causal_probe_refs_json TEXT NOT NULL DEFAULT '[]',
        verification_refs_json TEXT NOT NULL DEFAULT '[]',
        evidence_refs_json TEXT NOT NULL DEFAULT '[]',
        provenance_json TEXT NOT NULL DEFAULT '{}',
        revision TEXT,
        actual_strategy TEXT,
        attribution_method TEXT NOT NULL DEFAULT 'UNKNOWN',
        attribution_confidence TEXT NOT NULL DEFAULT 'UNKNOWN',
        status TEXT NOT NULL DEFAULT 'OPEN',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(recommendation_id, session_id)
      );
      CREATE INDEX IF NOT EXISTS experience_brain_traces_lookup
        ON experience_brain_decision_traces(scope,project,root_key,updated_at);
      CREATE INDEX IF NOT EXISTS experience_brain_traces_task
        ON experience_brain_decision_traces(project,task_id,investigation_id,updated_at);
      CREATE INDEX IF NOT EXISTS experience_brain_traces_session
        ON experience_brain_decision_traces(project,session_id,turn_id,updated_at);
      CREATE INDEX IF NOT EXISTS experience_brain_outcomes_source_ref
        ON experience_brain_outcomes(scope,project,root_key,source_ref);
      CREATE INDEX IF NOT EXISTS experience_brain_outcomes_trace
        ON experience_brain_outcomes(trace_id,occurred_at);
      INSERT OR REPLACE INTO experience_brain_meta(key,value)
        VALUES ('schema_version','5'), ('algorithm_version','v2-contextual-batched-linear');
    `);
  },
};
