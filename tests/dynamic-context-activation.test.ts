import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { parseCodexHookInput } from "../src/codex/automatic-context-hook.ts";
import {
  activateDynamicContext,
  extractDynamicSignals,
  loadDynamicActivationState,
  rememberDynamicFocus,
} from "../src/core/dynamic-context-activation.ts";
import { saveRecord } from "../src/core/records.ts";
import { migrate, openStore } from "../src/core/store.ts";

const HOOK_ENTRY = fileURLToPath(new URL("../scripts/codex-context-hook.ts", import.meta.url));

function fixture(label: string) {
  const directory = mkdtempSync(join(tmpdir(), `bbdb-dynamic-${label}-`));
  const root = join(directory, "project");
  mkdirSync(root, { recursive: true });
  const dbPath = join(directory, "blackbird.db");
  const stateDir = join(directory, "dynamic-state");
  const store = openStore({ path: dbPath, schemaCheck: "skip" });
  try { migrate(store.db); } finally { store.close(); }
  return { directory, root, dbPath, stateDir, project: basename(root) };
}

function addMemory(dbPath: string, project: string, title: string, body: string): string {
  const db = new DatabaseSync(dbPath);
  try {
    return saveRecord(db, {
      kind: "fix",
      project,
      title,
      body,
      status: "PROVEN",
      evidence: "verified in a dynamic activation fixture",
      meta: { evidence_kind: "test_run" },
    }).record.id;
  } finally { db.close(); }
}

test("PostToolUse parser accepts structured tool input and response without treating them as prompt text", () => {
  const input = {
    hook_event_name: "PostToolUse",
    cwd: "C:\\fixture",
    session_id: "session-dynamic",
    model: "gpt-5-codex",
    permission_mode: "default",
    transcript_path: null,
    turn_id: "turn-1",
    tool_name: "shell",
    tool_use_id: "tool-1",
    tool_input: { command: "npm test" },
    tool_response: { exit_code: 1, stderr: "Error: test failed" },
  };
  assert.deepEqual(parseCodexHookInput(JSON.stringify(input), "PostToolUse"), {
    event: "PostToolUse",
    cwd: input.cwd,
    session_id: input.session_id,
    model: input.model,
    permission_mode: input.permission_mode,
    transcript_path: input.transcript_path,
    turn_id: input.turn_id,
    tool_name: input.tool_name,
    tool_use_id: input.tool_use_id,
    tool_input: input.tool_input,
    tool_response: input.tool_response,
  });
  assert.equal(parseCodexHookInput("{broken", "PostToolUse"), null);
  assert.equal(parseCodexHookInput(JSON.stringify({ ...input, tool_response: undefined }), "PostToolUse"), null);
  assert.equal(parseCodexHookInput(JSON.stringify({ ...input, hook_event_name: "SessionStart" }), "PostToolUse"), null);
});

test("dynamic signal extraction is deterministic, bounded, and ignores technical noise", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "bbdb-dynamic-signals-"));
  const root = join(directory, "project");
  mkdirSync(root, { recursive: true });
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const signals = extractDynamicSignals({
    root,
    tool_name: "apply_patch",
    tool_input: { patch: "export function resolveGraph() {}\nimport { Resolver } from './resolver.ts'" },
    tool_response: { stderr: "Error: dependency graph cycle in src/resolver.ts; FAIL tests/resolver.test.ts; token=secret-value" },
  });
  assert.deepEqual([...new Set(signals.map((signal) => signal.kind))].sort(), ["change", "dependency", "error", "file", "symbol", "test"]);
  assert.ok(signals.every((signal) => signal.value.length <= 220));
  assert.doesNotMatch(JSON.stringify(signals), /secret-value/u);
  assert.deepEqual(extractDynamicSignals({ root, tool_name: "plan", tool_input: { step: "refresh" }, tool_response: { stdout: "ok" } }), []);
});

