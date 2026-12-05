import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { transferExperienceBrainPolicy } from "../src/core/experience-brain.ts";
import { MIGRATION_V12 } from "../src/core/migrate-v12.ts";
import { MIGRATION_V13 } from "../src/core/migrate-v13.ts";
import { MIGRATION_V14 } from "../src/core/migrate-v14.ts";
import { openStore } from "../src/core/store.ts";

function fixture(t: { after: (fn: () => void) => void }, label: string) {
  const dir = mkdtempSync(join(tmpdir(), `bbdb-brain-transfer-${label}-`));
  const source = openStore({ path: join(dir, "experience.sqlite"), schemaCheck: "skip" });
  const target = openStore({ path: join(dir, "blackbird.db"), schemaCheck: "skip" });
  MIGRATION_V12.up(source.db);
  MIGRATION_V12.up(target.db);
  // The source models a legacy V12 sidecar; the primary target is the V1.1
  // schema and must accept the legacy rows while retaining the trace table.
  MIGRATION_V13.up(target.db);
    MIGRATION_V14.up(target.db);
  source.db.exec(`
    CREATE TABLE experience_brain_policy_history_legacy (
      history_id TEXT PRIMARY KEY, scope TEXT NOT NULL, project TEXT NOT NULL, root_key TEXT NOT NULL,
      policy_version INTEGER NOT NULL, algorithm_version TEXT NOT NULL, weights_json TEXT NOT NULL,
      stats_json TEXT NOT NULL, checksum TEXT NOT NULL, reason TEXT NOT NULL, outcome_id TEXT,
      created_at TEXT NOT NULL, training_refs_json TEXT NOT NULL DEFAULT '[]'
    );
    INSERT INTO experience_brain_policy_history_legacy SELECT history_id,scope,project,root_key,policy_version,
      algorithm_version,weights_json,stats_json,checksum,reason,outcome_id,created_at,training_refs_json FROM experience_brain_policy_history;
    DROP TABLE experience_brain_policy_history;
    ALTER TABLE experience_brain_policy_history_legacy RENAME TO experience_brain_policy_history;
    CREATE TABLE experience_brain_recommendations_legacy (
      recommendation_id TEXT NOT NULL, scope TEXT NOT NULL CHECK(scope IN ('GLOBAL','PROJECT')),
      project TEXT NOT NULL, root_key TEXT NOT NULL, strategy TEXT NOT NULL, revision TEXT,
      feature_json TEXT NOT NULL, created_at TEXT NOT NULL, task_id TEXT, plan_id TEXT,
      PRIMARY KEY(recommendation_id,strategy)
    );
    INSERT INTO experience_brain_recommendations_legacy SELECT recommendation_id,scope,project,root_key,strategy,
      revision,feature_json,created_at,task_id,plan_id FROM experience_brain_recommendations;
    DROP TABLE experience_brain_recommendations;
    ALTER TABLE experience_brain_recommendations_legacy RENAME TO experience_brain_recommendations;
    CREATE TABLE experience_brain_outcomes_legacy (
      outcome_id TEXT PRIMARY KEY, dedupe_key TEXT NOT NULL UNIQUE, scope TEXT NOT NULL, project TEXT NOT NULL,
      root_key TEXT NOT NULL, strategy TEXT NOT NULL, outcome TEXT NOT NULL, accepted INTEGER NOT NULL,
      source_event_id TEXT, tool_use_id TEXT, source_ref TEXT, evidence_ref TEXT, evidence_kind TEXT, revision TEXT,
      feature_json TEXT NOT NULL, delta_json TEXT NOT NULL, reason TEXT NOT NULL, occurred_at TEXT NOT NULL,
      origin_project TEXT NOT NULL DEFAULT 'unknown-project', origin_root_key TEXT NOT NULL DEFAULT '',
      applied INTEGER NOT NULL DEFAULT 0, recommendation_id TEXT, source_evidence_id TEXT, task_id TEXT, plan_id TEXT
    );
    INSERT INTO experience_brain_outcomes_legacy SELECT outcome_id,dedupe_key,scope,project,root_key,strategy,outcome,
      accepted,source_event_id,tool_use_id,source_ref,evidence_ref,evidence_kind,revision,feature_json,delta_json,
      reason,occurred_at,origin_project,origin_root_key,applied,recommendation_id,source_evidence_id,task_id,plan_id
      FROM experience_brain_outcomes;
    DROP TABLE experience_brain_outcomes;
    ALTER TABLE experience_brain_outcomes_legacy RENAME TO experience_brain_outcomes;
    CREATE INDEX experience_brain_outcomes_lookup ON experience_brain_outcomes(scope,project,root_key,occurred_at);
    CREATE INDEX experience_brain_outcomes_batch ON experience_brain_outcomes(scope,project,root_key,accepted,applied,occurred_at);
    CREATE INDEX experience_brain_recommendations_lookup ON experience_brain_recommendations(scope,project,root_key,created_at);
  `);
  t.after(() => {
    source.close();
    target.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });
  return { dir, source, target };
}

