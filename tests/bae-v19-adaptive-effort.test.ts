import test from "node:test";
import assert from "node:assert/strict";

import { decideAdaptiveEffort, needsMoreContext } from "../src/core/bae-v19-adaptive-effort.ts";

test("complete low-risk signals select FAST without dropping safety checks", () => {
  const decision = decideAdaptiveEffort({ uncertainty: 0.1, evidenceAvailability: 0.95, risk: 0.1, complexity: 0.2, priorFailures: 0, retries: 0, requiredVerification: true });
  assert.equal(decision.status, "MEASURED");
  assert.equal(decision.mode, "FAST");
  assert.deepEqual(decision.requiredSafetyChecks, ["production_apply=FORBIDDEN", "production_memory_write=FORBIDDEN", "independent_verification=REQUIRED"]);
  assert.equal(decision.provider, "codex");
});

test("missing signals never silently select FAST", () => {
  const decision = decideAdaptiveEffort({ uncertainty: 0.1, evidenceAvailability: 0.95, risk: 0.1, complexity: 0.2 });
  assert.equal(decision.status, "INCONCLUSIVE");
  assert.notEqual(decision.mode, "FAST");
});

test("uncertain and critical signals select deeper bounded effort", () => {
  assert.equal(decideAdaptiveEffort({ uncertainty: 0.8, evidenceAvailability: 0.4, risk: 0.4, complexity: 0.8, priorFailures: 0.4, retries: 0.2 }).mode, "DEEP");
  assert.equal(decideAdaptiveEffort({ uncertainty: 0.2, evidenceAvailability: 0.9, risk: 0.9, complexity: 0.2, priorFailures: 0, retries: 0, safetyCritical: true }).mode, "CRITICAL");
});

test("context expansion is explicit for uncertainty and missing evidence", () => {
  assert.equal(needsMoreContext({ uncertainty: 0.7, evidenceAvailability: 0.8 }).signal, "NEED_MORE_CONTEXT");
  assert.equal(needsMoreContext({ uncertainty: 0.1, evidenceAvailability: 0.9 }).signal, "ENOUGH_CONTEXT");
  assert.equal(needsMoreContext({ uncertainty: undefined, evidenceAvailability: 0.9 }).status, "INCONCLUSIVE");
});

test("decision hash is reproducible and signal provenance is retained", () => {
  const input = { uncertainty: 0.2, evidenceAvailability: 0.9, risk: 0.2, complexity: 0.3, priorFailures: 0, retries: 0, source: "measured:test" };
  const first = decideAdaptiveEffort(input);
  const second = decideAdaptiveEffort(input);
  assert.equal(first.decisionHash, second.decisionHash);
  assert.deepEqual(first.signals, input);
  assert.match(first.decisionHash, /^[a-f0-9]{64}$/u);
});

test("provider metadata is explicit for non-Codex runtime probes", () => {
  const decision = decideAdaptiveEffort({ uncertainty: 0.4, evidenceAvailability: 0.7, risk: 0.2, complexity: 0.3, priorFailures: 0, retries: 0 }, "injected");
  assert.equal(decision.provider, "injected");
});

