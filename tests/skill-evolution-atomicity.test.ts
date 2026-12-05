import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

import { refreshCodebaseMap } from "../src/core/codebase-map.ts";
import { currentCodebaseMapIdentity } from "../src/core/context-compiler.ts";
import { openExperienceStore } from "../src/core/experience.ts";
import { ensureProceduralSkillStorage, evolveProceduralSkill, recordSkillExecutionOutcome, rollbackProceduralSkillVersion } from "../src/core/procedural-skills.ts";

const EXPERIENCE_MODULE = pathToFileURL(resolve("src/core/experience.ts")).href;
const PROCEDURAL_MODULE = pathToFileURL(resolve("src/core/procedural-skills.ts")).href;
const CHILD_SOURCE = `
import { existsSync, writeFileSync } from "node:fs";
import { openExperienceStore } from ${JSON.stringify(EXPERIENCE_MODULE)};
import { ensureProceduralSkillStorage, evolveProceduralSkill, recordSkillExecutionOutcome, rollbackProceduralSkillVersion } from ${JSON.stringify(PROCEDURAL_MODULE)};
const [mode, dbPath, root, inputJson, readyPath, goPath] = process.argv.slice(2);
writeFileSync(readyPath, "ready");
const wait = new Int32Array(new SharedArrayBuffer(4));
while (!existsSync(goPath)) Atomics.wait(wait, 0, 0, 10);
const store = openExperienceStore({ path: dbPath, root });
try {
  ensureProceduralSkillStorage(store);
  const input = JSON.parse(inputJson);
  const result = mode === "record" ? recordSkillExecutionOutcome(store, input) : mode === "evolve" ? evolveProceduralSkill(store, input) : rollbackProceduralSkillVersion(store, input);
  process.stdout.write(JSON.stringify(result));
} catch (error) {
  process.stderr.write(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
} finally {
  store.close();
}
`;

