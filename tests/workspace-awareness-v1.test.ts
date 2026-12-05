import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  acceptHandoff,
  acquireAdvisoryClaim,
  advisoryConflicts,
  declineHandoff,
  deriveWorkspaceIdentity,
  endPresence,
  inspectAdvisoryClaims,
  listCoordinationEvents,
  listHandoffs,
  listPresence,
  offerHandoff,
  publishCoordinationEvent,
  releaseAdvisoryClaim,
  renewAdvisoryClaim,
  returnHandoff,
  touchPresence,
  type WorkspaceIdentity,
  registerPresence,
} from "../src/core/workspace-coordination.ts";
import { openCoordinationStore } from "../src/core/coordination-store.ts";
import { migrate, openStore } from "../src/core/store.ts";

function fixture(label: string): { base: string; dbPath: string; root: string; identity: WorkspaceIdentity } {
  const base = mkdtempSync(join(tmpdir(), `bbdb-workspace-v1-${label}-`));
  const root = join(base, "project");
  mkdirSync(root, { recursive: true });
  const dbPath = join(base, "blackbird.db");
  const store = openStore({ path: dbPath, schemaCheck: "skip" });
  try { migrate(store.db); } finally { store.close(); }
  return { base, dbPath, root, identity: deriveWorkspaceIdentity(root, "workspace-v1") };
}

function open(path: string) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;");
  return { db, close: () => db.close() };
}

function closeFixture(base: string): void {
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

function runChild(args: string[], environment: Record<string, string> = {}): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...environment } });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (value: string) => { stdout += value; });
    child.stderr.setEncoding("utf8").on("data", (value: string) => { stderr += value; });
    child.once("error", reject);
    child.once("close", (status) => resolve({ status, stdout, stderr }));
  });
}

test("shared events are project-scoped, private events stay session-scoped, and sequences span roots", () => {
  const fx = fixture("events");
  const db = open(fx.dbPath);
  try {
    const first = { ...fx.identity, root_key: "root-a", branch: "main", revision: "rev-a" };
    const second = { ...fx.identity, root_key: "root-b", branch: "feature", revision: "rev-b" };
    const one = publishCoordinationEvent(db.db, first, {
      session_id: "session-a", event_type: "DISCOVERY", dedup_key: "discovery-1",
      payload: { summary: "shared finding" }, confidence: "CONFIRMED", provenance: "test",
      evidence_refs: ["bbdb:evidence:1"], task_ids: ["task-1"], file_refs: ["src/core/store.ts"],
    });
    const duplicate = publishCoordinationEvent(db.db, second, {
      session_id: "session-a", event_type: "DISCOVERY", dedup_key: "discovery-1", payload: { summary: "same" },
    });
    const two = publishCoordinationEvent(db.db, second, {
      session_id: "session-b", event_type: "DECISION", dedup_key: "decision-1", payload: { summary: "decision" },
    });
    assert.equal(duplicate.deduplicated, false, "same dedupe key in a different worktree root is a distinct event");
    assert.ok(Number(two.sequence) > Number(one.sequence));
    const privateEvent = publishCoordinationEvent(db.db, first, {
      session_id: "session-a", event_type: "DISCOVERY", visibility: "SESSION_PRIVATE",
      dedup_key: "private-1", payload: { local: true },
    });
    const sessionB = listCoordinationEvents(db.db, second, "session-b");
    const sessionA = listCoordinationEvents(db.db, first, { session_id: "session-a", caller_session_id: "session-a" });
    assert.ok(sessionB.some((row) => row.event_id === one.event_id));
    assert.ok(!sessionB.some((row) => row.event_id === privateEvent.event_id));
    assert.ok(sessionA.some((row) => row.event_id === privateEvent.event_id));
    assert.equal(JSON.parse(String(sessionA.find((row) => row.event_id === one.event_id)?.payload_json)).confidence, "CONFIRMED");
    assert.throws(() => publishCoordinationEvent(db.db, first, {
      session_id: "session-a", event_type: "DISCOVERY", confidence: "CONFIRMED", payload: { summary: "unsupported without evidence" },
    }), /confirmed events require provenance and at least one evidence reference/u);
    const otherRoot = join(fx.base, "independent-clone");
    mkdirSync(otherRoot, { recursive: true });
    const otherProject = deriveWorkspaceIdentity(otherRoot, "workspace-v1");
    assert.notEqual(otherProject.workspace_id, fx.identity.workspace_id);
    assert.equal(listCoordinationEvents(db.db, otherProject, "session-a").length, 0);
  } finally { db.close(); closeFixture(fx.base); }
});