function seedLegacyPolicy(db: ReturnType<typeof openStore>["db"], suffix = "one"): void {
  const recommendationId = `brain-rec-${suffix}`;
  const outcomeId = `brain-outcome-${suffix}`;
  const historyId = `brain-history-${suffix}`;
  const weights = JSON.stringify({ INVESTIGATE_FIRST: { bias: 0.42 } });
  const stats = JSON.stringify({ INVESTIGATE_FIRST: { observations: 3, pass: 3, fail: 0, last_outcome_at: "2025-01-01T00:00:00.000Z" } });
  db.prepare(`INSERT INTO experience_brain_policies(scope,project,root_key,algorithm_version,policy_version,weights_json,stats_json,checksum,updated_at,active)
    VALUES('PROJECT','test-project','root-hash','v2-contextual-batched-linear',1,?,?,?,'2025-01-01T00:00:00.000Z',1)`).run(weights, stats, `policy-checksum-${suffix}`);
  db.prepare(`INSERT INTO experience_brain_policy_history(history_id,scope,project,root_key,policy_version,algorithm_version,weights_json,stats_json,checksum,reason,outcome_id,training_refs_json,created_at)
    VALUES(?,'PROJECT','test-project','root-hash',1,'v2-contextual-batched-linear',?,?,?,'verified batch',?,'[]','2025-01-01T00:00:00.000Z')`)
    .run(historyId, weights, stats, `history-checksum-${suffix}`, outcomeId);
  db.prepare(`INSERT INTO experience_brain_recommendations(recommendation_id,scope,project,root_key,task_id,plan_id,strategy,revision,feature_json,created_at)
    VALUES(?,'PROJECT','test-project','root-hash','task-1',NULL,'INVESTIGATE_FIRST','rev-1','{"selected_strategy":"INVESTIGATE_FIRST"}','2025-01-01T00:00:00.000Z')`).run(recommendationId);
  db.prepare(`INSERT INTO experience_brain_outcomes(
    outcome_id,dedupe_key,scope,project,root_key,origin_project,origin_root_key,strategy,outcome,accepted,applied,recommendation_id,source_evidence_id,
    task_id,plan_id,source_event_id,tool_use_id,source_ref,evidence_ref,evidence_kind,revision,feature_json,delta_json,reason,occurred_at
  ) VALUES(?,?,'PROJECT','test-project','root-hash','test-project','root-hash','INVESTIGATE_FIRST','PASS',1,1,?,'evidence-1','task-1',NULL,'event-1',NULL,NULL,'evidence-1','TEST_RUN_OBSERVED','rev-1','{}','{}','verified','2025-01-01T00:00:00.000Z')`)
    .run(outcomeId, `dedupe-${suffix}`, recommendationId);
  db.prepare("INSERT INTO experience_brain_policy_training(history_id,outcome_id) VALUES(?,?)").run(historyId, outcomeId);
}

function rowCount(db: ReturnType<typeof openStore>["db"], table: string): number {
  return Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
}

test("legacy Brain policy transfer preserves source and is idempotent", (t) => {
  const fx = fixture(t, "copy");
  seedLegacyPolicy(fx.source.db);

  const first = transferExperienceBrainPolicy(fx.source.db, fx.target.db) as { copied: Record<string, number>; source_preserved: boolean };
  assert.equal(first.source_preserved, true);
  assert.equal(first.copied.experience_brain_policies, 1);
  assert.equal(first.copied.experience_brain_policy_history, 1);
  assert.equal(first.copied.experience_brain_recommendations, 1);
  assert.equal(first.copied.experience_brain_outcomes, 1);
  assert.equal(first.copied.experience_brain_policy_training, 1);
  assert.equal(rowCount(fx.target.db, "experience_brain_decision_traces"), 0);
  for (const table of ["experience_brain_policies", "experience_brain_policy_history", "experience_brain_recommendations", "experience_brain_outcomes", "experience_brain_policy_training"]) {
    assert.equal(rowCount(fx.source.db, table), 1, `${table} remains in legacy sidecar`);
    assert.equal(rowCount(fx.target.db, table), 1, `${table} is in primary DB`);
  }

  const second = transferExperienceBrainPolicy(fx.source.db, fx.target.db) as { copied: Record<string, number> };
  assert.ok(Object.values(second.copied).every((count) => count === 0));
  assert.equal(fx.target.db.prepare("PRAGMA quick_check").get()?.quick_check, "ok");
});

test("legacy Brain policy transfer refuses conflicting rows atomically", (t) => {
  const fx = fixture(t, "conflict");
  seedLegacyPolicy(fx.source.db);
  seedLegacyPolicy(fx.target.db, "one");
  fx.target.db.exec("DELETE FROM experience_brain_policy_training; DELETE FROM experience_brain_outcomes; DELETE FROM experience_brain_recommendations; DELETE FROM experience_brain_policy_history;");
  fx.target.db.prepare("UPDATE experience_brain_policies SET checksum='different' WHERE project='test-project'").run();

  assert.throws(() => transferExperienceBrainPolicy(fx.source.db, fx.target.db), /conflicting Experience Brain row/u);
  assert.equal(rowCount(fx.target.db, "experience_brain_policy_history"), 0, "later tables are not partially transferred");
  assert.equal(rowCount(fx.source.db, "experience_brain_policy_history"), 1, "source remains untouched");
});