function fixture(label: string) {
  const base = mkdtempSync(join(tmpdir(), `bbdb-skill-atomicity-${label}-`));
  const root = join(base, "project");
  const map = join(base, "map");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(map, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "skill-atomicity", type: "module" }), "utf8");
  writeFileSync(join(root, "src", "resolver.ts"), "export function parse(value: string): string { return value.trim(); }\n", "utf8");
  const previous = process.env.BBDB_CODEBASE_MAP_DIR;
  process.env.BBDB_CODEBASE_MAP_DIR = map;
  assert.equal(refreshCodebaseMap(root, { cacheDir: map, rebuild: true }).status, "PASS");
  const store = openExperienceStore({ path: join(base, "experience.sqlite"), root });
  ensureProceduralSkillStorage(store);
  const identity = currentCodebaseMapIdentity(root);
  const skillId = `pskill_${"a".repeat(24)}`;
  const payload = {
    format: "blackbird-procedural-skill-v1", format_version: 1,
    identity: { skill_id: skillId, name: "Resolver recovery", description: "Recover parser state", category: "resolver" },
    applicability: { task_type: ["resolver"], signals: ["resolver", "parser"], related_errors: ["missing-parser-state"], files: ["src/resolver.ts"], symbols: ["parse"], tests: [], preconditions: ["Verify project scope."], forbidden: ["Do not bypass verification."], required_tools: ["read"], project: basename(root), root_key: identity.root_key, map_revision: identity.revision },
    inputs: { required: ["parser state"], state: ["current task"], configuration: [], checks_before_start: ["Verify project scope"] },
    procedure: { steps: [{ id: "step-1", position: 1, goal: "Inspect parser state", action: "Inspect parser state", tool_hints: ["read"], inputs: [], expected_observation: "parser state is available", success_criteria: ["state observed"], failure_signals: ["missing-parser-state"], failure_branch: "Pause and investigate.", evidence_refs: ["ev-base"] }], expected_results: ["parser state is available"], completion_criteria: ["resolver check passes"], verification_checks: ["resolver check passes"] },
    recovery: { known_failures: [], alternatives: [], stop_conditions: ["Stop when scope is stale."], rollback: [], refuse_when: ["Required tools are unavailable"] },
    evidence: { investigation_id: "investigation-base", observation_ids: [], probe_ids: [], causal_link_ids: [], memory_refs: [], source_refs: ["ev-base"], revision: identity.revision, counterevidence: [] }, unresolved_questions: [],
  };
  store.db.prepare(`INSERT INTO experience_skill_procedures(
    skill_id,version,project,root_key,procedure_kind,task_class,status,trigger_tokens_json,preconditions_json,steps_json,
    expected_results_json,stop_signals_json,expected_checks_json,constraints_json,source_refs_json,build_task_ids_json,
    build_fingerprints_json,map_revision,confidence_json,evaluation_json,status_reason,supersedes_version,verified_at,created_at,updated_at,
    procedural_format,procedural_root,procedural_name,procedural_category,procedural_status,procedural_payload_json,
    procedural_source_investigation_id,procedural_source_memory_refs_json
  ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    skillId, 1, basename(root), identity.root_key, "ATOMIC", "resolver", "VERIFIED", JSON.stringify(["resolver", "parser"]), JSON.stringify(payload.applicability.preconditions), JSON.stringify(payload.procedure.steps),
    JSON.stringify(payload.procedure.expected_results), JSON.stringify(payload.recovery.stop_conditions), JSON.stringify(payload.procedure.verification_checks), JSON.stringify(payload.recovery.refuse_when), JSON.stringify(["ev-base"]), "[]", "[]", identity.revision,
    JSON.stringify({ independent_sources: 2 }), JSON.stringify({ status: "PASS", promotion_eligible: true }), "fixture verified", null, new Date("2026-10-28T00:00:00.000Z").toISOString(), new Date("2026-10-28T00:00:00.000Z").toISOString(), new Date("2026-10-28T00:00:00.000Z").toISOString(),
    "blackbird-procedural-skill-v1", root, "Resolver recovery", "resolver", "VERIFIED", JSON.stringify(payload), "investigation-base", "[]",
  );
  return {
    base, root, map, dbPath: join(base, "experience.sqlite"), store, skillId, project: basename(root), revision: identity.revision,
    identity: { project: basename(root), root, session_id: "atomicity-session", investigation_id: "investigation-run", revision: identity.revision },
    close() { store.close(); if (previous === undefined) delete process.env.BBDB_CODEBASE_MAP_DIR; else process.env.BBDB_CODEBASE_MAP_DIR = previous; rmSync(base, { recursive: true, force: true }); },
  };
}

async function runChildren(mode: "record" | "evolve" | "rollback", f: ReturnType<typeof fixture>, input: Record<string, unknown>): Promise<Array<{ status: number | null; result?: Record<string, unknown>; stderr: string }>> {
  const script = join(f.base, "child.mjs");
  writeFileSync(script, CHILD_SOURCE, "utf8");
  const barrier = join(f.base, "barrier");
  const children = ["a", "b"].map((id) => {
    const child = spawn(process.execPath, [script, mode, f.dbPath, f.root, JSON.stringify(input), `${barrier}.${id}.ready`, `${barrier}.go`], { cwd: resolve("."), env: { ...process.env, BBDB_CODEBASE_MAP_DIR: f.map }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    return new Promise<{ status: number | null; result?: Record<string, unknown>; stderr: string }>((resolveResult, reject) => {
      let stdout = ""; let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += String(chunk); });
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      child.once("error", reject);
      child.once("close", (status) => resolveResult({ status, result: stdout === "" ? undefined : JSON.parse(stdout) as Record<string, unknown>, stderr }));
    });
  });
  const deadline = Date.now() + 10_000;
  while (!(existsSync(`${barrier}.a.ready`) && existsSync(`${barrier}.b.ready`))) {
    if (Date.now() > deadline) throw new Error("child readiness timeout");
    await new Promise((resolveResult) => setTimeout(resolveResult, 10));
  }
  writeFileSync(`${barrier}.go`, "go");
  return Promise.all(children);
}

test("execution outcome dedupe is atomic across real child processes", async () => {
  const f = fixture("outcome");
  try {
    const input = { ...f.identity, skill_id: f.skillId, version: 1, outcome: "FAIL", source_kind: "execution_bridge", source_ref: "race-source", task_id: "race-task", run_id: "race-run", step_id: "step-1", step_position: 1, error_signature: "missing-parser-state", step_effect: "BLOCKED", evidence_refs: ["race-evidence"] };
    const results = await runChildren("record", f, input);
    assert.deepEqual(results.map((item) => item.status), [0, 0], JSON.stringify(results));
    assert.deepEqual(results.map((item) => item.result?.status).sort(), ["DUPLICATE", "RECORDED"]);
    assert.equal((f.store.db.prepare("SELECT COUNT(*) AS n FROM experience_skill_execution_outcomes WHERE dedupe_key IS NOT NULL").get() as { n: number }).n, 1);
  } finally { f.close(); }
});

test("evolution fingerprint and next version are atomic across real child processes", async () => {
  const f = fixture("evolution");
  try {
    for (const [index, run] of ["run-a", "run-b", "run-c"].entries()) {
      const evidence = `ev-${index}`; const task = `task-${run}`;
      f.store.db.prepare(`INSERT INTO experience_skill_evidence(skill_id,version,evidence_id,evidence_role,project,root_key,task_id,run_id,outcome,provenance_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(
        f.skillId, 1, evidence, "BUILD", f.project, currentCodebaseMapIdentity(f.root).root_key, task, run, "FAIL", JSON.stringify({ evidence_level: "independently_observed", source_ref: run, skill_id: f.skillId, version: 1, session_id: f.identity.session_id, investigation_id: f.identity.investigation_id, task_id: task, run_id: run, revision: f.revision, step_id: "step-1", step_position: 1 }), new Date().toISOString(),
      );
      recordSkillExecutionOutcome(f.store, { ...f.identity, skill_id: f.skillId, version: 1, outcome: "FAIL", source_kind: "execution_bridge", source_ref: run, task_id: task, run_id: run, step_id: "step-1", step_position: 1, error_signature: "missing-parser-state", workaround: "refresh parser state", step_effect: "BLOCKED", evidence_refs: [evidence] });
    }
    const results = await runChildren("evolve", f, { ...f.identity, skill_id: f.skillId, version: 1 });
    assert.deepEqual(results.map((item) => item.status), [0, 0], JSON.stringify(results));
    assert.deepEqual(results.map((item) => item.result?.status).sort(), ["DUPLICATE", "PROPOSED"]);
    assert.equal((f.store.db.prepare("SELECT COUNT(*) AS n FROM experience_skill_evolution_candidates WHERE fingerprint IS NOT NULL").get() as { n: number }).n, 1);
    assert.equal((f.store.db.prepare("SELECT COUNT(*) AS n FROM experience_skill_procedures WHERE skill_id=? AND version=2").get(f.skillId) as { n: number }).n, 1);
  } finally { f.close(); }
});

