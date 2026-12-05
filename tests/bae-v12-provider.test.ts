import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  BaeError,
  AutonomousEngineer,
  LocalLlmPlanner,
  OpenAICompatibleProvider,
  UnavailableLlmProvider,
  providerFromSelection,
  openBaeStore,
  resolveBaeProviderName,
  type LlmRequest,
  type PlannerContext,
} from "../src/core/autonomous-engineer.ts";
import { BAE_PLANNER_OUTPUT_SCHEMA, CodexLlmProvider } from "../src/core/bae-codex-provider.ts";

const validDecision = JSON.stringify({
  schemaVersion: 1,
  action: "CALL_TOOL",
  goal: "inspect bounded evidence",
  rationale: "a read-only check is needed",
  expectedResult: "one bounded result",
  successCriteria: ["the result is observed"],
  toolId: "bae.read_file",
  capabilityId: null,
  capabilityVersion: null,
  arguments: { path: "evidence.txt" },
});

function request(overrides: Partial<LlmRequest> = {}): LlmRequest {
  return {
    system: "trusted planner instruction",
    user: "untrusted evidence",
    maxOutputChars: 2_000,
    timeoutMs: 500,
    taskId: "task-codex",
    step: 1,
    ...overrides,
  };
}

function plannerContext(): PlannerContext {
  return {
    task: {
      taskId: "task-codex",
      project: "bae-v12",
      title: "provider contract",
      goal: "inspect bounded evidence",
      provider: "codex",
      evidence: [],
      hypotheses: [],
      status: "RUNNING",
      mode: "observe",
      priority: 0,
      stepCount: 0,
      modelCalls: 0,
      maxSteps: 4,
      maxModelCalls: 4,
      cancelRequested: false,
      nextStep: null,
      lastError: null,
      source: "test",
      linkedAiPanic: null,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    },
    observations: [],
    history: [],
    tools: [],
    knowledge: [],
    latestResult: null,
  };
}

type FakeRun = (input: string, options: { outputSchema?: unknown; signal?: AbortSignal }) => Promise<Record<string, unknown>>;

type FakeStreamEvent = Record<string, unknown>;

function fakeSdk(run: FakeRun, state: { starts: Array<Record<string, unknown>>; resumes: string[]; prompts: string[]; clientOptions: Record<string, unknown>[] }) {
  return {
    Codex: class {
      constructor(options: Record<string, unknown> = {}) {
        state.clientOptions.push(options);
      }
      startThread(options: Record<string, unknown> = {}) {
        state.starts.push(options);
        const thread = { id: "thread-new", run };
        return thread;
      }
      resumeThread(id: string, options: Record<string, unknown> = {}) {
        state.resumes.push(id);
        state.starts.push(options);
        const thread = { id, run };
        return thread;
      }
    },
  };
}

function providerWith(run: FakeRun, state: { starts: Array<Record<string, unknown>>; resumes: string[]; prompts: string[]; clientOptions: Record<string, unknown>[] }, workingDirectory: string): CodexLlmProvider {
  const wrapped: FakeRun = async (input, options) => {
    state.prompts.push(input);
    return run(input, options);
  };
  return new CodexLlmProvider({
    workingDirectory,
    env: { PATH: "safe", USERPROFILE: "C:\\Users\\fixture", SECRET_KEY: "do-not-forward" },
    sdkLoader: async () => fakeSdk(wrapped, state),
    maxTimeoutMs: 200,
  });
}

function streamingProviderWith(
  events: FakeStreamEvent[] | ((options: { outputSchema?: unknown; signal?: AbortSignal }) => AsyncGenerator<FakeStreamEvent>),
  state: { starts: Array<Record<string, unknown>>; resumes: string[]; prompts: string[]; clientOptions: Record<string, unknown>[]; streamOptions?: Array<Record<string, unknown>> },
  workingDirectory: string,
  model?: string,
): CodexLlmProvider {
  return new CodexLlmProvider({
    model,
    workingDirectory,
    env: { PATH: "safe", USERPROFILE: "C:\\Users\\fixture" },
    sdkLoader: async () => ({
      Codex: class {
        constructor(options: Record<string, unknown> = {}) { state.clientOptions.push(options); }
        startThread(options: Record<string, unknown> = {}) {
          state.starts.push(options);
          return {
            id: "stream-thread",
            run: async () => ({ finalResponse: "", items: [] }),
            runStreamed: async (input: string, turnOptions: { outputSchema?: unknown; signal?: AbortSignal } = {}) => {
              state.prompts.push(input);
              state.streamOptions?.push(turnOptions as Record<string, unknown>);
              const generator = typeof events === "function" ? events(turnOptions) : (async function* () { for (const event of events) yield event; })();
              return { events: generator };
            },
          };
        }
        resumeThread(id: string, options: Record<string, unknown> = {}) {
          state.resumes.push(id);
          state.starts.push(options);
          return {
            id,
            run: async () => ({ finalResponse: "", items: [] }),
            runStreamed: async (_input: string, turnOptions: { outputSchema?: unknown; signal?: AbortSignal } = {}) => {
              state.streamOptions?.push(turnOptions as Record<string, unknown>);
              const generator = typeof events === "function" ? events(turnOptions) : (async function* () { for (const event of events) yield event; })();
              return { events: generator };
            },
          };
        }
      },
    }),
    maxTimeoutMs: 500,
  });
}

async function assertCode(action: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(action, (error: unknown) => error instanceof BaeError && error.code === code);
}

test("provider selector defaults to Codex, honors local, and never falls back", async () => {
  assert.equal(resolveBaeProviderName({}), "codex");
  assert.equal(resolveBaeProviderName({ BLACKBIRD_BAE_PROVIDER: "local" }), "local");
  assert.equal(resolveBaeProviderName({ BLACKBIRD_BAE_PROVIDER: "local" }, "codex"), "codex");
  assert.throws(() => resolveBaeProviderName({ BLACKBIRD_BAE_PROVIDER: "unsupported" }), (error: unknown) => error instanceof BaeError && error.code === "BAE_PROVIDER_INVALID");
  assert.throws(() => providerFromSelection("unsupported" as never, {}), (error: unknown) => error instanceof BaeError && error.code === "BAE_PROVIDER_INVALID");

  const local = providerFromSelection("local", {});
  assert.equal(local.providerName, "local");
  assert.equal(local.id, "unavailable");
  await assertCode(local.complete(request()), "BAE_LLM_UNAVAILABLE");

  const codex = providerFromSelection("codex", {});
  assert.equal(codex.providerName, "codex");
  assert.equal(codex.id, "codex");
  assert.notEqual(codex.id, local.id, "the unavailable local provider must not be silently replaced");
  (codex as { dispose?: () => void }).dispose?.();
});

