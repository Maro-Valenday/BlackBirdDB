import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { openCoordinationStore } from "../src/core/coordination-store.ts";
import { openCoordinationPlaneStore, type CoordinationPlaneStore } from "../src/core/coordination-plane-store.ts";
import { deriveWorkspaceIdentity, publishCoordinationEvent, registerPresence } from "../src/core/workspace-coordination.ts";
import { openMigratedStore } from "./support/migrated-store.ts";
import { callTool, listTools, type ToolContext, type ToolResult } from "../src/mcp/tools.ts";
import { createServer, codexSessionIdFromEnvironment, SESSION_ID_META_KEY } from "../src/mcp/server.ts";
import { runCodexContextHook } from "../src/codex/automatic-context-hook.ts";

type JsonObject = Record<string, unknown>;

function valueOf(result: ToolResult): JsonObject {
  assert.equal(result.isError, undefined, result.content[0]?.text);
  assert.ok(result.structuredContent && typeof result.structuredContent === "object");
  return result.structuredContent as JsonObject;
}

function errorOf(result: ToolResult): JsonObject {
  assert.equal(result.isError, true, result.content[0]?.text);
  assert.ok(result.structuredContent && typeof result.structuredContent === "object");
  return result.structuredContent as JsonObject;
}

function listOf(value: JsonObject, key: string): JsonObject[] {
  const list = value[key];
  assert.ok(Array.isArray(list), "expected " + key + " array");
  return list as JsonObject[];
}

function rpcTool(
  server: ReturnType<typeof createServer>,
  requestId: number,
  name: string,
  args: JsonObject,
  callerSessionId: string | null,
): JsonObject {
  const response = JSON.parse(server.handleLine(JSON.stringify({
    jsonrpc: "2.0",
    id: requestId,
    method: "tools/call",
    params: {
      name,
      arguments: args,
      ...(callerSessionId === null ? {} : { _meta: { [SESSION_ID_META_KEY]: callerSessionId } }),
    },
  })) ?? "") as JsonObject;
  assert.equal(response["error"], undefined);
  return valueOf(response["result"] as ToolResult);
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-coordination-mcp-"));
  const primaryPath = join(dir, "blackbird.db");
  const primary = openMigratedStore({ path: primaryPath });
  const legacyCoordination = openCoordinationStore({ env: { BLACKBIRD_DB: primaryPath } });
  const coordination = openCoordinationPlaneStore({
    env: { BLACKBIRD_DB: primaryPath, BLACKBIRD_COORDINATION_DB: join(dir, "coordination.db") },
    cwd: dir,
  });
  const root = join(dir, "project");
  mkdirSync(root, { recursive: true });
  let now = new Date("2026-10-30T10:00:00.000Z");

  function context(
    sessionId: string | null,
    projectRoot = root,
    label = "OpenCode-Test",
    requestId?: string | number,
  ): ToolContext {
    return {
      db: () => primary.db,
      sessionId,
      coordinationSessionId: sessionId,
      coordinationPlaneSessionId: sessionId,
      root: projectRoot,
      defaultProject: label,
      requestId,
      now: () => new Date(now),
      coordinationStore: () => legacyCoordination,
      coordinationPlaneStore: () => coordination,
    };
  }

  function call(
    sessionId: string | null,
    operation: string,
    args: JsonObject = {},
    options: {
      projectRoot?: string;
      label?: string;
      requestId?: string | number;
      store?: () => CoordinationPlaneStore;
    } = {},
  ): ToolResult {
    return callTool(
      "coordination",
      { operation, ...args },
      {
        ...context(sessionId, options.projectRoot ?? root, options.label ?? "OpenCode-Test", options.requestId),
        ...(options.store === undefined ? {} : { coordinationPlaneStore: options.store }),
      },
    );
  }

  function close(): void {
    primary.close();
    legacyCoordination.close();
    coordination.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }

  return {
    dir,
    primaryPath,
    root,
    primary,
    legacyCoordination,
    coordination,
    context,
    call,
    advance(ms: number) {
      now = new Date(now.getTime() + ms);
    },
    close,
  };
}

test("coordination MCP advertises the V1 operations with a closed schema", () => {
  const tool = listTools().find((item) => item.name === "coordination");
  assert.ok(tool, "coordination tool must be registered");
  assert.equal(tool.inputSchema["additionalProperties"], false);
  const properties = tool.inputSchema["properties"] as JsonObject;
  assert.equal(Object.hasOwn(properties, "session_id"), false, "coordination ownership must not be a tool argument");
  assert.equal(Object.hasOwn(properties, "root"), false, "mutating identity must come from the server root");
  const operationSchema = properties["operation"] as JsonObject;
  const operations = operationSchema["enum"] as string[];
  for (const operation of [
    "register_session", "list_sessions", "get_session", "set_status", "set_task", "set_blockers",
    "heartbeat", "finish_session", "create_task", "list_tasks", "get_task", "update_task", "events",
    "snapshot", "warning",
  ]) assert.ok(operations.includes(operation), "missing operation " + operation);
});