test("evolution abort dedupe is atomic across real child processes", async () => {
  const f = fixture("abort");
  try {
    const results = await runChildren("evolve", f, { ...f.identity, skill_id: f.skillId, version: 1 });
    assert.deepEqual(results.map((item) => item.status), [0, 0], JSON.stringify(results));
    assert.deepEqual(results.map((item) => item.result?.status).sort(), ["ABORTED", "DUPLICATE"]);
    assert.equal((f.store.db.prepare("SELECT COUNT(*) AS n FROM experience_skill_evolution_candidates WHERE fingerprint IS NOT NULL").get() as { n: number }).n, 1);
  } finally { f.close(); }
});

test("rollback fingerprint and next version are atomic across real child processes", async () => {
  const f = fixture("rollback");
  try {
    const row = f.store.db.prepare("SELECT * FROM experience_skill_procedures WHERE skill_id=? AND version=1").get(f.skillId) as Record<string, unknown>;
    const columns = f.store.db.prepare("PRAGMA table_info(experience_skill_procedures)").all() as Array<{ name: string }>;
    const names = columns.map((column) => column.name);
    const values = names.map((name) => name === "version" ? 2 : name === "status" || name === "procedural_status" ? "VERIFIED" : name === "supersedes_version" ? 1 : row[name]);
    f.store.db.prepare(`INSERT INTO experience_skill_procedures(${names.join(",")}) VALUES(${names.map(() => "?").join(",")})`).run(...values);
    f.store.db.prepare("UPDATE experience_skill_procedures SET status='SUPERSEDED',procedural_status='SUPERSEDED' WHERE skill_id=? AND version=1").run(f.skillId);
    const results = await runChildren("rollback", f, { ...f.identity, skill_id: f.skillId, target_version: 1, reason: "rollback race" });
    assert.deepEqual(results.map((item) => item.status), [0, 0], JSON.stringify(results));
    assert.deepEqual(results.map((item) => item.result?.status).sort(), ["DUPLICATE", "PROPOSED"]);
    assert.equal((f.store.db.prepare("SELECT COUNT(*) AS n FROM experience_skill_evolution_candidates WHERE fingerprint IS NOT NULL").get() as { n: number }).n, 1);
    assert.equal((f.store.db.prepare("SELECT COUNT(*) AS n FROM experience_skill_procedures WHERE skill_id=? AND version=3").get(f.skillId) as { n: number }).n, 1);
  } finally { f.close(); }
});
