import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { CrashRecoveryJournal } from "../src/core/crash-recovery-journal.ts";
import { RecoveryController } from "../src/core/recovery-controller.ts";
import { migrate } from "../src/core/store.ts";
import { deriveWorkspaceIdentity } from "../src/core/workspace-coordination.ts";

const identity = deriveWorkspaceIdentity(process.cwd(), "p");
const checkpoint = { goal: "g", completedStages: ["a"], completedOperations: ["cmd"], currentStage: "b", unfinishedTasks: ["finish"], knownErrors: [], changedFiles: ["x"], filesystemEvidence: ["hash"], nextChecks: ["test"], verified: true };

function server(onResume: () => void) {
  return {
    request: async (method: string) => method === "thread/read" ? { thread: { provider: "bbdb" } }
      : method === "thread/turns/list" ? { data: [{ id: "turn", status: "failed" }] }
        : { data: [{ id: "message", type: "message" }] },
    resume: async () => { onResume(); },
  };
}

test("durable recovery lease allows only one AUTO_RECOVERY owner", async () => {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  const a = new CrashRecoveryJournal({ db, identity, sessionId: "s" });
  const b = new CrashRecoveryJournal({ db, identity, sessionId: "s" });
  const input = { projectId: "p", sessionId: "s", threadId: "thread", turnId: "turn", provider: "bbdb", idempotencyKey: "p:s:thread:turn", checkpoint };
  const first = a.create(input);
  const second = b.create(input);
  let resumes = 0;
  const [left, right] = await Promise.all([
    new RecoveryController({ mode: "AUTO_RECOVERY", journal: a, appServer: server(() => { resumes += 1; }) }).recover({ record: first, currentProvider: "bbdb", error: "temporary network" }),
    new RecoveryController({ mode: "AUTO_RECOVERY", journal: b, appServer: server(() => { resumes += 1; }) }).recover({ record: second, currentProvider: "bbdb", error: "temporary network" }),
  ]);
  assert.equal(resumes, 1);
  assert.equal([left, right].filter((result) => result.action === "CLOSE_SUCCESS").length, 1);
  assert.equal([left, right].filter((result) => result.action === "MANUAL_INTERVENTION_REQUIRED").length, 1);
});

test("AUTO_RECOVERY fails closed when the durable journal schema is unavailable", async () => {
  const db = new DatabaseSync(":memory:");
  const journal = new CrashRecoveryJournal({ db, identity, sessionId: "s" });
  const record = journal.create({ projectId: "p", sessionId: "s", threadId: "thread", turnId: "turn", provider: "bbdb", checkpoint });
  let resumed = false;
  const result = await new RecoveryController({ mode: "AUTO_RECOVERY", journal, appServer: server(() => { resumed = true; }) }).recover({ record, currentProvider: "bbdb", error: "temporary network" });
  assert.equal(result.action, "MANUAL_INTERVENTION_REQUIRED");
  assert.equal(resumed, false);
  assert.match(result.reason, /storage|schema|unavailable/iu);
});