test("git worktrees share identity while independent clones stay isolated", () => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-workspace-git-"));
  const repository = join(base, "repository");
  const worktree = join(base, "worktree");
  const clone = join(base, "clone");
  const subdirectory = join(repository, "src");
  mkdirSync(repository, { recursive: true });
  mkdirSync(subdirectory, { recursive: true });
  try {
    execFileSync("git", ["init", "-b", "main", repository], { stdio: "ignore" });
    execFileSync("git", ["-C", repository, "config", "user.name", "Workspace Test"], { stdio: "ignore" });
    execFileSync("git", ["-C", repository, "config", "user.email", "workspace-test@example.invalid"], { stdio: "ignore" });
    writeFileSync(join(repository, "README.md"), "fixture\n", "utf8");
    execFileSync("git", ["-C", repository, "add", "README.md"], { stdio: "ignore" });
    execFileSync("git", ["-C", repository, "commit", "-m", "fixture"], { stdio: "ignore" });
    execFileSync("git", ["-C", repository, "worktree", "add", "-b", "feature", worktree, "HEAD"], { stdio: "ignore" });
    execFileSync("git", ["clone", "--no-hardlinks", repository, clone], { stdio: "ignore" });
    const mainIdentity = deriveWorkspaceIdentity(repository, "same-label");
    const nestedIdentity = deriveWorkspaceIdentity(subdirectory, "different-label");
    const worktreeIdentity = deriveWorkspaceIdentity(worktree, "same-label");
    const cloneIdentity = deriveWorkspaceIdentity(clone, "same-label");
    assert.equal(mainIdentity.workspace_id, nestedIdentity.workspace_id);
    assert.notEqual(mainIdentity.project_id, nestedIdentity.project_id);
    assert.equal(mainIdentity.workspace_id, worktreeIdentity.workspace_id);
    assert.notEqual(mainIdentity.root_key, worktreeIdentity.root_key);
    assert.equal(worktreeIdentity.branch, "feature");
    assert.notEqual(mainIdentity.workspace_id, cloneIdentity.workspace_id);

    const store = openStore({ path: join(base, "sequence.db"), schemaCheck: "skip" });
    try {
      migrate(store.db);
      const mainEvent = publishCoordinationEvent(store.db, mainIdentity, {
        session_id: "session-main", event_type: "FOCUS_CHANGED", dedup_key: "main-focus", payload: { focus: "main" },
      });
      const nestedEvent = publishCoordinationEvent(store.db, nestedIdentity, {
        session_id: "session-nested", event_type: "FOCUS_CHANGED", dedup_key: "nested-focus", payload: { focus: "nested" },
      });
      assert.ok(Number(nestedEvent.sequence) > Number(mainEvent.sequence), "event sequences are monotonic across projects in one workspace");
    } finally { store.close(); }
  } finally { closeFixture(base); }
});

test("presence preserves metadata, enforces private visibility, transitions through expiry and end", async () => {
  const fx = fixture("presence");
  const db = open(fx.dbPath);
  try {
    registerPresence(db.db, fx.identity, { session_id: "session-a", status: "ACTIVE", ttl_ms: 1_000 });
    registerPresence(db.db, fx.identity, { session_id: "session-private", private_mode: true, metadata: { task: "private task" }, ttl_ms: 10_000 });
    assert.ok(!listPresence(db.db, fx.identity).some((row) => row.session_id === "session-private"));
    assert.ok(!listPresence(db.db, fx.identity, "session-b").some((row) => row.session_id === "session-private"));
    touchPresence(db.db, fx.identity, "session-private", 10_000, undefined, { focus: "private focus" });
    const privatePresence = listPresence(db.db, fx.identity, "session-private", "session-private").find((row) => row.session_id === "session-private");
    assert.equal(privatePresence?.visibility, "SESSION_PRIVATE");
    assert.deepEqual(JSON.parse(String(privatePresence?.payload_json)), { task: "private task", focus: "private focus" });
    touchPresence(db.db, fx.identity, "session-private", 10_000, undefined, {}, "PROJECT_SHARED");
    assert.ok(listPresence(db.db, fx.identity).some((row) => row.session_id === "session-private"));
    await new Promise((resolve) => setTimeout(resolve, 1_150));
    const stale = listPresence(db.db, fx.identity).find((row) => row.session_id === "session-a");
    assert.equal(stale?.status, "STALE");
    registerPresence(db.db, fx.identity, { session_id: "session-b", status: "IDLE", ttl_ms: 10_000 });
    endPresence(db.db, fx.identity, "session-b");
    assert.equal(listPresence(db.db, fx.identity).find((row) => row.session_id === "session-b")?.status, "ENDED");
  } finally { db.close(); closeFixture(fx.base); }
});

