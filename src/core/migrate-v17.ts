import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./store.ts";

/** Unified primary schemas used by the default Lite/MCP path. */
export const MIGRATION_V17: Migration = {
  version: 17,
  name: "unified_experience_ai_panic_subsystems",
  up(db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS experience_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS experience_precedents (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL CHECK(scope IN ('project','global')), project TEXT NOT NULL,
        root_key TEXT, title TEXT NOT NULL, summary TEXT NOT NULL, source_path TEXT NOT NULL, symbol TEXT,
        symbol_kind TEXT NOT NULL, line_start INTEGER NOT NULL, line_end INTEGER NOT NULL, source_hash TEXT NOT NULL,
        analyzer_version TEXT NOT NULL, language TEXT NOT NULL, framework TEXT NOT NULL, change_type TEXT NOT NULL,
        tags_json TEXT NOT NULL, related_tests_json TEXT NOT NULL, invariant_refs_json TEXT NOT NULL,
        constraints_json TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS experience_precedents_scope ON experience_precedents(scope, project, active);
      CREATE INDEX IF NOT EXISTS experience_precedents_source ON experience_precedents(source_path, symbol);
      CREATE TABLE IF NOT EXISTS experience_recommendations (
        id TEXT PRIMARY KEY, precedent_id TEXT NOT NULL REFERENCES experience_precedents(id), project TEXT NOT NULL,
        root_key TEXT NOT NULL, task_hash TEXT NOT NULL, task_preview TEXT NOT NULL, status TEXT NOT NULL,
        source_hash TEXT NOT NULL, score_v1 REAL NOT NULL, score_v3 REAL NOT NULL, factors_json TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS experience_recommendations_project ON experience_recommendations(project, updated_at);
      CREATE TABLE IF NOT EXISTS experience_feedback (
        id TEXT PRIMARY KEY, recommendation_id TEXT NOT NULL REFERENCES experience_recommendations(id),
        precedent_id TEXT NOT NULL REFERENCES experience_precedents(id), project TEXT NOT NULL, reaction TEXT NOT NULL,
        outcome TEXT NOT NULL, evidence_level TEXT NOT NULL, source_type TEXT NOT NULL, source_ref TEXT,
        applied_diff_hash TEXT, evidence_kind TEXT, evidence TEXT, failure_reason TEXT, dedupe_key TEXT NOT NULL UNIQUE,
        occurred_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS experience_feedback_rating ON experience_feedback(precedent_id, project, occurred_at);
      CREATE TABLE IF NOT EXISTS experience_ratings (
        precedent_id TEXT NOT NULL REFERENCES experience_precedents(id), project TEXT NOT NULL, score_v1 REAL NOT NULL,
        score_v3 REAL NOT NULL, weighted_observations REAL NOT NULL, pass_weight REAL NOT NULL, fail_weight REAL NOT NULL,
        unverified_weight REAL NOT NULL, reaction_bias REAL NOT NULL, observation_count INTEGER NOT NULL,
        formula_version TEXT NOT NULL, last_calculated_at TEXT NOT NULL, PRIMARY KEY(precedent_id, project)
      );
      CREATE TABLE IF NOT EXISTS experience_rating_history (
        id TEXT PRIMARY KEY, precedent_id TEXT NOT NULL, project TEXT NOT NULL, trigger_feedback_id TEXT,
        score_v1 REAL NOT NULL, score_v3 REAL NOT NULL, weighted_observations REAL NOT NULL,
        explanation_json TEXT NOT NULL, calculated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS experience_rating_history_lookup ON experience_rating_history(precedent_id, project, calculated_at);
      CREATE TABLE IF NOT EXISTS experience_schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      INSERT OR IGNORE INTO experience_meta(key,value) VALUES ('schema_version','1'), ('formula_version','v3-smoothed-1');
      INSERT OR IGNORE INTO experience_schema_migrations(version, applied_at) VALUES (1, datetime('now'));
      CREATE TABLE IF NOT EXISTS experience_ingest_events (
        event_id TEXT PRIMARY KEY, project TEXT NOT NULL, root_key TEXT, plan_id TEXT, task_id TEXT, run_id TEXT,
        revision INTEGER, attempt INTEGER, source_type TEXT NOT NULL, source_ref TEXT NOT NULL, event_type TEXT NOT NULL,
        observed_at TEXT NOT NULL, evidence_level TEXT NOT NULL, payload_json TEXT NOT NULL, correlation_id TEXT,
        status TEXT NOT NULL DEFAULT 'UNCONFIRMED', status_reason TEXT, dedupe_key TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS experience_ingest_project ON experience_ingest_events(project, observed_at);
      CREATE INDEX IF NOT EXISTS experience_ingest_status ON experience_ingest_events(project, status);
      CREATE INDEX IF NOT EXISTS experience_ingest_task ON experience_ingest_events(project,root_key,plan_id,task_id,revision);

      CREATE TABLE IF NOT EXISTS experience_skill_procedures (
        skill_id TEXT NOT NULL, version INTEGER NOT NULL, project TEXT NOT NULL, root_key TEXT NOT NULL,
        procedure_kind TEXT NOT NULL CHECK(procedure_kind IN ('ATOMIC','COMPOSITE')), task_class TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('OBSERVED','CANDIDATE','EVALUATING','VERIFIED','REJECTED','DEPRECATED','SUPERSEDED','BLOCKED')),
        trigger_tokens_json TEXT NOT NULL, preconditions_json TEXT NOT NULL, steps_json TEXT NOT NULL,
        expected_results_json TEXT NOT NULL, stop_signals_json TEXT NOT NULL, expected_checks_json TEXT NOT NULL,
        constraints_json TEXT NOT NULL, source_refs_json TEXT NOT NULL, build_task_ids_json TEXT NOT NULL,
        build_fingerprints_json TEXT NOT NULL, map_revision TEXT NOT NULL, confidence_json TEXT NOT NULL,
        procedural_format TEXT, procedural_root TEXT, procedural_name TEXT, procedural_category TEXT,
        procedural_status TEXT, procedural_payload_json TEXT, procedural_source_investigation_id TEXT,
        procedural_source_memory_refs_json TEXT,
        evaluation_json TEXT, status_reason TEXT, supersedes_version INTEGER, verified_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(skill_id,version)
      );
      CREATE INDEX IF NOT EXISTS experience_skill_lookup ON experience_skill_procedures(project,root_key,status,updated_at);
      CREATE TABLE IF NOT EXISTS experience_skill_evidence (
        skill_id TEXT NOT NULL, version INTEGER NOT NULL, evidence_id TEXT NOT NULL,
        evidence_role TEXT NOT NULL CHECK(evidence_role IN ('BUILD','TUNING','HELD_OUT','COUNTEREXAMPLE','COMPOSITION_SOURCE')),
        project TEXT NOT NULL, root_key TEXT NOT NULL, plan_id TEXT, task_id TEXT, run_id TEXT,
        task_fingerprint TEXT, outcome TEXT NOT NULL, provenance_json TEXT NOT NULL, created_at TEXT NOT NULL,
        UNIQUE(skill_id,version,evidence_id,evidence_role), FOREIGN KEY(skill_id,version) REFERENCES experience_skill_procedures(skill_id,version)
      );
      CREATE INDEX IF NOT EXISTS experience_skill_evidence_lookup ON experience_skill_evidence(skill_id,version,evidence_role);
      CREATE TABLE IF NOT EXISTS experience_skill_evaluations (
        evaluation_id TEXT PRIMARY KEY, skill_id TEXT NOT NULL, version INTEGER NOT NULL, corpus_id TEXT NOT NULL,
        corpus_sha256 TEXT NOT NULL, status TEXT NOT NULL, report_json TEXT NOT NULL, created_at TEXT NOT NULL,
        UNIQUE(skill_id,version,corpus_sha256), FOREIGN KEY(skill_id,version) REFERENCES experience_skill_procedures(skill_id,version)
      );
      CREATE TABLE IF NOT EXISTS experience_skill_feedback (
        feedback_id TEXT PRIMARY KEY, skill_id TEXT NOT NULL, version INTEGER NOT NULL, project TEXT NOT NULL,
        root_key TEXT NOT NULL, task_id TEXT, run_id TEXT, application TEXT NOT NULL, outcome TEXT NOT NULL,
        evidence_level TEXT NOT NULL, source_type TEXT NOT NULL, source_ref TEXT NOT NULL, evidence_json TEXT NOT NULL,
        dedupe_key TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL,
        FOREIGN KEY(skill_id,version) REFERENCES experience_skill_procedures(skill_id,version)
      );
      CREATE INDEX IF NOT EXISTS experience_skill_feedback_lookup ON experience_skill_feedback(skill_id,version,created_at);
      CREATE TABLE IF NOT EXISTS experience_skill_feedback_corrections (
        feedback_id TEXT PRIMARY KEY REFERENCES experience_skill_feedback(feedback_id),
        replacement_feedback_id TEXT NOT NULL UNIQUE REFERENCES experience_skill_feedback(feedback_id),
        reason TEXT NOT NULL, created_at TEXT NOT NULL, CHECK(feedback_id<>replacement_feedback_id)
      );
      CREATE TABLE IF NOT EXISTS experience_skill_status_history (
        history_id TEXT PRIMARY KEY, skill_id TEXT NOT NULL, version INTEGER NOT NULL, from_status TEXT NOT NULL,
        to_status TEXT NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL,
        FOREIGN KEY(skill_id,version) REFERENCES experience_skill_procedures(skill_id,version)
      );
      CREATE TABLE IF NOT EXISTS experience_skill_evolution_candidates (
        candidate_id TEXT PRIMARY KEY, skill_id TEXT NOT NULL, source_version INTEGER NOT NULL, candidate_version INTEGER,
        project TEXT NOT NULL, root_key TEXT NOT NULL, evolution_status TEXT NOT NULL CHECK(evolution_status IN ('PROPOSED','VALIDATING','ACCEPTED','REJECTED','SUPERSEDED','ABORTED')),
        reason TEXT NOT NULL, changes_json TEXT NOT NULL, expected_effect TEXT NOT NULL, constraints_json TEXT NOT NULL,
        evidence_refs_json TEXT NOT NULL, execution_ids_json TEXT NOT NULL, previous_best_version INTEGER,
        fingerprint TEXT NOT NULL, validation_json TEXT, rejection_reason TEXT, expires_at TEXT, created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL, UNIQUE(skill_id,candidate_version), UNIQUE(project,root_key,fingerprint)
      );
      CREATE INDEX IF NOT EXISTS experience_skill_evolution_lookup ON experience_skill_evolution_candidates(project,root_key,skill_id,evolution_status,updated_at);
      CREATE TABLE IF NOT EXISTS experience_skill_evolution_history (
        history_id TEXT PRIMARY KEY, candidate_id TEXT NOT NULL, from_status TEXT, to_status TEXT NOT NULL,
        reason TEXT NOT NULL, created_at TEXT NOT NULL, FOREIGN KEY(candidate_id) REFERENCES experience_skill_evolution_candidates(candidate_id)
      );
      CREATE INDEX IF NOT EXISTS experience_skill_evolution_history_lookup ON experience_skill_evolution_history(candidate_id,created_at);
      CREATE TABLE IF NOT EXISTS experience_skill_execution_outcomes (
        execution_id TEXT PRIMARY KEY, skill_id TEXT NOT NULL, version INTEGER NOT NULL, project TEXT NOT NULL, root_key TEXT NOT NULL,
        session_id TEXT, investigation_id TEXT, task_id TEXT, run_id TEXT, revision TEXT, step_id TEXT, step_position INTEGER,
        outcome TEXT NOT NULL CHECK(outcome IN ('PASS','FAIL','UNVERIFIED')), expected_result_confirmed INTEGER NOT NULL CHECK(expected_result_confirmed IN (0,1)),
        verification_passed INTEGER NOT NULL CHECK(verification_passed IN (0,1)), safety_relevant INTEGER NOT NULL CHECK(safety_relevant IN (0,1)),
        step_effect TEXT NOT NULL CHECK(step_effect IN ('SUCCESS','NO_EFFECT','BLOCKED','NOT_OBSERVED')), error_signature TEXT,
        missing_precondition TEXT, workaround TEXT, source_kind TEXT NOT NULL, source_ref TEXT NOT NULL,
        evidence_refs_json TEXT NOT NULL, provenance_json TEXT NOT NULL, dedupe_key TEXT NOT NULL UNIQUE,
        observed_at TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS experience_skill_execution_outcome_lookup ON experience_skill_execution_outcomes(project,root_key,skill_id,version,created_at);
      CREATE TABLE IF NOT EXISTS experience_skill_rejected_edits (
        rejected_id TEXT PRIMARY KEY, skill_id TEXT NOT NULL, source_version INTEGER NOT NULL, project TEXT NOT NULL, root_key TEXT NOT NULL,
        fingerprint TEXT NOT NULL, idea_json TEXT NOT NULL, reason TEXT NOT NULL, verification_ref TEXT,
        evidence_refs_json TEXT NOT NULL, conditions_json TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
        UNIQUE(project,root_key,fingerprint)
      );
      CREATE INDEX IF NOT EXISTS experience_skill_rejected_edits_lookup ON experience_skill_rejected_edits(project,root_key,skill_id,expires_at);

      CREATE TABLE IF NOT EXISTS ai_panic_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ai_panic_analyses (analysis_id TEXT PRIMARY KEY, project TEXT NOT NULL, prompt_hash TEXT NOT NULL, analysis_json TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS ai_panic_analyses_project ON ai_panic_analyses(project, created_at);
      CREATE TABLE IF NOT EXISTS ai_panic_plans (plan_id TEXT PRIMARY KEY, project TEXT NOT NULL, analysis_id TEXT NOT NULL REFERENCES ai_panic_analyses(analysis_id), status TEXT NOT NULL, revision INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS ai_panic_plans_project ON ai_panic_plans(project, updated_at);
      CREATE TABLE IF NOT EXISTS ai_panic_tasks (task_id TEXT PRIMARY KEY, plan_id TEXT NOT NULL REFERENCES ai_panic_plans(plan_id) ON DELETE CASCADE, node_id TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL, owner_role TEXT NOT NULL, status TEXT NOT NULL, dependencies_json TEXT NOT NULL, file_scope_json TEXT NOT NULL, acceptance_json TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 0, claimed_by TEXT, lease_until TEXT, revision INTEGER NOT NULL DEFAULT 0, result_json TEXT, checks_json TEXT NOT NULL DEFAULT '[]', changed_files_json TEXT NOT NULL DEFAULT '[]', error_json TEXT, updated_at TEXT NOT NULL, UNIQUE(plan_id, node_id));
      CREATE INDEX IF NOT EXISTS ai_panic_tasks_plan_status ON ai_panic_tasks(plan_id, status);
      CREATE TABLE IF NOT EXISTS ai_panic_dispatches (dispatch_id TEXT PRIMARY KEY, project TEXT NOT NULL, plan_id TEXT NOT NULL REFERENCES ai_panic_plans(plan_id) ON DELETE CASCADE, task_id TEXT NOT NULL REFERENCES ai_panic_tasks(task_id) ON DELETE CASCADE, agent_id TEXT NOT NULL, attempt INTEGER NOT NULL, state TEXT NOT NULL, brief_json TEXT NOT NULL, brief_hash TEXT NOT NULL, plan_revision INTEGER NOT NULL DEFAULT 0, executor_id TEXT, receipt_id TEXT, host TEXT, session_id TEXT, correlation_id TEXT, cancel_request_id TEXT, cancel_requested_at TEXT, result_hash TEXT, verification_id TEXT, integration_id TEXT, reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(plan_id, task_id, attempt));
      CREATE INDEX IF NOT EXISTS ai_panic_dispatches_task ON ai_panic_dispatches(project, plan_id, task_id, attempt);
      CREATE TABLE IF NOT EXISTS ai_panic_locks (resource_key TEXT PRIMARY KEY, plan_id TEXT NOT NULL REFERENCES ai_panic_plans(plan_id) ON DELETE CASCADE, task_id TEXT NOT NULL REFERENCES ai_panic_tasks(task_id) ON DELETE CASCADE, owner TEXT NOT NULL, claimed_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ai_panic_events (event_key TEXT PRIMARY KEY, plan_id TEXT, operation TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ai_panic_gates (plan_id TEXT PRIMARY KEY REFERENCES ai_panic_plans(plan_id) ON DELETE CASCADE, status TEXT NOT NULL, plan_revision INTEGER NOT NULL, analyzer_id TEXT, analyzer_version TEXT, criteria_json TEXT NOT NULL, tests_json TEXT NOT NULL, result_id TEXT, result_version TEXT, evidence TEXT, remarks_json TEXT NOT NULL DEFAULT '[]', verdict_hash TEXT, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ai_panic_plan_links (plan_id TEXT PRIMARY KEY REFERENCES ai_panic_plans(plan_id) ON DELETE CASCADE, supersedes_plan_id TEXT NOT NULL REFERENCES ai_panic_plans(plan_id), reason TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ai_panic_orchestration (plan_id TEXT PRIMARY KEY REFERENCES ai_panic_plans(plan_id) ON DELETE CASCADE, strategy TEXT NOT NULL, recommendation_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ai_panic_preflights (preflight_id TEXT PRIMARY KEY, project TEXT NOT NULL, plan_id TEXT NOT NULL REFERENCES ai_panic_plans(plan_id) ON DELETE CASCADE, task_id TEXT NOT NULL REFERENCES ai_panic_tasks(task_id) ON DELETE CASCADE, revision INTEGER NOT NULL, root TEXT NOT NULL, input_hash TEXT NOT NULL, preflight_json TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(project, plan_id, task_id, revision, input_hash));
      CREATE INDEX IF NOT EXISTS ai_panic_preflights_task ON ai_panic_preflights(project, plan_id, task_id, revision, created_at);
      INSERT OR REPLACE INTO ai_panic_meta(key,value) VALUES ('schema_version','3');

      CREATE TABLE IF NOT EXISTS ai_panic_context_packages (
        context_id TEXT PRIMARY KEY, project TEXT NOT NULL, plan_id TEXT NOT NULL, task_id TEXT NOT NULL,
        plan_revision INTEGER NOT NULL, source_revision TEXT NOT NULL, status TEXT NOT NULL, package_json TEXT NOT NULL,
        payload_bytes INTEGER NOT NULL, token_estimate INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        UNIQUE(project, plan_id, task_id, plan_revision, source_revision)
      );
      CREATE INDEX IF NOT EXISTS ai_panic_context_project ON ai_panic_context_packages(project, updated_at);
      CREATE TABLE IF NOT EXISTS ai_panic_evidence (
        evidence_id TEXT PRIMARY KEY, project TEXT NOT NULL, plan_id TEXT, task_id TEXT, revision INTEGER NOT NULL,
        event_schema_version INTEGER NOT NULL DEFAULT 1, event_type TEXT NOT NULL, category TEXT NOT NULL,
        source TEXT NOT NULL, source_revision TEXT, occurred_at TEXT NOT NULL, criteria_json TEXT NOT NULL,
        checks_json TEXT NOT NULL, files_json TEXT NOT NULL, symbols_json TEXT NOT NULL, command TEXT, result_json TEXT,
        status TEXT NOT NULL, previous_id TEXT, invalidation_reason TEXT, evidence_hash TEXT NOT NULL,
        dedupe_key TEXT NOT NULL UNIQUE, origin TEXT NOT NULL DEFAULT 'CALLER_REPORT', actor_id TEXT,
        attempt INTEGER, correlation_id TEXT
      );
      CREATE INDEX IF NOT EXISTS ai_panic_evidence_project ON ai_panic_evidence(project, occurred_at);
      CREATE INDEX IF NOT EXISTS ai_panic_evidence_plan ON ai_panic_evidence(plan_id, revision);
      CREATE INDEX IF NOT EXISTS ai_panic_evidence_execution ON ai_panic_evidence(project, plan_id, task_id, event_type, occurred_at);
      CREATE INDEX IF NOT EXISTS ai_panic_evidence_correlation ON ai_panic_evidence(project, correlation_id, occurred_at);
      CREATE TABLE IF NOT EXISTS ai_panic_evidence_history (
        history_id TEXT PRIMARY KEY, evidence_id TEXT NOT NULL REFERENCES ai_panic_evidence(evidence_id) ON DELETE CASCADE,
        status TEXT NOT NULL, reason TEXT NOT NULL, recorded_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ai_panic_evidence_history_lookup ON ai_panic_evidence_history(evidence_id, recorded_at);
    `);
  },
};
