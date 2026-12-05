import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { openAiPanicStore } from "../src/core/ai-panic.ts";
import { openCoordinationPlaneStore } from "../src/core/coordination-plane-store.ts";
import { openBaeStore } from "../src/core/autonomous-engineer.ts";
import { openExperienceStore } from "../src/core/experience.ts";
import { BlackBirdError, openStore, type TestHarnessContext } from "../src/core/store.ts";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const productionPath = resolve(repositoryRoot, "data", "blackbird.db");
const testWorkerEnv = { NODE_TEST_CONTEXT: "child-v8" };

test("direct node test workers refuse the production database before opening it", () => {
  assert.throws(
    () => openStore({ path: productionPath, env: testWorkerEnv }),
    (error: unknown) => error instanceof BlackBirdError && error.code === "TEST_DATABASE_PATH_FORBIDDEN",
  );

  assert.throws(
    () => openStore({ path: productionPath, env: { BLACKBIRD_DB: productionPath } }),
    (error: unknown) => error instanceof BlackBirdError && error.code === "TEST_DATABASE_PATH_FORBIDDEN",
  );
});

test("the default production path is refused and isolated fixture paths remain usable", () => {
  assert.throws(
    () => openStore({ cwd: repositoryRoot, env: testWorkerEnv }),
    (error: unknown) => error instanceof BlackBirdError && error.code === "TEST_DATABASE_PATH_FORBIDDEN",
  );

  const directory = mkdtempSync(join(tmpdir(), "bbdb-store-guard-"));
  try {
    const isolatedPath = join(directory, "fixture.db");
    const isolated = openStore({ path: isolatedPath, env: testWorkerEnv, schemaCheck: "skip" });
    isolated.close();
    assert.equal(existsSync(isolatedPath), true);

    const partialEnvTarget = join(directory, "coordination.sqlite");
    const partialEnv = { NODE_TEST_CONTEXT: "child-v8", BLACKBIRD_DB: isolatedPath };
    const partialEnvStore = openStore({ path: partialEnvTarget, env: partialEnv, schemaCheck: "skip" });
    partialEnvStore.close();
    assert.equal(existsSync(partialEnvTarget), true);

    const nonTestLike = openStore({
      path: join(directory, "data", "blackbird.db"),
      env: {},
      schemaCheck: "skip",
    });
    nonTestLike.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("unified AI Panic and Experience openers refuse the production path in test workers", () => {
  const env = { BLACKBIRD_DB: productionPath };
  assert.throws(
    () => openAiPanicStore({ path: productionPath, env, cwd: repositoryRoot, allowPrimary: true }),
    (error: unknown) => error instanceof BlackBirdError && error.code === "TEST_DATABASE_PATH_FORBIDDEN",
  );
  assert.throws(
    () => openExperienceStore({ path: productionPath, env, cwd: repositoryRoot, allowPrimary: true }),
    (error: unknown) => error instanceof BlackBirdError && error.code === "TEST_DATABASE_PATH_FORBIDDEN",
  );
});

test("BAE and coordination plane openers refuse the production path before SQLite open", () => {
  assert.throws(
    () => openBaeStore({
      path: productionPath,
      env: { BLACKBIRD_DB: productionPath, NODE_TEST_CONTEXT: "child-v8" },
      cwd: repositoryRoot,
      allowPrimary: true,
    }),
    (error: unknown) => error instanceof BlackBirdError && error.code === "TEST_DATABASE_PATH_FORBIDDEN",
  );

  const separatePrimary = join(tmpdir(), "bbdb-test-primary-do-not-open.sqlite");
  assert.throws(
    () => openCoordinationPlaneStore({
      env: {
        BLACKBIRD_DB: separatePrimary,
        BLACKBIRD_COORDINATION_DB: productionPath,
        NODE_TEST_CONTEXT: "child-v8",
      },
      cwd: repositoryRoot,
    }),
    (error: unknown) => error instanceof BlackBirdError && error.code === "TEST_DATABASE_PATH_FORBIDDEN",
  );
});

test("the guard remains fail-closed when a test passes a partial environment", () => {
  assert.throws(
    () => openStore({ path: productionPath, env: { BLACKBIRD_DB: productionPath } }),
    (error: unknown) => error instanceof BlackBirdError && error.code === "TEST_DATABASE_PATH_FORBIDDEN",
  );
});

test("typed test harness context rejects production and accepts only isolated roots", () => {
  const directory = mkdtempSync(join(tmpdir(), "bbdb-harness-context-"));
  const context: TestHarnessContext = {
    kind: "TEST_HARNESS",
    run_id: "run-context-1",
    origin_kind: "TEST_HARNESS",
    environment_class: "TEST",
    attestation_level: "HARNESS_BOUND",
    attestation_method: "unit-test",
    attestation_reference: "run-context-1",
    canonical_root: directory,
    database_identity: `TEST_HARNESS_ROOT:${directory}`,
    database_role: "TEST_HARNESS",
    allowedRoots: [directory],
    productionDatabasePath: productionPath,
  };
  try {
    assert.throws(
      () => openStore({ path: productionPath, env: {}, testHarnessContext: context }),
      (error: unknown) => error instanceof BlackBirdError && error.code === "TEST_DATABASE_PATH_FORBIDDEN",
    );
    const isolatedPath = join(directory, "isolated.db");
    const isolated = openStore({ path: isolatedPath, env: {}, testHarnessContext: context, schemaCheck: "skip" });
    isolated.close();
    assert.equal(existsSync(isolatedPath), true);
    assert.throws(
      () => openStore({ path: join(dirname(directory), "outside.db"), env: {}, testHarnessContext: context, schemaCheck: "skip" }),
      (error: unknown) => error instanceof BlackBirdError && error.code === "TEST_DATABASE_PATH_UNVERIFIED",
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("test harness accepts the repository .tmp fixture root", () => {
  const fixtureParent = resolve(repositoryRoot, ".tmp");
  const parentExisted = existsSync(fixtureParent);
  mkdirSync(fixtureParent, { recursive: true });
  const fixtureRoot = mkdtempSync(join(fixtureParent, "bbdb-store-guard-"));
  const context: TestHarnessContext = {
    kind: "TEST_HARNESS",
    run_id: "run-repo-tmp",
    origin_kind: "TEST_HARNESS",
    environment_class: "TEST",
    attestation_level: "HARNESS_BOUND",
    attestation_method: "unit-test",
    attestation_reference: "run-repo-tmp",
    canonical_root: fixtureRoot,
    database_identity: `TEST_HARNESS_ROOT:${fixtureRoot}`,
    database_role: "TEST_HARNESS",
    allowedRoots: [resolve(repositoryRoot, ".tmp")],
    productionDatabasePath: productionPath,
  };
  try {
    const store = openStore({ path: join(fixtureRoot, "fixture.db"), env: {}, testHarnessContext: context, schemaCheck: "skip" });
    store.close();
    assert.equal(existsSync(join(fixtureRoot, "fixture.db")), true);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
    if (!parentExisted) {
      try { rmdirSync(fixtureParent); } catch { /* Keep concurrent test artifacts. */ }
    }
  }
});

test("malformed harness context fails before SQLite open", () => {
  assert.throws(
    () => openStore({ path: join(tmpdir(), "bbdb-malformed-context.db"), env: { BBDB_TEST_HARNESS_CONTEXT: "{}" }, schemaCheck: "skip" }),
    (error: unknown) => error instanceof BlackBirdError && error.code === "TEST_HARNESS_CONTEXT_INVALID",
  );
});
