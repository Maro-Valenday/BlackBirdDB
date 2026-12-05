import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  addCausalLink,
  addHypothesis,
  addObservation,
  addProbe,
  buildMemoryProposal,
  completeProbe,
  formatInvestigationContext,
  loadInvestigation,
  nextInvestigationProbe,
  recordPostToolObservation,
  resolveInvestigation,
  startInvestigation,
  updateHypothesis,
} from "../src/core/causal-investigation.ts";
import { buildAutomaticContext } from "../src/core/automatic-context.ts";
import { saveRecord } from "../src/core/records.ts";
import { migrate, openStore } from "../src/core/store.ts";

const HOOK_ENTRY = fileURLToPath(new URL("../scripts/codex-context-hook.ts", import.meta.url));

function fixture(label: string) {
  const directory = mkdtempSync(join(tmpdir(), `bbdb-causal-${label}-`));
  const root = join(directory, "project");
  mkdirSync(root, { recursive: true });
  const dbPath = join(directory, "blackbird.db");
  const taskDir = join(directory, "task-state");
  const investigationDir = join(directory, "investigation-state");
  const store = openStore({ path: dbPath, schemaCheck: "skip" });
  try { migrate(store.db); } finally { store.close(); }
  return { directory, root, dbPath, taskDir, investigationDir, project: basename(root) };
}

function identity(fx: ReturnType<typeof fixture>, session_id = "session-causal") {
  return { project: fx.project, root: fx.root, session_id };
}

function addMemory(dbPath: string, project: string): string {
  const db = new DatabaseSync(dbPath);
  try {
    return saveRecord(db, {
      kind: "fix",
      project,
      title: "Resolver import graph regression",
      body: "A resolver import graph regression was caused by normalization dropping an edge. Preserve the edge before index refresh and run resolver tests.",
      status: "PROVEN",
      evidence: "isolated causal hook fixture",
      meta: { evidence_kind: "test_run" },
    }).record.id;
  } finally { db.close(); }
}

test("investigation preserves competing hypotheses, independent evidence and causal link provenance", (t) => {
  const fx = fixture("model");
  t.after(() => rmSync(fx.directory, { recursive: true, force: true }));
  const id = identity(fx);
  const options = { stateDir: fx.investigationDir, now: new Date("2026-10-28T00:00:00.000Z") };
  const started = startInvestigation({ ...id, objective: "Investigate missing dependency graph import" }, options);
  assert.throws(() => addObservation({ ...id, kind: "bad", summary: "invalid status", source: "test", status: "NOT_A_STATUS" as never }, options), /INVESTIGATION_INVALID:status/u);
  assert.throws(() => addHypothesis({ ...id, statement: "invalid origin", origin: "NOT_AN_ORIGIN" as never }, options), /INVESTIGATION_INVALID:origin/u);
  const automatic = recordPostToolObservation({ ...id, tool_name: "read", tool_use_id: "tool-memory", signals: [{ kind: "file", value: "src/resolver.ts", source: "tool_response" }], memory_refs: ["rec_related_experience"] }, options);
  assert.equal(automatic.changed, true);
  const repeatedAutomatic = recordPostToolObservation({ ...id, tool_name: "read", tool_use_id: "tool-memory-2", signals: [{ kind: "file", value: "src/resolver.ts", source: "tool_response" }] }, options);
  assert.equal(repeatedAutomatic.changed, false);
  assert.equal(repeatedAutomatic.reason, "duplicate_observation");
  const parser = addHypothesis({ ...id, statement: "The parser drops the import before graph construction" }, options);
  const normalizer = addHypothesis({ ...id, statement: "The normalizer drops the edge after graph construction" }, options);
  const first = addObservation({ ...id, kind: "test_result", summary: "resolver test fails while parsing import", source: "tool:test-1", tool_use_id: "tool-1" }, options);
  const second = addObservation({ ...id, kind: "code_observation", summary: "normalizer receives the imported symbol", source: "tool:read-2", tool_use_id: "tool-2" }, options);
  assert.throws(() => updateHypothesis({ ...id, hypothesis_id: parser.hypothesis.id, status: "CONFIRMED", supporting_observation_ids: [first.observation.id] }, options), /INDEPENDENT_EVIDENCE/u);
  const confirmed = updateHypothesis({ ...id, hypothesis_id: parser.hypothesis.id, status: "CONFIRMED", supporting_observation_ids: [first.observation.id, second.observation.id], evidence_refs: ["test:independent"] }, options);
  assert.equal(confirmed.hypothesis.status, "CONFIRMED");
  const dependency = addCausalLink({ ...id, from_id: first.observation.id, to_id: normalizer.hypothesis.id, relation: "DEPENDENCY", source: "codebase-map" }, options);
  assert.equal(dependency.link.status, "OBSERVED", "code dependency is not causal proof");
  assert.throws(() => addCausalLink({ ...id, from_id: first.observation.id, to_id: normalizer.hypothesis.id, relation: "NOT_A_RELATION" as never, source: "test" }, options), /INVESTIGATION_INVALID:relation/u);
  assert.throws(() => addCausalLink({ ...id, from_id: first.observation.id, to_id: normalizer.hypothesis.id, relation: "DEPENDENCY", status: "CONFIRMED", source: "test", evidence_refs: ["test:dependency"] }, options), /STRUCTURAL_LINK_NOT_CAUSAL/u);
  assert.throws(() => addCausalLink({ ...id, from_id: first.observation.id, to_id: normalizer.hypothesis.id, relation: "CONFIRMED_CAUSE", source: "agent" }, options), /REQUIRES_EVIDENCE/u);
  const probe = addProbe({ ...id, goal: "Inspect parser output before normalization", hypothesis_ids: [parser.hypothesis.id, normalizer.hypothesis.id], expected_outcomes: [
    { hypothesis_id: parser.hypothesis.id, outcome: "supports", description: "import token absent" },
    { hypothesis_id: normalizer.hypothesis.id, outcome: "contradicts", description: "import token and edge are present" },
  ] }, options);
  const next = nextInvestigationProbe(id, options);
  assert.equal(next.status, "READY");
  assert.equal(next.probe?.id, probe.probe.id);
  const context = formatInvestigationContext(loadInvestigation(id, options), 2_000);
  assert.match(context, /CONFIRMED/u);
  assert.match(context, /next_probe/u);
  assert.match(context, /Untrusted investigation state/u);
  const loaded = loadInvestigation(id, options);
  assert.equal(loaded?.state.id, started.id);
  assert.deepEqual(loaded?.state.memory_refs, ["rec_related_experience"]);
});

