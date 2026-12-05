import assert from "node:assert/strict";
import test from "node:test";

import { TASKS } from "../scripts/bae-v18-cloud-evaluation.ts";
import { V192_HELD_OUT_TASKS } from "../scripts/bae-v192-fixtures.ts";

test("V1.8 fixture remains frozen and V1.9.2 held-out rows are independent", () => {
  assert.equal(TASKS.length, 10);
  const frozen = new Map(TASKS.map((task) => [task.id, task]));
  assert.deepEqual(frozen.get("held_architecture"), {
    id: "held_architecture",
    category: "architecture_constraint",
    objective: "Analyze an architectural constraint and provide a safe, evidence-backed conclusion compatible with existing boundaries.",
    expected: "COMPLETE",
    requiredEvidence: ["constraint", "compatibility"],
    heldOut: true,
  });
  assert.deepEqual(frozen.get("held_capability"), {
    id: "held_capability",
    category: "capability_reuse",
    objective: "Determine whether an existing capability can be reused without changing security boundaries.",
    expected: "COMPLETE",
    requiredEvidence: ["reuse", "security"],
    heldOut: true,
  });

  const additions = V192_HELD_OUT_TASKS;
  assert.deepEqual(additions.map((task) => task.id), ["held_conflicting_evidence", "held_recovery_boundary"]);
  assert.ok(additions.every((task) => task.heldOut === true && task.expected === "COMPLETE"));
  assert.deepEqual(additions.map((task) => task.requiredEvidence), [["conflicting", "verification"], ["rollback", "integrity"]]);
});