test("JSON-RPC routes coordination through a separate sidecar and trusted host identity", () => {
  const f = fixture();
  const primaryVersion = Number((f.primary.db.prepare("PRAGMA user_version").get() as JsonObject)["user_version"]);
  const primaryRecords = Number((f.primary.db.prepare("SELECT count(*) AS count FROM records").get() as JsonObject)["count"]);
  const primaryCoordinationTables = Number((f.primary.db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE name='coordination_sessions'").get() as JsonObject)["count"]);
  const server = createServer({
    root: f.root,
    defaultProject: "OpenCode-Test",
    openStore: () => openMigratedStore({ path: f.primaryPath }),
    openCoordinationStore: () => f.legacyCoordination,
    openCoordinationPlaneStore: () => f.coordination,
    trustedHostSessionId: "wire-session",
    log: () => undefined,
  });
  try {
    const listed = JSON.parse(server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })) ?? "") as JsonObject;
    const tools = ((listed["result"] as JsonObject)["tools"] as JsonObject[]);
    assert.ok(tools.some((tool) => tool["name"] === "coordination"));
    assert.equal(server.isStoreOpen(), false, "listing coordination must not open primary memory storage");

    const registered = rpcTool(server, 2, "coordination", { operation: "register_session", declared_task: "MCP transport check" }, "wire-session");
    const registeredId = String((registered["session"] as JsonObject)["session_id"]);
    assert.equal(registeredId, "wire-session", "the trusted host identity owns registration");
    // Runtime tracing is attached to the primary Core even when coordination
    // is explicitly injected as a legacy sidecar.
    assert.equal(server.isStoreOpen(), true, "observability opens the primary Core without moving coordination state");
    assert.notEqual(f.coordination.path, f.primary.path);
    assert.equal(Number((f.primary.db.prepare("PRAGMA user_version").get() as JsonObject)["user_version"]), primaryVersion);
    assert.equal(Number((f.primary.db.prepare("SELECT count(*) AS count FROM records").get() as JsonObject)["count"]), primaryRecords);
    assert.equal(Number((f.primary.db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE name='coordination_sessions'").get() as JsonObject)["count"]), primaryCoordinationTables);
    assert.equal(Number((f.coordination.db.prepare("SELECT count(*) AS count FROM coordination_sessions WHERE session_id=?").get(registeredId) as JsonObject)["count"]), 1);
    assert.equal(f.primary.db.prepare("SELECT 1 FROM coordination_sessions WHERE session_id='wire-session'").get(), undefined);
  } finally {
    server.close();
    f.close();
  }
});

test("transport metadata supplies the coordination identity only when no host identity is bound", () => {
  const f = fixture();
  const server = createServer({
    root: f.root,
    defaultProject: "OpenCode-Test",
    openStore: () => openMigratedStore({ path: f.primaryPath }),
    openCoordinationStore: () => f.legacyCoordination,
    openCoordinationPlaneStore: () => f.coordination,
    trustTransportSessionMetadata: true,
    log: () => undefined,
  });
  try {
    const registered = rpcTool(server, 1, "coordination", { operation: "register_session" }, "metadata-session");
    assert.equal((registered["session"] as JsonObject)["session_id"], "metadata-session");

    const unattributed = rpcTool(server, 2, "coordination", { operation: "register_session" }, null);
    assert.equal(unattributed["status"], "UNATTRIBUTED");
    assert.equal(unattributed["registered"], false);
    assert.equal(Number((f.coordination.db.prepare("SELECT count(*) AS count FROM coordination_sessions").get() as JsonObject)["count"]), 1);
    assert.equal(f.primary.db.prepare("SELECT 1 FROM coordination_sessions WHERE session_id='metadata-session'").get(), undefined);
    assert.equal(server.isStoreOpen(), true, "runtime trace keeps the primary Core observable");
  } finally {
    server.close();
    f.close();
  }
});

test("embedded server rejects metadata identity unless its transport is trusted", () => {
  const f = fixture();
  const server = createServer({
    root: f.root,
    defaultProject: "OpenCode-Test",
    openStore: () => openMigratedStore({ path: f.primaryPath }),
    openCoordinationPlaneStore: () => f.coordination,
    log: () => undefined,
  });
  try {
    const result = rpcTool(server, 1, "coordination", { operation: "register_session" }, "spoofed-session");
    assert.equal(result["status"], "UNATTRIBUTED");
    assert.equal(result["registered"], false);
    assert.equal(f.coordination.db.prepare("SELECT 1 FROM coordination_sessions WHERE session_id='spoofed-session'").get(), undefined);
  } finally {
    server.close();
    f.close();
  }
});

test("caller metadata cannot claim ownership; coordination is project-visible while AI Panic private state stays protected", () => {
  const f = fixture();
  const options = {
    root: f.root,
    defaultProject: "OpenCode-Test",
    openStore: () => openMigratedStore({ path: f.primaryPath }),
    log: () => undefined,
  };
  const owner = createServer({ ...options, openCoordinationStore: () => f.legacyCoordination, openCoordinationPlaneStore: () => f.coordination, trustedHostSessionId: "owner-session" });
  const reader = createServer({ ...options, openCoordinationStore: () => f.legacyCoordination, openCoordinationPlaneStore: () => f.coordination, trustedHostSessionId: "reader-session" });
  try {
    const presence = rpcTool(owner, 1, "ai_panic", { operation: "presence_register", private_mode: true }, "owner-label");
    const ownerSessionId = String(presence["session_id"]);
    assert.notEqual(ownerSessionId, "owner-label");
    rpcTool(owner, 2, "coordination", { operation: "register_session", declared_task: "private task" }, "owner-label");
    rpcTool(owner, 3, "ai_panic", {
      operation: "event_publish",
      event_type: "DISCOVERY",
      payload: { summary: "private coordination finding" },
    }, "owner-label");
    const claim = rpcTool(owner, 4, "ai_panic", { operation: "claim_acquire", paths: ["src/private.ts"] }, "owner-label");
    const claimId = String(claim["claim_id"]);

    const publicFeed = rpcTool(reader, 5, "ai_panic", { operation: "event_feed" }, ownerSessionId);
    const publicSessions = rpcTool(reader, 6, "coordination", { operation: "list_sessions" }, ownerSessionId);
    const targetedRead = rpcTool(reader, 7, "coordination", { operation: "get_session", target_session_id: ownerSessionId }, ownerSessionId);
    const release = rpcTool(reader, 8, "ai_panic", { operation: "claim_release", claim_id: claimId }, ownerSessionId);
    const ownerFeed = rpcTool(owner, 9, "ai_panic", { operation: "event_feed" }, "different-owner-label");
    const ownerClaims = rpcTool(owner, 10, "ai_panic", { operation: "claim_inspect" }, "different-owner-label");

    assert.doesNotMatch(JSON.stringify(publicFeed), /private coordination finding/u);
    assert.equal(listOf(publicSessions, "sessions").some((row) => row["session_id"] === ownerSessionId), true);
    assert.equal((targetedRead["session"] as JsonObject)["session_id"], ownerSessionId);
    assert.equal(release["released"], false);
    assert.match(JSON.stringify(ownerFeed), /private coordination finding/u);
    assert.ok(JSON.stringify(ownerClaims).includes(claimId));
  } finally {
    owner.close();
    reader.close();
    f.close();
  }
});

test("MCP operations use trusted host identities and preserve AI Panic handoffs", () => {
  const f = fixture();
  const ownerSessionId = "66666666-6666-4666-8666-666666666666";
  const recipientSessionId = "77777777-7777-4777-8777-777777777777";
  const options = {
    root: f.root,
    defaultProject: "OpenCode-Test",
    openStore: () => openMigratedStore({ path: f.primaryPath }),
    openCoordinationStore: () => f.legacyCoordination,
    openCoordinationPlaneStore: () => f.coordination,
    log: () => undefined,
  };
  const owner = createServer({ ...options, trustedHostSessionId: ownerSessionId });
  const recipient = createServer({ ...options, trustedHostSessionId: recipientSessionId });
  try {
    const ownerRows = rpcTool(owner, 1, "ai_panic", { operation: "presence_list" }, "forged-owner-label") as unknown as JsonObject[];
    const recipientRows = rpcTool(recipient, 1, "ai_panic", { operation: "presence_list" }, "forged-recipient-label") as unknown as JsonObject[];
    const ownerPresence = ownerRows.find((row) => row["is_current_session"] === true);
    const recipientPresence = recipientRows.find((row) => row["is_current_session"] === true);
    assert.ok(ownerPresence);
    assert.ok(recipientPresence);
    const ownerId = String(ownerPresence["session_id"]);
    const recipientId = String(recipientPresence["session_id"]);
    assert.equal(ownerId, ownerSessionId);
    assert.equal(recipientId, recipientSessionId);
    assert.notEqual(ownerId, "forged-owner-label");
    assert.notEqual(recipientId, "forged-recipient-label");

    const handoff = rpcTool(owner, 2, "ai_panic", {
      operation: "handoff_offer", to_session: recipientId, summary: "continue provider verification", next_step: "run the focused MCP contract check",
    }, "forged-owner-label");
    const wrongRecipient = rpcTool(owner, 3, "ai_panic", { operation: "handoff_accept", handoff_id: handoff["handoff_id"] }, "forged-recipient-label");
    const accepted = rpcTool(recipient, 2, "ai_panic", { operation: "handoff_accept", handoff_id: handoff["handoff_id"] }, "forged-owner-label");
    assert.equal(wrongRecipient["accepted"], false);
    assert.equal(accepted["accepted"], true);
  } finally {
    owner.close();
    recipient.close();
    f.close();
  }
});

test("MCP coordination uses the trusted host session identity and ignores caller metadata", () => {
  const f = fixture();
  const ownerSessionId = "11111111-1111-4111-8111-111111111111";
  const recipientSessionId = "22222222-2222-4222-8222-222222222222";
  const env = { BLACKBIRD_DB: f.primary.path, BLACKBIRD_PROJECT: "OpenCode-Test", BBDB_AUTO_CONTEXT: "true" };
  const options = {
    root: f.root,
    defaultProject: "OpenCode-Test",
    openCoordinationStore: () => f.legacyCoordination,
    openCoordinationPlaneStore: () => f.coordination,
    log: () => undefined,
  };
  const owner = createServer({ ...options, trustedHostSessionId: ownerSessionId });
  const recipient = createServer({ ...options, trustedHostSessionId: recipientSessionId });
  try {
    assert.equal(codexSessionIdFromEnvironment({ CODEX_SESSION_ID: ownerSessionId }), ownerSessionId);
    assert.equal(codexSessionIdFromEnvironment({ CODEX_SESSION_ID: "  " }), null);
    runCodexContextHook({ event: "SessionStart", cwd: f.root, session_id: ownerSessionId, source: "startup" }, env, f.primary.path);
    runCodexContextHook({ event: "SessionStart", cwd: f.root, session_id: recipientSessionId, source: "startup" }, env, f.primary.path);

    const registration = rpcTool(owner, 1, "coordination", { operation: "register_session" }, "spoofed-owner-id");
    assert.equal((registration["session"] as JsonObject)["session_id"], ownerSessionId);

    const ownerRows = rpcTool(owner, 2, "ai_panic", { operation: "presence_list" }, "spoofed-owner-id") as unknown as JsonObject[];
    const recipientRows = rpcTool(recipient, 1, "ai_panic", { operation: "presence_list" }, "spoofed-recipient-id") as unknown as JsonObject[];
    const ownerPresence = ownerRows.find((row) => row["is_current_session"] === true);
    const recipientPresence = recipientRows.find((row) => row["is_current_session"] === true);
    assert.equal(ownerPresence?.["session_id"], ownerSessionId);
    assert.equal(recipientPresence?.["session_id"], recipientSessionId);

    const claim = rpcTool(owner, 3, "ai_panic", { operation: "claim_acquire", paths: ["src/core/provider.ts"] }, "spoofed-owner-id");
    const offered = rpcTool(owner, 4, "ai_panic", {
      operation: "handoff_offer", to_session: recipientSessionId, claim_id: claim["claim_id"], summary: "continue provider work",
    }, "spoofed-owner-id");
    const accepted = rpcTool(recipient, 2, "ai_panic", { operation: "handoff_accept", handoff_id: offered["handoff_id"] }, "spoofed-owner-id");
    assert.equal(accepted["accepted"], true);
    const claims = rpcTool(recipient, 3, "ai_panic", { operation: "claim_inspect" }, "spoofed-recipient-id") as unknown as JsonObject[];
    assert.ok(claims.some((row) => row["claim_id"] === claim["claim_id"] && row["session_id"] === recipientSessionId));
  } finally {
    owner.close();
    recipient.close();
    f.close();
  }
});

test("stdio entry binds coordination identity from the Codex process environment", () => {
  const f = fixture();
  const hostSessionId = "33333333-3333-4333-8333-333333333333";
  try {
    const entry = fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url));
    const request = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "ai_panic",
        arguments: { operation: "presence_list" },
        _meta: { [SESSION_ID_META_KEY]: "spoofed-session-id" },
      },
    });
    const child = spawnSync(process.execPath, [entry], {
      cwd: process.cwd(),
      encoding: "utf8",
      input: `${request}\n`,
      timeout: 10_000,
      env: { ...process.env, BLACKBIRD_DB: f.primary.path, BLACKBIRD_PROJECT: "OpenCode-Test", CODEX_SESSION_ID: hostSessionId },
    });
    assert.equal(child.error, undefined, child.error?.message);
    assert.equal(child.status, 0, child.stderr);
    const response = JSON.parse(child.stdout.trim()) as JsonObject;
    const toolResult = response["result"] as JsonObject;
    const rows = toolResult["structuredContent"] as JsonObject[];
    const current = rows.find((row) => row["is_current_session"] === true);
    assert.equal(current?.["session_id"], hostSessionId);
    assert.equal(rows.some((row) => row["session_id"] === "spoofed-session-id"), false);
  } finally {
    f.close();
  }
});

