import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CrashRecoveryJournal } from "../src/core/crash-recovery-journal.ts";
import { deriveWorkspaceIdentity } from "../src/core/workspace-coordination.ts";
import { openMigratedStore } from "./support/migrated-store.ts";

test("journal create converges across two database handles on one stable recovery key", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-recovery-journal-"));
  const dbPath = join(root, "journal.db");
  const firstStore = openMigratedStore({ path: dbPath });
  const secondDb = new DatabaseSync(dbPath);
  const identity = deriveWorkspaceIdentity(root, "journal-test");
  const options = { identity, sessionId: "session-1", now: () => "2026-12-01T00:00:00.000Z" };
  try {
    const first = new CrashRecoveryJournal({ ...options, db: firstStore.db }).create({ projectId: "p", sessionId: "session-1", threadId: "thread-1", turnId: "turn-1", idempotencyKey: "stable-recovery" });
    const second = new CrashRecoveryJournal({ ...options, db: secondDb }).create({ projectId: "p", sessionId: "session-1", threadId: "thread-1", turnId: "turn-1", idempotencyKey: "stable-recovery" });
    assert.equal(second.recoveryId, first.recoveryId);
    const row = secondDb.prepare("SELECT COUNT(*) AS count FROM coordination_events WHERE source_dedupe_key=? AND session_id=? AND visibility='SESSION_PRIVATE'").get("recovery:stable-recovery:v1", "session-1") as { count: number };
    assert.equal(Number(row.count), 1);
  } finally {
    secondDb.close();
    firstStore.close();
    rmSync(root, { recursive: true, force: true });
  }
});
