import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { openCoordinationStore } from "../src/core/coordination-store.ts";
import {
  acquireAdvisoryClaim,
  deriveWorkspaceIdentity,
  inspectAdvisoryClaims,
  listCoordinationEvents,
  listPresence,
  offerHandoff,
  publishCoordinationEvent,
  registerPresence,
  releaseAdvisoryClaim,
  renewAdvisoryClaim,
  touchPresence,
} from "../src/core/workspace-coordination.ts";
import { migrate, openStore } from "../src/core/store.ts";

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "bbdb-workspace-fixes-"));
  const root = join(base, "project");
  mkdirSync(root, { recursive: true });
  const primaryPath = join(base, "memory.db");
  const primary = openStore({ path: primaryPath, schemaCheck: "skip" });
  migrate(primary.db);
  const coordination = openCoordinationStore({ env: { BLACKBIRD_DB: primaryPath } });
  return { base, primary, coordination, identity: deriveWorkspaceIdentity(root, "fixes") };
}

test("private metadata is not carried into shared presence", () => {
  const fx = fixture();
  try {
    const privateIdentity = { ...fx.identity, root_key: "private-root" };
    registerPresence(fx.coordination.db, privateIdentity, { session_id: "session-a", private_mode: true, metadata: { focus: "private focus" } });
    touchPresence(fx.coordination.db, privateIdentity, "session-a", 30_000, undefined, { status: "shared" }, "PROJECT_SHARED");
    const shared = listPresence(fx.coordination.db, fx.identity).find((row) => row.session_id === "session-a");
    assert.ok(shared);
    assert.equal(JSON.parse(String(shared?.payload_json)).focus, undefined);
  } finally { fx.coordination.close(); fx.primary.close(); rmSync(fx.base, { recursive: true, force: true }); }
});

test("private mode defaults new events and claims to session visibility", () => {
  const fx = fixture();
  try {
    registerPresence(fx.coordination.db, fx.identity, { session_id: "session-private", private_mode: true, metadata: { focus: "private" } });
    publishCoordinationEvent(fx.coordination.db, fx.identity, { session_id: "session-private", event_type: "DISCOVERY", payload: { result: "private result" } });
    acquireAdvisoryClaim(fx.coordination.db, fx.identity, { session_id: "session-private", paths: ["src/private.ts"] });
    assert.equal(listCoordinationEvents(fx.coordination.db, fx.identity, { session_id: "session-reader" }).some((row) => row.session_id === "session-private"), false);
    assert.equal(inspectAdvisoryClaims(fx.coordination.db, fx.identity).some((row) => row.session_id === "session-private"), false);
    assert.equal(listCoordinationEvents(fx.coordination.db, fx.identity, { session_id: "session-private", caller_session_id: "session-private" }).some((row) => row.session_id === "session-private"), true);
    assert.equal(inspectAdvisoryClaims(fx.coordination.db, fx.identity, "session-private", "session-private").some((row) => row.session_id === "session-private"), true);
  } finally { fx.coordination.close(); fx.primary.close(); rmSync(fx.base, { recursive: true, force: true }); }
});

