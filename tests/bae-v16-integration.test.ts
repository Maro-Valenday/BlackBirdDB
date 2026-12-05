import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AutonomousEngineer, MockLlmProvider, LocalLlmPlanner } from "../src/core/autonomous-engineer.ts";

function fixture(mode: "observe" | "autonomous-lab" = "autonomous-lab") {
  const base = mkdtempSync(join(tmpdir(), "bae-v16-integration-"));
  const root = join(base, "project");
  const lab = join(base, "lab");
  mkdirSync(root, { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(lab, { recursive: true });
  writeFileSync(join(root, "src", "entry.ts"), "export function entry(){ return 1; }\n", "utf8");
  const planner = new LocalLlmPlanner(new MockLlmProvider(() => JSON.stringify({
    schemaVersion: 1, action: "WAIT", goal: "wait", rationale: "fixture", expectedResult: "wait",
    successCriteria: ["bounded"], hypotheses: null, toolId: null, capabilityId: null,
    capabilityVersion: null, arguments: null, verification: null, escalationReason: null,
  })));
  const runtime = new AutonomousEngineer({
    config: { project: "bae-v16-test", root, labRoot: lab, dbPath: join(root, "bae.sqlite"), mode, runtimeLock: false, env: { BLACKBIRD_DB: join(root, "primary.sqlite") } },
    planner,
  });
  return { root, base, runtime };
}

test("V1.6 runtime exposes bounded self-evolution tools without privileged permissions", () => {
  const f = fixture();
  try {
    assert.equal(f.runtime.selfEvolution.labOnly, true);
    const ids = f.runtime.broker.list().map((tool) => tool.id);
    assert.deepEqual(ids.filter((id) => id.startsWith("bae.architecture") || id.startsWith("bae.research_")), [
      "bae.architecture_snapshot", "bae.research_hypothesis", "bae.research_priority",
    ]);
    assert.equal(ids.includes("bae.apply_safe_file"), true);
    const architecture = f.runtime.researchArchitecture({ refresh: true, seedPath: "src/entry.ts" });
    assert.equal(architecture.evidence.some((item) => item.kind === "runtime_usage" && item.status === "NOT_MEASURED"), true);
  } finally {
    f.runtime.close();
    rmSync(f.base, { recursive: true, force: true });
  }
});

test("V1.6 priority tool is read-only and uses deterministic ranking", async () => {
  const f = fixture();
  try {
    const task = f.runtime.enqueue({ title: "priority", goal: "rank candidates" });
    const result = await f.runtime.broker.invoke("bae.research_priority", {
      candidates: [
        { id: "low", title: "low", evidenceStrength: .1, frequency: .1, impact: .1, expectedBenefit: .1, complexity: .8, risk: .8, experimentCost: .8, dataReadiness: .1, reproducibility: .1 },
        { id: "high", title: "high", evidenceStrength: 1, frequency: 1, impact: 1, expectedBenefit: 1, complexity: 0, risk: 0, experimentCost: 0, dataReadiness: 1, reproducibility: 1 },
      ], max: 1,
    }, task, new AbortController().signal);
    assert.equal(result.result.status, "SUCCESS");
    assert.equal((result.result.data as Array<{ id: string }>)[0]?.id, "high");
  } finally {
    f.runtime.close();
    rmSync(f.base, { recursive: true, force: true });
  }
});

test("observe mode blocks hypothesis persistence and keeps production permission absent", async () => {
  const f = fixture("observe");
  try {
    const task = f.runtime.enqueue({ title: "hypothesis", goal: "record hypothesis" });
    const result = await f.runtime.broker.invoke("bae.research_hypothesis", {
      problem: "observed", statement: "candidate", evidence: [{ source: "test" }], criteria: ["held-out"],
    }, task, new AbortController().signal);
    assert.equal(result.result.status, "ERROR");
    assert.ok(["BAE_MODE_DENIED", "BAE_PERMISSION_DENIED"].includes(result.result.errorCode ?? ""));
    assert.equal(f.runtime.config.allowProductionWrites, false);
  } finally {
    f.runtime.close();
    rmSync(f.base, { recursive: true, force: true });
  }
});
