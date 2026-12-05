import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

import { loadTaskContext, saveTaskContext, type TaskContextInput } from "../src/core/task-context.ts";

function fixture(label: string, git = false) {
  const directory = mkdtempSync(join(tmpdir(), `bbdb-task-recovery-${label}-`));
  const root = join(directory, "project");
  const stateDir = join(directory, "state");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "procedure.ts"), "export const step = \"inspect\";\n", "utf8");
  if (git) {
    execFileSync("git", ["init", "-q"], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["add", "."], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["-c", "user.email=bbdb-fixture@example.invalid", "-c", "user.name=BBDB Fixture", "commit", "-qm", "initial"], { cwd: root, stdio: "ignore" });
  }
  const input: TaskContextInput = {
    project: `task-recovery-${basename(root)}`,
    root,
    session_id: "recovery-session",
    objective: "Resume a partially completed procedural task.",
    acceptance_criteria: ["The procedure can resume from its saved step."],
    constraints: ["Keep recovery bounded to the original project and session."],
    confirmed_facts: [{ text: "The procedure file exists.", sources: ["file:src/procedure.ts"] }],
    hypotheses: [{ text: "The next step remains safe to retry.", status: "UNPROVEN" }],
    rejected_hypotheses: [],
    completed_actions: [{ text: "Inspected the procedure entry point.", source: "tool:read" }],
    checks: [{ command: "procedure fixture check", result: "entry point present", status: "PROVEN", source: "test:fixture" }],
    blockers: ["A prior provider attempt returned transient HTTP 503."],
    next_action: "Resume the bounded procedure at its next step.",
    changed_files: ["src/procedure.ts"],
    branch: "recovery-fixture",
    investigation_id: "investigation_partial_procedure",
    active_procedural_skills: [{ skill_id: "skill_fixture_procedure", version: 3 }],
  };
  return { directory, root, stateDir, input };
}

function assertRecovered(value: ReturnType<typeof loadTaskContext>, input: TaskContextInput) {
  assert.ok(value);
  assert.equal(value.state.project, input.project);
  assert.equal(value.state.root, input.root);
  assert.equal(value.state.session_id, input.session_id);
  assert.equal(value.state.investigation_id, input.investigation_id);
  assert.deepEqual(value.state.active_procedural_skills, input.active_procedural_skills);
  assert.deepEqual(value.state.completed_actions, input.completed_actions);
  assert.equal(value.state.next_action, input.next_action);
  return value;
}

test("bounded task recovery preserves partial procedure state across unverified and stale loads", () => {
  const unverified = fixture("unverified");
  const versioned = fixture("versioned", true);
  try {
    saveTaskContext(unverified.input, { stateDir: unverified.stateDir });
    const unverifiedLoad = assertRecovered(loadTaskContext({ project: unverified.input.project, root: unverified.root, session_id: unverified.input.session_id }, { stateDir: unverified.stateDir }), unverified.input);
    assert.equal(unverifiedLoad.freshness, "UNVERIFIED");
    assert.ok(unverifiedLoad.stale_reasons.includes("git_revision_unavailable"));

    writeFileSync(join(unverified.root, "src", "procedure.ts"), "export const step = \"resume\";\n", "utf8");
    const fileStale = assertRecovered(loadTaskContext({ project: unverified.input.project, root: unverified.root, session_id: unverified.input.session_id }, { stateDir: unverified.stateDir }), unverified.input);
    assert.equal(fileStale.freshness, "STALE");
    assert.ok(fileStale.stale_reasons.some((reason) => reason.startsWith("changed_file_modified:")));

    saveTaskContext(versioned.input, { stateDir: versioned.stateDir });
    writeFileSync(join(versioned.root, "src", "procedure.ts"), "export const step = \"committed-resume\";\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: versioned.root, stdio: "ignore" });
    execFileSync("git", ["-c", "user.email=bbdb-fixture@example.invalid", "-c", "user.name=BBDB Fixture", "commit", "-qm", "revision-change"], { cwd: versioned.root, stdio: "ignore" });
    const revisionStale = assertRecovered(loadTaskContext({ project: versioned.input.project, root: versioned.root, session_id: versioned.input.session_id }, { stateDir: versioned.stateDir }), versioned.input);
    assert.equal(revisionStale.freshness, "STALE");
    assert.ok(revisionStale.stale_reasons.includes("git_revision_changed"));

    assert.equal(loadTaskContext({ project: "foreign-project", root: versioned.root, session_id: versioned.input.session_id }, { stateDir: versioned.stateDir }), null);
    assert.equal(loadTaskContext({ project: versioned.input.project, root: versioned.root, session_id: "foreign-session" }, { stateDir: versioned.stateDir }), null);
  } finally {
    rmSync(unverified.directory, { recursive: true, force: true });
    rmSync(versioned.directory, { recursive: true, force: true });
  }
});
