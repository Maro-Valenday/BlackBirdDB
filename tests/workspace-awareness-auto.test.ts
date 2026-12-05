import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runCodexContextHook } from "../src/codex/automatic-context-hook.ts";
import { refreshCodebaseMap } from "../src/core/codebase-map.ts";
import { openCoordinationStore } from "../src/core/coordination-store.ts";
import { deriveWorkspaceIdentity, listCoordinationEvents, listPresence, publishCoordinationEvent } from "../src/core/workspace-coordination.ts";
import { migrate, openStore } from "../src/core/store.ts";

function project(base: string, name: string): string {
  const root = join(base, name);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name }), "utf8");
  return root;
}

test("automatic shared context crosses sessions in one project and stays isolated across roots", () => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-workspace-auto-"));
  const dbPath = join(base, "blackbird.db");
  const coordinationPath = `${dbPath}.ignored.db`;
  const rootA = project(base, "project-a");
  const rootB = project(base, "project-b");
  const setup = openStore({ path: dbPath, schemaCheck: "skip" });
  try { migrate(setup.db); } finally { setup.close(); }
  const env = { BLACKBIRD_DB: dbPath, BBDB_HOOK_ALLOWED_DB_ROOT: base, BLACKBIRD_COORDINATION_DB: coordinationPath, BBDB_AUTO_CONTEXT: "true", BBDB_WORKSPACE_CONTEXT_MAX_CHARS: "4000" };
  try {
    runCodexContextHook({ event: "SessionStart", cwd: rootA, session_id: "session-a", source: "startup" }, env, dbPath);
    runCodexContextHook({ event: "UserPromptSubmit", cwd: rootA, session_id: "session-a", prompt: "Investigate provider boundary" }, env, dbPath);
    const writer = openCoordinationStore({ env: { BLACKBIRD_DB: dbPath, BLACKBIRD_COORDINATION_DB: `${dbPath}.ignored.db` } });
    try {
      publishCoordinationEvent(writer.db, deriveWorkspaceIdentity(rootA, "different-display-label"), {
        session_id: "session-a",
        event_type: "DISCOVERY",
        payload: { result: "provider boundary is shared" },
        confidence: "CONFIRMED",
        provenance: "test-observation",
        evidence_refs: ["bbdb:evidence:provider-boundary"],
        dedup_key: "provider-boundary-discovery",
      });
    } finally { writer.close(); }

    const sameProject = runCodexContextHook({ event: "UserPromptSubmit", cwd: rootA, session_id: "session-b", prompt: "Continue investigation" }, env, dbPath);
    assert.match(sameProject, /provider boundary is shared|DISCOVERY/u);

    const otherProject = runCodexContextHook({ event: "UserPromptSubmit", cwd: rootB, session_id: "session-c", prompt: "Unrelated task" }, env, dbPath);
    assert.doesNotMatch(otherProject, /provider boundary is shared|DISCOVERY/u);
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("dynamic retrieval can be disabled without disabling coordination heartbeat and events", () => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-workspace-auto-off-"));
  const dbPath = join(base, "blackbird.db");
  const coordinationPath = `${dbPath}.ignored.db`;
  const root = project(base, "project");
  const setup = openStore({ path: dbPath, schemaCheck: "skip" });
  try { migrate(setup.db); } finally { setup.close(); }
  const env = { BLACKBIRD_DB: dbPath, BBDB_HOOK_ALLOWED_DB_ROOT: base, BLACKBIRD_COORDINATION_DB: coordinationPath, BBDB_AUTO_CONTEXT: "true", BBDB_AUTO_CONTEXT_DYNAMIC: "off" };
  try {
    const output = runCodexContextHook({ event: "PostToolUse", cwd: root, session_id: "session-off", tool_name: "write_file", tool_use_id: "tool-off", tool_input: { path: "src/x.ts" }, tool_response: "PASS src/x.test.ts" }, env, dbPath);
    assert.match(output, /BBDB SHARED WORKSPACE/u);
    runCodexContextHook({ event: "PostToolUse", cwd: root, session_id: "session-shell", tool_name: "shell", tool_use_id: "tool-shell-edit", tool_input: { command: "apply_patch src/y.ts" }, tool_response: "" }, env, dbPath);
    const check = openCoordinationStore({ env: { BLACKBIRD_DB: dbPath, BLACKBIRD_COORDINATION_DB: `${dbPath}.ignored.db` } });
    try {
      const events = listCoordinationEvents(check.db, deriveWorkspaceIdentity(root, "ignored-label"), "session-off");
      const touched = events.find((event) => event.event_type === "FILE_TOUCHED");
      assert.ok(touched);
      assert.match(String(touched.payload_json), /"access":"modify"/u);
      assert.ok(events.some((event) => event.event_type === "TEST_RESULT"));
      const shellEdit = events.find((event) => event.event_type === "FILE_TOUCHED" && String(event.payload_json).includes("src/y.ts"));
      assert.match(String(shellEdit?.payload_json), /"access":"modify"/u);
    } finally { check.close(); }
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("PostToolUse shares an error blocker category without tool response text", () => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-workspace-tool-error-private-"));
  const dbPath = join(base, "blackbird.db");
  const root = project(base, "project");
  const setup = openStore({ path: dbPath, schemaCheck: "skip" });
  try { migrate(setup.db); } finally { setup.close(); }
  const env = { BLACKBIRD_DB: dbPath, BBDB_HOOK_ALLOWED_DB_ROOT: base, BBDB_AUTO_CONTEXT: "true", BBDB_AUTO_CONTEXT_DYNAMIC: "off" };
  const confidential = "CONFIDENTIAL-TOOL-OUTPUT-NOT-FOR-SHARING-62C1";
  const confidentialSymbol = "CONFIDENTIAL_TOOL_OUTPUT_MARKER_62C1";
  try {
    runCodexContextHook({ event: "PostToolUse", cwd: root, session_id: "session-writer", tool_name: "read_file", tool_use_id: "tool-error", tool_input: { path: "src/resolver.ts" }, tool_response: {
      stderr: "Error: " + confidential + "\nfunction " + confidentialSymbol + "() {}",
      stdout: "PASS " + confidential + " tests/private.test.ts\nimport \"" + confidentialSymbol + "\"",
    } }, env, dbPath);
    const readerOutput = runCodexContextHook({ event: "UserPromptSubmit", cwd: root, session_id: "session-reader", prompt: "Inspect provider" }, env, dbPath);
    assert.doesNotMatch(readerOutput, /CONFIDENTIAL-TOOL-OUTPUT-NOT-FOR-SHARING-62C1|CONFIDENTIAL_TOOL_OUTPUT_MARKER_62C1/u);
    assert.match(readerOutput, /BLOCKER/u);
    assert.match(readerOutput, /tool error observed/u);
    const store = openCoordinationStore({ env: { BLACKBIRD_DB: dbPath } });
    try {
      const identity = deriveWorkspaceIdentity(root, "workspace-auto");
      const events = listCoordinationEvents(store.db, identity, "session-reader");
      const blockers = events.filter((event) => event.event_type === "BLOCKER");
      assert.equal(blockers.length, 1);
      assert.match(String(blockers[0]?.payload_json), /tool error observed/u);
      const fileEvent = events.find((event) => event.event_type === "FILE_TOUCHED");
      assert.match(String(fileEvent?.payload_json), /"access":"read"/u);
      assert.ok(events.some((event) => event.event_type === "TEST_RESULT"));
      assert.equal(events.some((event) => event.event_type === "DISCOVERY"), false);
      assert.doesNotMatch(JSON.stringify(events), /CONFIDENTIAL-TOOL-OUTPUT-NOT-FOR-SHARING-62C1|CONFIDENTIAL_TOOL_OUTPUT_MARKER_62C1/u);
      assert.doesNotMatch(JSON.stringify(listPresence(store.db, identity)), /CONFIDENTIAL-TOOL-OUTPUT-NOT-FOR-SHARING-62C1|CONFIDENTIAL_TOOL_OUTPUT_MARKER_62C1/u);
      assert.equal(events.some((event) => event.event_type === "CONFLICT"), false);
    } finally { store.close(); }
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("private mode does not republish private focus when the session switches back to shared", () => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-workspace-private-mode-"));
  const dbPath = join(base, "blackbird.db");
  const coordinationPath = `${dbPath}.ignored.db`;
  const root = project(base, "project");
  const setup = openStore({ path: dbPath, schemaCheck: "skip" });
  try { migrate(setup.db); } finally { setup.close(); }
  const env = { BLACKBIRD_DB: dbPath, BBDB_HOOK_ALLOWED_DB_ROOT: base, BLACKBIRD_COORDINATION_DB: coordinationPath, BBDB_AUTO_CONTEXT: "true", BBDB_AUTO_CONTEXT_DYNAMIC: "off", BBDB_WORKSPACE_CONTEXT_MAX_CHARS: "4000" };
  const privateEnv = { ...env, BBDB_WORKSPACE_PRIVATE_MODE: "true" };
  try {
    runCodexContextHook({ event: "SessionStart", cwd: root, session_id: "session-private", source: "startup" }, privateEnv, dbPath);
    runCodexContextHook({ event: "UserPromptSubmit", cwd: root, session_id: "session-private", prompt: "private objective" }, privateEnv, dbPath);
    const privateToolContext = runCodexContextHook({ event: "PostToolUse", cwd: root, session_id: "session-private", tool_name: "read_file", tool_use_id: "private-tool", tool_input: { path: "src/private.ts" }, tool_response: "private result" }, privateEnv, dbPath);
    assert.match(privateToolContext, /src\/private\.ts/u);
    assert.doesNotMatch(privateToolContext, /private objective/u);
    const otherSession = runCodexContextHook({ event: "UserPromptSubmit", cwd: root, session_id: "session-other", prompt: "public objective" }, env, dbPath);
    assert.doesNotMatch(otherSession, /session-private|private objective|src\/private\.ts/u);

    runCodexContextHook({ event: "PostToolUse", cwd: root, session_id: "session-private", tool_name: "read_file", tool_use_id: "shared-tool", tool_input: { path: "src/shared.ts" }, tool_response: "read complete" }, env, dbPath);
    const afterSwitch = runCodexContextHook({ event: "UserPromptSubmit", cwd: root, session_id: "session-other", prompt: "public objective" }, env, dbPath);
    assert.match(afterSwitch, /session-private/u);
    assert.doesNotMatch(afterSwitch, /private objective|src\/private\.ts/u);
    assert.match(afterSwitch, /src\/shared\.ts/u);

    runCodexContextHook({ event: "SessionStart", cwd: root, session_id: "session-private-prompt", source: "startup" }, privateEnv, dbPath);
    runCodexContextHook({ event: "UserPromptSubmit", cwd: root, session_id: "session-private-prompt", prompt: "second private objective" }, privateEnv, dbPath);
    runCodexContextHook({ event: "UserPromptSubmit", cwd: root, session_id: "session-private-prompt", prompt: "new shared objective" }, env, dbPath);
    const afterPromptSwitch = runCodexContextHook({ event: "UserPromptSubmit", cwd: root, session_id: "session-other", prompt: "public objective" }, env, dbPath);
    assert.doesNotMatch(afterPromptSwitch, /second private objective/u);
    assert.match(afterPromptSwitch, /task=general/u);
    assert.doesNotMatch(afterPromptSwitch, /new shared objective/u);
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("credential-shaped prompts are omitted from shared presence and events", () => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-workspace-secret-prompt-"));
  const dbPath = join(base, "blackbird.db");
  const coordinationPath = `${dbPath}.ignored.db`;
  const root = project(base, "project");
  const setup = openStore({ path: dbPath, schemaCheck: "skip" });
  try { migrate(setup.db); } finally { setup.close(); }
  const env = { BLACKBIRD_DB: dbPath, BBDB_HOOK_ALLOWED_DB_ROOT: base, BLACKBIRD_COORDINATION_DB: coordinationPath, BBDB_AUTO_CONTEXT: "true" };
  const syntheticCredential = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  try {
    const output = runCodexContextHook({ event: "UserPromptSubmit", cwd: root, session_id: "session-secret", prompt: `Inspect provider using ${syntheticCredential}` }, env, dbPath);
    assert.doesNotMatch(output, /ghp_/u);
    const store = openCoordinationStore({ env: { BLACKBIRD_DB: dbPath, BLACKBIRD_COORDINATION_DB: `${dbPath}.ignored.db` } });
    try {
      const identity = deriveWorkspaceIdentity(root, "workspace-auto");
      const events = listCoordinationEvents(store.db, identity, "session-reader");
      const presence = listPresence(store.db, identity);
      assert.doesNotMatch(JSON.stringify(events), /ghp_/u);
      assert.doesNotMatch(JSON.stringify(presence), /ghp_/u);
      assert.equal(events.some((event) => event.event_type === "TASK_STARTED" && JSON.stringify(event).includes(syntheticCredential)), false);
    } finally { store.close(); }
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("default shared task focus does not publish prompt text", () => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-workspace-prompt-default-off-"));
  const dbPath = join(base, "blackbird.db");
  const root = project(base, "project");
  const mapDir = join(base, "codebase-map");
  mkdirSync(join(root, "src", "core"), { recursive: true });
  writeFileSync(join(root, "src", "core", "bae-codex-provider.ts"), "export function routeBaeCodexProvider() {}\n", "utf8");
  refreshCodebaseMap(root, { cacheDir: mapDir });
  const setup = openStore({ path: dbPath, schemaCheck: "skip" });
  try { migrate(setup.db); } finally { setup.close(); }
  const env = { BLACKBIRD_DB: dbPath, BBDB_HOOK_ALLOWED_DB_ROOT: base, BBDB_CODEBASE_MAP_DIR: mapDir, BBDB_AUTO_CONTEXT: "true", BBDB_AUTO_CONTEXT_DYNAMIC: "off" };
  const confidential = "CONFIDENTIAL-NOT-FOR-SHARING-6F93";
  const prompt = `${confidential} Review provider boundary. ${"Keep the investigation within the current module and report confirmed evidence. ".repeat(5)}`;
  const taskPrompt = "Implement the BAE provider boundary while preserving context privacy and run focused tests.";
  try {
    runCodexContextHook({ event: "UserPromptSubmit", cwd: root, session_id: "session-default-off", prompt }, env, dbPath);
    runCodexContextHook({ event: "UserPromptSubmit", cwd: root, session_id: "session-task", prompt: taskPrompt }, env, dbPath);
    const readerOutput = runCodexContextHook({ event: "UserPromptSubmit", cwd: root, session_id: "session-reader", prompt: "Continue provider work." }, env, dbPath);
    const sharedContext = /\[BBDB SHARED WORKSPACE\][\s\S]*?\[\/BBDB SHARED WORKSPACE\]/u.exec(readerOutput)?.[0] ?? "";
    assert.notEqual(sharedContext, "", "a second session should receive the project feed");
    const store = openCoordinationStore({ env: { BLACKBIRD_DB: dbPath } });
    try {
      const identity = deriveWorkspaceIdentity(root, "workspace-auto");
      const events = listCoordinationEvents(store.db, identity, "session-reader");
      const presence = listPresence(store.db, identity);
      const shared = JSON.stringify({ events, presence, sharedContext });
      assert.match(shared, /prompt_submitted/u);
      assert.ok(shared.includes("review"));
      assert.match(shared, /implementation/u);
      assert.match(shared, /src\/core\/bae-codex-provider\.ts/u);
      assert.doesNotMatch(shared, /BAE provider boundary/u);
      assert.doesNotMatch(shared, /Review provider boundary/u);
      assert.doesNotMatch(shared, /CONFIDENTIAL-NOT-FOR-SHARING-6F93/u);
      assert.doesNotMatch(shared, /prompt_fingerprint|fingerprint/u);
      assert.equal(shared.includes(prompt), false);
      assert.equal(shared.includes(taskPrompt), false);
    } finally { store.close(); }
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("actionable task focus stays useful without sharing sensitive prompt terms", () => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-workspace-prompt-sensitive-focus-"));
  const dbPath = join(base, "blackbird.db");
  const root = project(base, "project");
  const mapDir = join(base, "codebase-map");
  mkdirSync(join(root, "src", "core"), { recursive: true });
  writeFileSync(join(root, "src", "core", "bae-codex-provider.ts"), "export function routeBaeCodexProvider() {}\n", "utf8");
  refreshCodebaseMap(root, { cacheDir: mapDir });
  const setup = openStore({ path: dbPath, schemaCheck: "skip" });
  try { migrate(setup.db); } finally { setup.close(); }
  const env = { BLACKBIRD_DB: dbPath, BBDB_HOOK_ALLOWED_DB_ROOT: base, BBDB_CODEBASE_MAP_DIR: mapDir, BBDB_AUTO_CONTEXT: "true", BBDB_AUTO_CONTEXT_DYNAMIC: "off" };
  const prompt = "Please investigate my private medical diagnosis for patient migraine while reviewing the BAE provider boundary.";
  try {
    runCodexContextHook({ event: "UserPromptSubmit", cwd: root, session_id: "session-sensitive-focus", prompt }, env, dbPath);
    const context = runCodexContextHook({ event: "UserPromptSubmit", cwd: root, session_id: "session-focus-reader", prompt: "Continue the provider investigation." }, env, dbPath);
    assert.match(context, /investigation src\/core\/bae-codex-provider\.ts/u);
    assert.doesNotMatch(context, /private medical diagnosis|patient migraine|BAE provider boundary/iu);
    const store = openCoordinationStore({ env: { BLACKBIRD_DB: dbPath } });
    try {
      const identity = deriveWorkspaceIdentity(root, "workspace-auto");
      const shared = JSON.stringify({
        events: listCoordinationEvents(store.db, identity, "session-focus-reader"),
        presence: listPresence(store.db, identity),
      });
      assert.match(shared, /investigation src\/core\/bae-codex-provider\.ts/u);
      assert.doesNotMatch(shared, /private medical diagnosis|patient migraine|BAE provider boundary/iu);
    } finally { store.close(); }
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("conflict context preserves both confirmed statements and their source event IDs", () => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-workspace-conflict-context-"));
  const root = project(base, "project");
  const dbPath = join(base, "blackbird.db");
  const setup = openStore({ path: dbPath, schemaCheck: "skip" });
  try { migrate(setup.db); } finally { setup.close(); }
  const env = { BLACKBIRD_DB: dbPath, BBDB_HOOK_ALLOWED_DB_ROOT: base, BBDB_AUTO_CONTEXT: "true", BBDB_AUTO_CONTEXT_DYNAMIC: "off", BBDB_WORKSPACE_CONTEXT_MAX_CHARS: "512" };
  const identity = deriveWorkspaceIdentity(root, "workspace-auto");
  try {
    runCodexContextHook({ event: "SessionStart", cwd: root, session_id: "session-active-agent", source: "startup" }, env, dbPath);
    const store = openCoordinationStore({ env: { BLACKBIRD_DB: dbPath } });
    let firstId = "";
    let secondId = "";
    try {
      firstId = String(publishCoordinationEvent(store.db, identity, {
        session_id: "session-a", event_type: "DECISION", dedup_key: "provider-a",
        payload: { decision: `Use provider A ${"with verified retry behavior ".repeat(8)}`, scope: "src/core/provider.ts" }, confidence: "CONFIRMED", provenance: "verification-a", evidence_refs: ["evidence:a"],
      }).event_id);
      secondId = String(publishCoordinationEvent(store.db, identity, {
        session_id: "session-b", event_type: "DECISION", dedup_key: "provider-b",
        payload: { decision: `Use provider B ${"with incompatible fallback behavior ".repeat(8)}`, scope: "SRC\\CORE\\PROVIDER.TS" }, confidence: "CONFIRMED", provenance: "verification-b", evidence_refs: ["evidence:b"],
      }).event_id);
    } finally { store.close(); }

    const context = runCodexContextHook({ event: "UserPromptSubmit", cwd: root, session_id: "session-reader", prompt: "Review the provider decisions" }, env, dbPath);
    assert.match(context, /contradictory_confirmed_result/u);
    assert.match(context, /Use provider A/u);
    assert.match(context, /Use provider B/u);
    assert.match(context, new RegExp(firstId, "u"));
    assert.match(context, new RegExp(secondId, "u"));
    const shared = /\[BBDB SHARED WORKSPACE\][\s\S]*?\[\/BBDB SHARED WORKSPACE\]/u.exec(context)?.[0] ?? "";
    assert.ok(Array.from(shared).length <= 512, "conflict context stays inside the minimum workspace budget");
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("prompt text is never published, even when the legacy opt-in flag is set", () => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-workspace-prompt-opt-in-"));
  const dbPath = join(base, "blackbird.db");
  const root = project(base, "project");
  const setup = openStore({ path: dbPath, schemaCheck: "skip" });
  try { migrate(setup.db); } finally { setup.close(); }
  const env = { BLACKBIRD_DB: dbPath, BBDB_HOOK_ALLOWED_DB_ROOT: base, BBDB_AUTO_CONTEXT: "true", BBDB_WORKSPACE_PUBLISH_PROMPT_SUMMARY: "true" };
  const confidential = "CONFIDENTIAL-OPTIN-NOT-FOR-SHARING-942B";
  try {
    runCodexContextHook({ event: "UserPromptSubmit", cwd: root, session_id: "session-opt-in", prompt: `${confidential} Investigate provider boundary` }, env, dbPath);
    const readerOutput = runCodexContextHook({ event: "UserPromptSubmit", cwd: root, session_id: "session-reader", prompt: "Continue" }, env, dbPath);
    assert.doesNotMatch(readerOutput, /CONFIDENTIAL-OPTIN-NOT-FOR-SHARING-942B/u);
    assert.doesNotMatch(readerOutput, /Investigate provider boundary/u);
    assert.match(readerOutput, /investigation/u);
    const store = openCoordinationStore({ env: { BLACKBIRD_DB: dbPath } });
    try {
      const identity = deriveWorkspaceIdentity(root, "workspace-auto");
      assert.doesNotMatch(JSON.stringify(listCoordinationEvents(store.db, identity, "session-reader")), /CONFIDENTIAL-OPTIN-NOT-FOR-SHARING-942B/u);
      assert.doesNotMatch(JSON.stringify(listPresence(store.db, identity)), /CONFIDENTIAL-OPTIN-NOT-FOR-SHARING-942B/u);
    } finally { store.close(); }
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("sensitive topic words are not shared in the automatic prompt focus", () => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-workspace-private-topic-"));
  const dbPath = join(base, "blackbird.db");
  const root = project(base, "project");
  const setup = openStore({ path: dbPath, schemaCheck: "skip" });
  try { migrate(setup.db); } finally { setup.close(); }
  const env = { BLACKBIRD_DB: dbPath, BBDB_HOOK_ALLOWED_DB_ROOT: base, BBDB_AUTO_CONTEXT: "true", BBDB_AUTO_CONTEXT_DYNAMIC: "off" };
  const prompt = "My medical diagnosis is migraine and I need help planning care privately.";
  try {
    runCodexContextHook({ event: "UserPromptSubmit", cwd: root, session_id: "session-sensitive-topic", prompt }, env, dbPath);
    const readerOutput = runCodexContextHook({ event: "UserPromptSubmit", cwd: root, session_id: "session-topic-reader", prompt: "Continue." }, env, dbPath);
    assert.match(readerOutput, /general/u);
    assert.doesNotMatch(readerOutput, /medical|diagnosis|migraine|planning care/u);
    const store = openCoordinationStore({ env: { BLACKBIRD_DB: dbPath } });
    try {
      const identity = deriveWorkspaceIdentity(root, "workspace-auto");
      assert.doesNotMatch(JSON.stringify(listCoordinationEvents(store.db, identity, "session-topic-reader")), /medical|diagnosis|migraine|planning care/u);
      assert.doesNotMatch(JSON.stringify(listPresence(store.db, identity)), /medical|diagnosis|migraine|planning care/u);
    } finally { store.close(); }
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
