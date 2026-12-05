import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { refreshCodebaseMap } from "../src/core/codebase-map.ts";
import { runAiPanicPreflight } from "../src/core/ai-panic-preflight.ts";
import {
  analyzePrompt,
  claimTask,
  createPlan,
  dispatchTask,
  getAgentProfile,
  getPlan,
  openAiPanicStore,
  saveAnalysis,
  submitResult,
  type AgentDispatchRequest,
} from "../src/core/ai-panic.ts";

function fixture(): { base: string; root: string; cache: string } {
  const base = mkdtempSync(join(tmpdir(), "bbdb-ai-panic-preflight-"));
  const root = join(base, "project");
  const cache = join(base, "derived-cache");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "package.json"), "{}", "utf8");
  return { base, root, cache };
}

function source(): string {
  return [
    "export function leaf() { return 1; }",
    "export function middle() { return leaf(); }",
    "export function top() { return middle(); }",
    "export function dynamic(obj: { leaf(): number }) { return obj.leaf(); }",
  ].join("\n");
}

test("AI Panic preflight preserves confirmed impact, candidates, tests and authorized scope", (t) => {
  const f = fixture();
  t.after(() => rmSync(f.base, { recursive: true, force: true }));
  mkdirSync(join(f.root, "src"), { recursive: true });
  mkdirSync(join(f.root, "tests"), { recursive: true });
  writeFileSync(join(f.root, "src", "flow.ts"), source(), "utf8");
  writeFileSync(join(f.root, "tests", "flow.test.ts"), "import { top } from '../src/flow';\ntop();\n", "utf8");
  assert.equal(refreshCodebaseMap(f.root, { cacheDir: f.cache }).status, "PASS");

  const result = runAiPanicPreflight({
    plan_id: "plan_fixture",
    task_id: "task_fixture",
    revision: 1,
    project: "fixture-project",
    root: f.root,
    target_symbols: ["leaf"],
    authorized_scope: ["src/flow.ts"],
    cache_dir: f.cache,
  });
  assert.equal(result.status, "READY");
  assert.deepEqual(result.authorized_scope, ["src/flow.ts"]);
  assert.ok(result.confirmed_impact.some((item) => item.name === "middle" && item.relation === "direct_caller"));
  assert.ok(result.confirmed_impact.some((item) => item.name === "top" && item.relation === "transitive_caller"));
  assert.ok(result.impact_candidates.some((item) => item.certainty === "candidate"));
  assert.ok(result.verification_candidates.some((item) => item.test_path === "tests/flow.test.ts"));
  assert.ok(result.limitations.some((item) => item.includes("dynamic")));
});

test("AI Panic preflight refuses to infer targets from broad scope and reports stale maps", (t) => {
  const f = fixture();
  t.after(() => rmSync(f.base, { recursive: true, force: true }));
  mkdirSync(join(f.root, "src"), { recursive: true });
  writeFileSync(join(f.root, "src", "flow.ts"), source(), "utf8");
  assert.equal(refreshCodebaseMap(f.root, { cacheDir: f.cache }).status, "PASS");

  const insufficient = runAiPanicPreflight({
    plan_id: "plan_fixture",
    task_id: "task_broad",
    revision: 1,
    project: "fixture-project",
    root: f.root,
    authorized_scope: ["src/**"],
    cache_dir: f.cache,
  });
  assert.equal(insufficient.status, "INSUFFICIENT_TARGETS");
  assert.equal(insufficient.analyses.length, 0);

  writeFileSync(join(f.root, "src", "flow.ts"), source() + "\nexport function changed() { return leaf(); }\n", "utf8");
  const stale = runAiPanicPreflight({
    plan_id: "plan_fixture",
    task_id: "task_stale",
    revision: 1,
    project: "fixture-project",
    root: f.root,
    target_paths: ["src/flow.ts"],
    authorized_scope: ["src/flow.ts"],
    cache_dir: f.cache,
  });
  assert.equal(stale.status, "PARTIAL");
  assert.equal(stale.map.freshness, "changes_detected");
  assert.ok(stale.warnings.some((item) => item.includes("freshness")));
});

test("AI Panic preflight applies one total target budget across symbols and paths", (t) => {
  const f = fixture();
  t.after(() => rmSync(f.base, { recursive: true, force: true }));
  mkdirSync(join(f.root, "src"), { recursive: true });
  const symbols: string[] = [];
  const paths: string[] = [];
  for (let index = 0; index < 32; index += 1) {
    const name = `target${index}`;
    const path = `src/target-${index}.ts`;
    symbols.push(name);
    paths.push(path);
    writeFileSync(join(f.root, path), `export function ${name}() { return ${index}; }\n`, "utf8");
  }
  assert.equal(refreshCodebaseMap(f.root, { cacheDir: f.cache }).status, "PASS");
  const result = runAiPanicPreflight({
    plan_id: "plan_fixture",
    task_id: "task_budget",
    revision: 1,
    project: "fixture-project",
    root: f.root,
    target_symbols: symbols,
    target_paths: paths,
    authorized_scope: paths,
    cache_dir: f.cache,
  });
  assert.equal(result.status, "PARTIAL");
  assert.equal(result.targets.truncated, true);
  assert.ok(result.targets.symbols.length + result.targets.paths.length <= result.limits.target_limit);
  assert.ok(result.analyses.length <= result.limits.target_limit);
});