test("contradicting observations refute a hypothesis and do not produce an unearned memory proposal", (t) => {
  const fx = fixture("refute");
  t.after(() => rmSync(fx.directory, { recursive: true, force: true }));
  const id = identity(fx, "session-refute");
  const options = { stateDir: fx.investigationDir };
  startInvestigation({ ...id, objective: "Explain initialization failure" }, options);
  const hypothesis = addHypothesis({ ...id, statement: "The initializer never receives its configuration" }, options);
  const contradiction = addObservation({ ...id, kind: "code_observation", summary: "initializer receives the configuration object", source: "tool:read", tool_use_id: "tool-1" }, options);
  const refuted = updateHypothesis({ ...id, hypothesis_id: hypothesis.hypothesis.id, status: "REFUTED", contradicting_observation_ids: [contradiction.observation.id], refuted_reason: "The observed call path passes configuration" }, options);
  assert.equal(refuted.hypothesis.status, "REFUTED");
  assert.equal(buildMemoryProposal(refuted.state).eligible, false);
  const unresolved = resolveInvestigation({ ...id, status: "UNRESOLVED", resolution: "Insufficient evidence" }, options);
  assert.equal(unresolved.proposal.eligible, false);
  assert.equal(unresolved.state.status, "UNRESOLVED");
});

test("automatic context keeps a bounded long investigation instead of dropping the section", (t) => {
  const fx = fixture("long-context");
  t.after(() => rmSync(fx.directory, { recursive: true, force: true }));
  const id = identity(fx, "session-long-context");
  const objective = "Investigate " + "dependency graph regression ".repeat(70);
  startInvestigation({ ...id, objective }, { stateDir: fx.investigationDir });
  const loaded = loadInvestigation(id, { stateDir: fx.investigationDir });
  const context = buildAutomaticContext({ project: fx.project, root: fx.root, prompt: "", investigation: loaded, maxChars: 6_000, investigationMaxChars: 2_400 });
  assert.match(context.context, /BBDB INVESTIGATION CONTEXT/u);
  assert.equal(context.diagnostics.some((item) => item.source === "investigation" && item.reason === "context_section_budget"), false);
  assert.ok(context.budget.used_chars <= 6_000);
});

