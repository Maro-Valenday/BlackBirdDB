import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { BaeMemoryBridge, BaeMemoryOutbox } from "../src/core/bae-memory-outbox.ts";
import { publishProceduralSkillOutcomeMemory, reconcileProceduralSkillOutcomes } from "../src/core/procedural-memory-exchange.ts";
import { sha256Hex } from "../src/core/text.ts";
import type { ExperienceStore } from "../src/core/experience.ts";

function rootKey(root: string): string {
  return `root_${sha256Hex(root.replace(/\\/g, "/").replace(/\/+$/u, "").toLowerCase()).slice(0, 32)}`;
}

function experienceFixture(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE experience_skill_execution_outcomes (
    execution_id TEXT PRIMARY KEY, skill_id TEXT NOT NULL, version INTEGER NOT NULL,
    project TEXT NOT NULL, root_key TEXT NOT NULL, session_id TEXT, investigation_id TEXT,
    task_id TEXT, run_id TEXT, revision TEXT, step_id TEXT, step_position INTEGER,
    outcome TEXT NOT NULL, expected_result_confirmed INTEGER NOT NULL, verification_passed INTEGER NOT NULL,
    safety_relevant INTEGER NOT NULL, step_effect TEXT NOT NULL, error_signature TEXT,
    missing_precondition TEXT, workaround TEXT, source_kind TEXT NOT NULL, source_ref TEXT NOT NULL,
    evidence_refs_json TEXT NOT NULL, provenance_json TEXT NOT NULL, dedupe_key TEXT NOT NULL,
    observed_at TEXT NOT NULL, created_at TEXT NOT NULL
  )`);
  return db;
}

function bridge(db: DatabaseSync, root: string, session = "session-a"): BaeMemoryBridge {
  return new BaeMemoryBridge({
    outbox: new BaeMemoryOutbox(db),
    identity: { project: "procedural-project", root, session },
  });
}

test("procedural PASS and FAIL outcomes publish through the existing bridge with stable ids", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const target = bridge(db, "C:/proc/project");
    const pass = publishProceduralSkillOutcomeMemory(target, {
      status: "RECORDED", execution_id: "sexe_pass", skill_id: "skill_alpha", version: 2,
      outcome: "PASS", evidence_refs: ["evidence:pass"], error_signature: "",
    });
    const fail = publishProceduralSkillOutcomeMemory(target, {
      status: "RECORDED", execution_id: "sexe_fail", skill_id: "skill_alpha", version: 2,
      outcome: "FAIL", evidence_refs: ["evidence:fail"], error_signature: "missing precondition",
    });
    assert.equal(pass.status, "ENQUEUED");
    assert.equal(fail.status, "ENQUEUED");
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM bae_memory_outbox").get() as { n: number }).n, 2);
    assert.equal((db.prepare("SELECT COUNT(DISTINCT idempotency_key) AS n FROM bae_memory_outbox").get() as { n: number }).n, 2);
    const row = db.prepare("SELECT origin_brain,source_version,evidence_refs_json FROM bae_memory_outbox WHERE source_ref=?").get("procedural-skill:sexe_pass") as Record<string, unknown>;
    assert.equal(row.origin_brain, "experience");
    assert.equal(row.source_version, "experience.v1");
    assert.deepEqual(JSON.parse(String(row.evidence_refs_json)), ["evidence:pass"]);
  } finally { db.close(); }
});

test("reconciliation republishes missed rows once across a memory worker restart", () => {
  const directory = mkdtempSync(join(tmpdir(), "bbdb-procedural-exchange-"));
  const memoryPath = join(directory, "memory.sqlite");
  const experience = experienceFixture();
  const root = "C:/proc/project";
  try {
    experience.prepare("INSERT INTO experience_skill_execution_outcomes VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
      "sexe_restart", "skill_alpha", 1, "procedural-project", rootKey(root), "session-a", null,
      "task-a", "run-a", "rev-a", "step-a", 1, "PASS", 1, 1, 0, "SUCCESS", null, null, null,
      "execution_bridge", "run-a", JSON.stringify(["evidence:restart"]), "{}", "dedupe-restart", "2026-11-16T00:00:00.000Z", "2026-11-16T00:00:00.000Z",
    );
    const firstDb = new DatabaseSync(memoryPath);
    const experienceStore = { db: experience } as unknown as ExperienceStore;
    const first = reconcileProceduralSkillOutcomes(experienceStore, bridge(firstDb, root), { project: "procedural-project", root, session: "session-a" });
    assert.equal(first.scanned, 1);
    assert.equal(first.enqueued, 1);
    firstDb.close();

    const secondDb = new DatabaseSync(memoryPath);
    const second = reconcileProceduralSkillOutcomes(experienceStore, bridge(secondDb, root, "session-b"), { project: "procedural-project", root, session: "session-b" });
    assert.equal(second.scanned, 1);
    assert.equal((secondDb.prepare("SELECT COUNT(*) AS n FROM bae_memory_outbox").get() as { n: number }).n, 1);
    secondDb.close();
  } finally { experience.close(); try { rmSync(directory, { recursive: true, force: true }); } catch { /* Windows may release WAL handles after the test process exits. */ } }
});

test("unverified and evidence-free procedural outcomes never enter the exchange", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const target = bridge(db, "C:/proc/project");
    assert.equal(publishProceduralSkillOutcomeMemory(target, { status: "RECORDED", execution_id: "sexe_unknown", skill_id: "skill_alpha", version: 1, outcome: "UNVERIFIED", evidence_refs: ["evidence:unknown"] }).status, "NOT_PUBLISHED");
    assert.equal(publishProceduralSkillOutcomeMemory(target, { status: "RECORDED", execution_id: "sexe_no_evidence", skill_id: "skill_alpha", version: 1, outcome: "PASS", evidence_refs: [] }).status, "NOT_PUBLISHED");
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM bae_memory_outbox").get() as { n: number }).n, 0);
  } finally { db.close(); }
});
