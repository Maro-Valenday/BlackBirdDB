import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  ToolBroker,
  type BaeStore,
  type BaeTask,
  type BaeToolContext,
  type BaeStep,
} from "../src/core/autonomous-engineer.ts";
import { createLabReplaceTextTool } from "../scripts/bae-v13-lab-tools.ts";

const ALLOWED_PATH = "src/core/example.ts";
const ALLOWED_TEST = "tests/example.test.ts";
const TASK_ID = "lab-replace-test-task";

function task(): BaeTask {
  return {
    taskId: TASK_ID,
    project: "lab-replace-test",
    title: "bounded lab replace",
    goal: "replace one exact span in the isolated lab",
    provider: "local",
    evidence: [],
    hypotheses: [],
    status: "RUNNING",
    mode: "autonomous-lab",
    priority: 0,
    stepCount: 1,
    modelCalls: 1,
    maxSteps: 4,
    maxModelCalls: 4,
    cancelRequested: false,
    nextStep: null,
    lastError: null,
    source: "test",
    linkedAiPanic: null,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  };
}

function baselineStep(testedFiles = [ALLOWED_TEST], failureOutput = "expected COMPLETED but got undefined"): BaeStep {
  return {
    stepId: "baseline-step",
    taskId: TASK_ID,
    sequence: 1,
    decision: null,
    toolId: "bae.run_tests",
    toolResult: {
      status: "ERROR",
      summary: "tests exited with 1",
      data: { exitCode: 1, stdout: failureOutput, stderr: "", testedFiles },
      verificationKind: "test_run",
      errorCode: "BAE_TEST_FAILED",
      retryable: false,
    },
    status: "FAILED",
    createdAt: new Date(0).toISOString(),
  };
}

function fixture(options: { baseline?: boolean; content?: string; failureOutput?: string; requiredFailureText?: string } = {}) {
  const base = mkdtempSync(join(tmpdir(), "bbdb-bae-v13-replace-"));
  const root = join(base, "project");
  const labRoot = join(base, "lab");
  const target = join(labRoot, ALLOWED_PATH);
  mkdirSync(root, { recursive: true });
  mkdirSync(join(labRoot, "src", "core"), { recursive: true });
  mkdirSync(join(labRoot, "tests"), { recursive: true });
  writeFileSync(target, options.content ?? "before\n", "utf8");

  const steps = options.baseline === false ? [] : [baselineStep([ALLOWED_TEST], options.failureOutput)];
  const stateStore = { steps: () => steps } as unknown as BaeStore;
  const context: BaeToolContext = { root, labRoot, task: task(), signal: new AbortController().signal, stateStore };
  const broker = new ToolBroker({ mode: "autonomous-lab", root, labRoot, permissions: ["bae.write.lab"], stateStore }, [
    createLabReplaceTextTool({
      allowedFile: ALLOWED_PATH,
      requiredTestFile: ALLOWED_TEST,
      ...(options.requiredFailureText === undefined ? {} : { requiredFailureText: options.requiredFailureText }),
    }),
  ]);
  return { base, root, labRoot, target, broker, context, steps };
}

async function invoke(fx: ReturnType<typeof fixture>, overrides: Record<string, unknown> = {}) {
  return fx.broker.invoke("bae.replace_lab_text", {
    path: ALLOWED_PATH,
    oldText: "before",
    newText: "after",
    ...overrides,
  }, fx.context.task, fx.context.signal);
}

test("exact replacement writes only the allowlisted lab file through the broker", async () => {
  const fx = fixture();
  try {
    const result = await invoke(fx);
    assert.equal(result.result.status, "SUCCESS");
    assert.equal(result.result.changedFiles?.[0], ALLOWED_PATH);
    assert.equal(readFileSync(fx.target, "utf8"), "after\n");
    assert.equal(existsSync(join(fx.root, ALLOWED_PATH)), false);
  } finally { rmSync(fx.base, { recursive: true, force: true }); }
});

