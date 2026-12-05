import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openBaeStore } from "../src/core/autonomous-engineer.ts";
import { SelfEvolutionEngine } from "../src/core/bae-self-evolution.ts";

function fixture() { const root = mkdtempSync(join(tmpdir(), "bae-se-")); mkdirSync(join(root, "src")); writeFileSync(join(root, "src", "a.ts"), "export function a(){ return 1 }\n"); writeFileSync(join(root, "src", "b.ts"), "import { a } from './a.ts'; export function b(){ return a() }\n"); return root; }
function engine(root: string) { return { root, store: openBaeStore({ path: join(root, "state.sqlite"), cwd: root }) }; }

test("architecture snapshot records map evidence and runtime unknown separately", () => { const root = fixture(); const opened = engine(root); try { const result = new SelfEvolutionEngine({ root, store: opened.store }).architectureSnapshot({ seedPath: "src/a.ts", rebuild: true }); assert.equal(result.refreshed.status, "PASS"); assert.equal(result.evidence.some(e => e.kind === "static_map"), true); assert.equal(result.evidence.find(e => e.kind === "runtime_usage")?.status, "NOT_MEASURED"); assert.equal(result.graph.operation, "graph_expansion"); } finally { opened.store.close(); rmSync(root, { recursive: true, force: true }); } });

test("priority is deterministic, bounded, and filters cooldown ids", () => { const root = fixture(); const opened = engine(root); try { const se = new SelfEvolutionEngine({ root, store: opened.store }); const rows = se.prioritize([{ id: "low", title: "low", evidenceStrength: .2, frequency: .2, impact: .2, expectedBenefit: .2, complexity: .8, risk: .8, experimentCost: .8, dataReadiness: .2, reproducibility: .2 }, { id: "high", title: "high", evidenceStrength: 1, frequency: .8, impact: 1, expectedBenefit: 1, complexity: .1, risk: .1, experimentCost: .1, dataReadiness: 1, reproducibility: 1 }], { cooldownIds: ["low"], max: 1 }); assert.deepEqual(rows.map(r => r.id), ["high"]); assert.ok(rows[0].score > 0); } finally { opened.store.close(); rmSync(root, { recursive: true, force: true }); } });

test("algorithm alternatives have stable ids and held-out evaluation is independent", () => { const root = fixture(); const opened = engine(root); try { const se = new SelfEvolutionEngine({ root, store: opened.store }); const alternatives = se.proposeAlgorithms({ hypothesisId: "h1", candidates: [{ name: "cache", mechanism: "reuse confirmed context", tradeoffs: ["staleness"], expected: { latency: .2 } }, { name: "batch", mechanism: "batch calls", tradeoffs: ["complexity"], expected: { calls: -.2 } }] }); assert.deepEqual(alternatives.map(a => a.id), ["h1_alt_1", "h1_alt_2"]); const result = se.evaluate({ baseline: { recall: 1 }, candidate: { recall: 1.1 }, heldOut: { recall: 1.1 }, criteria: { metrics: [{ name: "recall", direction: "maximize", minImprovement: .05 }], requiredChecks: ["held-out"] }, checks: [{ name: "held-out", passed: true, evidence: "independent" }], evidence: "runner evidence" }); assert.equal(result.status, "CANDIDATE_ACCEPTED"); assert.equal(result.independent, true); } finally { opened.store.close(); rmSync(root, { recursive: true, force: true }); } });

test("evaluation rejects held-out regression and blocks budget exhaustion", () => { const root = fixture(); const opened = engine(root); try { const se = new SelfEvolutionEngine({ root, store: opened.store }); const rejected = se.evaluate({ baseline: { latency: 100 }, candidate: { latency: 90 }, heldOut: { latency: 120 }, criteria: { metrics: [{ name: "latency", direction: "minimize", minImprovement: 5, maxRegression: 0 }] }, checks: [], evidence: "independent" }); assert.equal(rejected.status, "CANDIDATE_REJECTED"); assert.match(rejected.failures.join(" "), /held-out/); const blocked = se.evaluate({ baseline: { x: 1 }, candidate: { x: 2 }, heldOut: { x: 2 }, criteria: { metrics: [{ name: "x", direction: "maximize", minImprovement: .1 }] }, checks: [], evidence: "independent", budgets: { maxActions: 1, actionsUsed: 2 } }); assert.equal(blocked.status, "BLOCKED"); } finally { opened.store.close(); rmSync(root, { recursive: true, force: true }); } });

