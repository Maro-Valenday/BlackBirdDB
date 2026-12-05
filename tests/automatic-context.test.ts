import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { codexHookOutput, parseCodexHookInput, runCodexContextHook } from "../src/codex/automatic-context-hook.ts";
import { buildAutomaticContext, buildSessionStartContext, taskContextQuery } from "../src/core/automatic-context.ts";
import { findCodebaseSymbol, refreshCodebaseMap } from "../src/core/codebase-map.ts";
import { loadDynamicActivationState, rememberDynamicFocus } from "../src/core/dynamic-context-activation.ts";
import { openExperienceStore, searchExperience } from "../src/core/experience.ts";
import { saveErrorMemory } from "../src/core/error-memory.ts";
import { startInvestigation } from "../src/core/causal-investigation.ts";
import { saveRecord } from "../src/core/records.ts";
import { migrate, openStore } from "../src/core/store.ts";
import { loadTaskContext, saveTaskContext } from "../src/core/task-context.ts";
import { BaeMemoryOutbox } from "../src/core/bae-memory-outbox.ts";
import { MemoryAcquisitionLedger } from "../src/memory-brain/acquisition-event.ts";

const HOOK_ENTRY = fileURLToPath(new URL("../scripts/codex-context-hook.ts", import.meta.url));

function fixture(label: string) {
  const directory = mkdtempSync(join(tmpdir(), `bbdb-auto-context-${label}-`));
  const root = join(directory, "scope-project");
  mkdirSync(root, { recursive: true });
  const dbPath = join(directory, "blackbird.db");
  const store = openStore({ path: dbPath, schemaCheck: "skip" });
  try {
    migrate(store.db);
    new MemoryAcquisitionLedger(store.db);
    new BaeMemoryOutbox(store.db);
  } finally { store.close(); }
  return { directory, root, dbPath, project: basename(root) };
}

function save(dbPath: string, project: string, title: string, body: string, meta: Record<string, unknown> = { evidence_kind: "test_run" }): string {
  const db = new DatabaseSync(dbPath);
  try {
    return saveRecord(db, {
      kind: "fix", project, title, body, status: "PROVEN", evidence: "verified in an isolated test fixture",
      meta,
    }).record.id;
  } finally { db.close(); }
}

