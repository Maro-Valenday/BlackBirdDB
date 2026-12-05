import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { MIGRATIONS, migrate, openStore, SCHEMA_VERSION } from "../src/core/store.ts";

const BRAIN_POLICY_TABLES = [
  "experience_brain_meta",
  "experience_brain_policies",
  "experience_brain_policy_history",
  "experience_brain_recommendations",
  "experience_brain_outcomes",
  "experience_brain_policy_training",
  "experience_brain_decision_traces",
] as const;

function tempStore(t: { after: (fn: () => void) => void }, label: string) {
  const dir = mkdtempSync(join(tmpdir(), `bbdb-v12-${label}-`));
  const store = openStore({ path: join(dir, "blackbird.db"), schemaCheck: "skip" });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });
  return store;
}

function buildV11(db: ReturnType<typeof openStore>["db"]): void {
  db.exec("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
  for (const migration of MIGRATIONS.filter((item) => item.version <= 11)) {
    db.exec("BEGIN IMMEDIATE");
    try {
      migration.up(db);
      db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(migration.version, "v11-fixture");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}

function schemaObjects(db: ReturnType<typeof openStore>["db"]): unknown[] {
  return db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all();
}

test("V11 to current creates canonical Brain and collective tables once and preserves existing records", (t) => {
  const store = tempStore(t, "upgrade");
  buildV11(store.db);
  store.db.prepare(`INSERT INTO records(id,kind,project,title,body,status,content_hash,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?)`).run("keep-v11-row", "fact", "migration-test", "Existing row", "Must survive current migrations", "UNPROVEN", "hash-v11", "t1", "t1");
  const beforeCount = Number(store.db.prepare("SELECT COUNT(*) AS n FROM records").get()?.n);
  const versionsBefore = store.db.prepare("SELECT version FROM schema_migrations ORDER BY version").all().map((row) => Number((row as { version: number }).version));
  assert.deepEqual(versionsBefore, Array.from({ length: 11 }, (_, index) => index + 1));

  assert.ok(SCHEMA_VERSION >= 14);
  const first = migrate(store.db);
  assert.deepEqual(first.applied, Array.from({ length: SCHEMA_VERSION - 11 }, (_, index) => index + 12));
  assert.equal(Number(store.db.prepare("SELECT COUNT(*) AS n FROM schema_migrations WHERE version=?").get(SCHEMA_VERSION)?.n), 1);

  for (const table of BRAIN_POLICY_TABLES) {
    assert.ok(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table), table);
  }
  const expectedColumns: Record<string, string[]> = {
    experience_brain_meta: ["key", "value"],
    experience_brain_policies: ["scope", "project", "root_key", "algorithm_version", "policy_version", "weights_json", "stats_json", "checksum", "updated_at", "active"],
    experience_brain_policy_history: ["history_id", "scope", "project", "root_key", "policy_version", "algorithm_version", "weights_json", "stats_json", "checksum", "reason", "outcome_id", "training_refs_json", "created_at"],
    experience_brain_recommendations: ["recommendation_id", "scope", "project", "root_key", "task_id", "plan_id", "strategy", "revision", "feature_json", "created_at", "session_id", "turn_id", "investigation_id", "alternatives_json", "policy_version", "evidence_refs_json", "policy_versions_json"],
    experience_brain_outcomes: ["outcome_id", "dedupe_key", "scope", "project", "root_key", "origin_project", "origin_root_key", "strategy", "outcome", "accepted", "applied", "recommendation_id", "source_evidence_id", "task_id", "plan_id", "source_event_id", "tool_use_id", "source_ref", "evidence_ref", "evidence_kind", "revision", "feature_json", "delta_json", "reason", "occurred_at", "trace_id", "session_id", "turn_id", "investigation_id", "agent_id", "recommended_strategy", "attribution_method", "attribution_confidence", "credit_json", "diagnostic_reasons_json"],
    experience_brain_decision_traces: ["trace_id", "recommendation_id", "scope", "project", "root_key", "session_id", "turn_id", "task_id", "plan_id", "investigation_id", "agent_id", "recommended_strategy", "alternatives_json", "policy_version", "feature_json", "actions_json", "tool_refs_json", "skill_refs_json", "causal_probe_refs_json", "verification_refs_json", "evidence_refs_json", "provenance_json", "revision", "actual_strategy", "attribution_method", "attribution_confidence", "status", "created_at", "updated_at", "policy_versions_json"],
    experience_brain_policy_training: ["history_id", "outcome_id"],
  };
  for (const [table, expected] of Object.entries(expectedColumns)) {
    const actual = store.db.prepare(`PRAGMA table_info(${table})`).all().map((row) => String((row as { name: string }).name));
    assert.deepEqual(actual, expected, `${table} columns`);
  }
  for (const index of ["experience_brain_outcomes_lookup", "experience_brain_outcomes_batch", "experience_brain_recommendations_lookup", "experience_brain_traces_lookup", "experience_brain_traces_task", "experience_brain_traces_session", "experience_brain_outcomes_source_ref", "experience_brain_outcomes_trace"]) {
    assert.ok(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?").get(index), index);
  }
  assert.deepEqual((store.db.prepare("SELECT key,value FROM experience_brain_meta ORDER BY key").all() as Array<{ key: string; value: string }>).map((row) => ({ key: String(row.key), value: String(row.value) })), [
    { key: "algorithm_version", value: "v2-contextual-batched-linear" },
    { key: "collective_schema_version", value: "1" },
    { key: "schema_version", value: "6" },
  ]);
  assert.equal(Number(store.db.prepare("SELECT COUNT(*) AS n FROM records").get()?.n), beforeCount);
  const preserved = store.db.prepare("SELECT id,content_hash FROM records WHERE id=?").get("keep-v11-row") as { id: string; content_hash: string };
  assert.deepEqual({ id: String(preserved.id), content_hash: String(preserved.content_hash) }, { id: "keep-v11-row", content_hash: "hash-v11" });

  const afterFirst = schemaObjects(store.db);
  const second = migrate(store.db);
  assert.deepEqual(second.applied, []);
  assert.deepEqual(second.alreadyApplied, Array.from({ length: SCHEMA_VERSION }, (_, index) => index + 1));
  assert.deepEqual(schemaObjects(store.db), afterFirst, "repeated migration must not change schema objects");
  assert.equal(Number(store.db.prepare("SELECT COUNT(*) AS n FROM records").get()?.n), beforeCount);
});

test("fresh databases migrate through the current schema", (t) => {
  const store = tempStore(t, "fresh");
  const result = migrate(store.db);
  assert.deepEqual(result.applied, Array.from({ length: SCHEMA_VERSION }, (_, index) => index + 1));
  assert.deepEqual(result.alreadyApplied, []);
  assert.ok(SCHEMA_VERSION >= 14);
  assert.deepEqual(
    store.db.prepare("SELECT version FROM schema_migrations ORDER BY version").all().map((row) => Number((row as { version: number }).version)),
    Array.from({ length: SCHEMA_VERSION }, (_, index) => index + 1),
  );
  for (const table of BRAIN_POLICY_TABLES) {
    assert.ok(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table), table);
  }
  assert.equal(store.db.prepare("PRAGMA quick_check").get()?.quick_check, "ok");
});
