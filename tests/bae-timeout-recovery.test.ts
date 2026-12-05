import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  AutonomousEngineer,
  LocalLlmPlanner,
  type BaeTool,
} from "../src/core/autonomous-engineer.ts";
import { CodexLlmProvider } from "../src/core/bae-codex-provider.ts";

const argumentFields = [
  "path", "maxChars", "query", "glob", "limit", "files", "timeoutMs", "lab",
  "proofArtifactPath", "applyPath", "content", "expectedSha256", "backupId",
  "name", "version", "contract", "contractJson", "permissions", "knownLimits",
  "capabilityId", "testFiles", "hypothesis", "expectedResult", "baseline",
  "criteria", "experimentId", "candidate", "checks",
] as const;

function strictArguments(path?: string): Record<string, unknown> {
  return Object.fromEntries(argumentFields.map((field) => [field, field === "path" ? path ?? null : null]));
}

function plannerResponse(action: "CALL_TOOL" | "COMPLETE"): string {
  return JSON.stringify({
    schemaVersion: 1,
    action,
    goal: "observe one fixture value",
    rationale: action === "CALL_TOOL" ? "the fixture value needs one bounded read" : "the verified result is already available",
    expectedResult: "the fixture value is observed",
    successCriteria: ["the observation result is persisted"],
    hypotheses: null,
    toolId: action === "CALL_TOOL" ? "bae.observe_fixture" : null,
    capabilityId: null,
    capabilityVersion: null,
    arguments: strictArguments(action === "CALL_TOOL" ? "evidence.txt" : undefined),
    verification: action === "COMPLETE" ? ["the persisted observation is available"] : null,
    escalationReason: null,
  });
}

interface FakeSdkState {
  streamedCalls: number;
  startedThreads: string[];
  resumedThreads: string[];
  timedOutSignal?: AbortSignal;
}

function createProvider(workingDirectory: string, state: FakeSdkState): CodexLlmProvider {
  return new CodexLlmProvider({
    workingDirectory,
    env: { PATH: process.env.PATH ?? "", USERPROFILE: "C:\\Users\\fixture" },
    maxTimeoutMs: 20,
    sdkLoader: async () => ({
      Codex: class {
        startThread() {
          const threadId = `fixture-thread-${state.startedThreads.length + 1}`;
          state.startedThreads.push(threadId);
          return this.makeThread(threadId);
        }

        resumeThread(threadId: string) {
          state.resumedThreads.push(threadId);
          return this.makeThread(threadId);
        }

        private makeThread(threadId: string) {
          return {
            id: threadId,
            run: async () => ({ finalResponse: "", items: [] }),
            runStreamed: async (_input: string, options: { signal?: AbortSignal } = {}) => {
              state.streamedCalls += 1;
              const call = state.streamedCalls;
              if (call === 2) {
                state.timedOutSignal = options.signal;
                return {
                  events: (async function* () {
                    await new Promise<void>(() => {});
                  })(),
                };
              }
              const text = plannerResponse(call === 1 ? "CALL_TOOL" : "COMPLETE");
              return {
                events: (async function* () {
                  yield { type: "thread.started", thread_id: threadId };
                  yield { type: "item.completed", item: { type: "agent_message", text } };
                  yield { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } };
                })(),
              };
            },
          };
        }
      },
    }),
  });
}

function runtime(root: string, provider: CodexLlmProvider, tool: BaeTool): AutonomousEngineer {
  return new AutonomousEngineer({
    config: {
      project: "bae-timeout-recovery-test",
      root,
      dbPath: join(root, "bae.sqlite"),
      mode: "observe",
      provider: "codex",
      taskTimeoutMs: 5_000,
      maxStepsPerTask: 4,
      maxModelCalls: 4,
      taskCooldownMs: 0,
      runtimeLock: false,
      allowProductionWrites: false,
      env: {
        BLACKBIRD_DB: join(root, "primary.sqlite"),
        BLACKBIRD_BAE_PROVIDER: "codex",
      },
    },
    planner: new LocalLlmPlanner(provider, { timeoutMs: 1_000, maxOutputChars: 8_000 }),
    tools: [tool],
  });
}