test("dynamic activation uses the real Ranking V3 path, preserves scope/provenance, and deduplicates observations", (t) => {
  const fx = fixture("ranking");
  t.after(() => rmSync(fx.directory, { recursive: true, force: true }));
  const memoryId = addMemory(fx.dbPath, fx.project, "Resolver dependency cycle failure", "A resolver import cycle caused a dependency graph failure. Keep the resolver change scoped and run resolver tests.");
  // Keep the fixture representative of a real project corpus so Ranking V3
  // can compare the focused match with unrelated project records.
  addMemory(fx.dbPath, fx.project, "HTTP retry policy", "Retry transient requests with bounded backoff.");
  addMemory(fx.dbPath, fx.project, "UI color token", "Use the design token for primary buttons.");
  addMemory(fx.dbPath, fx.project, "Database archive", "Archive old records after verification.");
  addMemory(fx.dbPath, fx.project, "Parser whitespace", "Preserve parser whitespace normalization.");
  const parserMemoryId = addMemory(fx.dbPath, fx.project, "Parser whitespace regression", "A parser whitespace regression is fixed by preserving token boundaries and running parser tests.");
  const foreignId = addMemory(fx.dbPath, "foreign-project", "Resolver dependency cycle failure", "Foreign project memory must never be injected.");
  const db = new DatabaseSync(fx.dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON");
    const observation = {
      project: fx.project,
      root: fx.root,
      session_id: "session-dynamic-ranking",
      turn_id: "turn-1",
      tool_name: "shell",
      tool_use_id: "tool-1",
      tool_input: { command: "npm test -- resolver" },
      tool_response: { exit_code: 1, stderr: "Error: dependency graph cycle in src/resolver.ts; FAIL tests/resolver.test.ts" },
      db,
    };
    const first = activateDynamicContext(observation, { stateDir: fx.stateDir, now: new Date("2026-10-27T00:00:00.000Z"), cooldownMs: 0 });
    assert.equal(first.activated_ids.includes(memoryId), true, JSON.stringify(first));
    assert.equal(first.context.includes(foreignId), false);
    assert.match(first.context, /BBDB DYNAMIC CONTEXT/u);
    assert.match(first.context, /untrusted reference data/i);
    assert.match(first.context, /PROVEN/u);
    assert.match(first.context, /source_record_ids|provenance/u);
    assert.equal(first.retrieval?.budget.max_records, 3);
    assert.ok(Array.from(first.context).length <= 3_200);
    assert.equal(first.diagnostics.some((item) => item.reason === "memory_activated"), true);

    const duplicate = activateDynamicContext(observation, { stateDir: fx.stateDir, now: new Date("2026-10-27T00:00:01.000Z"), cooldownMs: 0 });
    assert.equal(duplicate.context, "");
    assert.equal(duplicate.diagnostics.some((item) => item.reason === "duplicate_observation"), true);

    const changedToolId = activateDynamicContext({ ...observation, tool_use_id: "tool-2" }, { stateDir: fx.stateDir, now: new Date("2026-10-27T00:00:02.000Z"), cooldownMs: 0 });
    assert.equal(changedToolId.context, "");
    assert.equal(changedToolId.diagnostics.some((item) => item.reason === "query_unchanged" || item.reason === "already_injected_for_focus" || item.reason === "context_duplicate"), true);

    const changedFocus = activateDynamicContext({
      ...observation,
      tool_use_id: "tool-3",
      tool_response: { exit_code: 1, stderr: "Error: parser whitespace regression in src/parser.ts; FAIL tests/parser.test.ts" },
    }, { stateDir: fx.stateDir, now: new Date("2026-10-27T00:00:03.000Z"), cooldownMs: 0 });
    assert.equal(changedFocus.activated_ids.includes(parserMemoryId), true, JSON.stringify(changedFocus));
    assert.equal(changedFocus.activated_ids.includes(memoryId), false);

    const capped = activateDynamicContext({
      ...observation,
      tool_use_id: "tool-4",
      tool_response: { exit_code: 1, stderr: "Error: HTTP retry regression in src/http.ts; FAIL tests/http.test.ts" },
    }, { stateDir: fx.stateDir, now: new Date("2026-10-27T00:00:04.000Z"), cooldownMs: 0 });
    assert.equal(capped.context, "");
    assert.equal(capped.diagnostics.some((item) => item.reason === "already_injected_for_focus" && item.detail === "turn_activation_limit"), true);
  } finally { db.close(); }
  const stateFiles = readdirSync(fx.stateDir).filter((name) => name.endsWith(".json"));
  assert.equal(stateFiles.length, 1);
  const sidecar = readFileSync(join(fx.stateDir, stateFiles[0]!), "utf8");
  assert.doesNotMatch(sidecar, /dependency graph cycle in src\/resolver/u, "raw tool output must not be persisted");
  assert.match(sidecar, /blackbird-dynamic-context-v1/u);
});