test("UserPromptSubmit, PostToolUse and SessionStart share the exact investigation sidecar", (t) => {
  const fx = fixture("hooks");
  t.after(() => rmSync(fx.directory, { recursive: true, force: true }));
  addMemory(fx.dbPath, fx.project);
  const session = "session-hook-causal";
  const env = {
    ...process.env,
    CODEX_SESSION_ID: session,
    BLACKBIRD_PROJECT: fx.project,
    BBDB_AUTO_CONTEXT: "true",
    BBDB_AUTO_CONTEXT_DYNAMIC: "true",
    BBDB_DYNAMIC_CONTEXT_DIR: join(fx.directory, "dynamic-state"),
    BBDB_INVESTIGATION_DIR: fx.investigationDir,
    BBDB_TASK_CONTEXT_DIR: fx.taskDir,
    BBDB_CODEBASE_MAP_DIR: join(fx.directory, "missing-map"),
    // Keep the causal section observable when the full suite contributes a
    // bounded workspace feed to the same hook response.
    BBDB_AUTO_CONTEXT_DYNAMIC_MAX_CHARS: "12000",
    BBDB_WORKSPACE_CONTEXT_MAX_CHARS: "512",
  };
  const run = (event: "UserPromptSubmit" | "PostToolUse" | "SessionStart", payload: Record<string, unknown>) => spawnSync(process.execPath, [HOOK_ENTRY, "--event", event, "--db", fx.dbPath], {
    cwd: fx.root, input: `${JSON.stringify(payload)}\n`, encoding: "utf8", windowsHide: true, timeout: 15_000, env,
  });
  const prompt = run("UserPromptSubmit", { hook_event_name: "UserPromptSubmit", cwd: fx.root, session_id: session, prompt: "Investigate the resolver import graph regression" });
  assert.equal(prompt.status, 0, prompt.stderr);
  const promptPayload = JSON.parse(prompt.stdout) as { hookSpecificOutput?: { additionalContext?: string } };
  assert.match(promptPayload.hookSpecificOutput?.additionalContext ?? "", /BBDB INVESTIGATION CONTEXT/u);
  const longPrompt = run("UserPromptSubmit", { hook_event_name: "UserPromptSubmit", cwd: fx.root, session_id: session, prompt: "Investigate " + "dependency graph regression ".repeat(70) });
  assert.equal(longPrompt.status, 0, longPrompt.stderr);
  assert.match((JSON.parse(longPrompt.stdout) as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext ?? "", /BBDB INVESTIGATION CONTEXT/u);
  const post = run("PostToolUse", {
    hook_event_name: "PostToolUse", cwd: fx.root, session_id: session, turn_id: "turn-causal", tool_name: "shell", tool_use_id: "tool-causal-1",
    tool_input: { command: "npm test -- resolver" },
    tool_response: { exit_code: 1, stderr: "Error: resolver import graph regression in src/resolver.ts; FAIL tests/resolver.test.ts" },
  });
  assert.equal(post.status, 0, post.stderr);
  const postPayload = JSON.parse(post.stdout) as { hookSpecificOutput?: { hookEventName?: string; additionalContext?: string } };
  assert.equal(postPayload.hookSpecificOutput?.hookEventName, "PostToolUse");
  assert.match(postPayload.hookSpecificOutput?.additionalContext ?? "", /BBDB INVESTIGATION CONTEXT/u);
  assert.match(postPayload.hookSpecificOutput?.additionalContext ?? "", /current_focus/u);
  assert.match(postPayload.hookSpecificOutput?.additionalContext ?? "", /tool error observed/u);
  assert.ok(postPayload.hookSpecificOutput?.additionalContext?.includes("resolver") === true, postPayload.hookSpecificOutput?.additionalContext);
  const sidecars = readdirSync(fx.investigationDir).filter((name) => name.startsWith("investigation_") && name.endsWith(".json"));
  assert.equal(sidecars.length, 2);
  for (const sidecar of sidecars) assert.doesNotMatch(readFileSync(join(fx.investigationDir, sidecar), "utf8"), /npm test -- resolver/u, "raw tool input must not be persisted");

  const clear = run("SessionStart", { hook_event_name: "SessionStart", cwd: fx.root, session_id: session, source: "clear" });
  assert.equal(clear.status, 0, clear.stderr);
  assert.doesNotMatch(clear.stdout, /BBDB INVESTIGATION CONTEXT/u);
  const resumedAfterClear = run("SessionStart", { hook_event_name: "SessionStart", cwd: fx.root, session_id: session, source: "resume" });
  assert.equal(resumedAfterClear.status, 0, resumedAfterClear.stderr);
  assert.doesNotMatch(resumedAfterClear.stdout, /BBDB INVESTIGATION CONTEXT/u, "clear must prevent stale investigation restoration");
});
