import test from "node:test";
import assert from "node:assert/strict";
import { CrashRecoveryJournal } from "../src/core/crash-recovery-journal.ts";
import { RecoveryController } from "../src/core/recovery-controller.ts";

function record() {
  const journal = new CrashRecoveryJournal();
  return { journal, record: journal.create({ projectId: "p", sessionId: "s", threadId: "thread", turnId: "turn", provider: "bbdb", checkpoint: { goal: "g", completedStages: ["a"], completedOperations: ["cmd"], currentStage: "b", unfinishedTasks: ["finish"], knownErrors: [], changedFiles: ["x"], filesystemEvidence: ["hash"], nextChecks: ["test"], verified: true } }) };
}

test("controller waits for an existing turn and never starts a duplicate", async () => {
  const { journal, record: current } = record();
  const calls: string[] = [];
  const controller = new RecoveryController({ journal, appServer: { request: async (method) => { calls.push(method); if (method === "thread/read") return { thread: { provider: "bbdb" } }; if (method === "thread/turns/list") return { data: [{ id: "turn", status: "inProgress" }] }; return { data: [] }; } } });
  const result = await controller.recover({ record: current, currentProvider: "bbdb", error: "connection lost" });
  assert.equal(result.action, "WAIT_FOR_TURN");
  assert.deepEqual(calls, ["thread/read", "thread/turns/list", "thread/items/list"]);
});

test("controller fails closed when items are unavailable and blocks provider mismatch", async () => {
  const { journal, record: current } = record();
  const appServer = { request: async (method: string) => method === "thread/read" ? { thread: { provider: "nodule" } } : { data: [{ id: "turn", status: "failed" }] } };
  const controller = new RecoveryController({ journal, appServer });
  const mismatch = await controller.recover({ record: current, currentProvider: "bbdb", error: "502" });
  assert.equal(mismatch.action, "MANUAL_INTERVENTION_REQUIRED");
  assert.match(mismatch.reason, /providers differ/u);
});

test("observe-only emits a continuation instruction without resubmitting the original prompt", async () => {
  const { journal, record: current } = record();
  let resumed = false;
  const controller = new RecoveryController({ journal, appServer: { request: async (method) => method === "thread/read" ? { thread: { provider: "bbdb" } } : method === "thread/turns/list" ? { data: [{ id: "turn", status: "failed" }] } : { data: [{ id: "item", type: "message" }] }, resume: async () => { resumed = true; } } });
  const result = await controller.recover({ record: current, currentProvider: "bbdb", error: "temporary network" });
  assert.equal(result.action, "RESUMABLE");
  assert.equal(resumed, false);
  assert.match(result.instruction ?? "", /unfinished tasks/u);
  assert.doesNotMatch(result.instruction ?? "", /private user/u);
});

test("assisted recovery fails closed when the journal is process-local", async () => {
  const { journal, record: current } = record();
  const controller = new RecoveryController({ mode: "ASSISTED_RECOVERY", journal, appServer: { request: async (method) => method === "thread/read" ? { thread: { provider: "bbdb" } } : method === "thread/turns/list" ? { data: [{ id: "turn", status: "failed" }] } : { data: [{ id: "item", type: "message" }] } } });
  const result = await controller.recover({ record: current, currentProvider: "bbdb", error: "temporary network" });
  assert.equal(result.action, "MANUAL_INTERVENTION_REQUIRED");
  assert.match(result.reason, /DURABLE recovery journal/u);
});

test("controller blocks when the live provider differs from the active session provider", async () => {
  const { journal, record: current } = record();
  const controller = new RecoveryController({ journal, appServer: { request: async (method) => method === "thread/read" ? { thread: { provider: "nodule" } } : method === "thread/turns/list" ? { data: [{ id: "turn", status: "failed" }] } : { data: [{ id: "item", type: "message" }] } } });
  const result = await controller.recover({ record: { ...current, provider: null }, currentProvider: "bbdb", error: "temporary network" });
  assert.equal(result.action, "MANUAL_INTERVENTION_REQUIRED");
  assert.match(result.reason, /Current and live providers differ/u);
});

test("Retry-After reconciles the existing turn before waiting", async () => {
  const { journal, record: current } = record();
  const calls: string[] = [];
  const controller = new RecoveryController({ journal, appServer: { request: async (method) => { calls.push(method); if (method === "thread/read") return { thread: { provider: "bbdb" } }; if (method === "thread/turns/list") return { data: [{ id: "turn", status: "failed" }] }; return { data: [{ id: "tool", type: "commandExecution", status: "completed" }] }; } } });
  const result = await controller.recover({ record: current, currentProvider: "bbdb", httpStatus: 429, error: "temporary rate limit", retryAfterMs: 250 });
  assert.equal(result.action, "RETRY_AFTER");
  assert.equal(result.status, "WAITING_UPSTREAM");
  assert.equal(result.retryAfterMs, 250);
  assert.deepEqual(calls, ["thread/read", "thread/turns/list", "thread/items/list"]);
});