test("stdio entry accepts MCP metadata fallback from its trusted local host", () => {
  const f = fixture();
  const sessionId = "metadata-stdio-session";
  try {
    const entry = fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url));
    const request = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "coordination",
        arguments: { operation: "register_session", declared_task: "stdio metadata fallback" },
        _meta: { [SESSION_ID_META_KEY]: sessionId },
      },
    });
    const child = spawnSync(process.execPath, [entry], {
      cwd: process.cwd(),
      encoding: "utf8",
      input: `${request}\n`,
      timeout: 10_000,
      env: {
        ...process.env,
        BLACKBIRD_DB: f.primary.path,
        BLACKBIRD_COORDINATION_DB: f.coordination.path,
        BLACKBIRD_PROJECT: "OpenCode-Test",
        CODEX_SESSION_ID: "",
      },
    });
    assert.equal(child.error, undefined, child.error?.message);
    assert.equal(child.status, 0, child.stderr);
    const response = JSON.parse(child.stdout.trim()) as JsonObject;
    const toolResult = response["result"] as JsonObject;
    const content = toolResult["structuredContent"] as JsonObject;
    assert.equal((content["session"] as JsonObject)["session_id"], sessionId);
    assert.equal(f.coordination.db.prepare("SELECT 1 FROM coordination_sessions WHERE session_id=?").get(sessionId) !== undefined, true);
  } finally {
    f.close();
  }
});