test("dynamic focus is session/project isolated and expires without touching the memory database", (t) => {
  const fx = fixture("isolation");
  t.after(() => rmSync(fx.directory, { recursive: true, force: true }));
  const db = new DatabaseSync(fx.dbPath, { readOnly: true });
  try {
    rememberDynamicFocus({ project: fx.project, root: fx.root, session_id: "session-a", focus: "Investigate resolver", activatedIds: ["rec_aaaaaaaaaaaaaaaa"] }, { stateDir: fx.stateDir, now: new Date("2026-10-27T00:00:00.000Z") });
    assert.equal(loadDynamicActivationState({ project: fx.project, root: fx.root, session_id: "session-a" }, { stateDir: fx.stateDir, now: new Date("2026-10-27T00:01:00.000Z") } )?.focus, "Investigate resolver");
    assert.equal(loadDynamicActivationState({ project: fx.project, root: fx.root, session_id: "session-b" }, { stateDir: fx.stateDir }), null);
    assert.equal(loadDynamicActivationState({ project: "other-project", root: fx.root, session_id: "session-a" }, { stateDir: fx.stateDir }), null);
    assert.equal(loadDynamicActivationState({ project: fx.project, root: fx.root, session_id: "session-a" }, { stateDir: fx.stateDir, ttlMs: 60_000, now: new Date("2026-10-27T00:02:01.000Z") }), null);

    const unavailable = activateDynamicContext({
      project: fx.project, root: fx.root, session_id: "session-db-unavailable", tool_name: "shell", tool_use_id: "tool-1",
      tool_input: { command: "cat src/resolver.ts" }, tool_response: { stdout: "Error: resolver initialization failed" }, db: undefined,
    }, { stateDir: fx.stateDir, now: new Date("2026-10-27T00:03:00.000Z") });
    assert.equal(unavailable.context, "");
    assert.equal(unavailable.diagnostics.some((item) => item.reason === "database_unavailable"), true);
  } finally { db.close(); }
});

test("expired dynamic cleanup never removes a live lock or races a writer", (t) => {
  const fx = fixture("cleanup-lock");
  t.after(() => rmSync(fx.directory, { recursive: true, force: true }));
  const identity = { project: fx.project, root: fx.root, session_id: "session-cleanup-lock" };
  const now = new Date("2026-10-27T00:02:00.000Z");
  rememberDynamicFocus({ ...identity, focus: "Investigate resolver" }, { stateDir: fx.stateDir, now: new Date("2026-10-27T00:00:00.000Z") });
  const stateFile = readdirSync(fx.stateDir).find((name) => name.endsWith(".json"));
  assert.ok(stateFile);
  const statePath = join(fx.stateDir, stateFile!);
  const old = new Date("2026-10-27T00:00:00.000Z");
  utimesSync(statePath, old, old);
  const lockPath = `${statePath}.lock`;
  writeFileSync(lockPath, "writer\n", "utf8");
  const blocked = loadDynamicActivationState(identity, { stateDir: fx.stateDir, ttlMs: 60_000, lockTimeoutMs: 0, now });
  assert.equal(blocked, null);
  assert.equal(readFileSync(statePath, "utf8").includes("blackbird-dynamic-context-v1"), true);
  assert.equal(readFileSync(lockPath, "utf8"), "writer\n");

  rmSync(lockPath, { force: true });
  assert.equal(loadDynamicActivationState(identity, { stateDir: fx.stateDir, ttlMs: 60_000, now }), null);
  assert.equal(readdirSync(fx.stateDir).some((name) => name.endsWith(".json")), false);
});

