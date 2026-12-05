import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import assert from "node:assert/strict";
import test from "node:test";

import {
  BaeError,
  LocalLlmPlanner,
  OpenAICompatibleProvider,
  type LlmRequest,
  type PlannerContext,
} from "../src/core/autonomous-engineer.ts";

const validDecision = JSON.stringify({
  schemaVersion: 1,
  action: "CALL_TOOL",
  goal: "inspect the fixture",
  rationale: "the evidence needs a read-only check",
  expectedResult: "a bounded file result",
  successCriteria: ["the result is observed"],
  toolId: "bae.read_file",
  capabilityId: null,
  capabilityVersion: null,
  arguments: { path: "evidence.txt" },
});

function request(): LlmRequest {
  return { system: "system", user: "user", maxOutputChars: 2_000, timeoutMs: 500, taskId: "task-test", step: 1 };
}

function plannerContext(): PlannerContext {
  return {
    task: {
      taskId: "task-test", project: "provider-test", title: "provider contract", goal: "inspect bounded evidence", evidence: [], hypotheses: [],
      status: "RUNNING", mode: "observe", priority: 0, stepCount: 0, modelCalls: 0, maxSteps: 4, maxModelCalls: 4,
      cancelRequested: false, nextStep: null, lastError: null, source: "test", linkedAiPanic: null,
      createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
    },
    observations: [], history: [], tools: [], knowledge: [], latestResult: null,
  };
}

type Handler = (body: string, request: IncomingMessage, response: ServerResponse) => void | Promise<void>;