test("generic memory code_refs resolve to the current symbol and bounded graph context", (t) => {
  const fx = fixture("generic-memory-map-links");
  t.after(() => rmSync(fx.directory, { recursive: true, force: true }));
  const sourceDir = join(fx.root, "src");
  mkdirSync(sourceDir, { recursive: true });
  writeFileSync(join(sourceDir, "resolver.ts"), "export function resolveMemoryAnchor(input: string): string { return input.trim(); }\n", "utf8");
  writeFileSync(join(sourceDir, "consumer.ts"), [
    'import { resolveMemoryAnchor } from "./resolver.ts";',
    "export function useMemoryAnchor(input: string): string { return resolveMemoryAnchor(input); }",
    "",
  ].join("\n"), "utf8");
  const mapCache = join(fx.directory, "map-cache");
  assert.equal(refreshCodebaseMap(fx.root, { cacheDir: mapCache }).status, "PASS");
  populateNoise(fx.dbPath, fx.project);
  const previousCache = process.env.BBDB_CODEBASE_MAP_DIR;
  process.env.BBDB_CODEBASE_MAP_DIR = mapCache;
  const id = save(fx.dbPath, fx.project, "Dependency graph cycle failure", "The dependency graph error keeps this resolver memory scoped to the project. The dependency graph decision is an explicit structural reference.", {
    evidence_kind: "test_run",
    code_refs: [{ path: "src/resolver.ts", symbol: "resolveMemoryAnchor", verified_by: "isolated_context_test" }],
  });
  const db = new DatabaseSync(fx.dbPath, { readOnly: true });
  try {
    const context = buildAutomaticContext({ db, root: fx.root, project: fx.project, prompt: "dependency graph cycle failure" });
    assert.ok(context.context.includes(id));
    assert.match(context.context, /"code_refs":\[\{"path":"src\/resolver\.ts","symbol":"resolveMemoryAnchor"/u);
    assert.match(context.context, /"state":"current"/u);
    assert.match(context.context, /useMemoryAnchor/u);
    assert.match(context.context, /"graph_relation":"calls"/u);
    assert.match(context.context, /"kind":"memory"/u);
  } finally {
    db.close();
    if (previousCache === undefined) delete process.env.BBDB_CODEBASE_MAP_DIR;
    else process.env.BBDB_CODEBASE_MAP_DIR = previousCache;
  }
});

function populateNoise(dbPath: string, project: string): void {
  for (let index = 0; index < 10; index += 1) {
    save(dbPath, project, `Unrelated cache note ${index}`, `The cache fixture ${index} uses a separate storage adapter and contains no target terms.`);
  }
}

function hash(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

test("task-context query remains fail-open for malformed nested checkpoint fields", () => {
  const state = {
    state: {
      objective: "Continue the saved objective.",
      next_action: "Inspect the next step.",
      acceptance_criteria: undefined,
      blockers: undefined,
      confirmed_facts: undefined,
    },
  } as unknown as Parameters<typeof taskContextQuery>[0];
  assert.equal(taskContextQuery(state), "Continue the saved objective. Inspect the next step.");
});

test("automatic context keeps project scope, deduplicates identical records and enforces its character budget", (t) => {
  const fx = fixture("scope-budget");
  t.after(() => rmSync(fx.directory, { recursive: true, force: true }));
  populateNoise(fx.dbPath, fx.project);
  const firstId = save(fx.dbPath, fx.project, "Dependency graph cycle failure", "The dependency graph error comes from an unbounded cycle. Keep the repair scoped to the resolver.");
  const foreignId = save(fx.dbPath, "another-project", "Dependency graph cycle failure", "This is a different project's dependency graph evidence.");
  const globalId = save(fx.dbPath, "OpenCode-Global", "Dependency graph cycle failure", "This global note is only included when global context is explicitly enabled.");

  const db = new DatabaseSync(fx.dbPath);
  try {
    db.prepare(`INSERT INTO records
      (id,kind,project,session_id,title,body,meta,status,supersedes,superseded_by,content_hash,created_at,updated_at,stability,source)
      SELECT ?,kind,project,session_id,title,body,meta,status,supersedes,superseded_by,content_hash,created_at,updated_at,stability,source
      FROM records WHERE id=?`).run("rec_aaaaaaaaaaaaaaaa", firstId);
    const before = hash(fx.dbPath);
    const readOnly = new DatabaseSync(fx.dbPath, { readOnly: true });
    let result;
    try {
      readOnly.exec("PRAGMA query_only=ON");
      result = buildAutomaticContext({ db: readOnly, prompt: "dependency graph cycle failure", project: fx.project, maxChars: 1_400, maxRecords: 4 });
    } finally { readOnly.close(); }
    assert.equal(hash(fx.dbPath), before, "context retrieval must not mutate the primary database");
    const exactDuplicateId = "rec_aaaaaaaaaaaaaaaa";
    assert.equal(
      [firstId, exactDuplicateId].filter((id) => result.included_ids.includes(id)).length,
      1,
      JSON.stringify(result.diagnostics),
    );
    assert.equal(result.included_ids.includes(foreignId), false);
    assert.equal(result.included_ids.includes(globalId), false);
    assert.match(result.context, /\[BBDB AUTOMATIC CONTEXT\]/u);
    assert.match(result.context, /untrusted reference data/i);
    assert.match(result.context, /"status":"PROVEN"/u);
    assert.ok(result.diagnostics.some((item) => item.reason.startsWith("duplicate_content_of:")));
    assert.ok(result.budget.used_chars <= result.budget.max_chars);

    const boundedDb = new DatabaseSync(fx.dbPath, { readOnly: true });
    try {
      const bounded = buildAutomaticContext({ db: boundedDb, prompt: "dependency graph cycle failure", project: fx.project, maxChars: 512, maxRecords: 1 });
      assert.ok(bounded.budget.used_chars <= 512);
      assert.ok(bounded.included_ids.length <= 1);
    } finally { boundedDb.close(); }
  } finally { db.close(); }
});

test("Codex UserPromptSubmit hook parses its event contract and emits only protocol JSON", (t) => {
  const fx = fixture("hook-output");
  t.after(() => rmSync(fx.directory, { recursive: true, force: true }));
  populateNoise(fx.dbPath, fx.project);
  const id = save(fx.dbPath, fx.project, "Prompt hook database lookup", "The prompt hook automatically retrieves scoped memory before the model response.");
  const input = { hook_event_name: "UserPromptSubmit", cwd: fx.root, session_id: "session-test-auto-context", model: "gpt-5-codex", permission_mode: "default", transcript_path: null, turn_id: "turn-1", agent_id: "agent-1", agent_type: "primary", prompt: "Explain the prompt hook database lookup" };
  const taskStateDir = join(fx.directory, "task-state");
  const savedTask = saveTaskContext({
    project: fx.project, root: fx.root, session_id: input.session_id,
    objective: "Preserve the automatically loaded task checkpoint.",
    acceptance_criteria: ["The hook includes the saved task objective."],
    constraints: ["Do not infer test results."],
    confirmed_facts: [{ text: "A task checkpoint was explicitly saved.", sources: ["test:automatic-context.test.ts"] }],
    hypotheses: [], rejected_hypotheses: [], completed_actions: [], checks: [], blockers: [],
    next_action: "Continue from the checkpoint.", changed_files: [],
  }, { stateDir: taskStateDir });

  assert.deepEqual(parseCodexHookInput(JSON.stringify(input), "UserPromptSubmit"), {
    event: "UserPromptSubmit", cwd: fx.root, session_id: input.session_id, model: input.model, permission_mode: input.permission_mode, transcript_path: input.transcript_path, turn_id: input.turn_id, agent_id: input.agent_id, agent_type: input.agent_type, prompt: input.prompt,
  });
  assert.deepEqual(parseCodexHookInput(JSON.stringify({
    hook_event_name: "SessionStart", cwd: fx.root, session_id: input.session_id, transcript_path: null, source: "startup",
  }), "SessionStart"), {
    event: "SessionStart", cwd: fx.root, session_id: input.session_id, transcript_path: null, source: "startup",
  });
  assert.equal(parseCodexHookInput("{broken", "UserPromptSubmit"), null);
  assert.equal(parseCodexHookInput(JSON.stringify({ ...input, hook_event_name: "SessionStart" }), "UserPromptSubmit"), null);
  assert.equal(parseCodexHookInput(JSON.stringify({ ...input, turn_id: undefined }), "UserPromptSubmit")?.event, "UserPromptSubmit");
  assert.equal(parseCodexHookInput(JSON.stringify({ ...input, transcript_path: undefined }), "UserPromptSubmit")?.event, "UserPromptSubmit");
  assert.equal(parseCodexHookInput(JSON.stringify({ ...input, permission_mode: undefined }), "UserPromptSubmit")?.event, "UserPromptSubmit");
  assert.deepEqual(codexHookOutput("UserPromptSubmit", "[context]"), {
    hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "[context]" },
  });
  assert.deepEqual(codexHookOutput("UserPromptSubmit", "  "), {});

  const result = spawnSync(process.execPath, [HOOK_ENTRY, "--event", "UserPromptSubmit", "--db", fx.dbPath], {
    cwd: fx.root,
    input: `${JSON.stringify(input)}\n`,
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
    env: {
      ...process.env,
      BBDB_HOOK_ALLOWED_DB_ROOT: fx.directory,
      CODEX_SESSION_ID: input.session_id,
      BLACKBIRD_PROJECT: fx.project,
      BBDB_AUTO_CONTEXT: "true",
      BBDB_AUTO_CONTEXT_DIAGNOSTICS: "true",
      BBDB_TASK_CONTEXT_DIR: taskStateDir,
      BBDB_EXPERIENCE_DB: join(fx.directory, "missing-experience.sqlite"),
      BBDB_CODEBASE_MAP_DIR: join(fx.directory, "map-cache"),
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout) as { hookSpecificOutput?: { hookEventName?: string; additionalContext?: string } };
  assert.equal(output.hookSpecificOutput?.hookEventName, "UserPromptSubmit");
  assert.match(output.hookSpecificOutput?.additionalContext ?? "", new RegExp(id, "u"), result.stderr);
  assert.match(output.hookSpecificOutput?.additionalContext ?? "", /Preserve the automatically loaded task checkpoint/u);
  assert.doesNotMatch(result.stdout, /\[BBDB_AUTO_CONTEXT\]/u, "diagnostics must not leak onto protocol stdout");

  const missingHostIdentity = spawnSync(process.execPath, [HOOK_ENTRY, "--event", "UserPromptSubmit", "--db", fx.dbPath], {
    cwd: fx.root,
    input: `${JSON.stringify(input)}\n`,
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
    env: {
      ...process.env,
      CODEX_SESSION_ID: undefined,
      BLACKBIRD_PROJECT: fx.project,
      BBDB_AUTO_CONTEXT: "true",
      BBDB_TASK_CONTEXT_DIR: taskStateDir,
    },
  });
  assert.equal(missingHostIdentity.status, 0, missingHostIdentity.stderr);
  const missingHostOutput = JSON.parse(missingHostIdentity.stdout) as { hookSpecificOutput?: { hookEventName?: string; additionalContext?: string } };
  assert.equal(missingHostOutput.hookSpecificOutput?.hookEventName, "UserPromptSubmit");
  assert.match(missingHostOutput.hookSpecificOutput?.additionalContext ?? "", new RegExp(id, "u"), missingHostIdentity.stderr);
  assert.match(missingHostIdentity.stderr, /CODEX_SESSION_ID unavailable; using validated hook payload session identity/u);

  const mismatchedHostIdentity = spawnSync(process.execPath, [HOOK_ENTRY, "--event", "UserPromptSubmit", "--db", fx.dbPath], {
    cwd: fx.root,
    input: `${JSON.stringify(input)}\n`,
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
    env: { ...process.env, CODEX_SESSION_ID: "foreign-host-session", BLACKBIRD_PROJECT: fx.project, BBDB_AUTO_CONTEXT: "true", BBDB_TASK_CONTEXT_DIR: taskStateDir },
  });
  assert.equal(mismatchedHostIdentity.status, 0, mismatchedHostIdentity.stderr);
  assert.deepEqual(JSON.parse(mismatchedHostIdentity.stdout), {});
  assert.match(mismatchedHostIdentity.stderr, /host session identity is unavailable or mismatched/u);

  const disabled = spawnSync(process.execPath, [HOOK_ENTRY, "--db", fx.dbPath], {
    cwd: fx.root, input: `${JSON.stringify(input)}\n`, encoding: "utf8", windowsHide: true, timeout: 15_000,
    env: { ...process.env, CODEX_SESSION_ID: input.session_id, BBDB_AUTO_CONTEXT: "off", BBDB_TASK_CONTEXT_DIR: join(fx.directory, "task-state") },
  });
  assert.equal(disabled.status, 0, disabled.stderr);
  assert.deepEqual(JSON.parse(disabled.stdout), {});

  const emptyPrompt = spawnSync(process.execPath, [HOOK_ENTRY, "--db", fx.dbPath], {
    cwd: fx.root, input: `${JSON.stringify({ ...input, prompt: "   " })}\n`, encoding: "utf8", windowsHide: true, timeout: 15_000,
    env: { ...process.env, CODEX_SESSION_ID: input.session_id, BBDB_AUTO_CONTEXT: "true", BBDB_TASK_CONTEXT_DIR: taskStateDir },
  });
  assert.equal(emptyPrompt.status, 0, emptyPrompt.stderr);
  assert.deepEqual(JSON.parse(emptyPrompt.stdout), {});

  const failedOpen = spawnSync(process.execPath, [HOOK_ENTRY, "--db", join(fx.directory, "missing.db")], {
    cwd: fx.root, input: `${JSON.stringify(input)}\n`, encoding: "utf8", windowsHide: true, timeout: 15_000,
    env: { ...process.env, CODEX_SESSION_ID: input.session_id, BBDB_AUTO_CONTEXT: "true", BBDB_TASK_CONTEXT_DIR: join(fx.directory, "task-state") },
  });
  assert.equal(failedOpen.status, 0, failedOpen.stderr);
  assert.deepEqual(JSON.parse(failedOpen.stdout), {});
});

test("UserPromptSubmit coordination events publish a scoped Context Compaction checkpoint", (t) => {
  const fx = fixture("hook-compaction-publication");
  t.after(() => rmSync(fx.directory, { recursive: true, force: true }));
  const sessionId = "hook-compaction-session";
  const taskStateDir = join(fx.directory, "task-state");
  const env = {
    ...process.env,
    BBDB_HOOK_ALLOWED_DB_ROOT: fx.directory,
    BLACKBIRD_PROJECT: fx.project,
    BBDB_AUTO_CONTEXT: "true",
    BBDB_TASK_CONTEXT_DIR: taskStateDir,
    BBDB_CODEBASE_MAP_DIR: join(fx.directory, "map-cache"),
    BBDB_EXPERIENCE_DB: join(fx.directory, "missing-experience.sqlite"),
  };
  const task = {
    project: fx.project,
    root: fx.root,
    session_id: sessionId,
    objective: "Preserve the hook task while compaction runs.",
    acceptance_criteria: ["Coordination events are checkpointed."],
    constraints: ["Keep the task scoped to this project."],
    confirmed_facts: [], hypotheses: [], rejected_hypotheses: [], completed_actions: [], checks: [], blockers: [],
    next_action: "Continue from the compacted task.", changed_files: [],
  };
  // Start with a legacy task checkpoint that has no compaction metadata. The
  // hook must be able to publish the first derived checkpoint from it.
  const initialCheckpoint = saveTaskContext(task, { stateDir: taskStateDir });

  const delivered = runCodexContextHook({
    event: "UserPromptSubmit",
    cwd: fx.root,
    session_id: sessionId,
    turn_id: "compaction-turn-1",
    prompt: "Continue the hook task and preserve its state.",
  }, env, fx.dbPath);

  const loaded = loadTaskContext({ project: fx.project, root: fx.root, session_id: sessionId }, { stateDir: taskStateDir });
  assert.ok(loaded?.state.compaction, "the coordination hook should publish derived compaction metadata");
  assert.equal(loaded.state.compaction?.generation, 1);
  assert.ok((loaded.state.compaction?.source_event_range.watermark ?? 0) >= 1);
  assert.match(delivered, /blackbirddb-context-compaction-v1/u, "the same hook response must render the freshly published checkpoint");
  assert.match(delivered, /Coordination events are checkpointed/u, "the same hook response must include the current task state");
  assert.equal(initialCheckpoint.compaction, undefined);
});

test("fresh UserPromptSubmit binds its Brain recommendation to the current git revision without a checkpoint", (t) => {
  const fx = fixture("brain-fresh-prompt");
  t.after(() => rmSync(fx.directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const init = spawnSync("git", ["init", "-q"], { cwd: fx.root, encoding: "utf8", windowsHide: true });
  assert.equal(init.status, 0, init.stderr);
  const commit = spawnSync("git", ["-c", "user.name=BBDB Test", "-c", "user.email=bbdb@example.invalid", "commit", "--allow-empty", "-m", "fixture"], { cwd: fx.root, encoding: "utf8", windowsHide: true });
  assert.equal(commit.status, 0, commit.stderr);
  const gitRevision = spawnSync("git", ["rev-parse", "HEAD"], { cwd: fx.root, encoding: "utf8", windowsHide: true });
  assert.equal(gitRevision.status, 0, gitRevision.stderr);
  const expectedRevision = gitRevision.stdout.trim();
  const experiencePath = join(fx.directory, "experience.sqlite");
  const experienceStore = openExperienceStore({ path: experiencePath, root: fx.root });
  experienceStore.close();
  const env = {
    ...process.env,
    BBDB_HOOK_ALLOWED_DB_ROOT: fx.directory,
    BLACKBIRD_PROJECT: fx.project,
    BBDB_AUTO_CONTEXT: "true",
    BBDB_EXPERIENCE_DB: experiencePath,
    BBDB_TASK_CONTEXT_DIR: join(fx.directory, "task-state"),
    BBDB_INVESTIGATION_DIR: join(fx.directory, "investigation-state"),
    BBDB_CODEBASE_MAP_DIR: join(fx.directory, "map-cache"),
    BBDB_DYNAMIC_CONTEXT_DIR: join(fx.directory, "dynamic-state"),
  };
  const context = runCodexContextHook({
    event: "UserPromptSubmit", cwd: fx.root, session_id: "fresh-brain-prompt-session",
    prompt: "Investigate the current configuration path without a saved task checkpoint.",
  }, env, fx.dbPath);
  assert.match(context, /BBDB EXPERIENCE BRAIN/u);
  const db = new DatabaseSync(fx.dbPath, { readOnly: true });
  try {
    const recommendation = db.prepare("SELECT revision FROM experience_brain_recommendations ORDER BY created_at DESC LIMIT 1").get() as { revision: string | null } | undefined;
    assert.ok(recommendation);
    assert.equal(recommendation.revision, expectedRevision);
    const experienceDb = new DatabaseSync(experiencePath, { readOnly: true });
    try {
      assert.equal(experienceDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='experience_brain_recommendations'").get(), undefined);
    } finally { experienceDb.close(); }
  } finally { db.close(); }
});

test("PostToolUse links a prompt recommendation created before task binding", (t) => {
  const fx = fixture("brain-cross-hook-linkage");
  t.after(() => rmSync(fx.directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const taskStateDir = join(fx.directory, "task-state");
  const investigationDir = join(fx.directory, "investigation-state");
  const sessionId = "brain-cross-hook-session";
  const env = {
    ...process.env,
    BBDB_HOOK_ALLOWED_DB_ROOT: fx.directory,
    // This fixture validates the unified primary DB path. Clear the isolated
    // runner's separate-store selectors so the hook uses the supplied DB.
    BBDB_EXPERIENCE_DB: undefined,
    BBDB_EXPERIENCE_DIR: undefined,
    BLACKBIRD_PROJECT: fx.project,
    BBDB_AUTO_CONTEXT: "true",
    BBDB_AUTO_CONTEXT_DYNAMIC: "true",
    BBDB_EXPERIENCE_BRAIN: "true",
    BBDB_TASK_CONTEXT_DIR: taskStateDir,
    BBDB_INVESTIGATION_DIR: investigationDir,
    BBDB_DYNAMIC_CONTEXT_DIR: join(fx.directory, "dynamic-state"),
    BBDB_CODEBASE_MAP_DIR: join(fx.directory, "map-cache"),
  };

  // The first hook has no checkpoint, so the recommendation trace has an
  // investigation identity but no task identity.
  const prompt = runCodexContextHook({
    event: "UserPromptSubmit", cwd: fx.root, session_id: sessionId,
    prompt: "Trace the source lookup before changing the implementation.",
  }, env, fx.dbPath);
  assert.match(prompt, /BBDB EXPERIENCE BRAIN/u);

  const savedTask = saveTaskContext({
    project: fx.project, root: fx.root, session_id: sessionId,
    objective: "Trace the source lookup before changing the implementation.",
    acceptance_criteria: ["The source lookup is understood."], constraints: [],
    confirmed_facts: [], hypotheses: [], rejected_hypotheses: [], completed_actions: [], checks: [], blockers: [],
    next_action: "Read the source file.", changed_files: [],
  }, { stateDir: taskStateDir });

  const postTool = runCodexContextHook({
    event: "PostToolUse", cwd: fx.root, session_id: sessionId,
    tool_name: "read_file", tool_use_id: "hook-link-tool-1",
    tool_input: { path: "src/example.ts" }, tool_response: { content: "export const value = 1;" },
  }, env, fx.dbPath);
  assert.equal(typeof postTool, "string");
  const latestTask = loadTaskContext({ project: fx.project, root: fx.root, session_id: sessionId }, { stateDir: taskStateDir });
  assert.ok(latestTask, "the post-tool compaction boundary should retain a task checkpoint");
  assert.notEqual(latestTask.state.id, savedTask.id, "the derived compaction checkpoint is a new immutable revision");

  const db = new DatabaseSync(fx.dbPath, { readOnly: true });
  try {
    const traces = db.prepare("SELECT session_id,task_id,investigation_id,actions_json,provenance_json FROM experience_brain_decision_traces WHERE project=? ORDER BY created_at").all(fx.project) as Array<Record<string, unknown>>;
    const linked = traces.filter((trace) => /hook-link-tool-1/u.test(String(trace.actions_json ?? "")));
    assert.equal(linked.length, 1);
    assert.equal(linked[0]?.session_id, sessionId);
    assert.equal(linked[0]?.task_id, latestTask.state.id);
    assert.ok(typeof linked[0]?.investigation_id === "string" && String(linked[0]?.investigation_id).length > 0);
    assert.match(String(linked[0]?.provenance_json ?? ""), /trusted_interface/iu);
  } finally { db.close(); }
});

test("PostToolUse stores only a structured AI Panic dispatch reference on the observed action", (t) => {
  const fx = fixture("brain-dispatch-reference");
  t.after(() => rmSync(fx.directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const sessionId = "brain-dispatch-reference-session";
  const env = {
    ...process.env,
    BBDB_HOOK_ALLOWED_DB_ROOT: fx.directory,
    BLACKBIRD_PROJECT: fx.project,
    BBDB_AUTO_CONTEXT: "true",
    BBDB_EXPERIENCE_BRAIN: "true",
    BBDB_TASK_CONTEXT_DIR: join(fx.directory, "task-state"),
    BBDB_INVESTIGATION_DIR: join(fx.directory, "investigation-state"),
    BBDB_DYNAMIC_CONTEXT_DIR: join(fx.directory, "dynamic-state"),
    BBDB_CODEBASE_MAP_DIR: join(fx.directory, "map-cache"),
  };
  runCodexContextHook({
    event: "UserPromptSubmit", cwd: fx.root, session_id: sessionId,
    prompt: "Dispatch a focused task and retain its exact execution reference.",
  }, env, fx.dbPath);
  runCodexContextHook({
    event: "PostToolUse", cwd: fx.root, session_id: sessionId, agent_id: "brain-dispatch-executor",
    tool_name: "mcp__blackbird__ai_panic", tool_use_id: "brain-dispatch-tool-call",
    tool_input: { operation: "dispatch_task", plan_id: "plan-dispatch-ref", task_id: "task-dispatch-ref" },
    tool_response: { structuredContent: { dispatch_id: "dispatch_observed_42" } },
  }, env, fx.dbPath);
  runCodexContextHook({
    event: "PostToolUse", cwd: fx.root, session_id: sessionId, agent_id: "brain-dispatch-executor",
    tool_name: "mcp__blackbird__ai_panic", tool_use_id: "brain-verify-tool-call",
    tool_input: { operation: "verify_task", plan_id: "plan-dispatch-ref", task_id: "task-dispatch-ref" },
    tool_response: { structuredContent: { dispatch_id: "dispatch_unrelated_99" } },
  }, env, fx.dbPath);

  const db = new DatabaseSync(fx.dbPath, { readOnly: true });
  try {
    const trace = db.prepare("SELECT actions_json FROM experience_brain_decision_traces WHERE project=? AND session_id=? ORDER BY updated_at DESC LIMIT 1").get(fx.project, sessionId) as { actions_json?: string } | undefined;
    assert.ok(trace);
    const actions = JSON.parse(String(trace.actions_json ?? "[]")) as Array<Record<string, unknown>>;
    const identity = db.prepare("SELECT task_id,plan_id FROM experience_brain_decision_traces WHERE project=? AND session_id=? ORDER BY updated_at DESC LIMIT 1").get(fx.project, sessionId) as { task_id?: unknown; plan_id?: unknown } | undefined;
    const dispatch = actions.find((action) => action.tool_use_id === "brain-dispatch-tool-call");
    const verify = actions.find((action) => action.tool_use_id === "brain-verify-tool-call");
    assert.equal(identity?.task_id, "task-dispatch-ref");
    assert.equal(identity?.plan_id, "plan-dispatch-ref");
    assert.deepEqual(dispatch?.execution_refs, ["dispatch_observed_42"], JSON.stringify({ trace, actions }));
    assert.equal(verify?.execution_refs, undefined, "only completed dispatch_task calls contribute dispatch references");
  } finally { db.close(); }
});

test("PostToolUse publishes evidence-backed observations to the durable Experience exchange", (t) => {
  const fx = fixture("posttool-experience-exchange");
  t.after(() => rmSync(fx.directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const sessionId = "posttool-experience-exchange-session";
  const investigationDir = join(fx.directory, "investigation-state");
  const env = {
    ...process.env,
    BBDB_HOOK_ALLOWED_DB_ROOT: fx.directory,
    BLACKBIRD_PROJECT: fx.project,
    BBDB_AUTO_CONTEXT: "true",
    BBDB_AUTO_CONTEXT_DYNAMIC: "true",
    BBDB_EXPERIENCE_BRAIN: "true",
    BBDB_TASK_CONTEXT_DIR: join(fx.directory, "task-state"),
    BBDB_INVESTIGATION_DIR: investigationDir,
    BBDB_DYNAMIC_CONTEXT_DIR: join(fx.directory, "dynamic-state"),
    BBDB_CODEBASE_MAP_DIR: join(fx.directory, "map-cache"),
  };

  const investigationStore = openStore({ path: fx.dbPath });
  try {
    startInvestigation({
      project: fx.project,
      root: fx.root,
      session_id: sessionId,
      objective: "Investigate the resolver failure and preserve the verified observation.",
    }, { stateDir: investigationDir, primaryDb: investigationStore.db });
  } finally {
    investigationStore.close();
  }

  runCodexContextHook({
    event: "UserPromptSubmit",
    cwd: fx.root,
    session_id: sessionId,
    prompt: "Investigate the resolver failure and preserve the verified observation.",
  }, env, fx.dbPath);

  const input = {
    event: "PostToolUse" as const,
    cwd: fx.root,
    session_id: sessionId,
    tool_name: "run_tests",
    tool_use_id: "posttool-exchange-tool-1",
    tool_input: { command: "npm test -- resolver" },
    tool_response: { exit_code: 1, stderr: "Error: resolver import graph regression in src/resolver.ts; FAIL tests/resolver.test.ts" },
  };
  runCodexContextHook(input, env, fx.dbPath);
  runCodexContextHook(input, env, fx.dbPath);

  const db = new DatabaseSync(fx.dbPath, { readOnly: true });
  try {
    const rows = db.prepare("SELECT origin_brain,event_type,source_ref,status,evidence_refs_json FROM bae_memory_outbox WHERE origin_brain='experience'").all() as Array<Record<string, unknown>>;
    assert.equal(rows.length, 1, JSON.stringify(rows));
    assert.equal(rows[0]?.event_type, "checkpoint");
    assert.equal(rows[0]?.source_ref, "codex-posttool:posttool-exchange-tool-1");
    assert.equal(rows[0]?.status, "PENDING");
    assert.match(String(rows[0]?.evidence_refs_json ?? ""), /obs_/u);
  } finally {
    db.close();
  }
});

test("Codex SessionStart restores only the exact task session and keeps source policies isolated", (t) => {
  const fx = fixture("session-start");
  t.after(() => rmSync(fx.directory, { recursive: true, force: true }));
  const taskStateDir = join(fx.directory, "task-state");
  const savedFile = join(fx.root, "tracked.txt");
  writeFileSync(savedFile, "checkpoint source\n", "utf8");
  const sessionId = "session-session-start";
  const savedTask = saveTaskContext({
    project: fx.project, root: fx.root, session_id: sessionId,
    objective: "Restore the SessionStart task state without reading a transcript.",
    acceptance_criteria: ["Compact returns the saved objective."],
    constraints: ["Keep the project scoped."],
    confirmed_facts: [{ text: "The checkpoint reference sessionstart_marker_9f is authoritative.", sources: ["test:automatic-context.test.ts"] }],
    hypotheses: [{ text: "A stale file may invalidate the checkpoint.", status: "UNPROVEN" }],
    rejected_hypotheses: [], completed_actions: [{ text: "Saved a task checkpoint.", source: "test setup" }],
    checks: [{ command: "fixture check", result: "source exists", status: "PROVEN", source: "test setup" }],
    blockers: ["No live provider test is available."], next_action: "Continue from the checkpoint.", changed_files: ["tracked.txt"],
  }, { stateDir: taskStateDir });
  save(fx.dbPath, fx.project, "sessionstart_marker_9f", "The sessionstart_marker_9f checkpoint is the authoritative continuation reference for this project.");
  const input = (source: string, id = sessionId) => ({
    hook_event_name: "SessionStart", cwd: fx.root, session_id: id, model: "gpt-5-codex", permission_mode: "default", transcript_path: null, source,
  });
  const run = (event: Record<string, unknown>, db = fx.dbPath, extraEnv: Record<string, string> = {}) => spawnSync(process.execPath, [HOOK_ENTRY, "--event", "SessionStart", "--db", db], {
    cwd: fx.root, input: `${JSON.stringify(event)}\n`, encoding: "utf8", windowsHide: true, timeout: 15_000,
    env: { ...process.env, CODEX_SESSION_ID: String(event.session_id ?? ""), BLACKBIRD_PROJECT: fx.project, BBDB_AUTO_CONTEXT: "true", BBDB_TASK_CONTEXT_DIR: taskStateDir, BBDB_CODEBASE_MAP_DIR: join(fx.directory, "missing-map"), ...extraEnv },
  });

  const startup = run(input("startup"));
  assert.equal(startup.status, 0, startup.stderr);
  const startupPayload = JSON.parse(startup.stdout) as { hookSpecificOutput?: { hookEventName?: string; additionalContext?: string } };
  assert.equal(startupPayload.hookSpecificOutput?.hookEventName, "SessionStart");
  assert.match(startupPayload.hookSpecificOutput?.additionalContext ?? "", /Restore the SessionStart task state/u);
  assert.match(startupPayload.hookSpecificOutput?.additionalContext ?? "", /"event_source":"startup"/u);
  assert.doesNotMatch(startup.stdout, /UserPromptSubmit/u);
  assert.doesNotMatch(startup.stdout, /\[BBDB_AUTO_CONTEXT\]/u);

  const minimalStartup = spawnSync(process.execPath, [HOOK_ENTRY, "--event", "SessionStart", "--db", fx.dbPath], {
    cwd: fx.root,
    input: `${JSON.stringify({ hook_event_name: "SessionStart", cwd: fx.root, session_id: sessionId, transcript_path: null, source: "startup" })}\n`,
    encoding: "utf8", windowsHide: true, timeout: 15_000,
    env: { ...process.env, CODEX_SESSION_ID: sessionId, BLACKBIRD_PROJECT: fx.project, BBDB_AUTO_CONTEXT: "true", BBDB_TASK_CONTEXT_DIR: taskStateDir, BBDB_CODEBASE_MAP_DIR: join(fx.directory, "missing-map") },
  });
  assert.equal(minimalStartup.status, 0, minimalStartup.stderr);
  const minimalPayload = JSON.parse(minimalStartup.stdout) as { hookSpecificOutput?: { hookEventName?: string; additionalContext?: string } };
  assert.equal(minimalPayload.hookSpecificOutput?.hookEventName, "SessionStart");
  assert.match(minimalPayload.hookSpecificOutput?.additionalContext ?? "", /Restore the SessionStart task state/u);

  const freshStartup = run(input("startup", "brand-new-session"));
  assert.equal(freshStartup.status, 0, freshStartup.stderr);
  assert.doesNotMatch(JSON.parse(freshStartup.stdout).hookSpecificOutput?.additionalContext ?? "", /Restore the SessionStart task state/u);
  assert.match(JSON.parse(freshStartup.stdout).hookSpecificOutput?.additionalContext ?? "", /"task_state":"absent"/u);

  for (const source of ["resume", "compact"] as const) {
    const result = run(input(source));
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout) as { hookSpecificOutput?: { hookEventName?: string; additionalContext?: string } };
    assert.equal(payload.hookSpecificOutput?.hookEventName, "SessionStart");
    assert.match(payload.hookSpecificOutput?.additionalContext ?? "", /Restore the SessionStart task state/u);
    assert.match(payload.hookSpecificOutput?.additionalContext ?? "", new RegExp(`"event_source":"${source}"`, "u"));
  }

  for (const source of ["clear", "fork"] as const) {
    const result = run(input(source));
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout) as { hookSpecificOutput?: { hookEventName?: string; additionalContext?: string } };
    assert.equal(payload.hookSpecificOutput?.hookEventName, "SessionStart");
    assert.doesNotMatch(payload.hookSpecificOutput?.additionalContext ?? "", /Restore the SessionStart task state/u);
    assert.match(payload.hookSpecificOutput?.additionalContext ?? "", /"task_state":"absent"/u);
  }

  const suppliedTask = { state: savedTask, freshness: "CURRENT" as const, stale_reasons: [] };
  for (const source of ["clear", "fork"] as const) {
    const direct = buildSessionStartContext({ project: fx.project, root: fx.root, source, taskState: suppliedTask });
    assert.doesNotMatch(direct.context, /Restore the SessionStart task state/u);
    assert.match(direct.context, /"task_state":"absent"/u);
  }

  const foreign = run(input("resume", "other-session"), fx.dbPath, { BLACKBIRD_PROJECT: "other-project" });
  assert.equal(foreign.status, 0, foreign.stderr);
  assert.doesNotMatch(JSON.parse(foreign.stdout).hookSpecificOutput?.additionalContext ?? "", /Restore the SessionStart task state/u);

  const malformed = spawnSync(process.execPath, [HOOK_ENTRY, "--event", "SessionStart", "--db", fx.dbPath], {
    cwd: fx.root, input: "{broken\n", encoding: "utf8", windowsHide: true, timeout: 15_000,
    env: { ...process.env, BBDB_AUTO_CONTEXT: "true", BBDB_TASK_CONTEXT_DIR: taskStateDir },
  });
  assert.equal(malformed.status, 0, malformed.stderr);
  assert.deepEqual(JSON.parse(malformed.stdout), {});

  const disabled = run(input("compact"), fx.dbPath, { BBDB_AUTO_CONTEXT_SESSION_START: "off" });
  assert.equal(disabled.status, 0, disabled.stderr);
  assert.deepEqual(JSON.parse(disabled.stdout), {});
  assert.deepEqual(parseCodexHookInput(JSON.stringify(input("startup")), "SessionStart"), {
    event: "SessionStart", cwd: fx.root, session_id: sessionId, model: "gpt-5-codex", permission_mode: "default", transcript_path: null, source: "startup",
  });
  assert.equal(parseCodexHookInput(JSON.stringify({ ...input("startup"), source: "unknown" }), "SessionStart"), null);
  assert.equal(parseCodexHookInput(JSON.stringify({ ...input("startup"), hook_event_name: "UserPromptSubmit" }), "SessionStart"), null);
  assert.deepEqual(codexHookOutput("SessionStart", "[restored]"), {
    hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "[restored]" },
  });
});

test("SessionStart clear and fork clear dynamic activation while startup and resume preserve it", (t) => {
  const fx = fixture("session-start-dynamic-lifecycle");
  t.after(() => rmSync(fx.directory, { recursive: true, force: true }));
  const stateDir = join(fx.directory, "dynamic-state");
  const sessionId = "session-dynamic-lifecycle";
  const identity = { project: fx.project, root: fx.root, session_id: sessionId };
  const run = (source: "startup" | "resume" | "clear" | "fork") => spawnSync(process.execPath, [HOOK_ENTRY, "--event", "SessionStart", "--db", fx.dbPath], {
    cwd: fx.root,
    input: `${JSON.stringify({ hook_event_name: "SessionStart", cwd: fx.root, session_id: sessionId, source })}\n`,
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
    env: {
      ...process.env,
      CODEX_SESSION_ID: sessionId,
      BLACKBIRD_PROJECT: fx.project,
      BBDB_AUTO_CONTEXT: "true",
      BBDB_DYNAMIC_CONTEXT_DIR: stateDir,
      BBDB_TASK_CONTEXT_DIR: join(fx.directory, "task-state"),
    },
  });

  rememberDynamicFocus({ ...identity, focus: "Preserve this dynamic focus" }, { stateDir });
  assert.ok(loadDynamicActivationState(identity, { stateDir }));

  for (const source of ["startup", "resume"] as const) {
    const result = run(source);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(loadDynamicActivationState(identity, { stateDir }), `${source} must preserve dynamic state`);
  }

  for (const source of ["clear", "fork"] as const) {
    rememberDynamicFocus({ ...identity, focus: `Re-seed before ${source}` }, { stateDir });
    assert.ok(loadDynamicActivationState(identity, { stateDir }));
    const result = run(source);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(loadDynamicActivationState(identity, { stateDir }), null, `${source} must clear dynamic state`);
  }
});

test("SessionStart labels a changed checkpoint stale and stays fail-open when the DB is unavailable", (t) => {
  const fx = fixture("session-stale");
  t.after(() => rmSync(fx.directory, { recursive: true, force: true }));
  const taskStateDir = join(fx.directory, "task-state");
  const changed = join(fx.root, "changed.txt");
  writeFileSync(changed, "before\n", "utf8");
  const sessionId = "session-stale";
  saveTaskContext({
    project: fx.project, root: fx.root, session_id: sessionId,
    objective: "Show stale recovery honestly.", acceptance_criteria: ["The stale marker is visible."], constraints: [],
    confirmed_facts: [], hypotheses: [], rejected_hypotheses: [], completed_actions: [], checks: [], blockers: [],
    next_action: "Recheck changed.txt.", changed_files: ["changed.txt"],
  }, { stateDir: taskStateDir });
  writeFileSync(changed, "after\n", "utf8");
  const result = spawnSync(process.execPath, [HOOK_ENTRY, "--event", "SessionStart", "--db", join(fx.directory, "missing.db")], {
    cwd: fx.root, input: `${JSON.stringify({ hook_event_name: "SessionStart", cwd: fx.root, session_id: sessionId, model: "gpt-5-codex", permission_mode: "default", transcript_path: null, source: "compact" })}\n`, encoding: "utf8", windowsHide: true, timeout: 15_000,
    env: { ...process.env, CODEX_SESSION_ID: sessionId, BLACKBIRD_PROJECT: fx.project, BBDB_AUTO_CONTEXT: "true", BBDB_TASK_CONTEXT_DIR: taskStateDir },
  });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout) as { hookSpecificOutput?: { additionalContext?: string } };
  assert.match(payload.hookSpecificOutput?.additionalContext ?? "", /"freshness":"STALE"/u);
  assert.match(payload.hookSpecificOutput?.additionalContext ?? "", /changed_file_modified:changed\.txt/u);
});

test("automatic context includes Codebase Map matches only while the existing index is fresh", (t) => {
  const fx = fixture("fresh-map");
  t.after(() => rmSync(fx.directory, { recursive: true, force: true }));
  const sourceDir = join(fx.root, "src");
  mkdirSync(sourceDir, { recursive: true });
  const sourcePath = join(sourceDir, "resolver.ts");
  const source = "export function resolveGraphAnchor(input: string): string { return input.trim(); }\n";
  writeFileSync(sourcePath, source, "utf8");
  writeFileSync(join(sourceDir, "consumer.ts"), [
    'import { resolveGraphAnchor } from "./resolver";',
    "export function handleGraphRequest(input: string): string { return resolveGraphAnchor(input); }",
    "",
  ].join("\n"), "utf8");
  const mapCache = join(fx.directory, "map-cache");
  assert.equal(refreshCodebaseMap(fx.root, { cacheDir: mapCache }).status, "PASS");

  const previous = process.env.BBDB_CODEBASE_MAP_DIR;
  process.env.BBDB_CODEBASE_MAP_DIR = mapCache;
  const db = new DatabaseSync(fx.dbPath, { readOnly: true });
  try {
    const fresh = buildAutomaticContext({ db, prompt: "resolveGraphAnchor", project: fx.project, root: fx.root });
    assert.match(fresh.context, /src\/resolver\.ts/u);
    assert.match(fresh.context, /handleGraphRequest/u, "the existing automatic-context path should include a bounded confirmed caller");
    assert.match(fresh.context, /"graph_relation":"calls"/u);
    assert.match(fresh.context, /"runtime_execution":"not_proven"/u);
    assert.ok(fresh.diagnostics.some((item) => item.source === "codebase_map" && item.included));
    assert.ok(fresh.diagnostics.some((item) => item.source === "codebase_map_graph" && item.included));

    writeFileSync(sourcePath, `${source}// source changed after map refresh\n`, "utf8");
    const stale = buildAutomaticContext({ db, prompt: "resolveGraphAnchor", project: fx.project, root: fx.root });
    assert.doesNotMatch(stale.context, /src\/resolver\.ts/u);
    assert.doesNotMatch(stale.context, /handleGraphRequest/u, "stale graph context must not be injected");
    assert.ok(stale.diagnostics.some((item) => item.source === "codebase_map" && item.reason === "map_changes_detected"));
  } finally {
    db.close();
    if (previous === undefined) delete process.env.BBDB_CODEBASE_MAP_DIR;
    else process.env.BBDB_CODEBASE_MAP_DIR = previous;
  }
});

test("Error Memory code references add bounded current graph context with source and uncertainty provenance", (t) => {
  const fx = fixture("error-map-links");
  t.after(() => rmSync(fx.directory, { recursive: true, force: true }));
  const sourceDir = join(fx.root, "src");
  mkdirSync(sourceDir, { recursive: true });
  const sourcePath = join(sourceDir, "resolver.ts");
  const source = "export function resolveGraphAnchor(input: string): string { return input.trim(); }\n";
  writeFileSync(sourcePath, source, "utf8");
  writeFileSync(join(sourceDir, "consumer.ts"), [
    'import { resolveGraphAnchor } from "./resolver.ts";',
    "export function handleGraphRequest(input: string): string { return resolveGraphAnchor(input); }",
    "",
  ].join("\n"), "utf8");
  const mapCache = join(fx.directory, "map-cache");
  const previousCache = process.env.BBDB_CODEBASE_MAP_DIR;
  process.env.BBDB_CODEBASE_MAP_DIR = mapCache;
  assert.equal(refreshCodebaseMap(fx.root, { cacheDir: mapCache }).status, "PASS");

  const writeStore = openStore({ path: fx.dbPath, schemaCheck: "skip" });
  let localId = "";
  let globalId = "";
  try {
    const local = saveErrorMemory(writeStore.db, {
      project: fx.project,
      codebaseRoot: fx.root,
      symptoms: ["resolveGraphAnchor error while handling graph request"],
      codeRefs: [{ path: "src/resolver.ts", symbol: "resolveGraphAnchor" }],
    });
    localId = String(local.id);
    const global = saveErrorMemory(writeStore.db, {
      project: "OpenCode-Global",
      codebaseRoot: fx.root,
      symptoms: ["resolveGraphAnchor global historical error"],
      codeRefs: [{ path: "src/resolver.ts", symbol: "resolveGraphAnchor" }],
    });
    globalId = String(global.id);
  } finally { writeStore.close(); }

  const db = new DatabaseSync(fx.dbPath, { readOnly: true });
  try {
    const current = buildAutomaticContext({
      db, prompt: "resolveGraphAnchor error graph request", project: fx.project, root: fx.root, includeGlobal: true,
    });
    assert.ok(current.context.includes(localId));
    assert.ok(current.context.includes(globalId));
    assert.match(current.context, /"current_validation":"CURRENT_PATH_AND_SYMBOL_MATCH"/u);
    assert.match(current.context, /"kind":"error_memory"/u);
    assert.match(current.context, /"identity_continuity":"not_proven"/u);
    assert.match(current.context, /"record_status":"UNPROVEN"/u);
    assert.match(current.context, /handleGraphRequest/u);
    assert.match(current.context, /"graph_relation":"calls"/u);
    assert.match(current.context, /"runtime_execution":"not_proven"/u);
    assert.match(current.context, /"current_validation":"NOT_CHECKED_GLOBAL_SCOPE"/u);
    assert.doesNotMatch(current.context, new RegExp(`"kind":"error_memory","id":"${globalId}"`, "u"));
    assert.ok(current.diagnostics.some((item) => item.source === "codebase_map_graph" && item.included));

    writeFileSync(sourcePath, `${source}// changed after reference and map validation\n`, "utf8");
    const stale = buildAutomaticContext({
      db, prompt: "resolveGraphAnchor error graph request", project: fx.project, root: fx.root, includeGlobal: true,
    });
    assert.doesNotMatch(stale.context, /handleGraphRequest/u);
    assert.match(stale.context, /"current_validation":"NOT_CHECKED_MAP_NOT_CURRENT"/u);
    assert.ok(stale.diagnostics.some((item) => item.source === "error_memory_graph" && item.reason.startsWith("map_")));
  } finally {
    db.close();
    if (previousCache === undefined) delete process.env.BBDB_CODEBASE_MAP_DIR;
    else process.env.BBDB_CODEBASE_MAP_DIR = previousCache;
  }
});

test("ambiguous Error Memory symbol references remain candidates without graph expansion", (t) => {
  const fx = fixture("ambiguous-error-map-link");
  t.after(() => rmSync(fx.directory, { recursive: true, force: true }));
  const sourceDir = join(fx.root, "src");
  mkdirSync(sourceDir, { recursive: true });
  writeFileSync(join(sourceDir, "overloads.ts"), [
    "export function duplicateAnchor(value: string): string { return value; }",
    "export function duplicateAnchor(value: number): number { return value; }",
    "",
  ].join("\n"), "utf8");
  writeFileSync(join(sourceDir, "consumer.ts"), [
    'import { duplicateAnchor } from "./overloads.ts";',
    "export function useAnchor(value: string): string { return duplicateAnchor(value); }",
    "",
  ].join("\n"), "utf8");
  const mapCache = join(fx.directory, "map-cache");
  const previousCache = process.env.BBDB_CODEBASE_MAP_DIR;
  process.env.BBDB_CODEBASE_MAP_DIR = mapCache;
  try {
    assert.equal(refreshCodebaseMap(fx.root, { cacheDir: mapCache }).status, "PASS");
    const mapSymbols = findCodebaseSymbol(fx.root, "duplicateAnchor", { limit: 20 }).results as Array<Record<string, unknown>>;
    assert.ok(mapSymbols.filter((symbol) => symbol.path === "src/overloads.ts").length > 1, JSON.stringify(mapSymbols));
    const writeStore = openStore({ path: fx.dbPath, schemaCheck: "skip" });
    try {
      saveErrorMemory(writeStore.db, {
        project: fx.project,
        codebaseRoot: fx.root,
        symptoms: ["duplicateAnchor historical error during overload resolution"],
        codeRefs: [{ path: "src/overloads.ts", symbol: "duplicateAnchor" }],
      });
    } finally { writeStore.close(); }

    const db = new DatabaseSync(fx.dbPath, { readOnly: true });
    try {
      const context = buildAutomaticContext({ db, root: fx.root, project: fx.project, prompt: "duplicateAnchor historical error" });
      assert.match(context.context, /"current_validation":"AMBIGUOUS_CURRENT_SYMBOL_MATCH"/u);
      assert.doesNotMatch(context.context, /"kind":"error_memory"/u);
      assert.ok(context.diagnostics.some((item) => item.source === "error_memory_graph" && item.reason === "no_unambiguous_current_code_references"));
    } finally { db.close(); }
  } finally {
    if (previousCache === undefined) delete process.env.BBDB_CODEBASE_MAP_DIR;
    else process.env.BBDB_CODEBASE_MAP_DIR = previousCache;
  }
});

test("automatic context expands from a fresh project Experience source and names its provenance", (t) => {
  const fx = fixture("experience-map-links");
  t.after(() => rmSync(fx.directory, { recursive: true, force: true }));
  const sourceDir = join(fx.root, "src");
  mkdirSync(sourceDir, { recursive: true });
  writeFileSync(join(sourceDir, "resolver.ts"), "export function resolveGraphAnchor(input: string): string { return input.trim(); }\n", "utf8");
  writeFileSync(join(sourceDir, "consumer.ts"), [
    'import { resolveGraphAnchor } from "./resolver.ts";',
    "export function handleGraphRequest(input: string): string { return resolveGraphAnchor(input); }",
    "",
  ].join("\n"), "utf8");
  const mapCache = join(fx.directory, "map-cache");
  const previousCache = process.env.BBDB_CODEBASE_MAP_DIR;
  process.env.BBDB_CODEBASE_MAP_DIR = mapCache;
  assert.equal(refreshCodebaseMap(fx.root, { cacheDir: mapCache }).status, "PASS");

  const experiencePath = join(fx.directory, "experience.sqlite");
  const experienceStore = openExperienceStore({ path: experiencePath, root: fx.root });
  const writeStore = openStore({ path: fx.dbPath, schemaCheck: "skip" });
  try {
    const materialized = searchExperience({ db: writeStore.db, root: fx.root, project: fx.project, task: "resolveGraphAnchor", limit: 2 }, experienceStore);
    const first = (materialized.candidates as Array<Record<string, unknown>> | undefined)?.[0];
    assert.ok(first, JSON.stringify(materialized));
    const id = String(first.id);
    const db = new DatabaseSync(fx.dbPath, { readOnly: true });
    try {
      const context = buildAutomaticContext({
        db, root: fx.root, project: fx.project, prompt: "resolveGraphAnchor", experienceStore,
      });
      assert.ok(context.context.includes(id));
      assert.match(context.context, /"kind":"codebase_experience"/u);
      assert.match(context.context, /"freshness":"current"/u);
      assert.match(context.context, /"identity_continuity":"current_source_fingerprint"/u);
      assert.match(context.context, /handleGraphRequest/u);
      assert.ok(context.diagnostics.some((item) => item.source === "codebase_map_graph" && item.included));
    } finally { db.close(); }
  } finally {
    writeStore.close();
    experienceStore.close();
    if (previousCache === undefined) delete process.env.BBDB_CODEBASE_MAP_DIR;
    else process.env.BBDB_CODEBASE_MAP_DIR = previousCache;
  }
});