test("dispatch brief carries the persisted preflight without expanding authorized scope", (t) => {
  const f = fixture();
  t.after(() => rmSync(f.base, { recursive: true, force: true }));
  mkdirSync(join(f.root, "src"), { recursive: true });
  writeFileSync(join(f.root, "src", "flow.ts"), source(), "utf8");
  assert.equal(refreshCodebaseMap(f.root, { cacheDir: f.cache }).status, "PASS");
  const dispatcherRequests: AgentDispatchRequest[] = [];
  const panic = openAiPanicStore({
    path: join(f.base, "panic.sqlite"),
    env: { BLACKBIRD_DB: join(f.base, "primary.sqlite") },
  });
  try {
    const project = "preflight-dispatch-project";
    const analysis = analyzePrompt({ project, prompt: "Implement one bounded TypeScript change.", deliverables: ["Update src/flow.ts"], acceptance_criteria: ["Run focused tests"] });
    saveAnalysis(panic, analysis);
    const plan = createPlan(panic, { analysis_id: analysis.analysis_id, project });
    const planId = String(plan.plan_id);
    let readyPlan = getPlan(panic, planId, project);
    let implementation = (readyPlan.tasks as Array<Record<string, unknown>>).find((item) => item.node_id === "implementation")!;
    // Complete only the dependency chain using the normal AI Panic lifecycle;
    // the host adapter is attached after the implementation becomes READY.
    for (let step = 0; step < 8 && implementation.status !== "READY"; step += 1) {
      const dependency = (readyPlan.tasks as Array<Record<string, unknown>>).find((item) => item.status === "READY" && item.node_id !== "implementation");
      assert.ok(dependency, "a dependency should be available before implementation");
      const profile = getAgentProfile(String(dependency!.owner_role));
      claimTask(panic, { plan_id: planId, task_id: String(dependency!.task_id), agent_id: String(dependency!.owner_role), prompt_hash: profile.prompt_hash }, project);
      submitResult(panic, { plan_id: planId, task_id: String(dependency!.task_id), agent_id: String(dependency!.owner_role), result: { summary: "fixture dependency complete", evidence: ["fixture"], checks: ["fixture"], changed_files: [], blockers: [] }, checks: ["fixture"] }, project);
      readyPlan = getPlan(panic, planId, project);
      implementation = (readyPlan.tasks as Array<Record<string, unknown>>).find((item) => item.node_id === "implementation")!;
    }
    assert.equal(implementation.status, "READY");
    panic.dispatcher = {
      dispatch(request): { accepted: boolean; started: boolean; executor_id: string; receipt_id: string } {
        dispatcherRequests.push(request);
        return { accepted: true, started: true, executor_id: "fixture:executor", receipt_id: `fixture:${request.dispatch_id}` };
      },
    };
    writeFileSync(join(f.root, "src", "flow.ts"), source() + "\nexport function changed() { return leaf(); }\n", "utf8");
    const blocked = dispatchTask(panic, { plan_id: planId, task_id: String(implementation.task_id), root: f.root, target_paths: ["src/flow.ts"], cache_dir: f.cache }, project);
    assert.equal(blocked.state, "DISPATCH_BLOCKED");
    assert.equal(blocked.blocked_reason, "CODEBASE_PREFLIGHT_PARTIAL");
    assert.equal(dispatcherRequests.length, 0);
    assert.equal(refreshCodebaseMap(f.root, { cacheDir: f.cache }).status, "PASS");
    const dispatched = dispatchTask(panic, { plan_id: planId, task_id: String(implementation.task_id), root: f.root, target_paths: ["src/flow.ts"], cache_dir: f.cache }, project);
    assert.equal(dispatched.state, "EXECUTING");
    assert.equal(dispatcherRequests.length, 1);
    const brief = dispatcherRequests[0]!.brief;
    const preflight = brief.codebase_preflight as Record<string, unknown>;
    assert.equal(preflight.status, "READY");
    assert.equal((preflight.authorized_scope as string[]).includes("src/**"), true);
    assert.deepEqual((brief.task as Record<string, unknown>).file_scope, ["src/**", "tests/**"]);
    assert.ok(typeof preflight.preflight_id === "string");
    assert.equal(Number((panic.db.prepare("SELECT COUNT(*) AS n FROM ai_panic_preflights").get() as { n: number }).n), 1);
  } finally {
    panic.close();
  }
});
