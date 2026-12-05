import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { listTools } from "../src/mcp/tools.ts";

const ROOT = resolve(fileURLToPath(import.meta.url), "..", "..");

test("memory_search exposes an opt-in compact view without changing the default", () => {
  const search = listTools().find((tool) => tool.name === "memory_search");
  assert.ok(search !== undefined);
  const properties = search.inputSchema["properties"] as Record<string, Record<string, unknown>>;
  assert.deepEqual(properties["view"]?.["enum"], ["full", "compact"]);
  assert.equal(properties["view"]?.["default"], "full");
});

test("memory token efficiency lab runs its compact candidate on a real temporary database", () => {
  const outDir = mkdtempSync(join(tmpdir(), "bbdb-token-lab-test-"));
  try {
    execFileSync(process.execPath, ["scripts/memory-token-efficiency-lab.ts", "--view", "compact", "--out-dir", outDir], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const report = JSON.parse(readFileSync(join(outDir, "latest.json"), "utf8")) as {
      status: string;
      metrics: { scenario_count: number; pass_count: number; total_mcp_calls: number; total_context_tokens_estimate: number };
      parameters: { search_view: string };
    };
    assert.equal(report.status, "PASS");
    assert.equal(report.metrics.scenario_count, 10);
    assert.equal(report.metrics.pass_count, 10);
    assert.equal(report.metrics.total_mcp_calls, 17);
    assert.equal(report.parameters.search_view, "compact");
    assert.ok(report.metrics.total_context_tokens_estimate > 0);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});