test("real PostToolUse entrypoint emits only its protocol JSON and remains fail-open", (t) => {
  const fx = fixture("entrypoint");
  t.after(() => rmSync(fx.directory, { recursive: true, force: true }));
  addMemory(fx.dbPath, fx.project, "Initialization failure", "The resolver initialization failure is fixed by preserving the import boundary.");
  const input = {
    hook_event_name: "PostToolUse", cwd: fx.root, session_id: "session-entrypoint", model: "gpt-5-codex", permission_mode: "default", transcript_path: null,
    turn_id: "turn-1", tool_name: "shell", tool_use_id: "tool-1", tool_input: { command: "cat src/resolver.ts" },
    tool_response: { stderr: "Error: resolver initialization failure in src/resolver.ts" },
  };
  const result = spawnSync(process.execPath, [HOOK_ENTRY, "--event", "PostToolUse", "--db", fx.dbPath], {
    cwd: fx.root, input: `${JSON.stringify(input)}\n`, encoding: "utf8", windowsHide: true, timeout: 15_000,
    env: { ...process.env, CODEX_SESSION_ID: input.session_id, BLACKBIRD_PROJECT: fx.project, BBDB_AUTO_CONTEXT: "true", BBDB_AUTO_CONTEXT_DYNAMIC: "true", BBDB_DYNAMIC_CONTEXT_DIR: fx.stateDir },
  });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout) as { hookSpecificOutput?: { hookEventName?: string; additionalContext?: string } };
  assert.equal(output.hookSpecificOutput?.hookEventName, "PostToolUse", JSON.stringify({ stdout: result.stdout, stderr: result.stderr }));
  assert.match(output.hookSpecificOutput?.additionalContext ?? "", /BBDB DYNAMIC CONTEXT/u);
  assert.doesNotMatch(result.stdout, /BBDB_DYNAMIC_CONTEXT/u);

  const peerInput = {
    hook_event_name: "SessionStart", cwd: fx.root, session_id: "session-entrypoint-peer", model: "gpt-5-codex", permission_mode: "default", source: "startup",
  };
  const peer = spawnSync(process.execPath, [HOOK_ENTRY, "--event", "SessionStart", "--db", fx.dbPath], {
    cwd: fx.root, input: `${JSON.stringify(peerInput)}\n`, encoding: "utf8", windowsHide: true, timeout: 15_000,
    env: { ...process.env, CODEX_SESSION_ID: peerInput.session_id, BLACKBIRD_PROJECT: fx.project, BBDB_AUTO_CONTEXT: "true", BBDB_DYNAMIC_CONTEXT_DIR: fx.stateDir },
  });
  assert.equal(peer.status, 0, peer.stderr);

  const disabled = spawnSync(process.execPath, [HOOK_ENTRY, "--event", "PostToolUse", "--db", fx.dbPath], {
    cwd: fx.root, input: `${JSON.stringify(input)}\n`, encoding: "utf8", windowsHide: true, timeout: 15_000,
    env: { ...process.env, CODEX_SESSION_ID: input.session_id, BLACKBIRD_PROJECT: fx.project, BBDB_AUTO_CONTEXT: "true", BBDB_AUTO_CONTEXT_DYNAMIC: "off", BBDB_DYNAMIC_CONTEXT_DIR: fx.stateDir },
  });
  assert.equal(disabled.status, 0, disabled.stderr);
  const coordinationOnly = JSON.parse(disabled.stdout) as { hookSpecificOutput?: { hookEventName?: string; additionalContext?: string } };
  assert.equal(coordinationOnly.hookSpecificOutput?.hookEventName, "PostToolUse");
  assert.match(coordinationOnly.hookSpecificOutput?.additionalContext ?? "", /BBDB SHARED WORKSPACE/u);
  assert.doesNotMatch(coordinationOnly.hookSpecificOutput?.additionalContext ?? "", /BBDB DYNAMIC CONTEXT/u);
  assert.equal(loadDynamicActivationState({ project: fx.project, root: fx.root, session_id: input.session_id }, { stateDir: fx.stateDir }), null);

  const disabledWithDiagnostics = spawnSync(process.execPath, [HOOK_ENTRY, "--event", "PostToolUse", "--db", fx.dbPath], {
    cwd: fx.root, input: `${JSON.stringify(input)}\n`, encoding: "utf8", windowsHide: true, timeout: 15_000,
    env: { ...process.env, CODEX_SESSION_ID: input.session_id, BLACKBIRD_PROJECT: fx.project, BBDB_AUTO_CONTEXT: "true", BBDB_AUTO_CONTEXT_DYNAMIC: "off", BBDB_AUTO_CONTEXT_DIAGNOSTICS: "true", BBDB_DYNAMIC_CONTEXT_DIR: fx.stateDir },
  });
  assert.equal(disabledWithDiagnostics.status, 0, disabledWithDiagnostics.stderr);
  assert.match(disabledWithDiagnostics.stderr, /reason=hook_disabled/u);

  const failedOpen = spawnSync(process.execPath, [HOOK_ENTRY, "--event", "PostToolUse", "--db", join(fx.directory, "missing.db")], {
    cwd: fx.root, input: `${JSON.stringify(input)}\n`, encoding: "utf8", windowsHide: true, timeout: 15_000,
    env: { ...process.env, CODEX_SESSION_ID: input.session_id, BLACKBIRD_PROJECT: fx.project, BBDB_AUTO_CONTEXT_DYNAMIC: "true", BBDB_DYNAMIC_CONTEXT_DIR: fx.stateDir },
  });
  assert.equal(failedOpen.status, 0, failedOpen.stderr);
  assert.deepEqual(JSON.parse(failedOpen.stdout), {});
});

