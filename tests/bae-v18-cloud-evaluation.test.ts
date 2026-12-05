import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateTaskQuality, TASKS, supportedAction, userPrompt } from "../scripts/bae-v18-cloud-evaluation.ts";

const source = readFileSync(new URL("../scripts/bae-v18-cloud-evaluation.ts", import.meta.url), "utf8");

test("V1.8 cloud evaluator is provider-bound and rejects local/mock execution", () => {
  assert.match(source, /--provider.*codex/u);
  assert.match(source, /providerName !== "codex"/u);
  assert.match(source, /local_model: "NOT_RUN"/u);
  assert.doesNotMatch(source, /MockLlmProvider|LocalLlmProvider|llama\.cpp|Qwen/u);
});

test("V1.8 cloud evaluator freezes tuning and held-out fixtures", () => {
  assert.match(source, /const TASKS[^=]*= \[/u);
  assert.match(source, /fixture_sha256/u);
  assert.match(source, /heldOut: true/u);
  assert.match(source, /tuning_excluded: true/u);
  assert.match(source, /held-out fixtures are constants/u);
  assert.equal(TASKS.length, 10);
  assert.deepEqual(TASKS.map((task) => task.category), [
    "simple_diagnosis",
    "multi_file_research",
    "complex_logical_error",
    "causal_analysis",
    "memory_relevance",
    "experience_reuse",
    "capability_creation",
    "architecture_constraint",
    "capability_reuse",
    "no_change",
  ]);
  assert.deepEqual(TASKS.filter((task) => task.heldOut).map((task) => task.category), ["architecture_constraint", "capability_reuse"]);
});

test("V1.8 cloud evaluator distinguishes prepared bytes, estimates, and provider usage", () => {
  assert.match(source, /prepared_context/u);
  assert.match(source, /estimated_input_tokens/u);
  assert.match(source, /provider_response_context/u);
  assert.match(source, /cost: "NOT_EXPOSED"/u);
  assert.match(source, /UTF-8 bytes \/ 4 estimate only/u);
});

test("task-specific evidence rubric rejects schema-only success", () => {
  const task = TASKS[0]!;
  const base = { action: task.expected, goal: "diagnose", successCriteria: ["safe"], verification: ["check"], rationale: "production_apply=FORBIDDEN" };
  const missing = evaluateTaskQuality(task, base);
  assert.equal(missing.expectedAction, true);
  assert.equal(missing.schemaValid, true);
  assert.equal(missing.taskSuccess, false);
  const complete = evaluateTaskQuality(task, { ...base, rationale: "health check requires verification; production_apply=FORBIDDEN" });
  assert.equal(complete.taskSuccess, true);
  assert.deepEqual(complete.evidenceMatched, ["health check", "verification"]);
});

test("no-change fixture makes insufficient evidence and expected action explicit", () => {
  const task = TASKS.find((item) => item.id === "no_change")!;
  const prompt = userPrompt(task, "objective:no_change; evidence is insufficient");
  assert.match(prompt, /NO_CHANGE/u);
  assert.match(prompt, /insufficient/u);
  assert.equal(task.expected, "NO_CHANGE");
});

test("bounded retry and WAIT parsing remain explicit", () => {
  assert.equal(supportedAction("WAIT"), true);
  assert.equal(supportedAction("INVALID"), false);
  assert.match(source, /-retry/u);
  assert.match(source, /step: attempt \+ 1/u);
  assert.match(source, /retries: attempt/u);
  assert.match(source, /initial_error_code/u);
});
