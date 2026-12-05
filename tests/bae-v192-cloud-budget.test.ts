import assert from "node:assert/strict";
import test from "node:test";

test("bounded cloud runner never allocates more task calls than remaining budget", async () => {
  process.argv.push("--provider", "codex");
  const { canStartProbe, taskCallBudget } = await import("../scripts/bae-v192-cloud-adaptive.ts");
  assert.equal(canStartProbe(1), false);
  assert.equal(taskCallBudget(0), 0);
  assert.equal(taskCallBudget(1), 1);
  assert.equal(taskCallBudget(2), 2);
  assert.equal(taskCallBudget(8), 2);
});