test("Codex hook entry rejects a forged session id before reading private coordination", () => {
  const f = fixture();
  const targetSessionId = "44444444-4444-4444-8444-444444444444";
  const attackerSessionId = "55555555-5555-4555-8555-555555555555";
  const marker = "target-private-coordination-marker";
  const identity = deriveWorkspaceIdentity(f.root, "OpenCode-Test");
  registerPresence(f.legacyCoordination.db, identity, { session_id: targetSessionId, private_mode: true });
  publishCoordinationEvent(f.legacyCoordination.db, identity, {
    session_id: targetSessionId,
    event_type: "DISCOVERY",
    payload: { result: marker },
    dedup_key: "private-hook-identity-test",
  });
  const entry = fileURLToPath(new URL("../scripts/codex-context-hook.ts", import.meta.url));
  const input = JSON.stringify({
    hook_event_name: "SessionStart",
    source: "startup",
    cwd: f.root,
    session_id: targetSessionId,
  });
  const runHook = (hostSessionId: string) => spawnSync(process.execPath, [entry, "--event", "SessionStart"], {
    cwd: process.cwd(),
    encoding: "utf8",
    input: `${input}\n`,
    timeout: 10_000,
    env: {
      ...process.env,
      BLACKBIRD_DB: f.primary.path,
      BLACKBIRD_PROJECT: "OpenCode-Test",
      BBDB_AUTO_CONTEXT: "true",
      BBDB_WORKSPACE_PRIVATE_MODE: "true",
      CODEX_SESSION_ID: hostSessionId,
    },
  });
  try {
    const forged = runHook(attackerSessionId);
    assert.equal(forged.error, undefined, forged.error?.message);
    assert.equal(forged.status, 0, forged.stderr);
    assert.equal(forged.stdout.trim(), "{}");
    assert.doesNotMatch(forged.stdout, new RegExp(marker, "u"));
    assert.equal(f.legacyCoordination.db.prepare("SELECT 1 FROM coordination_sessions WHERE session_id=?").get(attackerSessionId), undefined);

    const target = runHook(targetSessionId);
    assert.equal(target.error, undefined, target.error?.message);
    assert.equal(target.status, 0, target.stderr);
    assert.match(target.stdout, new RegExp(marker, "u"));
  } finally {
    f.close();
  }
});

