import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  createDefaultBaeTools,
  type BaeToolContext,
} from "../src/core/autonomous-engineer.ts";

test("lab run_tests keeps Codex temp workdirs outside the child process cwd", async () => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-bae-lab-workdir-"));
  const projectRoot = join(base, "project");
  const labRoot = join(base, "lab");
  mkdirSync(projectRoot);
  mkdirSync(join(labRoot, "tests"), { recursive: true });
  cpSync(join(process.cwd(), "src"), join(labRoot, "src"), { recursive: true });
  writeFileSync(join(labRoot, "package.json"), JSON.stringify({ type: "module" }), "utf8");
  writeFileSync(join(labRoot, "tests", "codex-workdir.test.ts"), `
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CodexLlmProvider } from "../src/core/bae-codex-provider.ts";

test("isolated temp workdir is valid for Codex", () => {
  const workingDirectory = mkdtempSync(join(tmpdir(), "bbdb-bae-codex-workdir-"));
  try {
    const provider = new CodexLlmProvider({
      workingDirectory,
      sdkLoader: async () => ({ Codex: class { startThread() { throw new Error("inference is not part of this test"); } } }),
    });
    provider.dispose();
  } finally {
    rmSync(workingDirectory, { recursive: true, force: true });
  }
});
`, "utf8");

  try {
    const tool = createDefaultBaeTools().find((candidate) => candidate.id === "bae.run_tests");
    assert.ok(tool);
    const now = new Date().toISOString();
    const task = {
      taskId: "lab-workdir-regression",
      project: "lab-workdir-regression",
      title: "verify isolated Codex workdir",
      goal: "run one bounded fixture test",
      provider: "codex",
      providerReason: "explicit provider",
      fingerprint: "fixture",
      evidence: [],
      hypotheses: [],
      status: "RUNNING",
      mode: "observe",
      priority: 0,
      stepCount: 0,
      modelCalls: 0,
      maxSteps: 1,
      maxModelCalls: 1,
      cancelRequested: false,
      nextStep: null,
      lastError: null,
      cooldownUntil: null,
      attemptCount: 1,
      source: "test",
      linkedAiPanic: null,
      createdAt: now,
      updatedAt: now,
    } as unknown as BaeToolContext["task"];
    const result = await tool.execute(
      { files: ["tests/codex-workdir.test.ts"], lab: true },
      { task, signal: new AbortController().signal, root: projectRoot, labRoot },
    );

    const resultData = result.data as Record<string, unknown> | undefined;
    const details = `${String(resultData?.stderr ?? "")}\n${String(resultData?.stdout ?? "")}`.slice(-1_800);
    assert.equal(result.status, "SUCCESS", `${result.summary}\n${details}`);
    assert.equal(result.verified, true);
    assert.equal(result.verificationKind, "test_run");
    assert.deepEqual((result.data as Record<string, unknown>).testedFiles, ["tests/codex-workdir.test.ts"]);
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("lab run_tests passes the self-evolution baseline suites in the restricted child", async () => {
  const base = mkdtempSync(join(tmpdir(), "bbdb-bae-lab-baseline-"));
  const projectRoot = join(base, "project");
  const labRoot = join(base, "lab");
  const files = ["tests/autonomous-engineer.test.ts", "tests/bae-v12-provider.test.ts"];
  mkdirSync(projectRoot);
  mkdirSync(join(labRoot, "tests"), { recursive: true });
  mkdirSync(join(labRoot, "tests", "support"), { recursive: true });
  cpSync(join(process.cwd(), "src"), join(labRoot, "src"), { recursive: true });
  for (const file of files) cpSync(join(process.cwd(), file), join(labRoot, file));
  cpSync(join(process.cwd(), "tests", "support", "portable.ts"), join(labRoot, "tests", "support", "portable.ts"));
  writeFileSync(join(labRoot, "package.json"), JSON.stringify({ type: "module" }), "utf8");

  try {
    const tool = createDefaultBaeTools().find((candidate) => candidate.id === "bae.run_tests");
    assert.ok(tool);
    const now = new Date().toISOString();
    const task = {
      taskId: "lab-baseline-workdir-regression",
      project: "lab-baseline-workdir-regression",
      title: "verify self-evolution baseline suites",
      goal: "run the two fixed baseline suites in the isolated lab",
      provider: "codex",
      providerReason: "explicit provider",
      fingerprint: "fixture",
      evidence: [],
      hypotheses: [],
      status: "RUNNING",
      mode: "observe",
      priority: 0,
      stepCount: 0,
      modelCalls: 0,
      maxSteps: 1,
      maxModelCalls: 1,
      cancelRequested: false,
      nextStep: null,
      lastError: null,
      cooldownUntil: null,
      attemptCount: 1,
      source: "test",
      linkedAiPanic: null,
      createdAt: now,
      updatedAt: now,
    } as unknown as BaeToolContext["task"];
    const result = await tool.execute(
      { files, lab: true },
      { task, signal: new AbortController().signal, root: projectRoot, labRoot },
    );

    const testData = result.data as Record<string, unknown> | undefined;
    const details = `${String(testData?.stderr ?? "")}\n${String(testData?.stdout ?? "")}`.slice(-1_800);
    assert.equal(result.status, "SUCCESS", `${result.summary}\n${details}`);
    assert.equal(result.verified, true);
    assert.equal(result.verificationKind, "test_run");
    assert.deepEqual((result.data as Record<string, unknown>).testedFiles, files);
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
