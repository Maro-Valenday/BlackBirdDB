import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  addObservation,
  loadInvestigation,
  recordPostToolObservation,
  startInvestigation,
} from "../src/core/causal-investigation.ts";

type Mode = "post" | "add";

interface Fixture {
  directory: string;
  root: string;
  stateDir: string;
  project: string;
}

const CHILD = process.env.BBDB_CAUSAL_CONCURRENCY_CHILD === "1";
const CHILD_MODE = process.env.BBDB_CAUSAL_CONCURRENCY_MODE as Mode | undefined;

function sleep(milliseconds: number): void {
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, milliseconds);
}

function fixture(label: string): Fixture {
  const directory = mkdtempSync(join(tmpdir(), `bbdb-causal-concurrency-${label}-`));
  const root = join(directory, "project");
  const stateDir = join(directory, "investigation-state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { directory, root, stateDir, project: basename(root) };
}

async function runChild(): Promise<void> {
  const readyPath = process.env.BBDB_CAUSAL_CONCURRENCY_READY;
  const goPath = process.env.BBDB_CAUSAL_CONCURRENCY_GO;
  const resultPath = process.env.BBDB_CAUSAL_CONCURRENCY_RESULT;
  const stateDir = process.env.BBDB_CAUSAL_CONCURRENCY_STATE_DIR;
  const root = process.env.BBDB_CAUSAL_CONCURRENCY_ROOT;
  const project = process.env.BBDB_CAUSAL_CONCURRENCY_PROJECT;
  const session_id = process.env.BBDB_CAUSAL_CONCURRENCY_SESSION;
  const investigation_id = process.env.BBDB_CAUSAL_CONCURRENCY_INVESTIGATION;
  if (!readyPath || !goPath || !resultPath || !stateDir || !root || !project || !session_id || !investigation_id || !CHILD_MODE) throw new Error("missing concurrency child configuration");
  writeFileSync(readyPath, "ready\n", "utf8");
  const deadline = Date.now() + 20_000;
  while (!existsSync(goPath)) {
    if (Date.now() >= deadline) throw new Error("concurrency barrier timeout");
    sleep(2);
  }
  const identity = { project, root, session_id };
  try {
    const result = CHILD_MODE === "post"
      ? recordPostToolObservation({ ...identity, tool_name: "concurrency-read", tool_use_id: "same-tool-use", signals: [{ kind: "file", value: "src/race.ts", source: "child" }] }, { stateDir, lockTimeoutMs: 5_000 })
      : addObservation({ ...identity, investigation_id, kind: "concurrency-observation", summary: "same observation from concurrent child", source: "child", tool_use_id: "same-tool-use" }, { stateDir, lockTimeoutMs: 5_000 });
    writeFileSync(resultPath, JSON.stringify({ ok: true, changed: "changed" in result ? result.changed : !result.deduplicated, deduplicated: "deduplicated" in result ? result.deduplicated : !result.changed }), "utf8");
  } catch (error) {
    writeFileSync(resultPath, JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }), "utf8");
    throw error;
  }
}

if (CHILD) {
  await runChild();
  process.exit(0);
}

function launchChild(filePath: string, fx: Fixture, mode: Mode, index: number, investigationId: string, goPath: string): { child: ChildProcess; readyPath: string; resultPath: string; done: Promise<{ status: number | null; stderr: string }> } {
  const readyPath = join(fx.directory, `${mode}-${index}.ready`);
  const resultPath = join(fx.directory, `${mode}-${index}.result.json`);
  const env = {
    ...process.env,
    BBDB_CAUSAL_CONCURRENCY_CHILD: "1",
    BBDB_CAUSAL_CONCURRENCY_MODE: mode,
    BBDB_CAUSAL_CONCURRENCY_READY: readyPath,
    BBDB_CAUSAL_CONCURRENCY_GO: goPath,
    BBDB_CAUSAL_CONCURRENCY_RESULT: resultPath,
    BBDB_CAUSAL_CONCURRENCY_STATE_DIR: fx.stateDir,
    BBDB_CAUSAL_CONCURRENCY_ROOT: fx.root,
    BBDB_CAUSAL_CONCURRENCY_PROJECT: fx.project,
    BBDB_CAUSAL_CONCURRENCY_SESSION: `session-${mode}`,
    BBDB_CAUSAL_CONCURRENCY_INVESTIGATION: investigationId,
  };
  const child = spawn(process.execPath, [filePath], { cwd: process.cwd(), env, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => { stderr += chunk; });
  const done = new Promise<{ status: number | null; stderr: string }>((resolve) => child.once("close", (status) => resolve({ status, stderr })));
  return { child, readyPath, resultPath, done };
}

async function assertConcurrentDeduplication(mode: Mode, fx: Fixture, investigationId: string): Promise<void> {
  const normalizedFilePath = fileURLToPath(import.meta.url);
  const goPath = join(fx.directory, `${mode}.go`);
  const workers = 8;
  const children = Array.from({ length: workers }, (_, index) => launchChild(normalizedFilePath, fx, mode, index, investigationId, goPath));
  const readyDeadline = Date.now() + 20_000;
  while (children.some((item) => !existsSync(item.readyPath))) {
    if (Date.now() >= readyDeadline) {
      for (const item of children) item.child.kill();
      throw new Error(`children did not reach barrier for ${mode}`);
    }
    sleep(5);
  }
  writeFileSync(goPath, "go\n", "utf8");
  const results = await Promise.all(children.map((item) => item.done));
  assert.ok(results.every((result) => result.status === 0), results.map((result) => result.stderr).join("\n"));
  for (const child of children) {
    const result = JSON.parse(readFileSync(child.resultPath, "utf8")) as { ok: boolean; error?: string };
    assert.equal(result.ok, true, result.error);
  }
  const loaded = loadInvestigation({ project: fx.project, root: fx.root, session_id: `session-${mode}` }, { stateDir: fx.stateDir });
  assert.ok(loaded);
  const observations = loaded.state.observations.filter((item) => mode === "post" ? item.tool_name === "concurrency-read" : item.source === "child");
  assert.equal(observations.length, 1, `${mode} wrote duplicate observations: ${observations.length}`);
  assert.equal(readdirSync(fx.stateDir).filter((name) => name.endsWith(".lock")).length, 0, `${mode} left a lock behind`);
}

test("recordPostToolObservation and addObservation deduplicate across real child processes", async (t) => {
  const fx = fixture("shared-sidecar");
  t.after(() => rmSync(fx.directory, { recursive: true, force: true }));

  const postIdentity = { project: fx.project, root: fx.root, session_id: "session-post" };
  const post = startInvestigation({ ...postIdentity, objective: "exercise post-tool observation race" }, { stateDir: fx.stateDir });
  await assertConcurrentDeduplication("post", fx, post.id);

  const addIdentity = { project: fx.project, root: fx.root, session_id: "session-add" };
  const added = startInvestigation({ ...addIdentity, objective: "exercise explicit observation race" }, { stateDir: fx.stateDir });
  await assertConcurrentDeduplication("add", fx, added.id);
});
