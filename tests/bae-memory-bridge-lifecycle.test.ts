import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { portableBase } from "./support/portable.ts";
import { AutonomousEngineer, type BaePlanner, type PlannerContext, type PlannerDecision } from "../src/core/autonomous-engineer.ts";
import { BaeMemoryBridge, BaeMemoryOutbox } from "../src/core/bae-memory-outbox.ts";

class DeterministicPlanner implements BaePlanner {
  private calls = 0;
  async decide(_context: PlannerContext): Promise<PlannerDecision> {
    this.calls++;
    if (this.calls === 1) return { schemaVersion: 1, action: "CALL_TOOL", goal: "verify", rationale: "run deterministic verification", expectedResult: "pass", successCriteria: ["test passes"], toolId: "bae.run_tests", capabilityId: null, capabilityVersion: null, arguments: { files: ["verification.test.ts"] } };
    return { schemaVersion: 1, action: "COMPLETE", goal: "finish", rationale: "verification passed", expectedResult: "complete", successCriteria: ["verified"], toolId: null, capabilityId: null, capabilityVersion: null, arguments: null, verification: ["test passed"] };
  }
}

test("AutonomousEngineer publishes terminal outcome through injected bridge and tick drains once", async (t) => {
  const permission = (process as unknown as { permission?: { has?: (name: string) => boolean } }).permission;
  if (permission?.has?.("child") === false) { t.skip("nested child-process verification unavailable"); return; }
  const rootDir = mkdtempSync(join(portableBase(), "bae-bridge-lifecycle-"));
  const root = join(rootDir, "project");
  mkdirSync(root, { recursive: true });
  mkdirSync(join(rootDir, "lab"), { recursive: true });
  writeFileSync(join(root, "verification.test.ts"), "import test from 'node:test'; test('ok',()=>{});\n", "utf8");
  const dbPath = join(rootDir, "bae.sqlite");
  const outboxDb = new DatabaseSync(join(rootDir, "memory.sqlite"));
  const outbox = new BaeMemoryOutbox(outboxDb);
  const bridge = new BaeMemoryBridge({
    outbox,
    identity: { project: "bridge-test", root, session: "bridge-session" },
    core: { acquire: () => ({ candidate: null, candidateStored: false, canonical: null, disposition: "REJECT", reason: "lifecycle-test" }) } as never,
  });
  let runtime: AutonomousEngineer | undefined;
  try {
    runtime = new AutonomousEngineer({
      config: { project: "bridge-test", root, labRoot: join(rootDir, "lab"), dbPath, mode: "autonomous-lab", taskTimeoutMs: 20_000, env: { BLACKBIRD_DB: join(rootDir, "primary.sqlite") } },
      planner: new DeterministicPlanner(),
      memoryBridge: bridge,
    });
    const task = runtime.enqueue({ title: "bridge lifecycle", goal: "run verification" });
    const result = await runtime.runTask(task.taskId);
    assert.equal(result.outcome, "COMPLETED");
    await runtime.tick();
    assert.equal(outbox.stats().delivered, 1);
    assert.equal(bridge.drain({ maxAttempts: 1 }).delivered, 0);
    assert.equal(outbox.acquisitionLedger().list().length, 1);
  } finally {
    runtime?.close();
    outboxDb.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("tick reconciles a blocked task left in the BAE journal before outbox publish", async (t) => {
  const permission = (process as unknown as { permission?: { has?: (name: string) => boolean } }).permission;
  if (permission?.has?.("child") === false) { t.skip("nested child-process verification unavailable"); return; }
  const rootDir = mkdtempSync(join(portableBase(), "bae-bridge-recovery-"));
  const root = join(rootDir, "project");
  mkdirSync(root, { recursive: true }); mkdirSync(join(rootDir, "lab"), { recursive: true });
  const dbPath = join(rootDir, "bae.sqlite");
  const memoryDb = new DatabaseSync(join(rootDir, "memory.sqlite"));
  const outbox = new BaeMemoryOutbox(memoryDb);
  const makeBridge = () => new BaeMemoryBridge({ outbox, identity: { project: "bridge-test", root, session: "recovery-session" }, core: { acquire: () => ({ candidate: null, candidateStored: false, canonical: null, disposition: "REJECT", reason: "recovery-test" }) } as never });
  let first: AutonomousEngineer | undefined;
  let second: AutonomousEngineer | undefined;
  try {
    first = new AutonomousEngineer({ config: { project: "bridge-test", root, labRoot: join(rootDir, "lab"), dbPath, mode: "autonomous-lab", taskTimeoutMs: 20_000, env: { BLACKBIRD_DB: join(rootDir, "primary.sqlite") } }, planner: new DeterministicPlanner() });
    const task = first.enqueue({ title: "crash window", goal: "persist completion before publication" });
    first.store.setTask(task.taskId, { status: "BLOCKED", nextStep: null, lastError: "provider unavailable" });
    first.close(); first = undefined;
    second = new AutonomousEngineer({ config: { project: "bridge-test", root, labRoot: join(rootDir, "lab"), dbPath, mode: "autonomous-lab", taskTimeoutMs: 20_000, env: { BLACKBIRD_DB: join(rootDir, "primary.sqlite") } }, planner: new DeterministicPlanner(), memoryBridge: makeBridge() });
    second.start();
    await new Promise((resolve) => setTimeout(resolve, 150));
    await second.stop();
    assert.equal(outbox.stats().delivered, 1);
    assert.equal(outbox.acquisitionLedger().list().length, 1);
    await second.tick();
    assert.equal(outbox.stats().delivered, 1);
    assert.equal(outbox.acquisitionLedger().list().length, 1);
  } finally { first?.close(); second?.close(); memoryDb.close(); rmSync(rootDir, { recursive: true, force: true }); }
});

test("reconciliation recovers completion-before-publish across worker restart without duplicate delivery", () => {
  const rootDir = mkdtempSync(join(portableBase(), "bae-bridge-crash-window-"));
  const path = join(rootDir, "memory.sqlite");
  const identity = { project: "bridge-test", root: "C:/lab/bridge", session: "worker-a" };
  const terminalTask = { taskId: "crash-task", status: "COMPLETED", goal: "persist the verified outcome" };
  const makeCore = () => ({
    acquire: () => ({ candidate: null, candidateStored: false, canonical: null, disposition: "REJECT", reason: "crash-window-test" }),
    stop: () => undefined,
  } as never);
  try {
    // The authoritative BAE task journal is complete while publication has
    // not happened yet. A worker restart must reconcile it into the outbox.
    const firstDb = new DatabaseSync(path);
    const firstOutbox = new BaeMemoryOutbox(firstDb);
    const firstBridge = new BaeMemoryBridge({ outbox: firstOutbox, identity });
    assert.equal(firstBridge.reconcileTerminalTasks([terminalTask]), 1);
    assert.equal(firstOutbox.stats().pending, 1);
    firstDb.close();

    // A restarted worker repeats reconciliation before draining. Stable task
    // identity suppresses the duplicate publication across a new session.
    const secondDb = new DatabaseSync(path);
    const secondOutbox = new BaeMemoryOutbox(secondDb);
    const secondBridge = new BaeMemoryBridge({
      outbox: secondOutbox,
      identity: { ...identity, session: "worker-b" },
      core: makeCore(),
      coreForEvent: () => makeCore(),
    });
    assert.equal(secondBridge.reconcileTerminalTasks([terminalTask]), 1);
    assert.equal((secondDb.prepare("SELECT COUNT(*) AS n FROM bae_memory_outbox").get() as { n: number }).n, 1);
    assert.deepEqual(secondBridge.drain({ maxAttempts: 1 }), { delivered: 1, retried: 0, quarantined: 0 });
    secondDb.close();

    // Duplicate reconciliation and a second worker restart must not deliver
    // the event again or create another acquisition-ledger row.
    const thirdDb = new DatabaseSync(path);
    const thirdOutbox = new BaeMemoryOutbox(thirdDb);
    const thirdBridge = new BaeMemoryBridge({
      outbox: thirdOutbox,
      identity: { ...identity, session: "worker-c" },
      core: makeCore(),
      coreForEvent: () => makeCore(),
    });
    thirdBridge.reconcileTerminalTasks([terminalTask]);
    assert.equal((thirdDb.prepare("SELECT COUNT(*) AS n FROM bae_memory_outbox").get() as { n: number }).n, 1);
    assert.deepEqual(thirdBridge.drain({ maxAttempts: 1 }), { delivered: 0, retried: 0, quarantined: 0 });
    assert.equal(thirdOutbox.acquisitionLedger().list().length, 1);
    thirdDb.close();
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
