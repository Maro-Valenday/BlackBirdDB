import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { openCoordinationStore } from "../src/core/coordination-store.ts";
import { openCoordinationPlaneStore } from "../src/core/coordination-plane-store.ts";
import {
  acceptHandoff,
  acquireAdvisoryClaim,
  deriveWorkspaceIdentity,
  listCoordinationEvents,
  offerHandoff,
  completeHandoff,
  pruneCoordinationHistory,
  publishCoordinationEvent,
  registerPresence,
} from "../src/core/workspace-coordination.ts";
import { migrate, openStore } from "../src/core/store.ts";
import { callTool, type ToolContext } from "../src/mcp/tools.ts";

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "bbdb-workspace-hardening-"));
  const root = join(base, "project");
  mkdirSync(root, { recursive: true });
  const primaryPath = join(base, "memory.db");
  const primary = openStore({ path: primaryPath, schemaCheck: "skip" });
  migrate(primary.db);
  const coordinationPath = `${primaryPath}.coordination.db`;
  const coordination = openCoordinationStore({
    env: { BLACKBIRD_DB: primaryPath, BLACKBIRD_COORDINATION_DB: coordinationPath },
  });
  const coordinationPlanePath = `${primaryPath}.coordination-plane.db`;
  const coordinationPlane = openCoordinationPlaneStore({
    env: { BLACKBIRD_DB: primaryPath, BLACKBIRD_COORDINATION_DB: coordinationPlanePath },
  });
  const identity = deriveWorkspaceIdentity(root, "hardening");
  const context = (sessionId: string): ToolContext => ({
    db: () => primary.db,
    coordinationStore: () => coordination,
    coordinationSessionId: sessionId,
    coordinationPlaneStore: () => coordinationPlane,
    coordinationPlaneSessionId: sessionId,
    sessionId,
    root,
    defaultProject: "hardening",
  });
  return { base, root, primary, coordination, coordinationPlane, identity, context };
}

function structured(result: ReturnType<typeof callTool>): Record<string, unknown> {
  assert.equal(result.isError, undefined, result.content?.[0]?.text);
  assert.ok(result.structuredContent && typeof result.structuredContent === "object");
  return result.structuredContent as Record<string, unknown>;
}

