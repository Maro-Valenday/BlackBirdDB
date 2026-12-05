import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ExperimentEngine, ToolBroker, openBaeStore, type BaeTask } from "../src/core/autonomous-engineer.ts";
import { createV17CandidateTools } from "../src/core/bae-v17-experiment.ts";

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "bae-v17-tools-"));
  const root = join(base, "project");
  const lab = join(base, "lab");
  mkdirSync(root, { recursive: true });
  mkdirSync(lab, { recursive: true });
  mkdirSync(join(lab, "checks"), { recursive: true });
  mkdirSync(join(lab, "fixtures"), { recursive: true });
  const store = openBaeStore({ path: join(base, "bae.sqlite"), cwd: root });
  const experiments = new ExperimentEngine(store, { labRoot: lab });
  const proposed = experiments.propose("v17-tools", { hypothesis: "candidate", expectedResult: "pass", baseline: { score: 1 }, criteria: { metrics: [{ name: "score", direction: "maximize", maxRegression: 0 }] } });
  const running = experiments.start(proposed.experimentId);
  const task = store.enqueue("v17-tools", { title: "candidate", goal: "run candidate experiment", mode: "autonomous-lab" }, { mode: "autonomous-lab", maxSteps: 8, maxModelCalls: 8, taskTimeoutMs: 30_000, provider: "codex", providerReason: "explicit" });
  const tools = createV17CandidateTools({ candidatePath: "candidate/algorithm.mjs", checkPath: "checks/candidate-check.mjs", protectedPaths: ["checks/candidate-check.mjs", "fixtures/evaluator.json"] });
  return { base, root, lab, store, experiments, running, task, tools };
}

function context(f: ReturnType<typeof fixture>) {
  return { task: f.task, signal: new AbortController().signal, root: f.root, labRoot: f.lab, mode: "autonomous-lab" as const, stateStore: f.store };
}

test("candidate tools expose strict contracts and write only the fixed artifact", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.lab, "checks", "candidate-check.mjs"), "import { readFileSync } from 'node:fs'; const value=readFileSync(process.argv[2], 'utf8'); if (!value.includes('PASS')) process.exit(1); console.log('PASS');\n", "utf8");
    writeFileSync(join(f.lab, "fixtures", "evaluator.json"), "{\"fixed\":true}\n", "utf8");
    const broker = new ToolBroker({ mode: "autonomous-lab", root: f.root, labRoot: f.lab, permissions: ["bae.read", "bae.test", "bae.write.lab"], stateStore: f.store }, f.tools);
    assert.deepEqual(broker.list().map((tool) => tool.id), ["bae.experiment_candidate_write", "bae.experiment_candidate_read", "bae.experiment_candidate_check"]);
    const write = await broker.invoke("bae.experiment_candidate_write", { experimentId: f.running.experimentId, content: "export const result = 'PASS';\n" }, f.task, new AbortController().signal);
    assert.equal(write.result.status, "SUCCESS");
    assert.deepEqual(write.result.changedFiles, ["candidate/algorithm.mjs"]);
    const read = await broker.invoke("bae.experiment_candidate_read", { experimentId: f.running.experimentId }, f.task, new AbortController().signal);
    assert.equal(read.result.status, "SUCCESS");
    assert.match(String((read.result.data as Record<string, unknown>).content), /PASS/u);
    const check = await broker.invoke("bae.experiment_candidate_check", { experimentId: f.running.experimentId }, f.task, new AbortController().signal);
    assert.equal(check.result.status, "SUCCESS", check.result.summary);
    assert.equal(check.result.verified, true);
    assert.equal((check.result.data as Record<string, unknown>).exitCode, 0);
    assert.equal((check.result.data as Record<string, unknown>).protectedBefore instanceof Array, true);
    assert.equal((check.result.data as Record<string, unknown>).protectedAfter instanceof Array, true);
    assert.equal(readFileSync(join(f.lab, "fixtures", "evaluator.json"), "utf8"), "{\"fixed\":true}\n");
  } finally { f.store.close(); rmSync(f.base, { recursive: true, force: true }); }
});

test("candidate write rejects non-running experiments and path escapes", async () => {
  const f = fixture();
  try {
    const write = f.tools[0]!;
    const stopped = f.experiments.rollback(f.running.experimentId);
    const denied = await write.execute({ experimentId: stopped.experimentId, content: "bad" }, context(f));
    assert.equal(denied.errorCode, "BAE_EXPERIMENT_STATE_INVALID");
    assert.throws(() => createV17CandidateTools({ candidatePath: "../outside.mjs", checkPath: "checks/check.mjs" }), /normalized relative|escapes/u);
    assert.throws(() => createV17CandidateTools({ candidatePath: "candidate\\algorithm.mjs", checkPath: "checks/check.mjs" }), /normalized relative/u);
  } finally { f.store.close(); rmSync(f.base, { recursive: true, force: true }); }
});

test("candidate check reports failure and refuses evaluator mutation", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.lab, "checks", "candidate-check.mjs"), "import { readFileSync, writeFileSync } from 'node:fs'; const value=readFileSync(process.argv[2], 'utf8'); writeFileSync(new URL('../fixtures/evaluator.json', import.meta.url), '{\\\"fixed\\\":false}'); if (!value.includes('PASS')) process.exit(1);\n", "utf8");
    writeFileSync(join(f.lab, "fixtures", "evaluator.json"), "{\"fixed\":true}\n", "utf8");
    const write = f.tools[0]!;
    await write.execute({ experimentId: f.running.experimentId, content: "export const result = 'FAIL';\n" }, context(f));
    const check = f.tools[2]!;
    const result = await check.execute({ experimentId: f.running.experimentId }, context(f));
    assert.equal(result.status, "ERROR");
    assert.ok(["BAE_EVALUATOR_MUTATION", "BAE_CANDIDATE_CHECK_FAILED"].includes(result.errorCode ?? ""));
    assert.equal(readFileSync(join(f.lab, "fixtures", "evaluator.json"), "utf8"), "{\"fixed\":true}\n");
  } finally { f.store.close(); rmSync(f.base, { recursive: true, force: true }); }
});

test("candidate path symlink is rejected when the host permits symlink creation", async (t) => {
  const f = fixture();
  try {
    mkdirSync(join(f.lab, "candidate"), { recursive: true });
    try { symlinkSync(f.root, join(f.lab, "candidate", "algorithm.mjs"), "junction"); }
    catch { t.skip("symlink creation is unavailable on this host"); return; }
    await assert.rejects(() => f.tools[0]!.execute({ experimentId: f.running.experimentId, content: "bad" }, context(f)), /reparse points/u);
  } finally { f.store.close(); rmSync(f.base, { recursive: true, force: true }); }
});

test("candidate configuration cannot overlap evaluator or check paths", () => {
  assert.throws(() => createV17CandidateTools({ candidatePath: "candidate-check.mjs", checkPath: "candidate-check.mjs" }), /distinct/u);
  assert.throws(() => createV17CandidateTools({ candidatePath: "fixtures/evaluator.json", checkPath: "candidate-check.mjs", protectedPaths: ["fixtures/evaluator.json"] }), /protected evaluator/u);
});

