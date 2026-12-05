import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { deriveWorkspaceIdentity, publishCoordinationEvent, registerPresence } from "../src/core/workspace-coordination.ts";
import { openMigratedStore } from "./support/migrated-store.ts";
import { callTool, listTools, type ToolContext } from "../src/mcp/tools.ts";

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "bbdb-collective-mcp-"));
  const root = join(base, "project");
  mkdirSync(root, { recursive: true });
  const store = openMigratedStore({ path: join(base, "primary.db") });
  const identity = deriveWorkspaceIdentity(root, "collective-mcp-project");
  const now = new Date("2026-11-12T00:00:00.000Z");
  function context(sessionId: string | null): ToolContext {
    return {
      db: () => store.db,
      sessionId,
      coordinationSessionId: sessionId,
      root,
      defaultProject: "collective-mcp-project",
      now: () => now,
    };
  }
  function call(operation: string, args: Record<string, unknown>, session = "session-a", projectRoot = root) {
    return callTool("codebase_experience", { operation, ...args }, { ...context(session), root: projectRoot });
  }
  return { base, root, store, identity, now, context, call, close() { store.close(); rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }); } };
}

test("collective operations are advertised on codebase_experience with closed argument scope", () => {
  const tool = listTools().find((entry) => entry.name === "codebase_experience");
  assert.ok(tool);
  const schema = tool.inputSchema as Record<string, unknown>;
  assert.equal(schema.additionalProperties, false);
  const properties = schema.properties as Record<string, Record<string, unknown>>;
  const operations = properties.operation?.enum as string[];
  for (const name of ["collective_ingest", "collective_fuse", "collective_inspect", "collective_context", "collective_learning", "collective_retract", "collective_bridge"]) assert.ok(operations.includes(name));
  assert.deepEqual(properties.collective_scope?.enum, ["SESSION", "PROJECT", "WORKSPACE", "GLOBAL"]);
});

test("collective MCP binds identity to server root and blocks retraction by nonparticipant", () => {
  const fx = fixture();
  try {
    registerPresence(fx.store.db, fx.identity, { session_id: "session-a" });
    const published = publishCoordinationEvent(fx.store.db, fx.identity, {
      session_id: "session-a", event_type: "DISCOVERY", visibility: "PROJECT_SHARED",
      payload: { task_id: "task-a", strategy: "CODE_TRACE", confidence: "HYPOTHESIS" },
    });
    const ingested = fx.call("collective_ingest", { source_event_id: String(published.event_id) });
    assert.equal(ingested.isError, undefined, ingested.content[0]?.text);
    assert.equal((ingested.structuredContent as Record<string, unknown>).status, "RECORDED");
    const collectiveId = String((ingested.structuredContent as Record<string, unknown>).collective_id);

    const denied = fx.call("collective_retract", { collective_id: collectiveId, reason: "not my record" }, "session-b");
    assert.equal((denied.structuredContent as Record<string, unknown>).status, "DENIED");
    const anonymous = fx.call("collective_retract", { collective_id: collectiveId, reason: "anonymous" }, "");
    assert.equal((anonymous.structuredContent as Record<string, unknown>).status, "UNATTRIBUTED");

    const foreignRoot = join(fx.base, "foreign");
    mkdirSync(foreignRoot, { recursive: true });
    const isolated = fx.call("collective_inspect", {}, "session-a", foreignRoot);
    assert.equal(isolated.isError, undefined);
    assert.deepEqual(isolated.structuredContent, []);

    const extraField = fx.call("collective_inspect", { collective_id: collectiveId, task: "should reject" });
    assert.equal(extraField.isError, true);
    assert.match(extraField.content[0]?.text ?? "", /not applicable/u);
  } finally { fx.close(); }
});

test("collective learning diagnostics keep unverified source events out of training", () => {
  const fx = fixture();
  try {
    registerPresence(fx.store.db, fx.identity, { session_id: "session-a" });
    const published = publishCoordinationEvent(fx.store.db, fx.identity, {
      session_id: "session-a", event_type: "TEST_RESULT", visibility: "PROJECT_SHARED",
      payload: { task_id: "task-unverified", strategy: "TEST_FIRST", outcome: "SUCCESS", confidence: "HYPOTHESIS", evidence_refs: ["unregistered-evidence"] },
      evidence_refs: ["unregistered-evidence"],
    });
    const ingested = fx.call("collective_ingest", { source_event_id: String(published.event_id) });
    assert.equal((ingested.structuredContent as Record<string, unknown>).status, "RECORDED");
    const learning = fx.call("collective_learning", { current_revision: fx.identity.revision });
    assert.equal(learning.isError, undefined, learning.content[0]?.text);
    assert.deepEqual((learning.structuredContent as Record<string, unknown>).signals, []);
  } finally { fx.close(); }
});

test("collective scope is server-bound and fusion requires a participating session", () => {
  const fx = fixture();
  try {
    registerPresence(fx.store.db, fx.identity, { session_id: "session-a" });
    registerPresence(fx.store.db, fx.identity, { session_id: "session-b" });
    registerPresence(fx.store.db, fx.identity, { session_id: "session-c" });
    const first = publishCoordinationEvent(fx.store.db, fx.identity, {
      session_id: "session-a", event_type: "DISCOVERY", visibility: "PROJECT_SHARED",
      payload: { task_id: "task-scope", strategy: "CODE_TRACE" },
    });
    const second = publishCoordinationEvent(fx.store.db, fx.identity, {
      session_id: "session-b", event_type: "DISCOVERY", visibility: "PROJECT_SHARED",
      payload: { task_id: "task-scope", strategy: "CODE_TRACE" },
    });
    const one = fx.call("collective_ingest", { source_event_id: String(first.event_id) }, "session-a");
    const two = fx.call("collective_ingest", { source_event_id: String(second.event_id) }, "session-b");
    const denied = fx.call("collective_fuse", {
      collective_ids: [String((one.structuredContent as Record<string, unknown>).collective_id), String((two.structuredContent as Record<string, unknown>).collective_id)],
    }, "session-c");
    assert.equal((denied.structuredContent as Record<string, unknown>).status, "DENIED");
    const scoped = fx.call("collective_inspect", { collective_scope: "SESSION" }, "session-a");
    assert.equal(scoped.isError, undefined, scoped.content[0]?.text);
    const records = scoped.structuredContent as Array<Record<string, unknown>>;
    assert.ok(records.every((row) => row.source_session_id === "session-a"));
  } finally { fx.close(); }
});
