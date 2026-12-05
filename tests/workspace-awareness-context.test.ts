import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runCodexContextHook } from "../src/codex/automatic-context-hook.ts";
import { openCoordinationStore } from "../src/core/coordination-store.ts";
import { deriveWorkspaceIdentity, publishCoordinationEvent } from "../src/core/workspace-coordination.ts";
import { migrate, openStore } from "../src/core/store.ts";

test("Codex hooks publish bounded workspace events and inject shared coordination state", () => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-workspace-awareness-"));
  const root = join(base, "project");
  const dbPath = join(base, "blackbird.db");
  const coordinationPath = `${dbPath}.ignored.db`;
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "workspace-awareness", type: "module" }), "utf8");
  const setup = openStore({ path: dbPath, schemaCheck: "skip" });
  try { migrate(setup.db); } finally { setup.close(); }
  const env = { BLACKBIRD_DB: dbPath, BBDB_HOOK_ALLOWED_DB_ROOT: base, BLACKBIRD_COORDINATION_DB: coordinationPath, BBDB_AUTO_CONTEXT: "true", BBDB_WORKSPACE_CONTEXT_MAX_CHARS: "4000" };
  const session = "session-awareness";
  try {
    runCodexContextHook({ event: "SessionStart", cwd: root, session_id: session, source: "startup" }, env, dbPath);
    runCodexContextHook({ event: "SessionStart", cwd: root, session_id: "session-awareness-peer", source: "startup" }, env, dbPath);
    runCodexContextHook({ event: "UserPromptSubmit", cwd: root, session_id: session, prompt: "Inspect the resolver" }, env, dbPath);
    const context = runCodexContextHook({ event: "PostToolUse", cwd: root, session_id: session, tool_name: "write_file", tool_use_id: "tool-1", tool_input: { path: "src/example.ts" }, tool_response: "PASS src/example.test.ts" }, env, dbPath);
    const peerContext = runCodexContextHook({ event: "UserPromptSubmit", cwd: root, session_id: "session-awareness-peer", prompt: "Continue resolver work" }, env, dbPath);
    assert.match(context, /\[BBDB SHARED WORKSPACE\]/u);
    assert.match(context, /ACTIVE AGENTS/u);
    assert.match(context, /FILE_TOUCHED/u);
    assert.match(context, /TEST_RESULT/u);
    assert.match(peerContext, /files=src\/example\.ts/u);
    const check = openCoordinationStore({ env: { BLACKBIRD_DB: dbPath, BLACKBIRD_COORDINATION_DB: coordinationPath } });
    try {
      const coordinationTables = check.db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type='table' AND name IN ('coordination_sessions','coordination_events','coordination_claims','coordination_handoffs')").get() as { count?: number } | undefined;
      assert.equal(Number(coordinationTables?.count ?? 0), 4);
    } finally { check.close(); }
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("shared context includes bounded decision content, rationale and evidence metadata", () => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-workspace-awareness-decision-"));
  const root = join(base, "project");
  const dbPath = join(base, "blackbird.db");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "workspace-awareness-decision", type: "module" }), "utf8");
  const setup = openStore({ path: dbPath, schemaCheck: "skip" });
  try { migrate(setup.db); } finally { setup.close(); }
  const env = { BLACKBIRD_DB: dbPath, BBDB_HOOK_ALLOWED_DB_ROOT: base, BBDB_AUTO_CONTEXT: "true", BBDB_AUTO_CONTEXT_DYNAMIC: "off", BBDB_WORKSPACE_CONTEXT_MAX_CHARS: "4000" };
  const identity = deriveWorkspaceIdentity(root, "workspace-awareness-decision");
  const rationale = "This preserves the current resolver retry contract. " + "Additional supporting detail. ".repeat(16);
  try {
    const store = openCoordinationStore({ env: { BLACKBIRD_DB: dbPath } });
    try {
      publishCoordinationEvent(store.db, identity, {
        session_id: "session-decider",
        event_type: "DECISION",
        payload: { decision: "Use provider A", rationale, scope: "src/core/provider.ts" },
        confidence: "CONFIRMED",
        provenance: "test-confirmed-decision",
        evidence_refs: ["bbdb:evidence:provider-choice"],
        dedup_key: "provider-choice-decision",
      });
      publishCoordinationEvent(store.db, identity, {
        session_id: "session-unmeasured-decider",
        event_type: "DECISION",
        payload: { decision: "Try provider B", rationale: "No evidence was registered." },
        confidence: "UNMEASURED",
        dedup_key: "provider-choice-unmeasured-decision",
      });
    } finally { store.close(); }

    const context = runCodexContextHook({ event: "UserPromptSubmit", cwd: root, session_id: "session-reader", prompt: "Review provider routing" }, env, dbPath);
    assert.match(context, /DECISION/u);
    assert.match(context, /Use provider A/u);
    assert.match(context, /resolver retry contract/u);
    assert.match(context, /src\/core\/provider\.ts/u);
    assert.match(context, /CONFIRMED/u);
    assert.match(context, /test-confirmed-decision/u);
    assert.match(context, /bbdb:evidence:provider-choice/u);
    assert.equal(context.includes(rationale), false);
    const policy = openStore({ path: dbPath, readonly: true });
    try {
      const recommendation = policy.db.prepare("SELECT feature_json FROM experience_brain_recommendations ORDER BY created_at DESC LIMIT 1").get() as { feature_json?: unknown } | undefined;
      assert.ok(recommendation);
      const profile = JSON.parse(String(recommendation.feature_json)) as { dimensions?: Record<string, number> };
      assert.equal(profile.dimensions?.project_decision_signal, 1 / 3);
    } finally { policy.close(); }
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("UserPromptSubmit preserves the coordination cursor while delivering only new events", () => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-workspace-awareness-cursor-"));
  const root = join(base, "project");
  const dbPath = join(base, "blackbird.db");
  const coordinationPath = `${dbPath}.ignored.db`;
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "workspace-awareness-cursor", type: "module" }), "utf8");
  const setup = openStore({ path: dbPath, schemaCheck: "skip" });
  try { migrate(setup.db); } finally { setup.close(); }
  const env = { BLACKBIRD_DB: dbPath, BBDB_HOOK_ALLOWED_DB_ROOT: base, BLACKBIRD_COORDINATION_DB: coordinationPath, BBDB_AUTO_CONTEXT: "true", BBDB_WORKSPACE_CONTEXT_MAX_CHARS: "4000" };
  const session = "session-cursor";
  const identity = deriveWorkspaceIdentity(root, "workspace-awareness-cursor");
  const publish = (dedupKey: string, result: string) => {
    const store = openCoordinationStore({ env: { BLACKBIRD_DB: dbPath, BLACKBIRD_COORDINATION_DB: coordinationPath } });
    try {
      publishCoordinationEvent(store.db, identity, {
        session_id: "session-other",
        event_type: "DISCOVERY",
        payload: { result },
        confidence: "CONFIRMED",
        provenance: "test-observation",
        evidence_refs: [`test:${dedupKey}`],
        dedup_key: dedupKey,
      });
    } finally { store.close(); }
  };
  try {
    runCodexContextHook({ event: "SessionStart", cwd: root, session_id: session, source: "startup" }, env, dbPath);
    runCodexContextHook({ event: "UserPromptSubmit", cwd: root, session_id: session, prompt: "Start cursor test" }, env, dbPath);
    publish("cursor-first", "first discovery");

    const firstDelivery = runCodexContextHook({ event: "UserPromptSubmit", cwd: root, session_id: session, prompt: "Continue cursor test" }, env, dbPath);
    assert.match(firstDelivery, /first discovery/u);

    const repeated = runCodexContextHook({ event: "UserPromptSubmit", cwd: root, session_id: session, prompt: "Continue cursor test again" }, env, dbPath);
    assert.doesNotMatch(repeated, /first discovery/u);

    publish("cursor-second", "second discovery");
    const secondDelivery = runCodexContextHook({ event: "UserPromptSubmit", cwd: root, session_id: session, prompt: "Read the new discovery" }, env, dbPath);
    assert.match(secondDelivery, /second discovery/u);
    assert.doesNotMatch(secondDelivery, /first discovery/u);
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("workspace feed prioritizes the latest bounded event window without replay", () => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-workspace-awareness-backlog-"));
  const root = join(base, "project");
  const dbPath = join(base, "blackbird.db");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "workspace-awareness-backlog", type: "module" }), "utf8");
  const setup = openStore({ path: dbPath, schemaCheck: "skip" });
  try { migrate(setup.db); } finally { setup.close(); }
  const env = { BLACKBIRD_DB: dbPath, BBDB_HOOK_ALLOWED_DB_ROOT: base, BBDB_AUTO_CONTEXT: "true", BBDB_WORKSPACE_CONTEXT_MAX_CHARS: "8000", BBDB_AUTO_CONTEXT_DYNAMIC: "off" };
  const identity = deriveWorkspaceIdentity(root, "workspace-awareness-backlog");
  try {
    runCodexContextHook({ event: "SessionStart", cwd: root, session_id: "session-backlog", source: "startup" }, env, dbPath);
    const store = openCoordinationStore({ env: { BLACKBIRD_DB: dbPath } });
    try {
      for (let index = 0; index < 70; index += 1) {
        publishCoordinationEvent(store.db, identity, {
          session_id: "session-writer",
          event_type: "DISCOVERY",
          payload: { result: `backlog-marker-${index}` },
          confidence: "UNMEASURED",
          provenance: "test-observation",
          evidence_refs: [`test:backlog:${index}`],
          dedup_key: `backlog:${index}`,
        });
      }
    } finally { store.close(); }
    const first = runCodexContextHook({ event: "UserPromptSubmit", cwd: root, session_id: "session-backlog", prompt: "drain backlog" }, env, dbPath);
    assert.match(first, /backlog-marker-69/u);
    assert.doesNotMatch(first, /backlog-marker-0/u);
    const second = runCodexContextHook({ event: "UserPromptSubmit", cwd: root, session_id: "session-backlog", prompt: "drain backlog again" }, env, dbPath);
    assert.doesNotMatch(second, /backlog-marker-69/u);
    assert.doesNotMatch(second, /backlog-marker-0/u);
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("shared feed sanitizes imported event values before adding them to prompt context", () => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-workspace-awareness-feed-redaction-"));
  const root = join(base, "project");
  const dbPath = join(base, "blackbird.db");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "workspace-awareness-feed-redaction", type: "module" }), "utf8");
  const setup = openStore({ path: dbPath, schemaCheck: "skip" });
  try { migrate(setup.db); } finally { setup.close(); }
  const env = { BLACKBIRD_DB: dbPath, BBDB_HOOK_ALLOWED_DB_ROOT: base, BBDB_AUTO_CONTEXT: "true", BBDB_AUTO_CONTEXT_DYNAMIC: "off" };
  const identity = deriveWorkspaceIdentity(root, "workspace-awareness-feed-redaction");
  const credential = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  try {
    runCodexContextHook({ event: "SessionStart", cwd: root, session_id: "session-reader", source: "startup" }, env, dbPath);
    const store = openCoordinationStore({ env: { BLACKBIRD_DB: dbPath } });
    try {
      store.db.prepare(`INSERT INTO coordination_events(
        event_id,source_event_id,project_id,workspace_id,root_key,branch,revision,session_id,agent_id,
        event_type,timestamp,payload_json,deduplication_key,source_dedupe_key,evidence_classification,status,visibility,expires_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        "imported-untrusted-event", "legacy-event", identity.project_id, identity.workspace_id, identity.root_key,
        identity.branch ?? null, identity.revision ?? null, "session-writer", "session-writer", "DISCOVERY",
        new Date().toISOString(), JSON.stringify({
          payload: { summary: `finding ${credential}`, evidence_refs: ["evidence:valid", credential], nested: { token: "sensitive-nested-value" } },
          provenance: "legacy-import", confidence: "OBSERVED", evidence_refs: [], status: "ACTIVE",
        }), "imported-untrusted-dedupe", "legacy-dedupe", "OBSERVED", "ACTIVE", "PROJECT_SHARED",
        new Date(Date.now() + 60_000).toISOString(),
      );
    } finally { store.close(); }

    const context = runCodexContextHook({ event: "UserPromptSubmit", cwd: root, session_id: "session-reader", prompt: "Review current findings" }, env, dbPath);
    assert.match(context, /evidence:valid/u);
    assert.doesNotMatch(context, /ghp_|sensitive-nested-value/u);
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