test("coordination schema lives in the primary SQLite file", () => {
  const fx = fixture();
  try {
    for (const table of [
      "coordination_sessions",
      "coordination_events",
      "coordination_claims",
      "coordination_handoffs",
    ]) {
      assert.ok(fx.coordination.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
    }
    registerPresence(fx.coordination.db, fx.identity, { session_id: "session-a" });
    publishCoordinationEvent(fx.coordination.db, fx.identity, {
      session_id: "session-a",
      event_type: "DISCOVERY",
      payload: { summary: "shared finding" },
      dedup_key: "hardening-discovery",
    });
    assert.equal(Number(fx.primary.db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE name='coordination_events'").get()?.count ?? 0), 1);
    assert.equal(Number(fx.coordination.db.prepare("SELECT count(*) AS count FROM coordination_events").get()?.count ?? 0), 1);
  } finally {
    fx.coordination.close();
    fx.coordinationPlane.close();
    fx.primary.close();
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("ai_panic workspace feed reads another session from the dedicated store and honors limit", () => {
  const fx = fixture();
  try {
    const a = fx.context("session-a");
    const b = fx.context("session-b");
    structured(callTool("ai_panic", { operation: "presence_register" }, a));
    for (let index = 0; index < 8; index += 1) {
      structured(callTool("ai_panic", {
        operation: "event_publish",
        event_type: "DISCOVERY",
        payload: { summary: `finding-${index}` },
        dedup_key: `finding-${index}`,
      }, a));
    }
    const feed = structured(callTool("ai_panic", { operation: "event_feed", limit: 3 }, b));
    assert.ok(Array.isArray(feed));
    assert.equal((feed as unknown as unknown[]).length, 3);
    assert.ok(JSON.stringify(feed).includes("finding-7"));
    assert.equal(listCoordinationEvents(fx.coordination.db, fx.identity, "session-b").filter((event) => event.visibility === "PROJECT_SHARED").length, 8);
  } finally {
    fx.coordination.close();
    fx.coordinationPlane.close();
    fx.primary.close();
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("root claims overlap with descendants after normalization", () => {
  const fx = fixture();
  try {
    for (const session_id of ["session-a", "session-b", "session-c", "session-d"]) {
      registerPresence(fx.coordination.db, fx.identity, { session_id, ttl_ms: 30_000 });
    }
    const first = acquireAdvisoryClaim(fx.coordination.db, fx.identity, { session_id: "session-a", paths: ["src/"] });
    const second = acquireAdvisoryClaim(fx.coordination.db, fx.identity, { session_id: "session-b", paths: ["src/file.ts"] });
    assert.equal((second.conflict as Record<string, unknown>)?.claim_id, first.claim_id);
    const rootClaim = acquireAdvisoryClaim(fx.coordination.db, fx.identity, { session_id: "session-c", paths: ["."] });
    const nested = acquireAdvisoryClaim(fx.coordination.db, fx.identity, { session_id: "session-d", paths: ["tests/unit"] });
    assert.equal((nested.conflict as Record<string, unknown>)?.claim_id, rootClaim.claim_id);
  } finally {
    fx.coordination.close();
    fx.coordinationPlane.close();
    fx.primary.close();
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("targeted handoff cannot be accepted by an unregistered session", () => {
  const fx = fixture();
  try {
    registerPresence(fx.coordination.db, fx.identity, { session_id: "session-a" });
    const handoff = offerHandoff(fx.coordination.db, fx.identity, {
      from_session: "session-a",
      to_session: "fabricated-session",
      summary: "continue investigation",
    });
    assert.equal(acceptHandoff(fx.coordination.db, fx.identity, String(handoff.handoff_id), "fabricated-session"), false);
  } finally {
    fx.coordination.close();
    fx.coordinationPlane.close();
    fx.primary.close();
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("coordination MCP reads span projects and canonical root filters isolate results", () => {
  const fx = fixture();
  const otherRoot = join(fx.base, "other-project");
  mkdirSync(otherRoot, { recursive: true });
  try {
    const first = fx.context("session-a");
    const second: ToolContext = { ...fx.context("session-b"), root: otherRoot };
    structured(callTool("coordination", { operation: "register_session", declared_task: "project A" }, first));
    structured(callTool("coordination", { operation: "register_session", declared_task: "project B" }, second));
    const listed = structured(callTool("coordination", { operation: "list_sessions" }, first));
    const sessions = listed.sessions;
    assert.ok(Array.isArray(sessions));
    assert.deepEqual(new Set((sessions as Array<Record<string, unknown>>).map((row) => row.session_id)), new Set(["session-a", "session-b"]));
    const crossProject = callTool("coordination", { operation: "list_sessions", project_root: otherRoot }, first);
    const scoped = structured(crossProject);
    assert.deepEqual(
      (scoped.sessions as Array<Record<string, unknown>>).map((row) => row.session_id),
      ["session-b"],
    );
  } finally {
    fx.coordination.close();
    fx.coordinationPlane.close();
    fx.primary.close();
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("evidence-bearing completed handoffs survive coordination retention cleanup", () => {
  const fx = fixture();
  try {
    registerPresence(fx.coordination.db, fx.identity, { session_id: "session-a", ttl_ms: 10_000 });
    registerPresence(fx.coordination.db, fx.identity, { session_id: "session-b", ttl_ms: 10_000 });
    const offered = offerHandoff(fx.coordination.db, fx.identity, {
      from_session: "session-a",
      to_session: "session-b",
      evidence_refs: ["bbdb:evidence:retained"],
      summary: "retain proof reference",
      dedup_key: "retention-evidence-handoff",
    });
    assert.equal(acceptHandoff(fx.coordination.db, fx.identity, String(offered.handoff_id), "session-b"), true);
    assert.equal(completeHandoff(fx.coordination.db, fx.identity, String(offered.handoff_id), "session-b"), true);
    fx.coordination.db.prepare("UPDATE coordination_handoffs SET updated_at=? WHERE handoff_id=?").run("2000-01-01T00:00:00.000Z", offered.handoff_id);
    pruneCoordinationHistory(fx.coordination.db, fx.identity, 60_000);
    const retained = fx.coordination.db.prepare("SELECT payload_json,status FROM coordination_handoffs WHERE handoff_id=?").get(offered.handoff_id) as { payload_json?: string; status?: string } | undefined;
    assert.equal(retained?.status, "COMPLETED");
    assert.match(String(retained?.payload_json), /bbdb:evidence:retained/u);
  } finally {
    fx.coordinationPlane.close();
    fx.coordination.close();
    fx.primary.close();
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("expired events with evidence references survive retention while ordinary events are pruned", () => {
  const fx = fixture();
  try {
    const evidence = publishCoordinationEvent(fx.coordination.db, fx.identity, {
      session_id: "session-a",
      event_type: "DISCOVERY",
      payload: { summary: "retain the verified result" },
      confidence: "CONFIRMED",
      provenance: "test-observation",
      evidence_refs: ["bbdb:evidence:expired-event"],
      dedup_key: "retention-evidence-event",
    });
    const ordinary = publishCoordinationEvent(fx.coordination.db, fx.identity, {
      session_id: "session-a",
      event_type: "FILE_TOUCHED",
      payload: { path: "src/old.ts", access: "read" },
      dedup_key: "retention-ordinary-event",
    });
    fx.coordination.db.prepare("UPDATE coordination_events SET status='EXPIRED',timestamp=?,expires_at=? WHERE event_id IN (?,?)")
      .run("2000-01-01T00:00:00.000Z", "2000-01-01T00:00:00.000Z", evidence.event_id, ordinary.event_id);

    assert.equal(pruneCoordinationHistory(fx.coordination.db, fx.identity, 60_000), 1);
    const retained = fx.coordination.db.prepare("SELECT payload_json,status FROM coordination_events WHERE event_id=?")
      .get(evidence.event_id) as { payload_json?: string; status?: string } | undefined;
    const pruned = fx.coordination.db.prepare("SELECT 1 FROM coordination_events WHERE event_id=?").get(ordinary.event_id);
    assert.equal(retained?.status, "EXPIRED");
    assert.match(String(retained?.payload_json), /bbdb:evidence:expired-event/u);
    assert.equal(pruned, undefined);
  } finally {
    fx.coordination.close();
    fx.coordinationPlane.close();
    fx.primary.close();
    rmSync(fx.base, { recursive: true, force: true });
  }
});