async function startEndpoint(handler: Handler): Promise<{ url: string; requests: string[]; close: () => Promise<void> }> {
  const requests: string[] = [];
  const server = createServer((incoming, response) => {
    let body = "";
    incoming.setEncoding("utf8");
    incoming.on("data", (chunk) => { body += String(chunk); });
    incoming.on("end", () => {
      requests.push(body);
      void Promise.resolve(handler(body, incoming, response)).catch(() => {
        if (!response.headersSent) response.statusCode = 500;
        response.end();
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

function sendJson(response: ServerResponse, payload: unknown, status = 200): void {
  const body = JSON.stringify(payload);
  response.statusCode = status;
  response.setHeader("content-type", "application/json");
  response.end(body);
}

function openAiEnvelope(content: string): Record<string, unknown> {
  return { model: "fixture-model", choices: [{ index: 0, message: { role: "assistant", content } }], usage: { prompt_tokens: 7, completion_tokens: 11 } };
}

async function assertCode(action: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(action, (error: unknown) => error instanceof BaeError && error.code === code);
}

test("OpenAI-compatible provider handles base, /v1, and full completion endpoints", async () => {
  const endpoint = await startEndpoint((body, incoming, response) => {
    const payload = JSON.parse(body) as Record<string, unknown>;
    assert.equal(incoming.url, "/v1/chat/completions");
    assert.equal(payload.model, "fixture-model");
    assert.equal(payload.temperature, 0);
    assert.deepEqual(payload.response_format, { type: "json_object" });
    sendJson(response, openAiEnvelope(validDecision));
  });
  try {
    const provider = new OpenAICompatibleProvider({ endpoint: endpoint.url, model: "fixture-model", retries: 0 });
    const first = await provider.complete(request());
    assert.equal(first.content, validDecision);
    assert.equal(first.model, "fixture-model");
    assert.equal(first.inputTokens, 7);
    assert.equal(first.outputTokens, 11);

    const v1 = new OpenAICompatibleProvider({ endpoint: `${endpoint.url}/v1`, model: "fixture-model", retries: 0 });
    await v1.complete(request());
    const full = new OpenAICompatibleProvider({ endpoint: `${endpoint.url}/v1/chat/completions`, model: "fixture-model", retries: 0 });
    await full.complete(request());
    assert.equal(endpoint.requests.length, 3);
  } finally { await endpoint.close(); }
});

test("JSON mode can be disabled for servers that reject response_format", async () => {
  const endpoint = await startEndpoint((body, _incoming, response) => {
    const payload = JSON.parse(body) as Record<string, unknown>;
    assert.equal(payload.response_format, undefined);
    sendJson(response, openAiEnvelope(validDecision));
  });
  try {
    const provider = new OpenAICompatibleProvider({ endpoint: endpoint.url, model: "fixture-model", retries: 0, jsonMode: false });
    await provider.complete(request());
  } finally { await endpoint.close(); }
});

test("provider rejects malformed envelopes, malformed JSON, missing bodies, and oversized chunked responses", async () => {
  const malformed = await startEndpoint((_body, _incoming, response) => { response.setHeader("content-type", "application/json"); response.end("not json"); });
  try { await assertCode(new OpenAICompatibleProvider({ endpoint: malformed.url, model: "fixture-model", retries: 0 }).complete(request()), "BAE_LLM_RESPONSE_INVALID"); }
  finally { await malformed.close(); }

  const noChoices = await startEndpoint((_body, _incoming, response) => sendJson(response, { model: "fixture-model", choices: [] }));
  try { await assertCode(new OpenAICompatibleProvider({ endpoint: noChoices.url, model: "fixture-model", retries: 0 }).complete(request()), "BAE_LLM_RESPONSE_INVALID"); }
  finally { await noChoices.close(); }

  const empty = await startEndpoint((_body, _incoming, response) => { response.statusCode = 204; response.end(); });
  try { await assertCode(new OpenAICompatibleProvider({ endpoint: empty.url, model: "fixture-model", retries: 0 }).complete(request()), "BAE_LLM_RESPONSE_INVALID"); }
  finally { await empty.close(); }

  const oversized = await startEndpoint((_body, _incoming, response) => {
    response.setHeader("content-type", "application/json");
    response.write("{" + "x".repeat(5_000));
    response.end("}");
  });
  try { await assertCode(new OpenAICompatibleProvider({ endpoint: oversized.url, model: "fixture-model", retries: 0, maxResponseChars: 4_096 }).complete(request()), "BAE_LLM_RESPONSE_INVALID"); }
  finally { await oversized.close(); }
});

test("HTTP errors, timeouts, and unavailable endpoints are bounded and typed", async () => {
  const httpError = await startEndpoint((_body, _incoming, response) => sendJson(response, { error: "fixture" }, 503));
  try {
    await assert.rejects(new OpenAICompatibleProvider({ endpoint: httpError.url, model: "fixture-model", retries: 0 }).complete(request()), (error: unknown) => error instanceof BaeError && error.code === "BAE_LLM_HTTP_ERROR" && error.details.status === 503);
  } finally { await httpError.close(); }

  const slow = await startEndpoint(async (_body, _incoming, response) => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (!response.writableEnded) sendJson(response, openAiEnvelope(validDecision));
  });
  try { await assertCode(new OpenAICompatibleProvider({ endpoint: slow.url, model: "fixture-model", retries: 0 }).complete({ ...request(), timeoutMs: 20 }), "BAE_LLM_UNAVAILABLE"); }
  finally { await slow.close(); }

  const unavailable = await startEndpoint(() => undefined);
  await unavailable.close();
  await assertCode(new OpenAICompatibleProvider({ endpoint: unavailable.url, model: "fixture-model", retries: 0 }).complete(request()), "BAE_LLM_UNAVAILABLE");
});

test("planner accepts a typed refusal but rejects malformed, incomplete, and unknown actions", async () => {
  const responses = [
    validDecision,
    JSON.stringify({ schemaVersion: 1, action: "COMPLETE", rationale: "missing goal", expectedResult: "none", successCriteria: ["never executes"] }),
    JSON.stringify({ schemaVersion: 1, action: "NOT_A_REAL_ACTION", goal: "bad", rationale: "bad", expectedResult: "bad", successCriteria: ["bad"] }),
    "not-json",
    JSON.stringify({ schemaVersion: 1, action: "ESCALATE", goal: "handoff", rationale: "local model refuses a risky change", expectedResult: "registered handoff", successCriteria: ["handoff is recorded"], hypotheses: null, toolId: null, capabilityId: null, capabilityVersion: null, arguments: {}, verification: null, escalationReason: "requires host-owned Codex review" }),
  ];
  let index = 0;
  const endpoint = await startEndpoint((_body, _incoming, response) => sendJson(response, openAiEnvelope(responses[index++] ?? responses.at(-1))));
  try {
    const planner = new LocalLlmPlanner(new OpenAICompatibleProvider({ endpoint: endpoint.url, model: "fixture-model", retries: 0 }), { timeoutMs: 500, maxOutputChars: 2_000 });
    const context = plannerContext();
    assert.equal((await planner.decide(context)).action, "CALL_TOOL");
    await assertCode(planner.decide(context), "BAE_ARGUMENT_INVALID");
    await assertCode(planner.decide(context), "BAE_PLANNER_RESPONSE_INVALID");
    await assertCode(planner.decide(context), "BAE_PLANNER_RESPONSE_INVALID");
    const refusal = await planner.decide(context);
    assert.equal(refusal.action, "ESCALATE");
    assert.match(refusal.escalationReason ?? "", /Codex/u);
  } finally { await endpoint.close(); }
});
