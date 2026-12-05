import test from "node:test";
import assert from "node:assert/strict";
import { ResourceGuard } from "../src/core/resource-guard.ts";

test("resource guard keeps unknown signals explicit and throttles background work at high pressure", () => {
  let now = 1_000;
  const guard = new ResourceGuard({ now: () => now, sampler: { sample: () => ({ cpuLoad: 1.2, availableMemoryBytes: 100, eventLoopLagMs: 140, diskLatencyMs: null }) }, totalMemoryBytes: () => 1_000 });
  guard.observeBackgroundWorkers(3);
  assert.equal(guard.snapshot().state, "HIGH");
  assert.equal(guard.canRunBackground(), false);
  assert.ok(guard.snapshot().unknownSignals.includes("diskLatencyMs"));
  const queueAccepted = guard.enqueue();
  assert.equal(queueAccepted, true);
  now += 1_000;
  assert.equal(guard.snapshot().metrics.oldestQueueAgeMs, 1_000);
});

test("resource guard recovers gradually instead of creating a burst", () => {
  let pressured = true;
  const guard = new ResourceGuard({ sampler: { sample: () => ({ cpuLoad: pressured ? 2 : 0.1, eventLoopLagMs: pressured ? 300 : 1 }) } });
  assert.equal(guard.snapshot().state, "CRITICAL");
  pressured = false;
  const recovering = guard.snapshot();
  assert.equal(recovering.state, "RECOVERING");
  assert.equal(recovering.backgroundAllowed, false);
  assert.equal(guard.snapshot().state, "RECOVERING");
  assert.equal(guard.snapshot().state, "RECOVERING");
  assert.equal(guard.snapshot().state, "NORMAL");
});
