import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  discoverNodeTests,
  exitCodeForProfile,
  formatBlockedSuites,
  planIntegration,
  repositoryRoot,
  selectProfileSuites,
  validateProfileManifest,
  type IntegrationSuite,
} from "../scripts/test-profiles.ts";

test("checked-in test profile manifest assigns every Node test file exactly once", () => {
  const manifest = JSON.parse(readFileSync(join(repositoryRoot, "tests", "test-profiles.json"), "utf8")) as {
    public: string[];
    integration: Array<{ path: string }>;
  };
  assert.deepEqual(validateProfileManifest(manifest, discoverNodeTests()), []);

  const publicPaths = new Set(manifest.public);
  const integrationPaths = new Set(manifest.integration.map((suite) => suite.path));
  for (const path of [
    "tests/automatic-context.test.ts",
    "tests/causal-investigation.test.ts",
    "tests/coordination-hook-entry-security.test.ts",
    "tests/coordination-mcp.test.ts",
    "tests/dynamic-context-activation.test.ts",
    "tests/revision-hook-integration.test.ts",
    "tests/bae-project-isolation.test.ts",
    "tests/component-registry.test.ts",
    "tests/ui-server.test.ts",
    "tests/test-profiles.test.ts",
  ]) assert.ok(publicPaths.has(path), `${path} must stay in Public`);

  for (const path of [
    "tests/memory-mcp-quality.test.ts",
    "tests/memory-selection-quality.test.ts",
    "tests/memory-token-efficiency.test.ts",
    "tests/observability.test.ts",
    "tests/coordination-identity-compat.test.ts",
    "tests/local-process-discovery.test.ts",
    "tests/sqlite-file-ownership.test.ts",
  ]) assert.ok(integrationPaths.has(path), `${path} must stay in Integration`);

  assert.ok(publicPaths.has("tests/bae-project-isolation.test.ts"));
  const baeIntegration = manifest.integration.filter((suite) => /\/bae-.*\.test\.ts$/iu.test(suite.path));
  assert.ok(baeIntegration.length > 0);
  for (const suite of baeIntegration) {
    assert.ok(suite.prerequisites.length > 0, `${suite.path} must declare why it is outside Public`);
    assert.ok(suite.prerequisites.some((prerequisite) => prerequisite.type === "file" || prerequisite.type === "command" || prerequisite.type === "platform"));
  }
});

test("profile validation rejects duplicate, unassigned, malformed, and extra paths", () => {
  const issues = validateProfileManifest({
    version: 1,
    public: ["tests/a.test.ts", "tests/a.test.ts", "tests/old.test.ts"],
    integration: [{ reason: "bad entry", prerequisites: [] }],
  }, ["tests/a.test.ts", "tests/b.test.ts"]);

  assert.ok(issues.some((issue) => issue.includes("PROFILE_MANIFEST_DUPLICATE: tests/a.test.ts")));
  assert.ok(issues.some((issue) => issue.includes("PROFILE_MANIFEST_UNASSIGNED: tests/b.test.ts")));
  assert.ok(issues.some((issue) => issue.includes("PROFILE_MANIFEST_EXTRA: tests/old.test.ts")));
  assert.ok(issues.some((issue) => issue.includes("integration[0] must be an object with a path")));
});

test("integration preflight reports each missing prerequisite and its declared reason", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-test-profile-preflight-"));
  try {
    mkdirSync(join(root, "scripts"), { recursive: true });
    writeFileSync(join(root, "scripts", "present.ts"), "", "utf8");
    const suites: IntegrationSuite[] = [
      {
        path: "tests/fixture.test.ts",
        reason: "requires host integration support",
        prerequisites: [
          { type: "file", path: "scripts/missing.ts", reason: "the optional entrypoint is not shipped in this release" },
          { type: "command", command: "git", reason: "Git is needed for repository fixture checks" },
          { type: "platform", platform: "win32", reason: "this test calls Windows Restart Manager" },
        ],
      },
      {
        path: "tests/ready.test.ts",
        reason: "no external prerequisites",
        prerequisites: [{ type: "file", path: "scripts/present.ts", reason: "fixture source" }],
      },
    ];
    const plan = planIntegration(suites, root, {
      platform: "linux",
      commandAvailable: () => false,
    });

    assert.deepEqual(plan.eligible.map((suite) => suite.path), ["tests/ready.test.ts"]);
    assert.equal(plan.blocked.length, 1);
    assert.deepEqual(plan.blocked[0]?.missing.map((item) => item.message), [
      "scripts/missing.ts — the optional entrypoint is not shipped in this release",
      "command:git — Git is needed for repository fixture checks",
      "platform:win32 — this test calls Windows Restart Manager",
    ]);
    assert.deepEqual(formatBlockedSuites(plan.blocked), [
      "[BLOCKED] tests/fixture.test.ts",
      "  missing prerequisite: scripts/missing.ts — the optional entrypoint is not shipped in this release",
      "  missing prerequisite: command:git — Git is needed for repository fixture checks",
      "  missing prerequisite: platform:win32 — this test calls Windows Restart Manager",
    ]);
    assert.deepEqual(selectProfileSuites("public", ["tests/public.test.ts"], plan), ["tests/public.test.ts"]);
    assert.deepEqual(selectProfileSuites("integration", ["tests/public.test.ts"], plan), ["tests/ready.test.ts"]);
    assert.deepEqual(selectProfileSuites("all", ["tests/public.test.ts"], plan), [
      "tests/public.test.ts",
      "tests/ready.test.ts",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a blocked suite or a failed eligible run makes the profile exit nonzero", () => {
  assert.equal(exitCodeForProfile(0, 0), 0);
  assert.equal(exitCodeForProfile(0, 1), 1);
  assert.equal(exitCodeForProfile(7, 0), 7);
  assert.equal(exitCodeForProfile(7, 2), 7);
});