test("Codex provider timeout survives runtime restart without repeating a completed tool action", async () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-timeout-recovery-"));
  const fixturePath = join(root, "evidence.txt");
  const firstCodexRoot = join(root, "codex-first");
  const secondCodexRoot = join(root, "codex-second");
  mkdirSync(firstCodexRoot);
  mkdirSync(secondCodexRoot);
  writeFileSync(fixturePath, "one bounded fixture value\n", "utf8");

  const sdkState: FakeSdkState = { streamedCalls: 0, startedThreads: [], resumedThreads: [] };
  let toolExecutions = 0;
  const observeFixture: BaeTool = {
    id: "bae.observe_fixture",
    name: "Observe fixture",
    description: "Read one fixture value in the isolated test workspace.",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: { path: { type: "string", maxLength: 500 } },
      additionalProperties: false,
    },
    resultSchema: { type: "object" },
    risk: "READ_ONLY",
    permissions: ["bae.read"],
    timeoutMs: 500,
    version: "1",
    async execute(args) {
      toolExecutions += 1;
      return {
        status: "SUCCESS",
        summary: "fixture value read once",
        data: { value: readFileSync(join(root, String(args.path)), "utf8").trim() },
        verified: true,
        verificationKind: "command_output",
      };
    },
  };

  let firstRuntime: AutonomousEngineer | undefined;
  let secondRuntime: AutonomousEngineer | undefined;
  try {
    const firstProvider = createProvider(firstCodexRoot, sdkState);
    firstRuntime = runtime(root, firstProvider, observeFixture);
    const task = firstRuntime.enqueue({ title: "observe fixture", goal: "observe the supplied fixture once after a transient timeout" });

    const interrupted = await firstRuntime.runTask(task.taskId);
    assert.equal(interrupted.outcome, "BLOCKED");
    assert.equal(interrupted.task.status, "WAITING");
    assert.equal(interrupted.reason, "provider timeout with resumable progress");
    const persistedToolStep = interrupted.steps.find((step) => step.toolId === observeFixture.id);
    assert.equal(persistedToolStep?.status, "EXECUTED");
    assert.equal(persistedToolStep?.toolResult?.status, "SUCCESS");
    assert.equal(toolExecutions, 1);
    assert.equal(sdkState.timedOutSignal?.aborted, true);

    const failedCall = (firstProvider.diagnostics().call_events as Array<Record<string, unknown>>)[1];
    assert.equal(failedCall?.timeoutOwner, "provider_call");
    assert.equal(failedCall?.timeoutMs, 20);
    assert.equal(failedCall?.terminalEventReceived, false, "the timed-out turn must not be accepted without turn.completed");
    assert.equal(failedCall?.errorCode, "BAE_CODEX_TIMEOUT");

    firstRuntime.close();
    firstRuntime = undefined;

    const secondProvider = createProvider(secondCodexRoot, sdkState);
    secondRuntime = runtime(root, secondProvider, observeFixture);
    const resumed = await secondRuntime.runTask(task.taskId);

    assert.equal(resumed.outcome, "COMPLETED");
    assert.equal(resumed.task.provider, "codex");
    assert.equal(toolExecutions, 1, "restart recovery must reuse the persisted tool result");
    assert.equal(resumed.steps.filter((step) => step.toolId === observeFixture.id).length, 1);
    assert.deepEqual(sdkState.startedThreads, ["fixture-thread-1", "fixture-thread-2"], "a timed-out Codex thread is rebuilt from persisted BAE context");
    assert.deepEqual(sdkState.resumedThreads, []);
    const completedCall = (secondProvider.diagnostics().call_events as Array<Record<string, unknown>>)[0];
    assert.equal(completedCall?.terminalEventReceived, true);
    assert.equal(completedCall?.outcome, "SUCCESS");
  } finally {
    firstRuntime?.close();
    secondRuntime?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("recovery keeps the persisted task deadline instead of restarting its full budget", async () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-cumulative-deadline-"));
  const firstCodexRoot = join(root, "codex-first");
  const secondCodexRoot = join(root, "codex-second");
  mkdirSync(firstCodexRoot);
  mkdirSync(secondCodexRoot);
  writeFileSync(join(root, "evidence.txt"), "one bounded fixture value\n", "utf8");
  const sdkState: FakeSdkState = { streamedCalls: 0, startedThreads: [], resumedThreads: [] };
  let toolExecutions = 0;
  const observeFixture: BaeTool = {
    id: "bae.observe_fixture",
    name: "Observe fixture",
    description: "Read one fixture value in the isolated test workspace.",
    inputSchema: { type: "object", required: ["path"], properties: { path: { type: "string", maxLength: 500 } }, additionalProperties: false },
    resultSchema: { type: "object" },
    risk: "READ_ONLY",
    permissions: ["bae.read"],
    timeoutMs: 500,
    version: "1",
    async execute() {
      toolExecutions += 1;
      return { status: "SUCCESS", summary: "fixture value read once", data: { value: "one bounded fixture value" }, verified: true, verificationKind: "command_output" };
    },
  };
  let firstRuntime: AutonomousEngineer | undefined;
  let secondRuntime: AutonomousEngineer | undefined;
  try {
    firstRuntime = runtime(root, createProvider(firstCodexRoot, sdkState), observeFixture);
    const task = firstRuntime.enqueue({ title: "cumulative deadline", goal: "preserve one task deadline across recovery" });
    const persistedDeadline = task.deadlineAt;
    assert.ok(typeof persistedDeadline === "number");
    const interrupted = await firstRuntime.runTask(task.taskId);
    assert.equal(interrupted.outcome, "BLOCKED");
    assert.equal(interrupted.task.status, "WAITING");
    assert.equal(interrupted.task.deadlineAt, persistedDeadline);
    assert.equal(toolExecutions, 1);
    const callsBeforeRecovery = sdkState.streamedCalls;
    const remaining = Math.max(0, persistedDeadline! - Date.now());
    await new Promise<void>((resolve) => setTimeout(resolve, remaining + 40));

    secondRuntime = runtime(root, createProvider(secondCodexRoot, sdkState), observeFixture);
    const resumed = await secondRuntime.runTask(task.taskId);
    assert.equal(resumed.outcome, "BLOCKED");
    assert.equal(resumed.task.status, "WAITING");
    assert.equal(resumed.task.deadlineAt, persistedDeadline);
    assert.equal(sdkState.streamedCalls, callsBeforeRecovery, "an expired task must not receive a fresh planner call");
    assert.equal(toolExecutions, 1, "recovery must not repeat a completed tool action");
  } finally {
    firstRuntime?.close();
    secondRuntime?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