test("coordination opens in the primary SQLite file by default", () => {
  const fx = fixture();
  try {
    const shared = openCoordinationStore({ env: { BLACKBIRD_DB: fx.primary.path } });
    try {
      assert.equal(shared.path, fx.primary.path);
      assert.ok(shared.db.prepare("SELECT 1 FROM sqlite_master WHERE name='coordination_events'").get());
      assert.equal(Number(fx.primary.db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE name='coordination_events'").get()?.count ?? 0), 1);
    } finally { shared.close(); }
  } finally { fx.coordination.close(); fx.primary.close(); rmSync(fx.base, { recursive: true, force: true }); }
});

test("shared source event deduplication crosses sessions and worktrees", () => {
  const fx = fixture();
  try {
    const first = publishCoordinationEvent(fx.coordination.db, { ...fx.identity, root_key: "root-a" }, { session_id: "session-a", event_type: "FILE_TOUCHED", dedup_key: "tool:abc", source_event_id: "tool-1", payload: { path: "src/a.ts" } });
    const second = publishCoordinationEvent(fx.coordination.db, { ...fx.identity, root_key: "root-b" }, { session_id: "session-b", event_type: "FILE_TOUCHED", dedup_key: "tool:abc", source_event_id: "tool-1", payload: { path: "src/a.ts" } });
    assert.equal(second.deduplicated, true);
    assert.equal(second.event_id, first.event_id);
    const implicitFirst = publishCoordinationEvent(fx.coordination.db, { ...fx.identity, root_key: "root-a" }, { session_id: "session-a", event_type: "DISCOVERY", source_event_id: "tool-implicit-1", payload: { result: "bounded" } });
    const implicitSecond = publishCoordinationEvent(fx.coordination.db, { ...fx.identity, root_key: "root-b" }, { session_id: "session-b", event_type: "DISCOVERY", source_event_id: "tool-implicit-1", payload: { result: "bounded" } });
    assert.equal(implicitSecond.deduplicated, true);
    assert.equal(implicitSecond.event_id, implicitFirst.event_id);
  } finally { fx.coordination.close(); fx.primary.close(); rmSync(fx.base, { recursive: true, force: true }); }
});

test("identical shared dedupe keys remain isolated across independent projects", () => {
  const fx = fixture();
  const otherRoot = join(fx.base, "other-project");
  mkdirSync(otherRoot, { recursive: true });
  try {
    const other = deriveWorkspaceIdentity(otherRoot, "other-project");
    const first = publishCoordinationEvent(fx.coordination.db, fx.identity, {
      session_id: "session-a", event_type: "DISCOVERY", dedup_key: "same-source-event",
      source_event_id: "source-1", payload: { result: "project-a" },
    });
    const second = publishCoordinationEvent(fx.coordination.db, other, {
      session_id: "session-b", event_type: "DISCOVERY", dedup_key: "same-source-event",
      source_event_id: "source-1", payload: { result: "project-b" },
    });
    assert.equal(first.deduplicated, false);
    assert.equal(second.deduplicated, false);
    assert.notEqual(first.event_id, second.event_id);
    assert.notEqual(fx.identity.project_id, other.project_id);
    assert.equal(listCoordinationEvents(fx.coordination.db, fx.identity).some((event) => event.event_id === second.event_id), false);
    assert.equal(listCoordinationEvents(fx.coordination.db, other).some((event) => event.event_id === first.event_id), false);

    const privateFirst = publishCoordinationEvent(fx.coordination.db, fx.identity, {
      session_id: "session-private-a", event_type: "DISCOVERY", visibility: "SESSION_PRIVATE",
      dedup_key: "same-private-source", source_event_id: "private-source-1", payload: { result: "private-a" },
    });
    const privateSecond = publishCoordinationEvent(fx.coordination.db, other, {
      session_id: "session-private-b", event_type: "DISCOVERY", visibility: "SESSION_PRIVATE",
      dedup_key: "same-private-source", source_event_id: "private-source-1", payload: { result: "private-b" },
    });
    assert.equal(privateFirst.deduplicated, false);
    assert.equal(privateSecond.deduplicated, false);
    assert.notEqual(privateFirst.event_id, privateSecond.event_id);
    assert.equal(listCoordinationEvents(fx.coordination.db, fx.identity, "session-reader").some((event) => event.event_id === privateFirst.event_id), false);
    assert.equal(listCoordinationEvents(fx.coordination.db, other, "session-reader").some((event) => event.event_id === privateSecond.event_id), false);
  } finally { fx.coordination.close(); fx.primary.close(); rmSync(fx.base, { recursive: true, force: true }); }
});

test("contradictory confirmed decisions retain both rows and emit a conflict", () => {
  const fx = fixture();
  try {
    registerPresence(fx.coordination.db, fx.identity, { session_id: "session-a" });
    registerPresence(fx.coordination.db, fx.identity, { session_id: "session-b" });
    publishCoordinationEvent(fx.coordination.db, fx.identity, { session_id: "session-a", event_type: "DECISION", dedup_key: "decision-a", payload: { decision: "use provider A", scope: "src/core/provider.ts" }, confidence: "CONFIRMED", provenance: "test", evidence_refs: ["bbdb:evidence:a"] });
    publishCoordinationEvent(fx.coordination.db, fx.identity, { session_id: "session-b", event_type: "DECISION", dedup_key: "decision-b", payload: { decision: "use provider B", scope: "src/core/provider.ts" }, confidence: "CONFIRMED", provenance: "test", evidence_refs: ["bbdb:evidence:b"] });
    const events = listCoordinationEvents(fx.coordination.db, fx.identity);
    assert.equal(events.filter((event) => event.event_type === "DECISION").length, 2);
    assert.ok(events.some((event) => event.event_type === "CONFLICT"));
  } finally { fx.coordination.close(); fx.primary.close(); rmSync(fx.base, { recursive: true, force: true }); }
});

test("claim renewal and release are bound to the concrete worktree", () => {
  const fx = fixture();
  try {
    const rootA = { ...fx.identity, root_key: "root-a" };
    const rootB = { ...fx.identity, root_key: "root-b" };
    const claim = acquireAdvisoryClaim(fx.coordination.db, rootA, { session_id: "session-a", paths: ["src"], ttl_ms: 10_000 });
    assert.equal(renewAdvisoryClaim(fx.coordination.db, rootB, String(claim.claim_id), "session-a"), false);
    assert.equal(releaseAdvisoryClaim(fx.coordination.db, rootB, String(claim.claim_id), "session-a"), false);
    assert.equal(inspectAdvisoryClaims(fx.coordination.db, rootA).length, 1);
  } finally { fx.coordination.close(); fx.primary.close(); rmSync(fx.base, { recursive: true, force: true }); }
});

test("handoff rejects an unregistered source session", () => {
  const fx = fixture();
  try {
    assert.throws(() => offerHandoff(fx.coordination.db, fx.identity, { from_session: "missing", summary: "no source" }), (error: unknown) => (error as { code?: string }).code === "WORKSPACE_SESSION_NOT_ACTIVE");
  } finally { fx.coordination.close(); fx.primary.close(); rmSync(fx.base, { recursive: true, force: true }); }
});

test("forged production root keys cannot cross private presence or lease boundaries", () => {
  const fx = fixture();
  try {
    registerPresence(fx.coordination.db, fx.identity, { session_id: "session-private", private_mode: true, metadata: { focus: "private" } });
    const claim = acquireAdvisoryClaim(fx.coordination.db, fx.identity, { session_id: "session-owner", paths: ["src"], ttl_ms: 10_000 });
    const forged = { ...fx.identity, root_key: "a".repeat(32) };
    assert.throws(
      () => listPresence(fx.coordination.db, forged, "session-reader"),
      (error: unknown) => (error as { code?: string }).code === "WORKSPACE_INVALID_INPUT",
    );
    assert.throws(
      () => renewAdvisoryClaim(fx.coordination.db, forged, String(claim.claim_id), "session-owner"),
      (error: unknown) => (error as { code?: string }).code === "WORKSPACE_INVALID_INPUT",
    );
  } finally { fx.coordination.close(); fx.primary.close(); rmSync(fx.base, { recursive: true, force: true }); }
});