test("claims expose overlap, support renew/release, and expire stale leases", async () => {
  const fx = fixture("claims");
  const db = open(fx.dbPath);
  try {
    for (const session_id of ["session-a", "session-b", "session-c"]) {
      registerPresence(db.db, fx.identity, { session_id, ttl_ms: 30_000 });
    }
    const a = acquireAdvisoryClaim(db.db, { ...fx.identity, branch: "main", revision: "rev-a" }, { session_id: "session-a", task_id: "task-a", work_type: "implementation", paths: ["src/core"], ttl_ms: 10_000 });
    const b = acquireAdvisoryClaim(db.db, { ...fx.identity, root_key: "root-b", branch: "feature", revision: "rev-b" }, { session_id: "session-b", task_id: "task-b", work_type: "test", paths: ["src/core/store.ts"], ttl_ms: 10_000 });
    assert.equal((b.conflict as Record<string, unknown>)?.session_id, "session-a");
    assert.equal((b.conflict as Record<string, unknown>)?.task_id, "task-a");
    assert.equal((b.conflict as Record<string, unknown>)?.branch, "main");
    assert.equal((b.conflict as Record<string, unknown>)?.revision, "rev-a");
    assert.equal((b.conflict as Record<string, unknown>)?.lease_expires_at !== null, true);
    assert.ok(advisoryConflicts(db.db, fx.identity).length >= 2);
    assert.ok(listCoordinationEvents(db.db, fx.identity).some((row) => row.event_type === "CONFLICT"));
    assert.equal(renewAdvisoryClaim(db.db, fx.identity, String(a.claim_id), "session-a", 10_000), true);
    assert.equal(releaseAdvisoryClaim(db.db, fx.identity, String(a.claim_id), "session-a"), true);
    assert.equal(inspectAdvisoryClaims(db.db, fx.identity).length, 1);
    const expiring = acquireAdvisoryClaim(db.db, fx.identity, { session_id: "session-c", paths: ["tests"], ttl_ms: 1_000 });
    assert.equal(typeof expiring.claim_id, "string");
    await new Promise((resolve) => setTimeout(resolve, 1_150));
    assert.ok(!inspectAdvisoryClaims(db.db, fx.identity).some((row) => row.session_id === "session-c"));
  } finally { db.close(); closeFixture(fx.base); }
});

test("handoff transfers a cross-worktree claim atomically and supports decline/return", () => {
  const fx = fixture("handoff");
  const db = open(fx.dbPath);
  try {
    const source = { ...fx.identity, root_key: "root-a", branch: "main", revision: "a" };
    const target = { ...fx.identity, root_key: "root-b", branch: "feature", revision: "b" };
    registerPresence(db.db, source, { session_id: "session-a", ttl_ms: 10_000 });
    registerPresence(db.db, target, { session_id: "session-b", ttl_ms: 10_000 });
    const claim = acquireAdvisoryClaim(db.db, source, { session_id: "session-a", paths: ["src/core"], ttl_ms: 10_000 });
    const handoff = offerHandoff(db.db, source, { from_session: "session-a", to_session: "session-b", claim_id: String(claim.claim_id), task_id: "task-1", next_step: "run tests", evidence_refs: ["bbdb:evidence:1"] });
    assert.equal(acceptHandoff(db.db, target, String(handoff.handoff_id), "session-b"), true);
    const transferred = inspectAdvisoryClaims(db.db, target).find((row) => row.session_id === "session-b");
    assert.equal(transferred?.root_key, "root-b");
    assert.equal(transferred?.branch, "feature");
    assert.equal(transferred?.revision, "b");
    assert.equal(returnHandoff(db.db, source, String(handoff.handoff_id), "session-a"), false);
    assert.equal(returnHandoff(db.db, target, String(handoff.handoff_id), "session-b"), true);
    const restored = inspectAdvisoryClaims(db.db, source).find((row) => row.session_id === "session-a");
    assert.equal(restored?.root_key, "root-a");
    assert.equal(restored?.branch, "main");
    assert.equal(restored?.revision, "a");
    const decline = offerHandoff(db.db, source, { from_session: "session-a", to_session: "session-b", task_id: "task-2", dedup_key: "decline-1" });
    assert.equal(declineHandoff(db.db, target, String(decline.handoff_id), "session-b"), true);
    const returned = offerHandoff(db.db, source, { from_session: "session-a", to_session: "session-b", task_id: "task-3", dedup_key: "return-1" });
    assert.equal(acceptHandoff(db.db, target, String(returned.handoff_id), "session-b"), true);
    assert.equal(returnHandoff(db.db, target, String(returned.handoff_id), "session-b"), true);
    assert.ok(listHandoffs(db.db, fx.identity, "session-b").some((row) => row.handoff_id === returned.handoff_id && row.status === "RETURNED"));
  } finally { db.close(); closeFixture(fx.base); }
});

