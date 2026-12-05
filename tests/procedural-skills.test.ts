import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

import { refreshCodebaseMap } from "../src/core/codebase-map.ts";
import { addHypothesis, addObservation, addProbe, completeProbe, resolveInvestigation, startInvestigation, updateHypothesis } from "../src/core/causal-investigation.ts";
import { openExperienceStore } from "../src/core/experience.ts";
import {
  deprecateProceduralSkill,
  getProceduralSkill,
  listProceduralSkills,
  observeProceduralSkillExecution,
  proposeProceduralSkill,
  searchProceduralSkills,
  startProceduralSkillExecution,
  verifyProceduralSkill,
} from "../src/core/procedural-skills.ts";

function fixture(label: string) {
  const base = mkdtempSync(join(tmpdir(), `bbdb-procedural-${label}-`));
  const root = join(base, "project");
  const map = join(base, "map");
  const state = join(base, "investigations");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(map, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "procedural-fixture", type: "module" }), "utf8");
  writeFileSync(join(root, "src", "resolver.ts"), "export function parseImport(value: string): string { return value.trim(); }\n", "utf8");
  writeFileSync(join(root, "src", "resolver.test.ts"), "import { test } from 'node:test';\ntest('resolver', () => {});\n", "utf8");
  const previous = process.env.BBDB_CODEBASE_MAP_DIR;
  process.env.BBDB_CODEBASE_MAP_DIR = map;
  assert.equal(refreshCodebaseMap(root, { cacheDir: map, rebuild: true }).status, "PASS");
  const store = openExperienceStore({ path: join(base, "experience.sqlite"), root });
  return { base, root, state, project: basename(root), store, previous, close() { store.close(); if (previous === undefined) delete process.env.BBDB_CODEBASE_MAP_DIR; else process.env.BBDB_CODEBASE_MAP_DIR = previous; rmSync(base, { recursive: true, force: true }); } };
}

