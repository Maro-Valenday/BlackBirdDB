import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AutonomousEngineer, createDefaultBaeObserverSources, type BaeObservationContext, type BaePlanner, type PlannerDecision } from "../src/core/autonomous-engineer.ts";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-continuous-"));
  const env = { ...process.env, BLACKBIRD_DB: join(root, "primary.sqlite") };
  writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }), "utf8");
  return { root, env, dbPath: join(root, "bae.sqlite") };
}

function waitDecision(action: "WAIT" | "COMPLETE"): PlannerDecision {
  return { schemaVersion: 1, action, goal: "bounded continuous fixture", rationale: action === "WAIT" ? "no new evidence requires work" : "the observed fixture is complete", expectedResult: "bounded result", successCriteria: ["bounded state"], hypotheses: [], toolId: null, arguments: null, verification: action === "COMPLETE" ? ["fixture evidence"] : null, escalationReason: null };
}

test("continuous observer deduplicates an unchanged signal and does not wake WAIT work while idle", async () => {
  const f = fixture();
  let plannerCalls = 0;
  let runtime: AutonomousEngineer | undefined;
  try {
    const planner: BaePlanner = { providerId: "fixture-planner", providerName: "injected", async decide() { plannerCalls += 1; return waitDecision("WAIT"); } };
    runtime = new AutonomousEngineer({
      config: { project: "continuous-dedupe", root: f.root, dbPath: f.dbPath, mode: "observe", observationIntervalMs: 100, taskCooldownMs: 0, env: f.env },
      planner,
      observerSources: [() => [{ source: "fixture", evidence: { fingerprint: "same" }, category: "runtime", severity: "high", impact: "fixture signal" }]],
    });
    await runtime.tick();
    await new Promise((resolve) => setTimeout(resolve, 80));
    await runtime.tick();
    await new Promise((resolve) => setTimeout(resolve, 80));
    const tasks = runtime.listTasks();
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].status, "WAITING");
    assert.equal(plannerCalls, 1);
    assert.equal((runtime.status().runtime as Record<string, unknown>).last_reason, "idle: no new significant observations or queued work");
  } finally {
    await runtime?.stop();
    runtime?.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("default filesystem observer does not create work for an unchanged steady-state poll", async () => {
  const f = fixture();
  let plannerCalls = 0;
  let runtime: AutonomousEngineer | undefined;
  try {
    const env = { ...f.env, BLACKBIRD_BAE_OBSERVATION_FILE: undefined };
    const sources = createDefaultBaeObserverSources(env);
    const filesystemSource = sources[sources.length - 1]!;
    runtime = new AutonomousEngineer({
      config: { project: "continuous-default-idle", root: f.root, dbPath: f.dbPath, mode: "observe", taskCooldownMs: 0, env },
      planner: { providerId: "default-idle-planner", providerName: "injected", async decide() { plannerCalls += 1; return waitDecision("WAIT"); } },
      observerSources: [filesystemSource],
    });
    await runtime.tick();
    await runtime.tick();
    assert.equal(runtime.listTasks().length, 0);
    assert.equal(plannerCalls, 0);
    assert.equal(runtime.status().observations.length, 1, "the initial snapshot is retained as evidence");
  } finally {
    await runtime?.stop();
    runtime?.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("idle runtime performs bounded observation cycles without planner inference", async () => {
  const f = fixture();
  let plannerCalls = 0;
  let runtime: AutonomousEngineer | undefined;
  try {
    runtime = new AutonomousEngineer({
      config: { project: "continuous-idle", root: f.root, dbPath: f.dbPath, mode: "observe", observationIntervalMs: 100, env: f.env },
      planner: { providerId: "idle-planner", providerName: "injected", async decide() { plannerCalls += 1; return waitDecision("WAIT"); } },
      observerSources: [],
    });
    runtime.start();
    // Confirm the first cycle directly, then give the timer a bounded window
    // to schedule a second cycle even when the full suite is CPU loaded.
    await runtime.tick();
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline && Number((runtime.status().runtime as Record<string, unknown>).cycle_count ?? 0) < 2) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await runtime.stop();
    const status = runtime.status();
    const runtimeStatus = status.runtime as Record<string, unknown>;
    assert.equal(plannerCalls, 0);
    assert.equal(runtimeStatus.state, "STOPPED");
    assert.ok(Number(runtimeStatus.cycle_count) >= 2);
    assert.equal(runtimeStatus.model_call_count, 0);
  } finally {
    await runtime?.stop();
    runtime?.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("same task fingerprint is returned instead of growing the queue", () => {
  const f = fixture();
  const runtime = new AutonomousEngineer({ config: { project: "continuous-task-dedupe", root: f.root, dbPath: f.dbPath, mode: "observe", env: f.env }, planner: { providerId: "dedupe-planner", providerName: "injected", async decide() { return waitDecision("WAIT"); } } });
  try {
    const first = runtime.enqueue({ title: "same signal", goal: "inspect the same evidence", source: "fixture", evidence: [{ fingerprint: "same" }] });
    const second = runtime.enqueue({ title: "same signal", goal: "inspect the same evidence", source: "fixture", evidence: [{ fingerprint: "same" }] });
    assert.equal(second.taskId, first.taskId);
    assert.equal(runtime.listTasks().length, 1);
  } finally {
    runtime.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("WAIT work resumes once its positive cooldown expires", async () => {
  const f = fixture();
  let plannerCalls = 0;
  let runtime: AutonomousEngineer | undefined;
  try {
    runtime = new AutonomousEngineer({
      config: { project: "continuous-cooldown", root: f.root, dbPath: f.dbPath, mode: "observe", taskCooldownMs: 25, env: f.env },
      planner: {
        providerId: "cooldown-planner",
        providerName: "injected",
        async decide() {
          plannerCalls += 1;
          return waitDecision("WAIT");
        },
      },
      observerSources: [],
    });
    const task = runtime.enqueue({ title: "cooldown wait", goal: "wait for a bounded retry", evidence: [{ fingerprint: "cooldown" }] });
    await runtime.runTask(task.taskId);
    assert.equal(plannerCalls, 1);
    assert.equal(runtime.getTask(task.taskId).status, "WAITING");

    await new Promise((resolve) => setTimeout(resolve, 40));
    await runtime.tick();
    const deadline = Date.now() + 1_000;
    while (Date.now() < deadline && plannerCalls < 2) await new Promise((resolve) => setTimeout(resolve, 10));
    const cycleDiagnostics = runtime.store.listEvents("continuous-cooldown", 20)
      .filter((event) => event.event_type === "OBSERVER_CYCLE")
      .map((event) => JSON.parse(String(event.payload_json)) as Record<string, unknown>);
    assert.ok(plannerCalls >= 2, JSON.stringify({ plannerCalls, task: runtime.getTask(task.taskId), cycles: cycleDiagnostics }));
    assert.equal(runtime.getTask(task.taskId).status, "WAITING");
  } finally {
    await runtime?.stop();
    runtime?.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("default observer exposes bounded health, invariant, and integration signals without writes", async () => {
  const f = fixture();
  try {
    const sources = createDefaultBaeObserverSources(f.env);
    const runSources = async () => (await Promise.all(sources.map((source) => {
      const state = new Map<string, unknown>();
      const context: BaeObservationContext = { project: "continuous-default-sources", root: f.root, getState: () => state.get("source") ?? null, setState: (value) => state.set("source", value) };
      return source(context);
    }))).flat();
    const first = await runSources();
    const second = await runSources();
    const names = new Set(first.map((item) => item.source));
    for (const expected of ["health:codebase_map", "health:telemetry", "health:experience", "health:ai_panic", "health:sync", "health:evaluations", "engineering-invariants"]) assert.equal(names.has(expected), true, `missing default source ${expected}`);
    const firstHealth = first.filter((item) => item.source.startsWith("health:")).map((item) => ({ source: item.source, evidence: item.evidence, impact: item.impact }));
    const secondHealth = second.filter((item) => item.source.startsWith("health:")).map((item) => ({ source: item.source, evidence: item.evidence, impact: item.impact }));
    assert.deepEqual(secondHealth, firstHealth, "health evidence must be stable for observer deduplication");
    const scheduledState = new Map<string, unknown>();
    const scheduledContext: BaeObservationContext = { project: "continuous-default-sources", root: f.root, getState: () => scheduledState.get("source") ?? null, setState: (value) => scheduledState.set("source", value) };
    assert.ok((await sources[2]!(scheduledContext)).length > 0);
    assert.equal((await sources[2]!(scheduledContext)).length, 0, "health freshness checks are scheduled, not repeated on every idle cycle");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

