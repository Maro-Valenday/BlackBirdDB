import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import { detectConflicts, type ConflictEvidenceClaim } from "../src/core/evidence-conflict-engine.ts";
import { inspectEvidenceSource } from "../src/core/evidence-freshness-engine.ts";

test("freshness and bounded conflict costs are measured on disposable data", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-evidence-performance-"));
  const db = new DatabaseSync(":memory:");
  try {
    const source = join(root, "module.ts");
    const sourceText = Array.from({ length: 40 }, (_, index) => `export function item${index}() { return ${index}; }`).join("\n");
    writeFileSync(source, sourceText, "utf8");
    const singleRuns = 100;
    const singleStart = performance.now();
    for (let index = 0; index < singleRuns; index += 1) {
      const result = inspectEvidenceSource({ recordId: "r1", project: "perf", root, sourcePath: "module.ts", symbol: "item20", expectedFileHash: null, expectedFragmentHash: null });
      assert.equal(result.state, "UNVERIFIABLE");
    }
    const singleMs = performance.now() - singleStart;

    const claims: ConflictEvidenceClaim[] = Array.from({ length: 40 }, (_, index) => ({
      id: `r${index}`,
      project: "perf",
      kind: "fact",
      title: `service port ${index % 2 === 0 ? "enabled" : "disabled"}`,
      body: `The service port is ${index % 2 === 0 ? "enabled" : "disabled"} for performance measurement.`,
      status: "PROVEN",
      evidence_state: "CURRENT",
      subject: "service",
      predicate: "port",
      value: index % 2,
    }));
    const conflictStart = performance.now();
    const conflictResult = detectConflicts(claims);
    const conflictMs = performance.now() - conflictStart;
    assert.ok(conflictResult.findings.length > 0);
    assert.ok(Number.isFinite(singleMs) && Number.isFinite(conflictMs));
    console.log(JSON.stringify({
      benchmark: "evidence-freshness-conflict-v1",
      source_bytes: Buffer.byteLength(sourceText, "utf8"),
      freshness_runs: singleRuns,
      freshness_total_ms: Number(singleMs.toFixed(3)),
      freshness_mean_ms: Number((singleMs / singleRuns).toFixed(6)),
      conflict_candidates: claims.length,
      conflict_findings: conflictResult.findings.length,
      conflict_total_ms: Number(conflictMs.toFixed(3)),
    }));
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