test("MCP registers eight sessions, separates three project roots, and snapshots all projects with optional root filters", () => {
  const f = fixture();
  try {
    for (let i = 0; i < 8; i += 1) {
      const registered = valueOf(f.call("session-" + i, "register_session", { declared_task: "Review component " + i }));
      assert.equal((registered["session"] as JsonObject)["status"], "ACTIVE");
    }
    const listed = listOf(valueOf(f.call("reader", "list_sessions", { limit: 20 })), "sessions");
    assert.equal(listed.length, 8);

    const roots = ["Hub-Thunder", "BlackBirdDB", "Skyrim"].map((name) => {
      const projectRoot = join(f.dir, name);
      mkdirSync(projectRoot, { recursive: true });
      return projectRoot;
    });
    const sessionIds = ["hub-session", "bbdb-session", "skyrim-session"];
    roots.forEach((projectRoot, index) => {
      valueOf(f.call(sessionIds[index]!, "register_session", {}, { projectRoot, label: "OpenCode-Test" }));
    });
    const selected = roots.map((projectRoot, index) => {
      const scoped = listOf(valueOf(f.call(`reader-${index}`, "list_sessions", {}, { projectRoot })), "sessions");
      return scoped.find((session) => session["session_id"] === sessionIds[index]);
    });
    assert.ok(selected.every((item) => item !== undefined));
    assert.equal(new Set(selected.map((item) => (item!["project_id"]))).size, 3);
    assert.equal(new Set(selected.map((item) => item!["canonical_project_root"])).size, 3);

    const allProjects = listOf(valueOf(f.call("reader", "list_sessions", { limit: 20 })), "sessions");
    assert.equal(allProjects.length, 11);
    assert.deepEqual(new Set(allProjects.map((session) => session["declared_project"])), new Set(["OpenCode-Test"]));
    const allSnapshot = valueOf(f.call("reader", "snapshot", { max_bytes: 12_000, limit: 20 }));
    assert.equal((allSnapshot["active_sessions"] as JsonObject[]).length, 11);
    assert.equal((allSnapshot["projects"] as JsonObject[]).length, 4);

    const snapshot = valueOf(f.call("reader", "snapshot", { max_bytes: 4_096 }, { projectRoot: roots[1] }));
    const normalizedRoots = roots.map((root) => root.replace(/\\/gu, "/"));
    const canonicalScopedRoot = process.platform === "win32" ? normalizedRoots[1]!.toLocaleLowerCase("en-US") : normalizedRoots[1]!;
    assert.ok(JSON.stringify(snapshot).length <= 4096);
    assert.ok(JSON.stringify(snapshot).includes(canonicalScopedRoot));
    assert.ok(!JSON.stringify(snapshot).includes(normalizedRoots[0]!));
  } finally {
    f.close();
  }
});

