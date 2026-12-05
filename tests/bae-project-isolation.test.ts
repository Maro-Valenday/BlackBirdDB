import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AutonomousEngineer, openBaeStore, type BaePlanner, type PlannerContext, type PlannerDecision } from "../src/core/autonomous-engineer.ts";

class NoopPlanner implements BaePlanner {
  readonly providerName = "injected" as const;
  readonly providerId = "project-isolation-test";
  async decide(_context: PlannerContext): Promise<PlannerDecision> {
    return {
      schemaVersion: 1,
      action: "WAIT",
      goal: "test",
      rationale: "test",
      expectedResult: "test",
      successCriteria: ["test"],
    };
  }
}

function engine(root: string, db: string, project: string): AutonomousEngineer {
  return new AutonomousEngineer({
    config: {
      project,
      root,
      dbPath: db,
      mode: "observe",
      env: { BLACKBIRD_DB: join(root, "primary.sqlite") },
      runtimeLock: false,
    },
    planner: new NoopPlanner(),
    store: openBaeStore({ path: db, cwd: root, project, env: { BLACKBIRD_DB: join(root, "primary.sqlite") } }),
    recoverOnOpen: false,
  });
}

test("BAE runtime task reads and cancellation are project scoped", (t) => {
  const root = mkdtempSync(join(tmpdir(), "blackbirddb-bae-project-isolation-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db = join(root, "shared-bae.sqlite");
  const alpha = engine(root, db, "project-alpha");
  const beta = engine(root, db, "project-beta");
  try {
    const task = alpha.enqueue({ title: "alpha task", goal: "observe a project scoped task" });
    assert.equal(alpha.getTask(task.taskId).project, "project-alpha");
    assert.throws(() => beta.getTask(task.taskId), (error: unknown) => error instanceof Error && (error as Error & { code?: unknown }).code === "BAE_TASK_NOT_FOUND");
    assert.throws(() => beta.cancel(task.taskId), (error: unknown) => error instanceof Error && (error as Error & { code?: unknown }).code === "BAE_TASK_NOT_FOUND");
    assert.throws(() => beta.store.getTask(task.taskId), (error: unknown) => error instanceof Error && (error as Error & { code?: unknown }).code === "BAE_TASK_NOT_FOUND");
    assert.throws(() => beta.store.requestCancel(task.taskId), (error: unknown) => error instanceof Error && (error as Error & { code?: unknown }).code === "BAE_TASK_NOT_FOUND");
    assert.equal(alpha.getTask(task.taskId).cancelRequested, false);
    assert.equal(alpha.cancel(task.taskId).cancelRequested, true);
  } finally {
    alpha.close();
    beta.close();
  }
});

