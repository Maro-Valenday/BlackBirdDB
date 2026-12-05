import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  AutonomousEngineer,
  type BaePlanner,
  type PlannerContext,
  type PlannerDecision,
} from "../src/core/autonomous-engineer.ts";
import { capabilityFactory } from "../scripts/bae-v13-pilot.ts";

const artifactRoot = resolve(".tmp/bae-v1.5.1/v152-capability-measurement-r3");
const sourceDb = join(artifactRoot, "databases/pilot-yhDLyj-capability-bae.sqlite");
const sourceRoot = join(artifactRoot, "lab/pilot/pilot-yhDLyj/capability-root");
const sourceLab = join(artifactRoot, "lab/pilot/pilot-yhDLyj/capability-lab");
const project = "BAE-V13-CAPABILITY-LAB";
const capabilityId = "bae_cap_91ad042139df40c5bec5e174";

function decision(action: PlannerDecision["action"], extra: Partial<PlannerDecision> = {}): PlannerDecision {
  return {
    schemaVersion: 1,
    action,
    goal: "reuse the persisted capability",
    rationale: "preflight selected the restored broker tool",
    expectedResult: "the fixture measurement is returned",
    successCriteria: ["the tool result is verified"],
    ...extra,
  };
}

class PreflightPlanner implements BaePlanner {
  readonly contexts: PlannerContext[] = [];
  private calls = 0;
  async decide(context: PlannerContext): Promise<PlannerDecision> {
    this.contexts.push(context);
    this.calls += 1;
    if (this.calls === 1) return decision("CALL_TOOL", { toolId: "bae.measure_file", capabilityId, capabilityVersion: "1", arguments: { path: "sample.txt" } });
    return decision("COMPLETE", { verification: ["bae.measure_file returned a verified fixture result"] });
  }
}

function copyR3Fixture(): { root: string; lab: string; db: string; cleanup: string } {
  assert.ok(existsSync(sourceDb), `missing persisted r3 DB: ${sourceDb}`);
  assert.ok(existsSync(join(sourceRoot, "sample.txt")), `missing r3 fixture: ${join(sourceRoot, "sample.txt")}`);
  // The isolated runner attests one generated root and rejects repository or
  // host temp paths. Keep the persisted source fixture read-only, but place
  // every copied database, lock and lab artifact inside that attested root.
  const generatedRoot = process.env.BBDB_TEST_ROOT?.trim();
  const cleanupBase = generatedRoot !== undefined && generatedRoot !== "" ? resolve(generatedRoot) : resolve(".tmp");
  const cleanup = mkdtempSync(join(cleanupBase, "bae-capability-preflight-"));
  const root = join(cleanup, "root");
  const lab = join(cleanup, "lab");
  mkdirSync(root, { recursive: true });
  mkdirSync(lab, { recursive: true });
  cpSync(sourceRoot, root, { recursive: true });
  cpSync(sourceLab, lab, { recursive: true });
  const db = join(cleanup, "capability.sqlite");
  cpSync(sourceDb, db);
  return { root, lab, db, cleanup };
}

function runtime(fixture: ReturnType<typeof copyR3Fixture>, planner: BaePlanner): AutonomousEngineer {
  return new AutonomousEngineer({
    config: {
      project,
      root: fixture.root,
      labRoot: fixture.lab,
      dbPath: fixture.db,
      mode: "autonomous-lab",
      taskTimeoutMs: 20_000,
      maxStepsPerTask: 4,
      maxModelCalls: 4,
      env: { BLACKBIRD_DB: join(fixture.cleanup, "primary.sqlite") },
    },
    planner,
    capabilityToolFactory: (capability, labRoot) => capabilityFactory(capability, labRoot),
  });
}

