import assert from "node:assert/strict";
import test from "node:test";

import { runExperienceLab } from "../scripts/bae-v16-experience-lab.ts";

test("V1.6 experience lab saves provenance, retrieves it after reopen, and measures isolated use", () => {
  const result = runExperienceLab();
  assert.equal(result.status, "PASS");
  assert.ok(result.recordId);
  assert.equal(result.provenance.status, "PROVEN");
  assert.equal(result.provenance.evidence_level, "independently_observed");
  assert.equal(result.retrieval.status, "get");
  assert.equal(result.isolatedApply.automatic_application, false);
  assert.equal(result.isolatedApply.production_file_unchanged, true);
  assert.equal(result.productionMemoryWrite, "NOT_WRITTEN");
  assert.ok(result.improvement.actions > 0 || result.improvement.context > 0);
});