test("Codex reasoning effort is explicit, validated, and omitted by default", async () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-reasoning-effort-"));
  const state = { starts: [] as Array<Record<string, unknown>>, resumes: [] as string[], prompts: [] as string[], clientOptions: [] as Record<string, unknown>[] };
  try {
    const defaultProvider = providerWith(async () => ({ finalResponse: validDecision }), state, root);
    await defaultProvider.complete(request({ taskId: "reasoning-default" }));
    assert.equal(Object.prototype.hasOwnProperty.call(state.starts[0] ?? {}, "modelReasoningEffort"), false);
    defaultProvider.dispose();

    const explicitState = { starts: [] as Array<Record<string, unknown>>, resumes: [] as string[], prompts: [] as string[], clientOptions: [] as Record<string, unknown>[] };
    const explicitProvider = new CodexLlmProvider({
      modelReasoningEffort: "low",
      workingDirectory: root,
      env: { PATH: "safe", USERPROFILE: "C:\\Users\\fixture" },
      sdkLoader: async () => fakeSdk(async () => ({ finalResponse: validDecision }), explicitState),
    });
    await explicitProvider.complete(request({ taskId: "reasoning-low" }));
    assert.equal(explicitState.starts[0]?.modelReasoningEffort, "low");
    explicitProvider.dispose();

    assert.throws(() => new CodexLlmProvider({ modelReasoningEffort: "invalid" as never, workingDirectory: root }), (error: unknown) => error instanceof BaeError && error.code === "BAE_ARGUMENT_INVALID");
    assert.throws(() => providerFromSelection("codex", { BLACKBIRD_BAE_CODEX_REASONING_EFFORT: "invalid" }), (error: unknown) => error instanceof BaeError && error.code === "BAE_ARGUMENT_INVALID");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex adapter enforces planner-only sandbox settings, redacts secrets, and resumes a task thread", async () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-v12-codex-"));
  const state = { starts: [] as Array<Record<string, unknown>>, resumes: [] as string[], prompts: [] as string[], clientOptions: [] as Record<string, unknown>[] };
  const run: FakeRun = async (_input, _options) => ({ finalResponse: validDecision, items: [{ type: "agent_message", text: validDecision }], usage: { input_tokens: 12, output_tokens: 7 } });
  try {
    const provider = providerWith(run, state, root);
    const result = await provider.complete(request({ user: "authorization: Bearer SUPER_SECRET_TOKEN" }));
    assert.equal(result.content, validDecision);
    assert.equal(result.inputTokens, 12);
    assert.equal(result.outputTokens, 7);
    assert.equal(state.starts.length, 1);
    assert.equal(state.resumes.length, 0);
    assert.equal(state.starts[0]?.sandboxMode, "read-only");
    assert.equal(state.starts[0]?.approvalPolicy, "never");
    assert.equal(state.starts[0]?.networkAccessEnabled, false);
    assert.equal(state.starts[0]?.webSearchMode, "disabled");
    assert.notEqual(state.starts[0]?.workingDirectory, process.cwd());
    assert.equal(state.clientOptions[0]?.env && (state.clientOptions[0].env as Record<string, string>).SECRET_KEY, undefined);
    assert.equal(state.prompts.some((prompt) => prompt.includes("SUPER_SECRET_TOKEN")), false);
    assert.equal(state.prompts.some((prompt) => prompt.includes("[REDACTED]")), true);

    const saved = provider.getTaskState("task-codex") as Record<string, unknown>;
    assert.equal(saved.threadId, "thread-new");
    provider.clearTaskState("task-codex");
    assert.equal(provider.getTaskState("task-codex"), undefined);
    provider.dispose();

    const resumed = providerWith(run, state, root);
    resumed.restoreTaskState("task-codex", saved);
    await resumed.complete(request({ step: 2 }));
    assert.deepEqual(state.resumes, ["thread-new"]);
    assert.equal((resumed.getTaskState("task-codex") as Record<string, unknown>).threadId, "thread-new");
    resumed.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex adapter consumes the final planner response from runStreamed and records bounded stages", async () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-v121-stream-success-"));
  const state = { starts: [] as Array<Record<string, unknown>>, resumes: [] as string[], prompts: [] as string[], clientOptions: [] as Record<string, unknown>[], streamOptions: [] as Array<Record<string, unknown>> };
  try {
    const provider = streamingProviderWith([
      { type: "thread.started", thread_id: "stream-thread" },
      { type: "turn.started" },
      { type: "item.started", item: { type: "agent_message", text: "partial" } },
      { type: "item.completed", item: { type: "agent_message", text: validDecision } },
      { type: "turn.completed", usage: { input_tokens: 11, output_tokens: 5 } },
    ], state, root, "gpt-6-luna");
    const result = await provider.complete(request({ taskId: "stream-success", purpose: "structured stream probe", remainingBudgetMs: 100 }));
    assert.equal(result.content, validDecision);
    assert.equal(result.inputTokens, 11);
    assert.equal(result.outputTokens, 5);
    const outputSchema = state.streamOptions[0]?.outputSchema as typeof BAE_PLANNER_OUTPUT_SCHEMA;
    assert.deepEqual(outputSchema.required, BAE_PLANNER_OUTPUT_SCHEMA.required);
    const trace = provider.diagnostics().lastTrace;
    assert.ok(trace !== undefined);
    assert.ok(trace.stages.some((stage) => stage.stage === "sdk.run_streamed.started"));
    assert.ok(trace.stages.some((stage) => stage.stage === "sdk.event.thread.started"));
    assert.ok(trace.stages.some((stage) => stage.stage === "sdk.event.turn.completed"));
    assert.match(trace.callId, /^codex-call-[0-9a-f-]{36}$/u);
    assert.equal(trace.providerId, "codex");
    assert.equal(trace.model, "gpt-6-luna");
    assert.equal(trace.purpose, "structured stream probe");
    assert.equal(trace.remainingBudgetMs, 100);
    assert.equal(trace.threadId, "stream-thread");
    assert.equal(trace.terminalEventReceived, true);
    assert.equal(typeof trace.firstEventAtMs, "number");
    assert.equal(typeof trace.terminalEventAtMs, "number");
    assert.ok((trace.terminalEventAtMs ?? 0) >= (trace.firstEventAtMs ?? 0));
    assert.ok(trace.stages.every((stage) => (stage.remainingBudgetMs ?? 0) >= 0 && (stage.remainingBudgetMs ?? 0) <= 100));
    const callEvents = provider.diagnostics().call_events;
    assert.equal(callEvents.length, 1);
    assert.equal(callEvents[0]?.callId, trace.callId);
    assert.equal(callEvents[0]?.outcome, "SUCCESS");
    assert.equal(callEvents[0]?.model, "gpt-6-luna");
    assert.equal(callEvents[0]?.errorCode, undefined);
    assert.equal(JSON.stringify(callEvents).includes(validDecision), false, "call evidence must not retain response bodies");
    assert.equal((provider.getTaskState("stream-success") as Record<string, unknown>).threadId, "stream-thread");
    provider.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex adapter resolves at turn.completed even when the stream never reaches EOF", async () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-v121-stream-no-eof-"));
  const state = { starts: [] as Array<Record<string, unknown>>, resumes: [] as string[], prompts: [] as string[], clientOptions: [] as Record<string, unknown>[] };
  let releaseHangingStream: (() => void) | undefined;
  try {
    const provider = streamingProviderWith(async function* (options) {
      yield { type: "thread.started", thread_id: "no-eof-thread" };
      yield { type: "item.completed", item: { type: "agent_message", text: validDecision } };
      yield { type: "turn.completed", usage: { input_tokens: 13, output_tokens: 8 } };
      await new Promise<void>((resolve) => {
        releaseHangingStream = resolve;
        options.signal?.addEventListener("abort", resolve, { once: true });
      });
    }, state, root);
    const pending = provider.complete(request({ taskId: "stream-no-eof", timeoutMs: 400 }));
    pending.catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        pending,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("provider waited for stream EOF after turn.completed")), 150);
        }),
      ]);
      assert.equal(result.content, validDecision);
      assert.equal(result.inputTokens, 13);
      assert.equal(result.outputTokens, 8);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      releaseHangingStream?.();
      provider.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex adapter accepts a structured final response carried by turn.completed", async () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-v121-stream-terminal-response-"));
  const state = { starts: [] as Array<Record<string, unknown>>, resumes: [] as string[], prompts: [] as string[], clientOptions: [] as Record<string, unknown>[], streamOptions: [] as Array<Record<string, unknown>> };
  try {
    const provider = streamingProviderWith([
      { type: "thread.started", thread_id: "terminal-response-thread" },
      { type: "turn.completed", finalResponse: validDecision, usage: { input_tokens: 2, output_tokens: 3 } },
    ], state, root);
    const result = await provider.complete(request({ taskId: "terminal-response" }));
    assert.equal(result.content, validDecision);
    assert.equal(result.inputTokens, 2);
    assert.equal(result.outputTokens, 3);
    const trace = provider.diagnostics().lastTrace;
    assert.equal(trace?.stages.some((stage) => stage.stage === "provider.timeout.grace"), false);
    provider.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex streamed turn failures and stream errors are returned as controlled provider errors", async () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-v121-stream-failure-"));
  const state = { starts: [] as Array<Record<string, unknown>>, resumes: [] as string[], prompts: [] as string[], clientOptions: [] as Record<string, unknown>[] };
  try {
    const failedTurn = streamingProviderWith([
      { type: "thread.started", thread_id: "failed-thread" },
      { type: "item.completed", item: { type: "agent_message", text: validDecision } },
      { type: "turn.started" },
      { type: "turn.failed", error: { message: "service rejected the turn" } },
    ], state, root);
    await assertCode(failedTurn.complete(request({ taskId: "failed-turn" })), "BAE_CODEX_REQUEST_FAILED");
    assert.equal(failedTurn.diagnostics().lastTrace?.stages.some((stage) => stage.stage === "sdk.event.turn.failed"), true);
    assert.equal(failedTurn.diagnostics().successfulCalls, 0, "a candidate message before turn.failed is not accepted");
    assert.equal(failedTurn.getTaskState("failed-turn"), undefined, "a failed remote turn is not reused");
    failedTurn.dispose();

    const streamError = streamingProviderWith([
      { type: "thread.started", thread_id: "error-thread" },
      { type: "error", message: "stream transport failed" },
    ], state, root);
    await assertCode(streamError.complete(request({ taskId: "stream-error" })), "BAE_CODEX_REQUEST_FAILED");
    assert.equal(streamError.diagnostics().lastTrace?.stages.some((stage) => stage.stage === "sdk.event.error"), true);
    streamError.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex rejects forbidden streamed items before they can reach the planner", async () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-v121-stream-forbidden-"));
  const state = { starts: [] as Array<Record<string, unknown>>, resumes: [] as string[], prompts: [] as string[], clientOptions: [] as Record<string, unknown>[] };
  try {
    const provider = streamingProviderWith([
      { type: "thread.started", thread_id: "forbidden-thread" },
      { type: "item.started", item: { type: "command_execution", command: "type secret.txt" } },
      { type: "item.completed", item: { type: "agent_message", text: validDecision } },
      { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
    ], state, root);
    await assertCode(provider.complete(request({ taskId: "stream-forbidden" })), "BAE_CODEX_TOOL_EXECUTION_BLOCKED");
    assert.equal(provider.diagnostics().lastTrace?.stages.some((stage) => stage.stage === "sdk.event.item.started" && stage.itemType === "command_execution"), true);
    provider.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex streaming cancellation reaches the SDK and does not wait indefinitely", async () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-v121-stream-cancel-"));
  const state = { starts: [] as Array<Record<string, unknown>>, resumes: [] as string[], prompts: [] as string[], clientOptions: [] as Record<string, unknown>[] };
  try {
    const provider = streamingProviderWith((options) => (async function* () {
      yield { type: "thread.started", thread_id: "cancel-thread" };
      await new Promise<never>((_resolve, reject) => {
        if (options.signal?.aborted) { reject(new Error("AbortError")); return; }
        options.signal?.addEventListener("abort", () => reject(new Error("AbortError")), { once: true });
      });
    })(), state, root);
    const controller = new AbortController();
    const pending = provider.complete(request({ taskId: "stream-cancel", signal: controller.signal, timeoutMs: 400 }));
    controller.abort();
    await assertCode(pending, "BAE_CANCELLED");
    assert.equal(provider.diagnostics().calls, 1);
    provider.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("disposing an active Codex provider aborts its streamed turn", async () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-v121-dispose-"));
  const state = { starts: [] as Array<Record<string, unknown>>, resumes: [] as string[], prompts: [] as string[], clientOptions: [] as Record<string, unknown>[] };
  let startedResolve: (() => void) | undefined;
  const started = new Promise<void>((resolve) => { startedResolve = resolve; });
  try {
    const provider = streamingProviderWith((options) => (async function* () {
      yield { type: "thread.started", thread_id: "dispose-thread" };
      startedResolve?.();
      await new Promise<never>((_resolve, reject) => {
        if (options.signal?.aborted) { reject(new Error("AbortError")); return; }
        options.signal?.addEventListener("abort", () => reject(new Error("AbortError")), { once: true });
      });
    })(), state, root);
    const pending = provider.complete(request({ taskId: "dispose-active", timeoutMs: 5_000 }));
    await started;
    provider.dispose();
    await assertCode(pending, "BAE_CANCELLED");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex planner schema uses strict required nullable conditional fields", () => {
  assert.deepEqual(BAE_PLANNER_OUTPUT_SCHEMA.required, [
    "schemaVersion", "action", "goal", "rationale", "expectedResult", "successCriteria",
    "hypotheses", "toolId", "capabilityId", "capabilityVersion", "arguments", "verification", "escalationReason", "effortMode", "effortRationale",
  ]);
  assert.deepEqual(BAE_PLANNER_OUTPUT_SCHEMA.properties.toolId.type, ["string", "null"]);
  assert.deepEqual(BAE_PLANNER_OUTPUT_SCHEMA.properties.capabilityId.type, ["string", "null"]);
  assert.deepEqual(BAE_PLANNER_OUTPUT_SCHEMA.properties.capabilityVersion.type, ["string", "null"]);
  const argumentSchema = BAE_PLANNER_OUTPUT_SCHEMA.properties.arguments;
  assert.equal(argumentSchema.type, "object");
  assert.equal(argumentSchema.additionalProperties, false);
  const argumentObject = argumentSchema;
  assert.equal(argumentObject.properties.path.type[0], "string");
  const contractSchema = argumentObject.properties.contract;
  assert.deepEqual(contractSchema.anyOf.map((branch) => branch.type), ["object", "null"]);
  assert.equal(contractSchema.anyOf[0].additionalProperties, false);
  assert.equal(contractSchema.anyOf[0].properties.inputSchema.anyOf[0].additionalProperties, false);
  assert.equal(argumentObject.properties.files.items.anyOf[1].additionalProperties, false);
  assert.deepEqual(BAE_PLANNER_OUTPUT_SCHEMA.properties.verification.type, ["array", "null"]);
  assert.deepEqual(BAE_PLANNER_OUTPUT_SCHEMA.properties.effortMode.type, ["string", "null"]);
  assert.deepEqual(BAE_PLANNER_OUTPUT_SCHEMA.properties.effortMode.enum, ["FAST", "STANDARD", "DEEP", "CRITICAL", null]);
  assert.deepEqual(BAE_PLANNER_OUTPUT_SCHEMA.properties.effortRationale.type, ["string", "null"]);
});

test("Codex availability classifies an unavailable CLI without spawning from the restricted test", async () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-v12-missing-cli-"));
  const state = { starts: [] as Array<Record<string, unknown>>, resumes: [] as string[], prompts: [] as string[], clientOptions: [] as Record<string, unknown>[] };
  let invocation: { executable: string; args: string[]; cwd: string; env: Record<string, string> } | undefined;
  try {
    const provider = new CodexLlmProvider({
      workingDirectory: root,
      codexPathOverride: join(root, process.platform === "win32" ? "missing-codex.exe" : "missing-codex"),
      env: { PATH: "safe", USERPROFILE: "C:\\Users\\fixture" },
      sdkLoader: async () => fakeSdk(async () => ({ finalResponse: validDecision, items: [] }), state),
      cliStatusRunner: async (executable, args, options) => {
        invocation = { executable, args, cwd: options.cwd, env: options.env };
        return { exitCode: null, stdout: "", stderr: "", unavailable: true };
      },
    });
    const availability = await provider.checkAvailability();
    assert.equal(availability.sdk_loaded, true);
    assert.equal(availability.cli_resolvable, false);
    assert.equal(availability.auth_status, "UNAVAILABLE");
    assert.deepEqual(invocation?.args, ["login", "status"]);
    assert.equal(invocation?.cwd.toLowerCase(), root.toLowerCase());
    assert.equal(invocation?.env.PATH, "safe");
    provider.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex auth status does not treat an explicit not-logged-in response as configured", async () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-v12-auth-status-"));
  const state = { starts: [] as Array<Record<string, unknown>>, resumes: [] as string[], prompts: [] as string[], clientOptions: [] as Record<string, unknown>[] };
  try {
    const provider = new CodexLlmProvider({
      workingDirectory: root,
      codexPathOverride: "codex-fixture",
      env: { PATH: "safe", USERPROFILE: "C:\\Users\\fixture" },
      sdkLoader: async () => fakeSdk(async () => ({ finalResponse: validDecision, items: [] }), state),
      cliStatusRunner: async () => ({ exitCode: 0, stdout: "Not logged in", stderr: "" }),
    });
    const availability = await provider.checkAvailability();
    assert.equal(availability.sdk_loaded, true);
    assert.equal(availability.cli_resolvable, true);
    assert.equal(availability.auth_status, "NOT_CONFIGURED");
    provider.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex auth status recognizes a configured account from the status output", async () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-v12-auth-configured-"));
  const state = { starts: [] as Array<Record<string, unknown>>, resumes: [] as string[], prompts: [] as string[], clientOptions: [] as Record<string, unknown>[] };
  try {
    const provider = new CodexLlmProvider({
      workingDirectory: root,
      codexPathOverride: "codex-fixture",
      env: { PATH: "safe", USERPROFILE: "C:\\Users\\fixture" },
      sdkLoader: async () => fakeSdk(async () => ({ finalResponse: validDecision, items: [] }), state),
      cliStatusRunner: async () => ({ exitCode: 0, stdout: "Authenticated with ChatGPT", stderr: "" }),
    });
    const availability = await provider.checkAvailability();
    assert.equal(availability.sdk_loaded, true);
    assert.equal(availability.cli_resolvable, true);
    assert.equal(availability.auth_status, "CONFIGURED");
    provider.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a missing persisted Codex thread is rebuilt from current BAE state", async () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-v12-resume-rebuild-"));
  const state = { starts: [] as Array<Record<string, unknown>>, resumes: [] as string[], prompts: [] as string[], clientOptions: [] as Record<string, unknown>[] };
  let calls = 0;
  try {
    const provider = providerWith(async () => {
      calls += 1;
      if (calls === 1) throw new Error("thread not found");
      return { finalResponse: validDecision, items: [{ type: "agent_message", text: validDecision }] };
    }, state, root);
    provider.restoreTaskState("resume-rebuild", { threadId: "gone-thread" });
    const result = await provider.complete(request({ taskId: "resume-rebuild" }));
    assert.equal(result.content, validDecision);
    assert.deepEqual(state.resumes, ["gone-thread"]);
    assert.equal(state.starts.length, 2);
    assert.equal((provider.getTaskState("resume-rebuild") as Record<string, unknown>).threadId, "thread-new");
    provider.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("unknown persisted provider values fail closed instead of rebinding to the current provider", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-v12-provider-pin-"));
  const runtime = new AutonomousEngineer({ config: { project: "bae-v12-pin", root, dbPath: join(root, "bae.sqlite"), mode: "observe", provider: "local", env: { BLACKBIRD_DB: join(root, "primary.sqlite") } } });
  try {
    const task = runtime.enqueue({ title: "pinned task", goal: "inspect provider state" });
    runtime.store.db.prepare("UPDATE bae_tasks SET provider=? WHERE task_id=?").run("rogue", task.taskId);
    assert.throws(() => runtime.getTask(task.taskId), (error: unknown) => error instanceof BaeError && error.code === "BAE_PROVIDER_INVALID");
  } finally {
    runtime.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex adapter rejects malformed JSON and any internal execution item", async () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-v12-invalid-"));
  const state = { starts: [] as Array<Record<string, unknown>>, resumes: [] as string[], prompts: [] as string[], clientOptions: [] as Record<string, unknown>[] };
  try {
    const malformed = providerWith(async () => ({ finalResponse: "not-json", items: [] }), state, root);
    await assertCode(malformed.complete(request({ taskId: "malformed" })), "BAE_LLM_RESPONSE_INVALID");
    malformed.dispose();

    const executed = providerWith(async () => ({ finalResponse: validDecision, items: [{ type: "command_execution", command: "type secret.txt" }] }), state, root);
    await assertCode(executed.complete(request({ taskId: "internal-tool" })), "BAE_CODEX_TOOL_EXECUTION_BLOCKED");
    executed.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex diagnostics classify bounded provider schema failures without exposing secrets", async () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-v12-diagnostics-"));
  const state = { starts: [] as Array<Record<string, unknown>>, resumes: [] as string[], prompts: [] as string[], clientOptions: [] as Record<string, unknown>[] };
  try {
    const provider = providerWith(async () => { throw new Error("output schema rejected: additionalProperties must be false; token=PRIVATE_VALUE"); }, state, root);
    await assertCode(provider.complete(request({ taskId: "schema-diagnostics" })), "BAE_CODEX_OUTPUT_INVALID");
    const diagnostics = provider.diagnostics();
    assert.equal(diagnostics.lastErrorCategory, "schema_validation");
    assert.match(String(diagnostics.lastErrorDetail), /output schema rejected/u);
    assert.doesNotMatch(String(diagnostics.lastErrorDetail), /PRIVATE_VALUE/u);
    assert.equal(diagnostics.lastTrace?.stages.at(-1)?.errorCategory, "schema_validation");
    assert.doesNotMatch(JSON.stringify(diagnostics.lastTrace), /PRIVATE_VALUE/u);
    provider.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex streamed schema rejection is classified before any planner terminal event", async () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-v12-stream-schema-diagnostics-"));
  const state = { starts: [] as Array<Record<string, unknown>>, resumes: [] as string[], prompts: [] as string[], clientOptions: [] as Record<string, unknown>[] };
  try {
    const provider = streamingProviderWith([
      { type: "thread.started", thread_id: "schema-thread" },
      { type: "turn.started" },
      { type: "error", message: "Invalid schema for response_format 'codex_output_schema': In context=('properties','arguments','type','0'), 'additionalProperties' is required to be supplied and to be false." },
    ], state, root);
    await assertCode(provider.complete(request({ taskId: "stream-schema-diagnostics" })), "BAE_CODEX_OUTPUT_INVALID");
    const diagnostics = provider.diagnostics();
    assert.equal(diagnostics.lastErrorCategory, "schema_validation");
    assert.equal(diagnostics.lastTrace?.stages.some((stage) => stage.stage === "sdk.event.error"), true);
    assert.equal(diagnostics.lastTrace?.stages.at(-1)?.errorCategory, "schema_validation");
    assert.equal(diagnostics.successfulCalls, 0);
    provider.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex adapter maps cancellation and timeout without retries or fallback", async () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-v12-abort-"));
  const state = { starts: [] as Array<Record<string, unknown>>, resumes: [] as string[], prompts: [] as string[], clientOptions: [] as Record<string, unknown>[] };
  try {
    const cancelled = providerWith(async (_input, options) => await new Promise<Record<string, unknown>>((_resolve, reject) => {
      if (options.signal?.aborted) { reject(new Error("AbortError")); return; }
      options.signal?.addEventListener("abort", () => reject(new Error("AbortError")), { once: true });
    }), state, root);
    const controller = new AbortController();
    const pending = cancelled.complete(request({ taskId: "cancelled", signal: controller.signal }));
    controller.abort();
    await assertCode(pending, "BAE_CANCELLED");
    assert.equal(cancelled.diagnostics().calls, 1);
    assert.equal(cancelled.diagnostics().cancelledCalls, 1);
    assert.equal(cancelled.diagnostics().failedCalls, 0);
    cancelled.dispose();

    const timedOut = providerWith(async (_input, options) => await new Promise<Record<string, unknown>>((_resolve, reject) => {
      if (options.signal?.aborted) { reject(new Error("AbortError")); return; }
      options.signal?.addEventListener("abort", () => reject(new Error("AbortError")), { once: true });
    }), state, root);
    await assertCode(timedOut.complete(request({ taskId: "timed-out", timeoutMs: 10 })), "BAE_CODEX_TIMEOUT");
    assert.equal(timedOut.diagnostics().calls, 1);
    assert.equal(timedOut.diagnostics().lastTrace?.terminalEventReceived, false);
    assert.equal(typeof timedOut.diagnostics().lastTrace?.callId, "string");
    assert.equal(timedOut.diagnostics().lastTrace?.timeoutOwner, "provider_call");
    assert.equal(timedOut.diagnostics().lastTrace?.stages.some((stage) => stage.stage === "provider.timeout.fired"), true);
    assert.equal(timedOut.diagnostics().lastErrorCategory, "timeout");
    assert.equal(timedOut.getThreadState("timed-out").length, 0, "a timed-out remote thread is not reused by bounded recovery");
    timedOut.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex adapter classifies an upstream HTTP 503 stream error with bounded diagnostics", async () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-v12-upstream-503-"));
  const state = { starts: [] as Array<Record<string, unknown>>, resumes: [] as string[], prompts: [] as string[], clientOptions: [] as Record<string, unknown>[] };
  try {
    const provider = streamingProviderWith([
      { type: "thread.started", thread_id: "upstream-503-thread" },
      { type: "error", message: "HTTP 503 Service Unavailable authorization=super-secret-value" },
    ], state, root);
    await assert.rejects(provider.complete(request({ taskId: "upstream-503" })), (error: unknown) => {
      return error instanceof BaeError
        && error.code === "BAE_CODEX_REQUEST_FAILED"
        && error.details.http_status === 503
        && error.details.failure_origin === "upstream_provider"
        && String(error.details.cause).includes("[REDACTED]")
        && !String(error.details.cause).includes("super-secret-value");
    });
    const trace = provider.diagnostics().lastTrace;
    assert.ok(trace !== undefined);
    const streamError = trace.stages.find((stage) => stage.stage === "sdk.event.error");
    assert.equal(streamError?.httpStatus, 503);
    assert.equal(streamError?.failureOrigin, "upstream_provider");
    assert.ok(typeof streamError?.errorDetail === "string");
    assert.equal(streamError?.errorDetail?.includes("super-secret-value"), false);
    const failed = trace.stages.find((stage) => stage.stage === "provider.call.failed");
    assert.equal(failed?.httpStatus, 503);
    assert.equal(failed?.failureOrigin, "upstream_provider");
    assert.equal(failed?.errorDetail?.includes("super-secret-value"), false);
    assert.equal(trace.httpStatus, 503);
    assert.equal(trace.failureOrigin, "upstream_provider");
    provider.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex SDK or CLI timeout is distinguished from the provider deadline", async () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-v12-sdk-timeout-"));
  const state = { starts: [] as Array<Record<string, unknown>>, resumes: [] as string[], prompts: [] as string[], clientOptions: [] as Record<string, unknown>[] };
  try {
    const provider = providerWith(async () => { throw new Error("Codex CLI deadline exceeded"); }, state, root);
    await assertCode(provider.complete(request({ taskId: "sdk-timeout", timeoutMs: 1_000 })), "BAE_CODEX_SDK_TIMEOUT");
    const diagnostics = provider.diagnostics();
    assert.equal(diagnostics.failedCalls, 1);
    assert.equal(diagnostics.lastTrace?.timeoutOwner, "sdk_or_cli");
    assert.equal(diagnostics.lastTrace?.timeoutFiredAtMs, undefined, "the provider timer did not fire");
    assert.equal(diagnostics.lastTrace?.terminalEventReceived, false);
    assert.equal(diagnostics.lastTrace?.stages.some((stage) => stage.stage === "provider.sdk_or_cli.timeout"), true);
    assert.equal(diagnostics.lastTrace?.stages.some((stage) => stage.stage === "provider.timeout.fired"), false);
    assert.equal(diagnostics.lastErrorCategory, "timeout");
    assert.equal(provider.getThreadState("sdk-timeout").length, 0, "a transport-reported timeout clears the uncertain thread");
    provider.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex adapter rejects a late response after timeout even when a transport ignores abort", async () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-v121-late-timeout-"));
  const state = { starts: [] as Array<Record<string, unknown>>, resumes: [] as string[], prompts: [] as string[], clientOptions: [] as Record<string, unknown>[] };
  try {
    const provider = streamingProviderWith(async function* () {
      await new Promise((resolve) => setTimeout(resolve, 30));
      yield { type: "thread.started", thread_id: "late-thread" };
      yield { type: "item.completed", item: { type: "agent_message", text: validDecision } };
      yield { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } };
    }, state, root);
    await assertCode(provider.complete(request({ taskId: "late-timeout", timeoutMs: 5 })), "BAE_CODEX_TIMEOUT");
    assert.equal(provider.diagnostics().successfulCalls, 0);
    assert.equal(provider.getThreadState("late-timeout").length, 0, "late events cannot re-register a timed-out thread");
    provider.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex adapter bounds a transport that never returns from runStreamed", async () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-v121-runstreamed-timeout-"));
  try {
    const provider = new CodexLlmProvider({
      workingDirectory: root,
      env: { PATH: "safe", USERPROFILE: "C:\\Users\\fixture" },
      maxTimeoutMs: 100,
      sdkLoader: async () => ({
        Codex: class {
          startThread() {
            return {
              id: "hung-thread",
              run: async () => ({ finalResponse: "", items: [] }),
              runStreamed: async (_input: string, options: { signal?: AbortSignal }) => await new Promise<never>((_resolve, reject) => {
                if (options.signal?.aborted) { reject(new Error("AbortError")); return; }
                options.signal?.addEventListener("abort", () => reject(new Error("AbortError")), { once: true });
              }),
            };
          }
          resumeThread() { return this.startThread(); }
        },
      }),
    });
    const started = Date.now();
    await assertCode(provider.complete(request({ taskId: "runstreamed-timeout", timeoutMs: 20 })), "BAE_CODEX_TIMEOUT");
    assert.ok(Date.now() - started < 200, "the adapter must return at its own bounded deadline");
    provider.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex output still passes the existing planner parser and runtime status records the selected provider", async () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-v12-runtime-"));
  const state = { starts: [] as Array<Record<string, unknown>>, resumes: [] as string[], prompts: [] as string[], clientOptions: [] as Record<string, unknown>[] };
  let localRuntime: AutonomousEngineer | undefined;
  let defaultRuntime: AutonomousEngineer | undefined;
  try {
    const provider = providerWith(async () => ({ finalResponse: validDecision, items: [{ type: "agent_message", text: validDecision }] }), state, root);
    const planner = new LocalLlmPlanner(provider, { timeoutMs: 100 });
    assert.equal((await planner.decide(plannerContext())).action, "CALL_TOOL");
    const badProvider = providerWith(async () => ({ finalResponse: JSON.stringify({ ...JSON.parse(validDecision), action: "UNKNOWN" }), items: [] }), state, root);
    await assertCode(new LocalLlmPlanner(badProvider).decide(plannerContext()), "BAE_PLANNER_RESPONSE_INVALID");
    badProvider.dispose();

    localRuntime = new AutonomousEngineer({ config: { project: "bae-v12", root, dbPath: join(root, "local.sqlite"), mode: "observe", provider: "local", env: { BLACKBIRD_DB: join(root, "primary.sqlite") } } });
    assert.equal(localRuntime.status().provider, "local");
    assert.equal(localRuntime.status().provider_id, "unavailable");
    defaultRuntime = new AutonomousEngineer({ config: { project: "bae-v12-default", root, dbPath: join(root, "default.sqlite"), mode: "observe", env: { BLACKBIRD_DB: join(root, "primary-default.sqlite") } } });
    assert.equal(defaultRuntime.status().provider, "codex");
  } finally {
    localRuntime?.close();
    defaultRuntime?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex timeout recovery starts a fresh task thread", async () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-v121-timeout-recovery-"));
  const state = { starts: [] as Array<Record<string, unknown>>, resumes: [] as string[], prompts: [] as string[], clientOptions: [] as Record<string, unknown>[] };
  let invocation = 0;
  try {
    const provider = streamingProviderWith(async function* () {
      invocation += 1;
      if (invocation === 1) {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return;
      }
      yield { type: "thread.started", thread_id: "fresh-thread" };
      yield { type: "item.completed", item: { type: "agent_message", text: validDecision } };
      yield { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } };
    }, state, root);
    await assertCode(provider.complete(request({ taskId: "timeout-recovery", timeoutMs: 5 })), "BAE_CODEX_TIMEOUT");
    await provider.complete(request({ taskId: "timeout-recovery", timeoutMs: 100 }));
    assert.equal(state.starts.length, 2, "the recovery call starts a fresh Codex thread");
    assert.equal(state.resumes.length, 0, "the timed-out thread is not resumed");
    assert.equal((provider.getTaskState("timeout-recovery") as Record<string, unknown>).turns, 1);
    provider.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex planner keeps independent in-memory threads per BAE task", async () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-v12-thread-isolation-"));
  const state = { starts: [] as Array<Record<string, unknown>>, resumes: [] as string[], prompts: [] as string[], clientOptions: [] as Record<string, unknown>[] };
  try {
    const provider = providerWith(async () => ({ finalResponse: validDecision, items: [{ type: "agent_message", text: validDecision }] }), state, root);
    await provider.complete(request({ taskId: "task-a", step: 1 }));
    await provider.complete(request({ taskId: "task-b", step: 1 }));
    await provider.complete(request({ taskId: "task-a", step: 2 }));

    assert.equal(state.starts.length, 2, "each task gets its own Codex thread");
    assert.equal(state.resumes.length, 0, "an in-process task continuation reuses only its own thread");
    assert.deepEqual(provider.getThreadState().map((thread) => thread.taskId).sort(), ["task-a", "task-b"]);
    assert.equal(provider.getTaskState("task-a") && (provider.getTaskState("task-a") as Record<string, unknown>).turns, 2);
    assert.equal(provider.getTaskState("task-b") && (provider.getTaskState("task-b") as Record<string, unknown>).turns, 1);
    provider.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex planner bounds long task history by starting a fresh thread", async () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-v12-thread-compaction-"));
  const state = { starts: [] as Array<Record<string, unknown>>, resumes: [] as string[], prompts: [] as string[], clientOptions: [] as Record<string, unknown>[] };
  try {
    const wrapped: FakeRun = async () => ({ finalResponse: validDecision, items: [{ type: "agent_message", text: validDecision }] });
    const provider = new CodexLlmProvider({
      workingDirectory: root,
      env: { PATH: "safe", USERPROFILE: "C:\\Users\\fixture" },
      sdkLoader: async () => fakeSdk(wrapped, state),
      maxTimeoutMs: 200,
      maxThreadTurns: 3,
    });
    for (let step = 1; step <= 4; step += 1) await provider.complete(request({ taskId: "long-task", step }));
    assert.equal(state.starts.length, 2, "the fourth turn starts a bounded fresh context");
    assert.equal((provider.getTaskState("long-task") as Record<string, unknown>).turns, 1);
    assert.equal(provider.diagnostics().lastTrace?.stages.some((stage) => stage.stage === "thread.compacted"), true);
    provider.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("planner prompt keeps the latest tool result ahead of bounded history", async () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-v12-latest-result-context-"));
  const state = { starts: [] as Array<Record<string, unknown>>, resumes: [] as string[], prompts: [] as string[], clientOptions: [] as Record<string, unknown>[] };
  try {
    const provider = providerWith(async () => ({ finalResponse: validDecision, items: [{ type: "agent_message", text: validDecision }] }), state, root);
    const context = plannerContext();
    context.remainingMs = 100;
    context.task.evidence = [{ oversized: "x".repeat(20_000) }];
    context.latestResult = { status: "SUCCESS", summary: "LATEST_VERIFIED_RESULT_MARKER", verified: true, verificationKind: "test_run", data: { exitCode: 0 } };
    await new LocalLlmPlanner(provider, { timeoutMs: 100 }).decide(context);
    assert.equal(state.prompts.some((prompt) => prompt.includes("LATEST_VERIFIED_RESULT_MARKER")), true);
    assert.equal(provider.diagnostics().lastTrace?.remainingBudgetMs, 100, "task budget is carried into the bounded call trace");
    assert.equal(provider.diagnostics().lastTrace?.stages.some((stage) => stage.stage === "planner.result.returned" && typeof stage.remainingBudgetMs === "number"), true);
    provider.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("injected planners have an explicit identity and cannot contradict provider selection", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-v12-provider-identity-"));
  const planner = {
    providerId: "fixture-planner",
    async decide() { throw new Error("not reached"); },
  };
  const config = (provider?: string) => ({ project: "provider-identity", root, dbPath: join(root, "bae.sqlite"), mode: "observe" as const, env: { BLACKBIRD_DB: join(root, "primary.sqlite") }, ...(provider === undefined ? {} : { provider: provider as never }) });
  try {
    const injected = new AutonomousEngineer({ config: config(), planner });
    assert.equal(injected.providerName, "injected");
    assert.equal(injected.status().provider, "injected");
    injected.close();

    const mismatchStore = openBaeStore({ path: join(root, "mismatch.sqlite"), env: { BLACKBIRD_DB: join(root, "primary-mismatch.sqlite") }, cwd: root });
    try {
      assert.throws(() => new AutonomousEngineer({ config: config("codex"), planner, store: mismatchStore }), (error: unknown) => error instanceof BaeError && error.code === "BAE_PROVIDER_MISMATCH");
    } finally { mismatchStore.close(); }
    const localMismatchStore = openBaeStore({ path: join(root, "local-mismatch.sqlite"), env: { BLACKBIRD_DB: join(root, "primary-local-mismatch.sqlite") }, cwd: root });
    try {
      assert.throws(() => new AutonomousEngineer({ config: config("codex"), provider: new UnavailableLlmProvider("local"), store: localMismatchStore }), (error: unknown) => error instanceof BaeError && error.code === "BAE_PROVIDER_MISMATCH");
    } finally { localMismatchStore.close(); }
    const invalidStore = openBaeStore({ path: join(root, "invalid.sqlite"), env: { BLACKBIRD_DB: join(root, "primary-invalid.sqlite") }, cwd: root });
    try {
      assert.throws(() => new AutonomousEngineer({ config: config("unsupported"), planner, store: invalidStore }), (error: unknown) => error instanceof BaeError && error.code === "BAE_PROVIDER_INVALID");
    } finally { invalidStore.close(); }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("planner secret redaction and sensitive read paths fail closed", async () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-v12-sensitive-"));
  const codexRoot = mkdtempSync(join(tmpdir(), "bbdb-bae-v12-prompt-"));
  const state = { starts: [] as Array<Record<string, unknown>>, resumes: [] as string[], prompts: [] as string[], clientOptions: [] as Record<string, unknown>[] };
  writeFileSync(join(root, ".env"), "PRIVATE_KEY=must-not-be-read\n", "utf8");
  writeFileSync(join(root, "private.key"), "CUSTOM_CREDENTIAL=must-not-be-read\n", "utf8");
  writeFileSync(join(root, "production.sqlite"), "not planner input\n", "utf8");
  try {
    const provider = providerWith(async () => ({ finalResponse: validDecision, items: [{ type: "agent_message", text: validDecision }] }), state, codexRoot);
    await provider.complete(request({ user: "PRIVATE_KEY: PRIVATE_VALUE CUSTOM_CREDENTIAL=CUSTOM_VALUE" }));
    assert.equal(state.prompts.some((prompt) => prompt.includes("PRIVATE_VALUE") || prompt.includes("CUSTOM_VALUE")), false);
    assert.equal(state.prompts.some((prompt) => prompt.includes("PRIVATE_KEY: [REDACTED]") && prompt.includes("CUSTOM_CREDENTIAL=[REDACTED]")), true);
    provider.dispose();

    const planner = { providerId: "fixture-planner", async decide() { throw new Error("not reached"); } };
    const runtime = new AutonomousEngineer({ config: { project: "sensitive-paths", root, dbPath: join(root, "bae.sqlite"), mode: "observe", env: { BLACKBIRD_DB: join(root, "primary.sqlite") } }, planner });
    const nested = runtime.enqueue({ title: "nested secret", goal: "redact nested evidence", evidence: [{ PRIVATE_KEY: "SUPERSECRET", CUSTOM_CREDENTIAL: "TOPSECRET", safe: "kept" }] });
    assert.deepEqual(nested.evidence, [{ PRIVATE_KEY: "[REDACTED]", CUSTOM_CREDENTIAL: "[REDACTED]", safe: "kept" }]);
    const task = runtime.enqueue({ title: "sensitive path", goal: "must deny credentials" });
    const signal = new AbortController().signal;
    const envResult = await runtime.broker.invoke("bae.read_file", { path: ".env" }, task, signal);
    const keyResult = await runtime.broker.invoke("bae.read_file", { path: "private.key" }, task, signal);
    const databaseResult = await runtime.broker.invoke("bae.read_file", { path: "production.sqlite" }, task, signal);
    assert.equal(envResult.result.errorCode, "BAE_SENSITIVE_PATH_DENIED");
    assert.equal(keyResult.result.errorCode, "BAE_SENSITIVE_PATH_DENIED");
    assert.equal(databaseResult.result.errorCode, "BAE_SENSITIVE_PATH_DENIED");
    runtime.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(codexRoot, { recursive: true, force: true });
  }
});

test("local availability redacts endpoint query credentials", async () => {
  const provider = new OpenAICompatibleProvider({ endpoint: "http://127.0.0.1:9000/v1?api_key=PRIVATE_VALUE&custom_credential=CUSTOM_VALUE", model: "fixture-model" });
  const availability = await provider.checkAvailability();
  assert.equal(availability.endpoint, "http://127.0.0.1:9000/v1?api_key=%5BREDACTED%5D&custom_credential=%5BREDACTED%5D");
  assert.equal(String(availability.endpoint).includes("PRIVATE_VALUE"), false);
  assert.equal(String(availability.endpoint).includes("CUSTOM_VALUE"), false);
});

test("Codex rejects repository working directories and credential markers", () => {
  assert.throws(() => new CodexLlmProvider({ workingDirectory: process.cwd() }), (error: unknown) => error instanceof BaeError && error.code === "BAE_CODEX_WORKDIR_INVALID");
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-v12-codex-marker-"));
  try {
    writeFileSync(join(root, "package.json"), "{}", "utf8");
    assert.throws(() => new CodexLlmProvider({ workingDirectory: root }), (error: unknown) => error instanceof BaeError && error.code === "BAE_CODEX_WORKDIR_INVALID");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const nestedRoot = mkdtempSync(join(tmpdir(), "bbdb-bae-v12-codex-nested-"));
  try {
    const nested = mkdtempSync(join(nestedRoot, "nested-"));
    writeFileSync(join(nested, ".env"), "OPENAI_API_KEY=must-not-be-read\n", "utf8");
    assert.throws(() => new CodexLlmProvider({ workingDirectory: nestedRoot }), (error: unknown) => error instanceof BaeError && error.code === "BAE_CODEX_WORKDIR_INVALID");
  } finally {
    rmSync(nestedRoot, { recursive: true, force: true });
  }
});
