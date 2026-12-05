import test from "node:test";
import assert from "node:assert/strict";
import { CrashRecoveryJournal } from "../src/core/crash-recovery-journal.ts";
import { RecoveryController } from "../src/core/recovery-controller.ts";

function checkpoint() {
  return {
    goal: "continue task",
    completedStages: ["start"],
    completedOperations: ["inspect"],
    currentStage: "resume",
    unfinishedTasks: ["finish"],
    knownErrors: [],
    changedFiles: ["src/example.ts"],
    filesystemEvidence: ["sha256:example"],
    nextChecks: ["verify"],
    verified: true,
  };
}

function record(journal: CrashRecoveryJournal) {
  return journal.create({ projectId: "p", sessionId: "s", threadId: "thread", turnId: "turn", provider: "bbdb", checkpoint: checkpoint() });
}

test("reconciliation failures expose only a safe category", async () => {
  const journal = new CrashRecoveryJournal();
  const current = record(journal);
  const secret = "https://user:token@example.invalid/provider?api_key=secret";
  const controller = new RecoveryController({ journal, appServer: { request: async () => { throw new Error(secret); } } });

  const result = await controller.recover({ record: current, currentProvider: "bbdb", error: "network" });
  const persisted = journal.get(current.recoveryId);
  assert.equal(result.status, "OUTCOME_UNKNOWN");
  assert.equal(result.reason, "App Server reconciliation failed; turn outcome is unknown.");
  assert.equal(persisted?.errorCategory, "APP_SERVER_RECONCILIATION_FAILED");
  assert.doesNotMatch(JSON.stringify(result), /example\.invalid|api_key|token/u);
  assert.doesNotMatch(JSON.stringify(persisted), /example\.invalid|api_key|token/u);
});

test("resume failures do not persist provider exception text", async () => {
  const journal = new CrashRecoveryJournal();
  const current = record(journal);
  current.durabilityStatus = "DURABLE";
  const secret = "provider https://user:token@example.invalid body=Bearer-secret";
  const mutable = journal as unknown as {
    acquireRecoveryClaim: () => { acquired: boolean; durable: boolean; fencingToken: string; claimId: string; expiresAt: string; reason: string };
    ownsRecoveryClaim: () => boolean;
    write: (value: typeof current) => typeof current;
    records: Map<string, typeof current>;
  };
  mutable.write = (value) => { value.durabilityStatus = "DURABLE"; mutable.records.set(value.recoveryId, value); return value; };
  mutable.acquireRecoveryClaim = () => ({ acquired: true, durable: true, fencingToken: "fence", claimId: "claim", expiresAt: new Date(Date.now() + 60_000).toISOString(), reason: "ok" });
  mutable.ownsRecoveryClaim = () => true;
  const controller = new RecoveryController({ mode: "AUTO_RECOVERY", journal, appServer: {
    request: async (method: string) => method === "thread/read" ? { thread: { provider: "bbdb" } } : method === "thread/turns/list" ? { data: [{ id: "turn", status: "failed" }] } : { data: [{ id: "message", type: "message" }] },
    resume: async () => { throw new Error(secret); },
  } });

  const result = await controller.recover({ record: current, currentProvider: "bbdb", error: "network" });
  const persisted = journal.get(current.recoveryId);
  assert.equal(result.status, "MANUAL_INTERVENTION_REQUIRED");
  assert.equal(persisted?.errorCategory, "RESUME_FAILED");
  assert.doesNotMatch(JSON.stringify(result), /example\.invalid|Bearer-secret|token/u);
  assert.doesNotMatch(JSON.stringify(persisted), /example\.invalid|Bearer-secret|token/u);
});