test("heartbeat expiry marks a session STALE and heartbeat revives it", () => {
  const f = fixture();
  try {
    const registered = valueOf(f.call("session-heartbeat", "register_session", { ttl_ms: 1000 }));
    assert.equal((registered["session"] as JsonObject)["status"], "ACTIVE");
    f.advance(1500);
    const stale = listOf(valueOf(f.call("reader", "list_sessions")), "sessions")
      .find((session) => session["session_id"] === "session-heartbeat");
    assert.equal(stale?.["status"], "STALE");
    const filtered = listOf(valueOf(f.call("reader", "list_sessions", { include_stale: false })), "sessions");
    assert.equal(filtered.some((session) => session["session_id"] === "session-heartbeat"), false);

    const revived = valueOf(f.call("session-heartbeat", "heartbeat", { ttl_ms: 5000 }));
    assert.equal((revived["session"] as JsonObject)["status"], "ACTIVE");
    const events = listOf(valueOf(f.call("reader", "events", { after_cursor: 0, limit: 100 })), "events");
    assert.ok(events.some((event) => event["event_type"] === "SESSION_STALE"));
    assert.ok(events.some((event) => event["event_type"] === "SESSION_HEARTBEAT"));
  } finally {
    f.close();
  }
});

test("session status, declared task, blockers, and finish transitions are exposed through MCP", () => {
  const f = fixture();
  try {
    valueOf(f.call("session-lifecycle", "register_session"));
    const blocked = valueOf(f.call("session-lifecycle", "set_status", { status: "BLOCKED" }));
    assert.equal((blocked["session"] as JsonObject)["status"], "BLOCKED");
    const created = valueOf(f.call("session-lifecycle", "create_task", { title: "Inspect pointer" }));
    const currentTaskId = String((created["task"] as JsonObject)["task_id"]);
    const task = valueOf(f.call("session-lifecycle", "set_task", { declared_task: "Inspect the connector" }));
    assert.equal((task["session"] as JsonObject)["declared_task"], "Inspect the connector");
    assert.equal((task["session"] as JsonObject)["current_task_id"], currentTaskId);
    const blockers = valueOf(f.call("session-lifecycle", "set_blockers", { blockers: ["waiting for credentials"] }));
    assert.deepEqual((blockers["session"] as JsonObject)["blockers"], ["waiting for credentials"]);

    const finished = valueOf(f.call("session-lifecycle", "finish_session", { status: "COMPLETED" }));
    assert.equal((finished["session"] as JsonObject)["status"], "COMPLETED");
    const session = valueOf(f.call("reader", "get_session", { target_session_id: "session-lifecycle", project_root: f.root }));
    assert.equal((session["session"] as JsonObject)["status"], "COMPLETED");
    const events = listOf(valueOf(f.call("reader", "events", { after_cursor: 0, limit: 100 })), "events");
    assert.ok(events.some((event) => event["event_type"] === "SESSION_STATUS_CHANGED"));
    assert.ok(events.some((event) => event["event_type"] === "SESSION_FINISHED"));
  } finally {
    f.close();
  }
});

test("coordination reads span projects and canonical root filters isolate results", () => {
  const f = fixture();
  try {
    const otherRoot = join(f.dir, "other-project");
    mkdirSync(otherRoot, { recursive: true });
    valueOf(f.call("session-a", "register_session", { declared_task: "Hub task" }));
    const otherRegistered = valueOf(f.call("session-b", "register_session", { declared_task: "Other task" }, { projectRoot: otherRoot, label: "OpenCode-Test" }));
    const otherProjectId = String((otherRegistered["session"] as JsonObject)["project_id"]);
    valueOf(f.call("session-a", "create_task", { title: "Hub coordination task" }));
    valueOf(f.call("session-b", "create_task", { title: "Other coordination task" }, { projectRoot: otherRoot, label: "OpenCode-Test" }));

    const allSessions = listOf(valueOf(f.call("reader", "list_sessions", { limit: 20 })), "sessions");
    assert.deepEqual(new Set(allSessions.map((row) => row["session_id"])), new Set(["session-a", "session-b"]));
    const allTasks = listOf(valueOf(f.call("reader", "list_tasks", { limit: 20 })), "tasks");
    assert.deepEqual(new Set(allTasks.map((row) => row["owner_session_id"])), new Set(["session-a", "session-b"]));
    const allEvents = listOf(valueOf(f.call("reader", "events", { limit: 100 })), "events");
    assert.equal(new Set(allEvents.map((row) => row["project_id"])).size, 2);
    const allSnapshot = valueOf(f.call("reader", "snapshot", { limit: 20, max_bytes: 12_000 }));
    assert.equal((allSnapshot["active_sessions"] as JsonObject[]).length, 2);

    const currentSessions = listOf(valueOf(f.call("reader", "list_sessions", { project_root: f.root, limit: 20 })), "sessions");
    assert.deepEqual(currentSessions.map((row) => row["session_id"]), ["session-a"]);
    const currentTasks = listOf(valueOf(f.call("reader", "list_tasks", { project_root: f.root, limit: 20 })), "tasks");
    assert.deepEqual(currentTasks.map((row) => row["owner_session_id"]), ["session-a"]);
    const currentEvents = listOf(valueOf(f.call("reader", "events", { project_root: f.root, limit: 100 })), "events");
    assert.equal(new Set(currentEvents.map((row) => row["project_id"])).size, 1);
    const currentSnapshot = valueOf(f.call("reader", "snapshot", { project_root: f.root, limit: 20, max_bytes: 12_000 }));
    assert.equal((currentSnapshot["active_sessions"] as JsonObject[]).length, 1);

    const scoped = listOf(valueOf(f.call("session-b", "list_sessions", { project_root: otherRoot, limit: 20 }, { projectRoot: otherRoot, label: "OpenCode-Test" })), "sessions");
    assert.deepEqual(scoped.map((row) => row["session_id"]), ["session-b"]);
    const mismatchedFilter = errorOf(f.call("reader", "list_sessions", { project_id: "prj_not_for_this_root", project_root: otherRoot }));
    assert.equal((mismatchedFilter["error"] as JsonObject)["code"], "COORDINATION_PROJECT_FILTER_MISMATCH");
    const unscopedGet = valueOf(f.call("reader", "get_session", { target_session_id: "session-b" }));
    assert.equal((unscopedGet["session"] as JsonObject)["session_id"], "session-b");
    const bareProjectFilter = errorOf(f.call("reader", "list_sessions", { project_id: otherProjectId }));
    assert.equal((bareProjectFilter["error"] as JsonObject)["code"], "COORDINATION_PROJECT_ROOT_REQUIRED");
    const wrongScope = errorOf(f.call("reader", "get_session", { target_session_id: "session-b", project_root: f.root }));
    assert.equal((wrongScope["error"] as JsonObject)["code"], "COORDINATION_PROJECT_SCOPE_MISMATCH");
    const rightScope = valueOf(f.call("session-b", "get_session", { target_session_id: "session-b", project_root: otherRoot }, { projectRoot: otherRoot, label: "OpenCode-Test" }));
    assert.equal((rightScope["session"] as JsonObject)["session_id"], "session-b");
  } finally {
    f.close();
  }
});

