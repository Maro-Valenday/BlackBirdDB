import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const artifactPath = join(repoRoot, "docs", "bbdb-mcp-contract.json");

test("generated MCP contract is current", () => {
  const result = spawnSync(process.execPath, ["scripts/generate-contract.ts", "--check"], {
    cwd: repoRoot,
    encoding: "utf8",
    windowsHide: true,
  });

  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /generate-contract\.ts: PASS/);
});

test("generated MCP contract records its conformance test and eleven-tool surface", () => {
  const artifact = JSON.parse(readFileSync(artifactPath, "utf8")) as {
    generated_by?: unknown;
    conformance_test?: unknown;
    vocabularies?: { tool_names?: unknown };
    storage?: {
      primary_memory_database?: unknown;
      coordination_database?: unknown;
      coordination_schema?: unknown;
      coordination_shares_primary_database?: unknown;
      coordination_migration?: unknown;
    };
  };

  assert.equal(artifact.generated_by, "scripts/generate-contract.ts");
  assert.equal(artifact.conformance_test, "tests/contract-conformance.test.ts");
  assert.deepEqual(
    {
      primary_memory_database: artifact.storage?.primary_memory_database,
      coordination_database: artifact.storage?.coordination_database,
      coordination_schema: artifact.storage?.coordination_schema,
      coordination_shares_primary_database: artifact.storage?.coordination_shares_primary_database,
      has_primary_coordination_migration: Object.hasOwn(artifact.storage ?? {}, "coordination_migration"),
    },
    {
      primary_memory_database: "BLACKBIRD_DB",
      coordination_database: "BLACKBIRD_COORDINATION_DB",
      coordination_schema: "src/core/coordination-schema.ts:ensureCoordinationControlPlaneSchema",
      coordination_shares_primary_database: false,
      has_primary_coordination_migration: false,
    },
  );
  assert.deepEqual(artifact.vocabularies?.tool_names, [
    "memory_search",
    "memory_get",
    "memory_save",
    "memory_snapshot",
    "memory_lifecycle",
    "codebase_map",
    "error_memory",
    "engineering_invariants",
    "codebase_experience",
    "ai_panic",
    "coordination",
  ]);
});
