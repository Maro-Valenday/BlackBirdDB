import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { openCoordinationStore } from "../src/core/coordination-store.ts";
import { openCoordinationPlaneStore } from "../src/core/coordination-plane-store.ts";
import { migrate, openStore } from "../src/core/store.ts";
import { callTool, listTools, type ToolContext } from "../src/mcp/tools.ts";

function payload(result: ReturnType<typeof callTool>): any {
  assert.equal(result.isError, undefined, result.content?.[0]?.text);
  return result.structuredContent;
}

test("ai_panic workspace operations use the primary coordination SQLite and server-derived identity", () => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-workspace-awareness-mcp-"));
  const dbPath = join(base, "blackbird.db");
  const root = join(base, "workspace");
  mkdirSync(root, { recursive: true });
  const primary = openStore({ path: dbPath, schemaCheck: "skip" });
  migrate(primary.db);
  const coordinationPath = `${dbPath}.coordination.db`;
  const coordination = openCoordinationStore({ env: { BLACKBIRD_DB: dbPath, BLACKBIRD_COORDINATION_DB: coordinationPath } });
  const panicCalls = { count: 0 };
  const context = (sessionId: string): ToolContext => ({
    db: () => primary.db,
    coordinationStore: () => coordination,
    sessionId,
    coordinationSessionId: sessionId,
    root,
    defaultProject: "mcp-workspace",
    aiPanicStore: () => { panicCalls.count++; throw new Error("coordination must not open AI Panic DB"); },
  });
  try {
    const operations = (listTools().find((tool) => tool.name === "ai_panic")?.inputSchema.properties as Record<string, any>).operation.enum as string[];
    assert.ok(operations.includes("presence_register"));
    assert.ok(operations.includes("event_feed"));
    assert.ok(operations.includes("claim_acquire"));
    assert.ok(operations.includes("handoff_offer"));

    const a = context("session-a");
    const b = context("session-b");
    const presence = payload(callTool("ai_panic", { operation: "presence_register", agent_id: "agent-a", metadata: { role: "worker" } }, a));
    assert.equal(presence.session_id, "session-a");
    payload(callTool("ai_panic", { operation: "event_publish", event_type: "TASK_STARTED", payload: { task: "one" }, dedup_key: "event-one" }, a));
    const feed = payload(callTool("ai_panic", { operation: "event_feed" }, b));
    assert.ok(feed.some((item: Record<string, unknown>) => item.event_type === "TASK_STARTED"));

    const claim = payload(callTool("ai_panic", { operation: "claim_acquire", paths: ["src/core"] }, a));
    assert.equal(typeof claim.claim_id, "string");
    const conflict = payload(callTool("ai_panic", { operation: "claim_acquire", paths: ["src/core/store.ts"] }, b));
    assert.equal(conflict.conflict.session_id, "session-a");
    payload(callTool("ai_panic", { operation: "presence_register" }, b));

    const handoff = payload(callTool("ai_panic", { operation: "handoff_offer", to_session: "session-b", claim_id: claim.claim_id, summary: "continue" }, a));
    assert.equal(payload(callTool("ai_panic", { operation: "handoff_accept", handoff_id: handoff.handoff_id }, b)).accepted, true);
    assert.equal(panicCalls.count, 0);
    assert.ok(primary.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='coordination_sessions'").get());
    assert.ok(coordination.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='coordination_sessions'").get());
    assert.ok(Number(coordination.db.prepare("SELECT count(*) AS count FROM coordination_events").get()?.count ?? 0) > 0);
    assert.ok(coordination.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='coordination_sessions'").get());
  } finally {
    coordination.close();
    primary.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("MCP private mode keeps subsequent events and claims session-private", () => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-workspace-private-mcp-"));
  const dbPath = join(base, "blackbird.db");
  const root = join(base, "workspace");
  mkdirSync(root, { recursive: true });
  const primary = openStore({ path: dbPath, schemaCheck: "skip" });
  migrate(primary.db);
  const coordination = openCoordinationStore({ env: { BLACKBIRD_DB: dbPath } });
  const context = (sessionId: string): ToolContext => ({
    db: () => primary.db,
    coordinationStore: () => coordination,
    sessionId,
    coordinationSessionId: sessionId,
    root,
    defaultProject: "private-mcp",
  });
  try {
    const owner = context("owner");
    const reader = context("reader");
    payload(callTool("ai_panic", { operation: "presence_register", private_mode: true }, owner));
    payload(callTool("ai_panic", { operation: "event_publish", event_type: "DISCOVERY", visibility: "PROJECT_SHARED", payload: { result: "private finding" } }, owner));
    payload(callTool("ai_panic", { operation: "claim_acquire", paths: ["src/private.ts"] }, owner));
    const publicEvents = payload(callTool("ai_panic", { operation: "event_feed" }, reader));
    const publicClaims = payload(callTool("ai_panic", { operation: "claim_inspect" }, reader));
    assert.equal(publicEvents.some((event: Record<string, unknown>) => JSON.stringify(event).includes("private finding")), false);
    assert.equal(publicClaims.some((claim: Record<string, unknown>) => claim.session_id === "owner"), false);
    assert.ok(payload(callTool("ai_panic", { operation: "event_feed" }, owner)).some((event: Record<string, unknown>) => JSON.stringify(event).includes("private finding")));
    assert.ok(payload(callTool("ai_panic", { operation: "claim_inspect" }, owner)).some((claim: Record<string, unknown>) => claim.session_id === "owner"));
  } finally {
    coordination.close();
    primary.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("handoffs from private sessions require a recipient and remain scoped to participants", () => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-workspace-private-handoff-"));
  const dbPath = join(base, "blackbird.db");
  const root = join(base, "workspace");
  mkdirSync(root, { recursive: true });
  const primary = openStore({ path: dbPath, schemaCheck: "skip" });
  migrate(primary.db);
  const coordination = openCoordinationStore({ env: { BLACKBIRD_DB: dbPath } });
  const context = (sessionId: string): ToolContext => ({
    db: () => primary.db,
    coordinationStore: () => coordination,
    sessionId,
    coordinationSessionId: sessionId,
    root,
    defaultProject: "private-handoff",
  });
  try {
    const owner = context("owner");
    const recipient = context("recipient");
    const observer = context("observer");
    payload(callTool("ai_panic", { operation: "presence_register", private_mode: true }, owner));
    payload(callTool("ai_panic", { operation: "presence_register" }, recipient));
    payload(callTool("ai_panic", { operation: "presence_register" }, observer));

    const untargeted = callTool("ai_panic", { operation: "handoff_offer", summary: "PRIVATE-HANDOFF-BROADCAST-LEAK" }, owner);
    assert.equal(untargeted.isError, true);
    assert.match(String(untargeted.content?.[0]?.text), /private sessions must target a specific recipient/u);

    const privateOffer = payload(callTool("ai_panic", {
      operation: "handoff_offer",
      to_session: "recipient",
      summary: "PRIVATE-TARGETED-HANDOFF",
    }, owner));
    const ownerHandoffs = payload(callTool("ai_panic", { operation: "handoff_list" }, owner));
    const recipientHandoffs = payload(callTool("ai_panic", { operation: "handoff_list" }, recipient));
    const observerHandoffs = payload(callTool("ai_panic", { operation: "handoff_list" }, observer));
    assert.ok(JSON.stringify(ownerHandoffs).includes("PRIVATE-TARGETED-HANDOFF"));
    assert.ok(JSON.stringify(recipientHandoffs).includes("PRIVATE-TARGETED-HANDOFF"));
    assert.equal(JSON.stringify(observerHandoffs).includes("PRIVATE-TARGETED-HANDOFF"), false);
    const observerEvents = payload(callTool("ai_panic", { operation: "event_feed" }, observer));
    assert.equal(JSON.stringify(observerEvents).includes(String(privateOffer.handoff_id)), false);
    assert.equal(JSON.stringify(observerEvents).includes("PRIVATE-TARGETED-HANDOFF"), false);
    assert.equal(payload(callTool("ai_panic", { operation: "handoff_accept", handoff_id: privateOffer.handoff_id }, recipient)).accepted, true);
    assert.ok(JSON.stringify(payload(callTool("ai_panic", { operation: "handoff_list" }, recipient))).includes("PRIVATE-TARGETED-HANDOFF"));

    payload(callTool("ai_panic", { operation: "presence_register", private_mode: false }, owner));
    const sharedTargeted = payload(callTool("ai_panic", {
      operation: "handoff_offer",
      to_session: "recipient",
      summary: "SHARED-TARGETED-HANDOFF",
    }, owner));
    assert.ok(JSON.stringify(payload(callTool("ai_panic", { operation: "handoff_list" }, recipient))).includes("SHARED-TARGETED-HANDOFF"));
    assert.equal(JSON.stringify(payload(callTool("ai_panic", { operation: "handoff_list" }, observer))).includes("SHARED-TARGETED-HANDOFF"), false);
    assert.equal(JSON.stringify(payload(callTool("ai_panic", { operation: "event_feed" }, observer))).includes(String(sharedTargeted.handoff_id)), false);

    const broadcast = payload(callTool("ai_panic", {
      operation: "handoff_offer",
      summary: "PROJECT-BROADCAST-HANDOFF",
    }, owner));
    assert.ok(JSON.stringify(payload(callTool("ai_panic", { operation: "handoff_list" }, observer))).includes("PROJECT-BROADCAST-HANDOFF"));
    assert.equal(payload(callTool("ai_panic", { operation: "handoff_accept", handoff_id: broadcast.handoff_id }, recipient)).accepted, true);
    const observedBroadcast = payload(callTool("ai_panic", { operation: "handoff_list" }, observer)) as Array<Record<string, unknown>>;
    const acceptedBroadcast = observedBroadcast.find((handoff) => handoff.handoff_id === broadcast.handoff_id);
    assert.equal(acceptedBroadcast?.status, "ACCEPTED");
    assert.ok(JSON.stringify(payload(callTool("ai_panic", { operation: "event_feed" }, observer))).includes(String(broadcast.handoff_id)));
  } finally {
    coordination.close();
    primary.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("coordination operations use the server-bound session instead of request metadata", () => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-workspace-bound-session-"));
  const dbPath = join(base, "blackbird.db");
  const root = join(base, "workspace");
  mkdirSync(root, { recursive: true });
  const primary = openStore({ path: dbPath, schemaCheck: "skip" });
  migrate(primary.db);
  const coordination = openCoordinationStore({ env: { BLACKBIRD_DB: dbPath } });
  const context = (metadataSessionId: string, boundSessionId: string): ToolContext => ({
    db: () => primary.db,
    coordinationStore: () => coordination,
    sessionId: metadataSessionId,
    coordinationSessionId: boundSessionId,
    root,
    defaultProject: "bound-session",
  });
  try {
    payload(callTool("ai_panic", { operation: "presence_register", private_mode: true }, context("claimed-owner", "bound-owner")));
    const forged = context("bound-owner", "unrelated-reader");
    const presence = payload(callTool("ai_panic", { operation: "presence_list" }, forged));
    assert.equal(JSON.stringify(presence).includes("bound-owner"), false);
    payload(callTool("ai_panic", { operation: "presence_register" }, forged));
    assert.ok(JSON.stringify(payload(callTool("ai_panic", { operation: "presence_list" }, forged))).includes("unrelated-reader"));
  } finally {
    coordination.close();
    primary.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("Coordination Core shares session tasks while legacy AI Panic remains isolated", () => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-workspace-private-legacy-"));
  const dbPath = join(base, "blackbird.db");
  const root = join(base, "workspace");
  mkdirSync(root, { recursive: true });
  const primary = openStore({ path: dbPath, schemaCheck: "skip" });
  migrate(primary.db);
  const coordination = openCoordinationStore({ env: { BLACKBIRD_DB: dbPath } });
  const coordinationPlane = openCoordinationPlaneStore({
    env: { BLACKBIRD_DB: dbPath, BLACKBIRD_COORDINATION_DB: join(base, "coordination.db") },
  });
  const context = (sessionId: string): ToolContext => ({
    db: () => primary.db,
    coordinationStore: () => coordination,
    coordinationPlaneStore: () => coordinationPlane,
    sessionId,
    coordinationSessionId: sessionId,
    coordinationPlaneSessionId: sessionId,
    root,
    defaultProject: "private-legacy",
  });
  try {
    const owner = context("owner");
    const reader = context("reader");
    payload(callTool("ai_panic", { operation: "presence_register", private_mode: true, metadata: { focus: "private rich focus" } }, owner));
    const registered = payload(callTool("coordination", { operation: "register_session", declared_task: "PRIVATE_LEGACY_TASK" }, owner));
    assert.equal((registered.session as Record<string, unknown>).declared_task, "PRIVATE_LEGACY_TASK");
    const publicSessions = payload(callTool("coordination", { operation: "list_sessions" }, reader));
    const sharedSession = (publicSessions.sessions as Array<Record<string, unknown>>).find((row) => row.session_id === "owner");
    assert.equal(sharedSession?.declared_task, "PRIVATE_LEGACY_TASK");
    payload(callTool("coordination", { operation: "set_task", declared_task: "PRIVATE_SET_TASK" }, owner));
    const updatedSessions = payload(callTool("coordination", { operation: "list_sessions" }, reader));
    assert.equal(
      (updatedSessions.sessions as Array<Record<string, unknown>>).find((row) => row.session_id === "owner")?.declared_task,
      "PRIVATE_SET_TASK",
    );
    assert.ok(coordination.db.prepare("SELECT 1 FROM coordination_sessions WHERE session_id='owner'").get());
    assert.ok(coordinationPlane.db.prepare("SELECT 1 FROM coordination_sessions WHERE session_id='owner'").get());
    assert.notEqual(coordination.path, coordinationPlane.path);
  } finally {
    coordinationPlane.close();
    coordination.close();
    primary.close();
    rmSync(base, { recursive: true, force: true });
  }
});