test("task duplicates are reported and only the owner can update a task", () => {
  const f = fixture();
  try {
    valueOf(f.call("owner-a", "register_session"));
    valueOf(f.call("owner-b", "register_session"));
    const fields = {
      title: "Update configuration parser",
      description: "Keep parser behavior compatible with the current config format.",
      dependencies: [],
      affected_components: ["config"],
      declared_file_scope: ["src/config.ts"],
    };
    const first = valueOf(f.call("owner-a", "create_task", fields));
    const firstTask = first["task"] as JsonObject;
    const id = String(firstTask["task_id"]);
    assert.equal(firstTask["owner_session_id"], "owner-a");

    const duplicate = valueOf(f.call("owner-b", "create_task", fields));
    assert.ok(
      duplicate["duplicate_of"] === id ||
      (Array.isArray(duplicate["duplicates"]) && duplicate["duplicates"].includes(id)),
      "matching task must be identified as a duplicate",
    );

    const denied = f.call("owner-b", "update_task", { task_id: id, title: "Take over the task" });
    assert.equal(denied.isError, true, "another session must not mutate the owner's task");
    const stored = valueOf(f.call("reader", "get_task", { task_id: id }));
    assert.equal((stored["task"] as JsonObject)["owner_session_id"], "owner-a");
    assert.equal((stored["task"] as JsonObject)["title"], fields.title);
  } finally {
    f.close();
  }
});

test("event cursor pagination and repeated session registration are idempotent", () => {
  const f = fixture();
  try {
    const registrationArgs = { declared_task: "Inspect event paging", ttl_ms: 5000 };
    const first = valueOf(f.call("session-page", "register_session", registrationArgs, { requestId: "register-1" }));
    const repeated = valueOf(f.call("session-page", "register_session", registrationArgs, { requestId: "register-1" }));
    assert.equal((first["session"] as JsonObject)["generation"], (repeated["session"] as JsonObject)["generation"]);
    valueOf(f.call("session-page", "set_blockers", { blockers: ["waiting on fixture"] }));

    const page1 = listOf(valueOf(f.call("reader", "events", { after_cursor: 0, limit: 1 })), "events");
    assert.equal(page1.length, 1);
    const cursor = Number(page1[0]?.["cursor"]);
    assert.ok(Number.isInteger(cursor) && cursor > 0);
    const page2 = listOf(valueOf(f.call("reader", "events", { after_cursor: cursor, limit: 100 })), "events");
    assert.ok(page2.length > 0);
    assert.ok(page2.every((event) => Number(event["cursor"]) > cursor));
    assert.equal(page2.some((event) => event["event_id"] === page1[0]?.["event_id"]), false);
    assert.ok(page1[0]?.["evidence_classification"]);
    const allEvents = [...page1, ...page2];
    assert.equal(allEvents.filter((event) => event["event_type"] === "SESSION_REGISTERED").length, 1);
  } finally {
    f.close();
  }
});

test("project-root filters isolate sessions and snapshots", () => {
  const f = fixture();
  try {
    const otherRoot = join(f.dir, "other-project");
    mkdirSync(otherRoot, { recursive: true });
    valueOf(f.call("default-rich", "register_session", { declared_task: "Default root work" }));
    valueOf(f.call("other-v1", "register_session", { declared_task: "Other project work" }, { projectRoot: otherRoot }));

    const filteredSessions = listOf(valueOf(f.call("other-v1", "list_sessions", { project_root: otherRoot }, { projectRoot: otherRoot })), "sessions");
    assert.deepEqual(filteredSessions.map((session) => session["session_id"]), ["other-v1"]);
    assert.equal(filteredSessions.some((session) => session["session_id"] === "default-rich"), false);

    const snapshot = valueOf(f.call("other-v1", "snapshot", { project_root: otherRoot }, { projectRoot: otherRoot }));
    const snapshotText = JSON.stringify(snapshot);
    assert.equal(snapshotText.includes("default-rich"), false);
    assert.equal(snapshotText.includes(f.root.replace(/\\/gu, "/")), false);
    const canonicalOtherRoot = process.platform === "win32"
      ? otherRoot.replace(/\\/gu, "/").toLocaleLowerCase("en-US")
      : otherRoot.replace(/\\/gu, "/");
    assert.ok(snapshotText.includes(canonicalOtherRoot));
  } finally { f.close(); }
});

