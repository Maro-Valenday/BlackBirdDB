import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildConflictFirstReport,
  compareEvidence,
  fingerprintEvidence,
} from "../src/core/evidence-freshness.ts";

test("fingerprints are deterministic and canonical across object key order", () => {
  assert.equal(fingerprintEvidence({ b: 2, a: 1 }), fingerprintEvidence({ a: 1, b: 2 }));
  assert.notEqual(fingerprintEvidence("one"), fingerprintEvidence("two"));
});

test("unchanged evidence is current", () => {
  const evidence = { file: "src/x.ts", symbol: "run", line: 4 };
  const result = compareEvidence({ expectedHash: fingerprintEvidence(evidence), currentEvidence: evidence });
  assert.equal(result.state, "CURRENT");
  assert.equal(result.sourceChanged, false);
});

test("source changes are stale and do not imply a status downgrade", () => {
  const result = compareEvidence({ expectedHash: fingerprintEvidence("old source"), currentEvidence: "new source" });
  assert.equal(result.state, "STALE");
  assert.equal(result.sourceChanged, true);
  assert.equal("status" in result, false);
});

test("missing evidence is unverified and explicit contradiction is distinct", () => {
  assert.equal(compareEvidence({ expectedHash: "abc" }).state, "UNVERIFIED");
  assert.equal(compareEvidence({ expectedHash: "abc", currentEvidence: "anything", contradiction: true }).state, "CONTRADICTED");
});

test("conflict-first report excludes superseded claims and never resolves conflicts", () => {
  const report = buildConflictFirstReport([
    { id: "a", claimKey: "storage", value: "sqlite", status: "PROVEN" },
    { id: "b", claimKey: "storage", value: "postgres", status: "PROVEN" },
    { id: "old", claimKey: "storage", value: "memory", status: "SUPERSEDED" },
  ]);
  assert.equal(report.excludedSuperseded, 1);
  assert.equal(report.claimsConsidered, 2);
  assert.equal(report.conflicts.length, 1);
  assert.equal(report.conflicts[0]?.resolution, "UNRESOLVED");
  assert.deepEqual(report.conflicts[0]?.claimIds, ["a", "b"]);
});
