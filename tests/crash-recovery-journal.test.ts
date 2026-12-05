import test from "node:test";
import assert from "node:assert/strict";
import { CrashRecoveryJournal } from "../src/core/crash-recovery-journal.ts";

test("journal stores only prompt reference and fingerprint and converges duplicate creation", () => {
  const journal = new CrashRecoveryJournal({ now: () => "2026-12-01T00:00:00.000Z" });
  const prompt = journal.createPromptReference({ promptReference: "turn-item-1", prompt: "private user request" });
  const first = journal.create({ projectId: "p", sessionId: "s", threadId: "t", turnId: "u", promptReference: prompt.promptReference, promptFingerprint: prompt.promptFingerprint, idempotencyKey: "same" });
  const duplicate = journal.create({ projectId: "p", sessionId: "s", threadId: "t", turnId: "u", idempotencyKey: "same" });
  assert.equal(duplicate.recoveryId, first.recoveryId);
  assert.equal(first.promptReference, "turn-item-1");
  assert.equal(first.promptFingerprint?.length, 64);
  assert.equal(JSON.stringify(first).includes("private user request"), false);
  const updated = journal.update(first.recoveryId, { taskStatus: "RECOVERY_PENDING", checkpoint: { goal: "goal", completedStages: ["audit"], completedOperations: ["rg"], currentStage: "resume", unfinishedTasks: ["test"], knownErrors: [], changedFiles: ["x.ts"], filesystemEvidence: ["hash"], nextChecks: ["verify"], verified: true } }, first.version);
  assert.equal(updated?.version, 2);
  assert.equal(journal.update(first.recoveryId, { taskStatus: "RECOVERED" }, first.version), null);
});

test("journal rejects invalid state patches and keeps recovery identity immutable", () => {
  const journal = new CrashRecoveryJournal();
  const first = journal.create({ projectId: "p", sessionId: "s", threadId: "t", idempotencyKey: "stable" });
  assert.equal(journal.update(first.recoveryId, { taskStatus: "not-a-state" as never }), null);
  assert.equal(journal.update(first.recoveryId, { idempotencyKey: "changed" }), null);
  const updated = journal.update(first.recoveryId, { taskStatus: "RECOVERY_PENDING", projectId: "other" as never, threadId: "other" as never }, first.version);
  assert.equal(updated?.projectId, "p");
  assert.equal(updated?.threadId, "t");
  assert.equal(updated?.idempotencyKey, "stable");
});