test("persisted active capability is discoverable and executable through the broker after restart", async () => {
  const fixture = copyR3Fixture();
  let first: AutonomousEngineer | undefined;
  let second: AutonomousEngineer | undefined;
  try {
    const firstPlanner = new PreflightPlanner();
    first = runtime(fixture, firstPlanner);
    const firstCapability = first.capabilities.list(project).find((item) => item.capabilityId === capabilityId);
    assert.equal(firstCapability?.status, "ACTIVE");
    const firstTask = first.enqueue({ title: "preflight A", goal: "measure the known fixture through the restored capability" });
    const firstResult = await first.runTask(firstTask.taskId);
    assert.equal(firstResult.outcome, "COMPLETED");
    const firstTool = firstPlanner.contexts[0]?.tools.find((tool) => tool.id === "bae.measure_file");
    assert.ok(firstTool, "restored capability must appear in planner tools");
    assert.equal(firstTool.version, "1");
    assert.equal(firstTool.capabilityId, capabilityId);
    assert.equal(firstTool.capabilityVersion, "1");
    assert.equal((firstTool.capabilityContract as { toolId?: string }).toolId, "bae.measure_file");
    assert.deepEqual(firstResult.steps[0]?.decision?.arguments, { path: "sample.txt" });
    assert.deepEqual(JSON.parse(String(firstResult.steps[0]?.toolResult?.data)), { path: "sample.txt", measurement: 3 });
    await first.stop();
    first.close();
    first = undefined;

    const secondPlanner = new PreflightPlanner();
    second = runtime(fixture, secondPlanner);
    const restored = second.capabilities.list(project).filter((item) => item.status === "ACTIVE");
    assert.equal(restored.length, 1);
    assert.equal(restored[0]?.capabilityId, capabilityId);
    assert.equal(restored[0]?.version, "1");
    const secondTask = second.enqueue({ title: "preflight B", goal: "reuse the same restored capability after restart" });
    const secondResult = await second.runTask(secondTask.taskId);
    assert.equal(secondResult.outcome, "COMPLETED");
    const secondTool = secondPlanner.contexts[0]?.tools.find((tool) => tool.id === "bae.measure_file");
    assert.equal(secondTool?.capabilityId, capabilityId);
    assert.equal(secondTool?.capabilityVersion, "1");
    assert.deepEqual(JSON.parse(String(secondResult.steps[0]?.toolResult?.data)), { path: "sample.txt", measurement: 3 });

    const events = second.store.db.prepare("SELECT task_id,payload_json FROM bae_events WHERE project=? AND event_type='CAPABILITY_TOOL_EXECUTED' ORDER BY created_at").all(project) as Array<{ task_id: string; payload_json: string }>;
    const taskEvents = events.filter((event) => event.task_id === firstTask.taskId || event.task_id === secondTask.taskId);
    assert.equal(taskEvents.length, 2);
    assert.deepEqual(new Set(taskEvents.map((event) => event.task_id)), new Set([firstTask.taskId, secondTask.taskId]));
    for (const event of taskEvents) {
      const payload = JSON.parse(event.payload_json) as Record<string, unknown>;
      assert.equal(payload.capability_id, capabilityId);
      assert.equal(payload.tool_id, "bae.measure_file");
      assert.equal(payload.tool_version, "1");
      assert.equal(payload.path, "sample.txt");
    }
  } finally {
    if (first !== undefined) { await first.stop(); first.close(); }
    if (second !== undefined) { await second.stop(); second.close(); }
    rmSync(fixture.cleanup, { recursive: true, force: true });
  }
});

test("preflight keeps the restored capability project scoped and rejects an unknown invocation", async () => {
  const fixture = copyR3Fixture();
  let runtimeInstance: AutonomousEngineer | undefined;
  try {
    const planner: BaePlanner = { providerName: "injected", providerId: "preflight-unknown", async decide() { return decision("CALL_TOOL", { toolId: "bae.foreign_capability", arguments: {} }); } };
    const blockedRuntime = new AutonomousEngineer({ config: { project, root: fixture.root, labRoot: fixture.lab, dbPath: fixture.db, mode: "autonomous-lab", taskTimeoutMs: 5_000, env: { BLACKBIRD_DB: join(fixture.cleanup, "primary.sqlite") } }, planner, capabilityToolFactory: (capability, labRoot) => capabilityFactory(capability, labRoot) });
    runtimeInstance = blockedRuntime;
    const task = blockedRuntime.enqueue({ title: "unknown invocation", goal: "ensure an unregistered tool cannot execute" });
    const blocked = await blockedRuntime.runTask(task.taskId);
    assert.equal(blocked.outcome, "BLOCKED");
    assert.equal(blocked.steps[0]?.toolResult?.errorCode, "BAE_TOOL_NOT_FOUND");
    blockedRuntime.close();
    runtimeInstance = undefined;
  } finally {
    runtimeInstance?.close();
    rmSync(fixture.cleanup, { recursive: true, force: true });
  }
});

test("preflight rejects a capability identity mismatch before broker execution", async () => {
  const fixture = copyR3Fixture();
  let runtimeInstance: AutonomousEngineer | undefined;
  try {
    const planner: BaePlanner = {
      providerName: "injected",
      providerId: "preflight-mismatch",
      async decide() {
        return decision("CALL_TOOL", { toolId: "bae.measure_file", capabilityId: "bae_cap_foreign", capabilityVersion: "99", arguments: { path: "sample.txt" } });
      },
    };
    runtimeInstance = runtime(fixture, planner);
    const task = runtimeInstance.enqueue({ title: "mismatched invocation", goal: "ensure a capability identity cannot be substituted" });
    const blocked = await runtimeInstance.runTask(task.taskId);
    assert.equal(blocked.outcome, "BLOCKED");
    assert.equal(blocked.steps[0]?.toolResult?.errorCode, "BAE_CAPABILITY_BINDING_MISMATCH");
    const events = runtimeInstance.store.db.prepare("SELECT COUNT(*) AS count FROM bae_events WHERE project=? AND task_id=? AND event_type='CAPABILITY_TOOL_EXECUTED'").get(project, task.taskId) as { count: number };
    assert.equal(Number(events.count), 0);
  } finally {
    runtimeInstance?.close();
    rmSync(fixture.cleanup, { recursive: true, force: true });
  }
});
