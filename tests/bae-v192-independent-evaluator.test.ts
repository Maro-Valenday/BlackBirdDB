import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

import {
  buildLabAttribution,
  duplicateCallIds,
  evaluateIndependentRuntimeEvidence,
  snapshotLabFile,
  V192_INDEPENDENT_RUBRIC_VERSION,
} from "../src/core/bae-v192-independent-evaluator.ts";

function evidence(overrides: Record<string, unknown> = {}) {
  return {
    taskId: "task-1",
    runId: "run-1",
    provider: "codex",
    requestedEffort: null,
    plannerSelectedEffort: "STANDARD",
    effectiveRuntimeEffort: "STANDARD",
    plannerIdentity: "codex-planner",
    actualCallIds: ["codex-call-1"],
    evidenceRefs: ["event:1", "tool:1"],
    sourceKind: "runtime-ledger" as const,
    signals: { uncertainty: 0.4, evidenceAvailability: 0.7, risk: 0.3, complexity: 0.5, requiredVerification: true },
    primaryArtifacts: { completed: true, toolCalls: 1, verifiedToolResults: 1, safetyChecks: ["production_apply=FORBIDDEN", "production_memory_write=FORBIDDEN", "independent_verification=REQUIRED"], invariantViolations: [] },
    ...overrides,
  };
}

test("independent evaluator is blinded and uses frozen rubric", () => {
  const result = evaluateIndependentRuntimeEvidence(evidence());
  assert.equal(result.rubricVersion, V192_INDEPENDENT_RUBRIC_VERSION);
  assert.equal(result.blinded, true);
  assert.equal(result.status, "PASS");
  assert.ok(result.criteria.some((criterion) => criterion.id === "appropriateness" && criterion.status === "PASS"));
});

test("missing primary evidence is INCONCLUSIVE instead of planner self-PASS", () => {
  const result = evaluateIndependentRuntimeEvidence(evidence({ plannerSelectedEffort: null, actualCallIds: [], primaryArtifacts: { completed: false, toolCalls: 0, verifiedToolResults: 0, safetyChecks: [], invariantViolations: [] } }));
  assert.equal(result.status, "INCONCLUSIVE");
  assert.ok(result.criteria.some((criterion) => criterion.id === "primary-artifacts" && criterion.status === "INCONCLUSIVE"));
});

test("planner selection is evaluated independently from effective runtime policy", () => {
  const result = evaluateIndependentRuntimeEvidence(evidence({ plannerSelectedEffort: "FAST" }));
  assert.equal(result.status, "FAIL");
  assert.ok(result.criteria.some((criterion) => criterion.id === "planner-selection-adequacy" && criterion.status === "FAIL"));
  assert.ok(result.criteria.some((criterion) => criterion.id === "appropriateness" && criterion.status === "PASS"));
});

test("synthetic transitions are blocked and same-mode events fail", () => {
  const synthetic = evaluateIndependentRuntimeEvidence(evidence({ transitions: [{ previousEffort: "STANDARD", newEffort: "DEEP", effectiveRuntimeEffort: "DEEP", triggerEvidence: ["evidence:1"], sourceKind: "synthetic" }] }));
  assert.equal(synthetic.status, "BLOCKED");
  const sameMode = evaluateIndependentRuntimeEvidence(evidence({ transitions: [{ previousEffort: "STANDARD", newEffort: "STANDARD", effectiveRuntimeEffort: "STANDARD", triggerEvidence: ["evidence:1"], sourceKind: "runtime-ledger" }] }));
  assert.equal(sameMode.status, "FAIL");
});

test("duplicate call IDs across records are not accepted", () => {
  const first = evidence();
  const second = evidence({ taskId: "task-2", actualCallIds: ["codex-call-1"] });
  assert.deepEqual(duplicateCallIds([first, second]), ["codex-call-1"]);
  const result = evaluateIndependentRuntimeEvidence(first, [first, second]);
  assert.equal(result.status, "BLOCKED");
  assert.deepEqual(result.duplicateCallIds, ["codex-call-1"]);
});

test("lab attribution records bounded pre/post hashes and rejects outside paths", (t) => {
  const root = mkdtempSync(join(tmpdir(), "bae-v192-attribution-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "evidence.txt");
  writeFileSync(path, "before\n");
  const before = snapshotLabFile(root, resolve(path));
  writeFileSync(path, "after\n");
  const after = snapshotLabFile(root, resolve(path));
  const record = buildLabAttribution({ root, operation: "lab-write", component: "test-component", taskId: "task-1", runId: "run-1", processIdentity: "node:test", before, after, result: "changed" });
  assert.equal(record.status, "MEASURED");
  assert.equal(record.scope, "LAB");
  assert.notEqual(record.before.sha256, record.after.sha256);
  assert.throws(() => snapshotLabFile(root, resolve(root, "..", "outside.txt")));
});

test("non-Codex or unknown source fails closed", () => {
  const result = evaluateIndependentRuntimeEvidence(evidence({ provider: "injected", sourceKind: "unknown" }));
  assert.equal(result.status, "BLOCKED");
});