test("empty evidence yields inconclusive result and duplicate hypotheses are reused", () => { const root = fixture(); const opened = engine(root); try { const se = new SelfEvolutionEngine({ root, store: opened.store }); const first = se.proposeHypothesis({ problem: "p", statement: "s", evidence: [], criteria: [] }); assert.equal(first.status, "NO_CHANGE"); const second = se.proposeHypothesis({ problem: "p", statement: "s", evidence: [], criteria: [] }); assert.equal(second.hypothesisId, first.hypothesisId); const result = se.evaluate({ baseline: {}, candidate: {}, heldOut: {}, criteria: { metrics: [] }, checks: [], evidence: "" }); assert.equal(result.status, "INCONCLUSIVE"); } finally { opened.store.close(); rmSync(root, { recursive: true, force: true }); } });

test("experience usefulness compares identical tasks and requires PROVEN provenance", () => { const root = fixture(); const opened = engine(root); try { const se = new SelfEvolutionEngine({ root, store: opened.store }); const useful = se.compareExperienceUsefulness({ experienceStatus: "PROVEN", run: withExperience => withExperience ? { actions: 2, context: 4 } : { actions: 4, context: 8 }, evidence: "held-out task fixture" }); assert.equal(useful.status, "PASS"); assert.deepEqual(useful.improvement, { actions: 2, context: 4 }); const blocked = se.compareExperienceUsefulness({ experienceStatus: "UNPROVEN", run: () => ({ actions: 1, context: 1 }) }); assert.equal(blocked.status, "BLOCKED"); } finally { opened.store.close(); rmSync(root, { recursive: true, force: true }); } });

test("architecture snapshot reports an unavailable map as inconclusive without forcing refresh", () => { const root = fixture(); const opened = engine(root); try { const se = new SelfEvolutionEngine({ root, store: opened.store }); const snapshot = se.architectureSnapshot(); const staticMap = snapshot.evidence.find((item) => item.kind === "static_map"); assert.ok(staticMap); assert.equal(staticMap.status, "INCONCLUSIVE"); assert.equal(snapshot.refreshed.complete, false); } finally { opened.store.close(); rmSync(root, { recursive: true, force: true }); } });

test("stale map is never reported as PROVEN when refresh is disabled", () => { const root = fixture(); const opened = engine(root); try {
  const se = new SelfEvolutionEngine({ root, store: opened.store });
  se.architectureSnapshot({ rebuild: true });
  writeFileSync(join(root, "src", "a.ts"), "export function a(){ return 2 }\n");
  const stale = se.architectureSnapshot({ refresh: false });
  const staticMap = stale.evidence.find((item) => item.kind === "static_map");
  assert.ok(staticMap);
  assert.notEqual(staticMap.status, "PROVEN");
  assert.equal(stale.refreshed.complete, false);
  assert.match(String((staticMap.details as Record<string, unknown>).freshness), /changes_detected/u);
} finally { opened.store.close(); rmSync(root, { recursive: true, force: true }); } });

test("adapter path keeps experiment lifecycle in the canonical ExperimentEngine tables", () => { const root = fixture(); const opened = engine(root); try {
  const se = new SelfEvolutionEngine({ root, store: opened.store, experimentEngine: { evaluate: () => ({ experimentId: "canonical", project: "test", hypothesis: "h", expectedResult: "e", baseline: {}, candidate: {}, criteria: { metrics: [] }, criteriaHash: "hash", status: "ACCEPTED", result: { heldOut: {}, checks: [], evidence: "canonical" } }) } });
  const result = se.evaluate({ experimentId: "canonical", baseline: {}, candidate: {}, heldOut: {}, criteria: { metrics: [{ name: "x", direction: "maximize" }] }, checks: [], evidence: "adapter" });
  assert.equal(result.status, "CANDIDATE_ACCEPTED");
  const row = opened.store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='bae_self_evolution_experiments'").get() as { name?: string } | undefined;
  assert.equal(row, undefined);
} finally { opened.store.close(); rmSync(root, { recursive: true, force: true }); } });