test("replacement is denied unless this task observed the required failing test", async () => {
  const fx = fixture({ baseline: false });
  try {
    const result = await invoke(fx);
    assert.equal(result.result.errorCode, "BAE_LAB_REPLACE_BASELINE_REQUIRED");
    fx.steps.push({
      ...baselineStep(["tests/other.test.ts"]),
    });
    const otherTestResult = await invoke(fx);
    assert.equal(otherTestResult.result.errorCode, "BAE_LAB_REPLACE_BASELINE_REQUIRED");
    assert.equal(readFileSync(fx.target, "utf8"), "before\n");
  } finally { rmSync(fx.base, { recursive: true, force: true }); }
});

test("replacement rejects an unrelated failure from the required test file", async () => {
  const fx = fixture({ failureOutput: "syntax error in unrelated test", requiredFailureText: "expected COMPLETED but got undefined" });
  try {
    const result = await invoke(fx);
    assert.equal(result.result.errorCode, "BAE_LAB_REPLACE_BASELINE_REQUIRED");
    assert.equal(readFileSync(fx.target, "utf8"), "before\n");
  } finally { rmSync(fx.base, { recursive: true, force: true }); }
});

test("replacement rejects an unapproved path", async () => {
  const fx = fixture();
  try {
    const result = await invoke(fx, { path: "src/core/other.ts" });
    assert.equal(result.result.errorCode, "BAE_LAB_REPLACE_SCOPE");
    assert.equal(readFileSync(fx.target, "utf8"), "before\n");
  } finally { rmSync(fx.base, { recursive: true, force: true }); }
});

test("replacement refuses a missing or repeated old span", async () => {
  const missing = fixture();
  const ambiguous = fixture({ content: "before before\n" });
  try {
    const missingResult = await invoke(missing, { oldText: "absent" });
    assert.equal(missingResult.result.errorCode, "BAE_LAB_REPLACE_SPAN_MISSING");
    const ambiguousResult = await invoke(ambiguous);
    assert.equal(ambiguousResult.result.errorCode, "BAE_LAB_REPLACE_SPAN_AMBIGUOUS");
    assert.equal(readFileSync(ambiguous.target, "utf8"), "before before\n");
  } finally {
    rmSync(missing.base, { recursive: true, force: true });
    rmSync(ambiguous.base, { recursive: true, force: true });
  }
});

test("replacement refuses a missing lab root and oversized targets", async () => {
  const noLab = fixture();
  const oversized = fixture({ content: "x".repeat(100_001) });
  try {
    const noLabContext = { ...noLab.context, labRoot: undefined };
    const noLabTool = createLabReplaceTextTool({ allowedFile: ALLOWED_PATH, requiredTestFile: ALLOWED_TEST });
    const noLabResult = await noLabTool.execute({ path: ALLOWED_PATH, oldText: "before", newText: "after" }, noLabContext);
    assert.equal(noLabResult.errorCode, "BAE_LAB_REQUIRED");

    const oversizedResult = await invoke(oversized, { oldText: "x", newText: "y" });
    assert.equal(oversizedResult.result.errorCode, "BAE_LAB_REPLACE_FILE_TOO_LARGE");
    assert.equal(readFileSync(oversized.target, "utf8").length, 100_001);
  } finally {
    rmSync(noLab.base, { recursive: true, force: true });
    rmSync(oversized.base, { recursive: true, force: true });
  }
});

test("replacement rejects a target symlink that resolves outside the lab", async (t) => {
  const fx = fixture();
  const outside = join(fx.base, "outside.ts");
  try {
    writeFileSync(outside, "before\n", "utf8");
    unlinkSync(fx.target);
    try { symlinkSync(outside, fx.target, "file"); }
    catch (error) {
      const code = error !== null && typeof error === "object" && "code" in error ? String(error.code) : "";
      if (["EPERM", "EACCES", "ENOTSUP"].includes(code)) { t.skip(`file symlinks unavailable: ${code}`); return; }
      throw error;
    }

    const result = await invoke(fx);
    assert.equal(result.result.errorCode, "BAE_LAB_REPLACE_SCOPE");
    assert.equal(readFileSync(outside, "utf8"), "before\n");
  } finally { rmSync(fx.base, { recursive: true, force: true }); }
});
