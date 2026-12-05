import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import test from "node:test";

import { createCoordinationTask, deriveCoordinationProjectIdentity, registerCoordinationSession } from "../src/core/coordination-control-plane.ts";
import { openCoordinationStore } from "../src/core/coordination-store.ts";
import { migrate, openStore } from "../src/core/store.ts";
import { deriveWorkspaceIdentity, publishCoordinationEvent } from "../src/core/workspace-coordination.ts";


const repo = process.cwd();
const cli = join(repo, "scripts", "memory-maintenance.ts");

function command(db: string, args: string[], session = "session-a"): Record<string, unknown> {
  const output = execFileSync(process.execPath, [cli, "coordination", ...args, "--db", db, "--root", repo, "--project", "workspace-cli", "--session", session], { encoding: "utf8" });
  return JSON.parse(output) as Record<string, unknown>;
}

test("workspace coordination maintenance commands use derived identity and transitions", () => {
  const dir = mkdtempSync(join(tmpdir(), "bbdb-coordination-cli-"));
  const dbPath = join(dir, "blackbird.db");
  const inputPath = join(dir, "claim.json");
  const handoffPath = join(dir, "handoff.json");
  const primary = openStore({ path: dbPath, schemaCheck: "skip" });
  migrate(primary.db);
  const seed = openCoordinationStore({ env: { BLACKBIRD_DB: dbPath } });
  try {
    const identity = deriveCoordinationProjectIdentity(repo, "workspace-cli");
    registerCoordinationSession(seed.db, identity, { session_id: "session-a", declared_task: "CLI task" });
    createCoordinationTask(seed.db, identity, "session-a", { title: "CLI task", declared_file_scope: ["src/core"] });
    publishCoordinationEvent(seed.db, deriveWorkspaceIdentity(repo, "workspace-cli"), {
      session_id: "session-a", event_type: "DISCOVERY", visibility: "SESSION_PRIVATE", dedup_key: "private-cli", payload: { marker: "PRIVATE_CLI" },
    });
    publishCoordinationEvent(seed.db, deriveWorkspaceIdentity(repo, "workspace-cli"), {
      session_id: "session-a", event_type: "DISCOVERY", visibility: "PROJECT_SHARED", dedup_key: "shared-cli", payload: { marker: "SHARED_CLI" },
    });
    publishCoordinationEvent(seed.db, deriveWorkspaceIdentity(repo, "workspace-cli"), {
      session_id: "session-a", event_type: "DECISION", visibility: "PROJECT_SHARED", dedup_key: "shared-decision-cli", payload: { marker: "SHARED_DECISION_CLI" },
    });
  } finally { seed.close(); primary.close(); }
  try {
    writeFileSync(inputPath, JSON.stringify({ task_id: "task-1", scopes: ["src/core"], ttl_ms: 300_000 }));
    const claim = command(dbPath, ["claim", "--input", inputPath]);
    assert.equal(typeof claim.claim_id, "string");
    const released = command(dbPath, ["release", "--id", String(claim.claim_id)]);
    assert.equal(released, true);

    writeFileSync(handoffPath, JSON.stringify({ to_session: "session-b", task_id: "task-1", summary: "continue" }));
    const handoff = command(dbPath, ["handoff", "--input", handoffPath]);
    assert.equal(typeof handoff.handoff_id, "string");
    const accepted = execFileSync(process.execPath, [cli, "coordination", "accept", "--id", String(handoff.handoff_id), "--db", dbPath, "--root", repo, "--project", "workspace-cli", "--session", "session-b"], { encoding: "utf8" });
    assert.equal(JSON.parse(accepted), true);

    const status = command(dbPath, ["status"]);
    assert.equal(typeof status.identity, "object");
    const feed = command(dbPath, ["feed"]);
    assert.ok(Array.isArray(feed));
    assert.doesNotMatch(JSON.stringify(feed), /PRIVATE_CLI/u);
    assert.match(JSON.stringify(feed), /SHARED_CLI/u);
    const foreignFeed = JSON.parse(execFileSync(process.execPath, [cli, "coordination", "feed", "--db", dbPath, "--root", repo, "--project", "workspace-cli", "--session", "session-b"], { encoding: "utf8" })) as unknown;
    assert.doesNotMatch(JSON.stringify(foreignFeed), /PRIVATE_CLI/u);
    const decisions = command(dbPath, ["decisions"], "session-b");
    assert.doesNotMatch(JSON.stringify(decisions), /PRIVATE_CLI/u);
    assert.match(JSON.stringify(decisions), /SHARED_DECISION_CLI/u);
    const tasks = JSON.parse(execFileSync(process.execPath, [cli, "agents", "tasks", "--db", dbPath, "--root", repo, "--project", "workspace-cli", "--session", "session-a"], { encoding: "utf8" })) as { tasks?: Array<{ title?: string }> };
    assert.equal(tasks.tasks?.[0]?.title, "CLI task");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
