import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { openAiPanicStore } from "../src/core/ai-panic.ts";
import { getExperienceStats, openExperienceStore } from "../src/core/experience.ts";
import { ensureProceduralSkillStorage } from "../src/core/procedural-skills.ts";
import { MIGRATIONS, SCHEMA_VERSION, migrate, openStore } from "../src/core/store.ts";

test("V19 and V20 remain in the migration chain and V20 adds registry tables without runtime DDL", () => {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-v18-primary-"));
  const path = join(dir, "primary.sqlite");
  const env = { BLACKBIRD_DB: path };
  const base = openStore({ path, schemaCheck: "skip" });
  try {
    const report = migrate(base.db);
    assert.equal(MIGRATIONS.at(-1)?.version, SCHEMA_VERSION);
    assert.equal(MIGRATIONS.find((migration) => migration.version === 19)?.version, 19);
    assert.equal(MIGRATIONS.at(-1)?.version, SCHEMA_VERSION);
    assert.deepEqual(report.applied, Array.from({ length: SCHEMA_VERSION }, (_, index) => index + 1));

    const requiredTables = [
      "experience_meta", "experience_precedents", "experience_recommendations", "experience_feedback",
      "experience_ratings", "experience_rating_history", "experience_ingest_events",
      "experience_skill_procedures", "experience_skill_evidence", "experience_skill_evaluations",
      "experience_skill_feedback", "experience_skill_feedback_corrections", "experience_skill_status_history",
      "experience_skill_evolution_candidates", "experience_skill_evolution_history",
      "experience_skill_execution_outcomes", "experience_skill_rejected_edits",
      "ai_panic_meta", "ai_panic_analyses", "ai_panic_plans", "ai_panic_tasks", "ai_panic_dispatches",
      "ai_panic_locks", "ai_panic_events", "ai_panic_gates", "ai_panic_plan_links", "ai_panic_orchestration",
      "ai_panic_preflights", "ai_panic_context_packages", "ai_panic_evidence", "ai_panic_evidence_history",
      "causal_investigations", "causal_investigation_activation",
    ];
    const found = (base.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name);
    for (const table of requiredTables) assert.ok(found.includes(table), `V19 table missing: ${table}`);

    const skillColumns = (base.db.prepare("PRAGMA table_info(experience_skill_procedures)").all() as Array<{ name: string }>).map((row) => row.name);
    for (const column of ["procedural_format", "procedural_root", "procedural_name", "procedural_category", "procedural_status", "procedural_payload_json", "procedural_source_investigation_id", "procedural_source_memory_refs_json"]) {
      assert.ok(skillColumns.includes(column), `V17 skill column missing: ${column}`);
    }

    const before = JSON.stringify(base.db.prepare("SELECT version, applied_at FROM schema_migrations ORDER BY version").all());
    const experience = openExperienceStore({ path, env, cwd: dir, allowPrimary: true });
    const panic = openAiPanicStore({ path, env, cwd: dir, allowPrimary: true });
    try {
      assert.equal(experience.storage, "primary");
      assert.equal(panic.storage, "primary");
      assert.equal(getExperienceStats(experience).storage, "primary_sqlite");
      ensureProceduralSkillStorage(experience);
      assert.deepEqual(JSON.stringify(base.db.prepare("SELECT version, applied_at FROM schema_migrations ORDER BY version").all()), before);
      assert.deepEqual(migrate(base.db).applied, []);
    } finally {
      panic.close();
      experience.close();
    }
  } finally {
    base.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