test("procedural skills preserve causal evidence, require independent verification, and retrieve bounded procedures", () => {
  const f = fixture("lifecycle");
  try {
    const identity = { project: f.project, root: f.root, session_id: "procedural-session" };
    const taskState = {
      state: {
        format: "blackbird-task-context-v1",
        id: "taskctx_procedural_fixture",
        content_hash: "fixture",
        saved_at: "2026-10-28T00:00:00.000Z",
        project: f.project,
        root: f.root,
        session_id: identity.session_id,
        objective: "Investigate resolver import graph regression",
        acceptance_criteria: ["resolver test passes"],
        constraints: [],
        confirmed_facts: [],
        hypotheses: [],
        rejected_hypotheses: [],
        completed_actions: [],
        checks: [],
        blockers: [],
        next_action: "Inspect resolver",
        changed_files: [],
        git_revision: "git-revision-from-task-context",
        changed_file_hashes: {},
      },
      freshness: "CURRENT",
      stale_reasons: [],
    } as never;
    startInvestigation({ ...identity, objective: "Investigate resolver import graph regression", acceptance_criteria: ["resolver test passes"], taskState }, { stateDir: f.state });
    const hypothesis = addHypothesis({ ...identity, statement: "The parser drops import edges before graph construction" }, { stateDir: f.state });
    const competing = addHypothesis({ ...identity, statement: "The graph renderer drops an edge after construction" }, { stateDir: f.state });
    const first = addObservation({ ...identity, kind: "test_result", summary: "resolver test fails on an import edge", source: "test:resolver", tool_use_id: "tool-test", files: ["src/resolver.ts"], tests: ["src/resolver.test.ts"], evidence_refs: ["ev:test"] }, { stateDir: f.state });
    const second = addObservation({ ...identity, kind: "code_observation", summary: "parser receives the import token but omits the edge", source: "read:resolver", tool_use_id: "tool-read", files: ["src/resolver.ts"], evidence_refs: ["ev:read"] }, { stateDir: f.state });
    updateHypothesis({ ...identity, hypothesis_id: hypothesis.hypothesis.id, status: "CONFIRMED", supporting_observation_ids: [first.observation.id, second.observation.id], evidence_refs: ["ev:causal"] }, { stateDir: f.state });
    const probe = addProbe({ ...identity, goal: "Inspect parser output before graph construction", hypothesis_ids: [hypothesis.hypothesis.id, competing.hypothesis.id], expected_outcomes: [{ hypothesis_id: hypothesis.hypothesis.id, outcome: "supports", description: "import token is present and edge is missing" }, { hypothesis_id: competing.hypothesis.id, outcome: "contradicts", description: "renderer receives a complete edge" }], required_observations: ["parser output"], tool_hints: ["read", "test"] }, { stateDir: f.state });
    completeProbe({ ...identity, probe_id: probe.probe.id, status: "COMPLETED", result: "Parser output contains the import token and no graph edge", interpretation: "The parser drops the edge", observation_ids: [first.observation.id, second.observation.id], evidence_refs: ["ev:probe"], hypothesis_outcomes: { [hypothesis.hypothesis.id]: "supports" } }, { stateDir: f.state });
    const resolved = resolveInvestigation({ ...identity, status: "RESOLVED", confirmed_hypothesis_id: hypothesis.hypothesis.id, resolution: "Preserve the import edge before graph construction", evidence_refs: ["ev:resolution"] }, { stateDir: f.state });
    assert.equal(resolved.proposal.eligible, true);

    const proposed = proposeProceduralSkill(f.store, { ...identity, state_dir: f.state });
    assert.equal(proposed.status, "CANDIDATE");
    const skill = proposed.skill as Record<string, unknown>;
    assert.equal((skill.status as string), "CANDIDATE");
    assert.equal((skill.evidence as Record<string, unknown>).investigation_id, resolved.state.id);
    assert.equal(((skill.procedure as Record<string, unknown>).steps as unknown[]).length, 1);

    const skillId = String(skill.skill_id);
    const version = Number(skill.version);
    const firstVerify = verifyProceduralSkill(f.store, { ...identity, skill_id: skillId, version, outcome: "PASS", expected_result_confirmed: true, checks: ["resolver test passes"], evidence_refs: ["run-a:test", "run-a:read"], independent_sources: ["run-a"], source_ref: "run-a", now: new Date("2026-10-28T01:00:00.000Z") });
    assert.equal(firstVerify.status, "CANDIDATE");
    const secondVerify = verifyProceduralSkill(f.store, { ...identity, skill_id: skillId, version, outcome: "PASS", expected_result_confirmed: true, checks: ["resolver test passes"], evidence_refs: ["run-b:test", "run-b:read"], independent_sources: ["run-b"], source_ref: "run-b", now: new Date("2026-10-28T02:00:00.000Z") });
    assert.equal(secondVerify.status, "VERIFIED");
    assert.equal((secondVerify.skill as Record<string, unknown>).effective_status, "VERIFIED");

    const search = searchProceduralSkills(f.store, { task: "resolver import graph parser edge", project: f.project, root: f.root, limit: 2 });
    assert.equal(search.status, "OK");
    assert.equal((search.results as unknown[]).length, 1);
    const shown = getProceduralSkill(f.store, { skill_id: skillId, version, project: f.project, root: f.root });
    assert.equal((shown.verifications as unknown[]).length, 2);

    const execution = startProceduralSkillExecution({ ...identity, skill_id: skillId, version, investigation_id: resolved.state.id, first_step: ((skill.procedure as Record<string, unknown>).steps as Array<Record<string, unknown>>)[0] as never, stateDir: f.state });
    assert.equal(execution?.current_step, 0);
    const advanced = observeProceduralSkillExecution({ ...identity, skill_id: skillId, version, tool_name: "test", signals: [{ kind: "test", value: "resolver test passed" }], expected_steps: ((skill.procedure as Record<string, unknown>).steps as never), stateDir: f.state });
    assert.equal(advanced?.status, "COMPLETED");

    const deprecated = deprecateProceduralSkill(f.store, { skill_id: skillId, version, project: f.project, root: f.root, reason: "fixture cleanup" });
    assert.equal((deprecated.skill as Record<string, unknown>).status, "DEPRECATED");
    assert.equal((listProceduralSkills(f.store, { project: f.project, root: f.root }).results as unknown[]).length, 1);
  } finally { f.close(); }
});