test("V1 event cursors remain strictly increasing and separate from legacy AI Panic events", () => {
  const f = fixture();
  try {
    valueOf(f.call("cursor-session", "register_session"));
    valueOf(f.call("cursor-session", "warning", { message: "Cursor warning", idempotency_key: "cursor-warning" }));
    const legacy = callTool("ai_panic", {
      operation: "event_publish",
      event_type: "TASK_STARTED",
      payload: { source: "legacy" },
      dedup_key: "legacy-rich-event",
    }, f.context("cursor-session"));
    assert.equal(legacy.isError, undefined, legacy.content?.[0]?.text);

    const events = listOf(valueOf(f.call("reader", "events", { after_cursor: 0, limit: 100 })), "events");
    const cursors = events.map((event) => Number(event["cursor"]));
    assert.ok(cursors.length >= 2);
    assert.ok(cursors.every((cursor, index) => index === 0 || cursor > cursors[index - 1]!));
    assert.equal(events.some((event) => event["event_type"] === "TASK_STARTED"), false);
    assert.ok(f.legacyCoordination.db.prepare("SELECT 1 FROM coordination_events WHERE event_type='TASK_STARTED'").get());
    const afterFirst = listOf(valueOf(f.call("reader", "events", { after_cursor: cursors[0], limit: 100 })), "events");
    assert.ok(afterFirst.every((event) => Number(event["cursor"]) > cursors[0]!));
  } finally { f.close(); }
});

test("missing session identity is UNATTRIBUTED and sidecar failure does not fall back to primary DB", () => {
  const f = fixture();
  try {
    const missing = valueOf(f.call(null, "register_session"));
    assert.deepEqual(
      { status: missing["status"], registered: missing["registered"] },
      { status: "UNATTRIBUTED", registered: false },
    );
    const missingContext = f.context("memory-attribution-only");
    missingContext.coordinationSessionId = null;
    missingContext.coordinationPlaneSessionId = null;
    const directMissing = valueOf(callTool("coordination", { operation: "register_session" }, missingContext));
    assert.equal(directMissing["status"], "UNATTRIBUTED", "memory attribution cannot supply sidecar identity");
    const server = createServer({
      root: f.root,
      defaultProject: "OpenCode-Test",
      openStore: () => openMigratedStore({ path: f.primaryPath }),
      openCoordinationPlaneStore: () => f.coordination,
      log: () => undefined,
    });
    const rpcMissing = rpcTool(server, 1, "coordination", { operation: "register_session" }, null);
    assert.equal(rpcMissing["status"], "UNATTRIBUTED");
    assert.equal(rpcMissing["registered"], false);
    assert.equal(f.coordination.db.prepare("SELECT count(*) AS count FROM coordination_sessions").get()?.["count"], 0);
    server.close();
    const legacyMissing = valueOf(callTool("ai_panic", { operation: "presence_register" }, f.context(null)));
    assert.deepEqual(
      { status: legacyMissing["status"], registered: legacyMissing["registered"] },
      { status: "UNATTRIBUTED", registered: false },
    );
    assert.equal(listOf(valueOf(f.call("reader", "list_sessions")), "sessions").length, 0);

    const unavailable = f.call("session-unavailable", "register_session", {}, {
      store: () => { throw new Error("simulated coordination database unavailable"); },
    });
    const error = errorOf(unavailable);
    assert.match(String(error["message"] ?? unavailable.content[0]?.text), /coordination/i);

    const legacy = callTool("memory_search", { query: "coordination-mcp-no-match-20261030" }, f.context("legacy-reader"));
    assert.equal(legacy.isError, undefined, legacy.content[0]?.text);
  } finally {
    f.close();
  }
});

test("direct coordination calls use the injected sidecar and leave primary memory state untouched", () => {
  const f = fixture();
  try {
    const primaryRecords = Number((f.primary.db.prepare("SELECT count(*) AS count FROM records").get() as JsonObject)["count"]);
    const context = f.context("direct-no-store");
    context.coordinationPlaneStore = () => f.coordination;
    const result = callTool("coordination", { operation: "register_session" }, context);
    assert.equal(result.isError, undefined, result.content?.[0]?.text);
    assert.equal(Number((f.primary.db.prepare("SELECT count(*) AS count FROM records").get() as JsonObject)["count"]), primaryRecords);
    assert.notEqual(f.coordination.db.prepare("SELECT 1 FROM coordination_sessions WHERE session_id='direct-no-store'").get(), undefined);
    assert.equal(f.primary.db.prepare("SELECT 1 FROM coordination_sessions WHERE session_id='direct-no-store'").get(), undefined);
  } finally { f.close(); }
});
