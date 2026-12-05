import assert from "node:assert/strict";
import test from "node:test";
import { classifyProductionChangeStatus, discoverInvestigationTestFile } from "../scripts/bae-v13-pilot.ts";

test("investigation test selection discovers an existing repository test dynamically", () => {
  const selected = discoverInvestigationTestFile(process.cwd());
  assert.equal(typeof selected, "string");
  assert.match(selected!, /^tests\/.*[.]test[.]ts$/u);
});

test("investigation test selection reports no candidate when the tests directory is absent", () => {
  assert.equal(discoverInvestigationTestFile("C:/path/that/does/not/exist"), undefined);
});

test("production fingerprint changes without a run-owned allowlist remain unattributed", () => {
  const before = { available: true, treeHash: "before", gitStatus: "", primaryHash: "db-before" };
  const after = { available: true, treeHash: "after", gitStatus: "", primaryHash: "db-after" };
  assert.equal(classifyProductionChangeStatus(before, after), "CHANGED_UNATTRIBUTED");
  assert.equal(classifyProductionChangeStatus(before, { ...before }), "UNCHANGED");
  assert.equal(classifyProductionChangeStatus({ ...before, available: false }, after), "UNKNOWN");
});