test("coordination payloads reject obvious secrets and child processes serialize event and claim writes", async () => {
  const fx = fixture("processes");
  const db = open(fx.dbPath);
  try {
    assert.throws(() => publishCoordinationEvent(db.db, fx.identity, {
      session_id: "session-a", event_type: "DISCOVERY", payload: { apiKey: "secret" },
    }), /WORKSPACE_REDACTION/u);
  } finally { db.close(); }
  const source = join(process.cwd(), "tests", "child-publish.mjs");
  const child = spawnSync(process.execPath, [source, fx.dbPath, JSON.stringify(fx.identity), join(process.cwd(), "src", "core", "workspace-coordination.ts")], { encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  const check = open(fx.dbPath);
  try { assert.ok(listCoordinationEvents(check.db, fx.identity).length >= 1); } finally { check.close(); }
  const claimChild = join(process.cwd(), "tests", "child-claim.mjs");
  const claims = await Promise.all(Array.from({ length: 4 }, (_, index) => runChild([claimChild, fx.dbPath, JSON.stringify(fx.identity), `parallel-${index}`])));
  for (const result of claims) assert.equal(result.status, 0, result.stderr || result.stdout);
  const outcomes = claims.map((result) => JSON.parse(result.stdout.trim()) as Record<string, unknown>);
  assert.equal(outcomes.length, 4);
  assert.equal(outcomes.filter((item) => item.conflict !== null).length, 3);
  const verify = open(fx.dbPath);
  try {
    assert.equal(inspectAdvisoryClaims(verify.db, fx.identity).length, 4);
    assert.ok(advisoryConflicts(verify.db, fx.identity).length >= 2);
    const sequences = listCoordinationEvents(verify.db, fx.identity).map((event) => Number(event.sequence));
    assert.deepEqual(sequences, [...sequences].sort((left, right) => left - right));
  } finally { verify.close(); closeFixture(fx.base); }
});

test("default primary SQLite handles child-process event and claim writes", async () => {
  const fx = fixture("primary-processes");
  const primaryPath = join(fx.base, "blackbird.db");
  const childPublish = join(process.cwd(), "tests", "child-publish.mjs");
  const publish = spawnSync(process.execPath, [childPublish, primaryPath, JSON.stringify(fx.identity), join(process.cwd(), "src", "core", "workspace-coordination.ts")], { encoding: "utf8" });
  assert.equal(publish.status, 0, publish.stderr || publish.stdout);
  const claimChild = join(process.cwd(), "tests", "child-claim.mjs");
  const claims = await Promise.all(Array.from({ length: 3 }, (_, index) => runChild(
    [claimChild, primaryPath, JSON.stringify(fx.identity), `primary-${index}`],
    { BBDB_CHILD_PRIMARY: "1" },
  )));
  for (const result of claims) assert.equal(result.status, 0, result.stderr || result.stdout);
  const verify = open(primaryPath);
  try {
    assert.ok(listCoordinationEvents(verify.db, fx.identity).some((row) => row.event_type === "DISCOVERY"));
    assert.equal(inspectAdvisoryClaims(verify.db, fx.identity).length, 3);
  } finally { verify.close(); closeFixture(fx.base); }
});

test("operational history is capped while durable decisions and evidence links remain available", () => {
  const fx = fixture("retention");
  const db = open(fx.dbPath);
  try {
    for (let index = 0; index < 510; index += 1) {
      publishCoordinationEvent(db.db, fx.identity, {
        session_id: "session-a", event_type: "FILE_TOUCHED", dedup_key: `file-${index}`,
        payload: { path: `src/file-${index}.ts`, access: "read" },
      });
    }
    const operational = db.db.prepare("SELECT count(*) AS count FROM coordination_events WHERE workspace_id=? AND project_id=? AND event_type='FILE_TOUCHED'").get(fx.identity.workspace_id, fx.identity.project_id) as { count: number };
    assert.equal(Number(operational.count), 500);
    const decision = publishCoordinationEvent(db.db, fx.identity, {
      session_id: "session-a", event_type: "DECISION", dedup_key: "decision-retained", payload: { summary: "retain decision" },
    });
    const decisionRow = db.db.prepare("SELECT expires_at FROM coordination_events WHERE event_id=?").get(decision.event_id) as { expires_at: string | null };
    assert.equal(decisionRow.expires_at, null);
    assert.ok(listCoordinationEvents(db.db, fx.identity).some((row) => row.event_id === decision.event_id));
  } finally { db.close(); closeFixture(fx.base); }
});
