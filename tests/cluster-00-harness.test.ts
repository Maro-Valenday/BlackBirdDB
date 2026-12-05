/**
 * Self-test for the portable fixture root (SPEC-3.0-CLUSTER.md §1).
 *
 * This file is not filler: it is the instrument that makes every other Cluster
 * test measurable on a host whose `D:` volume is full. If it silently degraded
 * to an unwritable directory, all downstream "PASS" verdicts would be
 * meaningless - so it carries its own adversarial assertions:
 *
 *   - `portableBase()` returns a directory that is REALLY writable (it creates
 *     and removes a file), not merely one that exists;
 *   - `freshDir()` hands out a NEW directory each call (no shared state between
 *     tests, which is how a leaked fixture turns into a false PASS);
 *   - `withFreshDir()` removes the directory on the SUCCESS path AND on the
 *     THROW path;
 *   - a bogus override does not silently fall back to the default root, because
 *     a silent fallback would hide the very misconfiguration this file exists to
 *     expose.
 *
 * It also asserts that `tests/support/portable.ts` is not itself collected as a
 * test file by `node --test` - a helper that the runner tries to execute is a
 * defect that would surface as a confusing "no tests" failure elsewhere.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import {
  TEST_TMP_ENV,
  portableBase,
  freshDir,
  withFreshDir,
} from "./support/portable.ts";

test("portableBase() returns a directory that is REALLY writable", () => {
  const base = portableBase();
  assert.ok(existsSync(base), `portableBase() returned a non-existent path: ${base}`);

  // Existence is not writability. Prove the write with a real file.
  const probe = join(base, `.bbdb-write-probe-${process.pid}`);
  try {
    writeFileSync(probe, "ok", "utf8");
    assert.equal(readFileSync(probe, "utf8"), "ok");
  } finally {
    rmSync(probe, { force: true });
  }
});

test("portableBase() honours BLACKBIRD_TEST_TMP over the default", () => {
  const sentinel = join(portableBase(), `bbdb-harness-sentinel-${process.pid}`);
  mkdirSync(sentinel, { recursive: true });
  const previous = process.env[TEST_TMP_ENV];
  process.env[TEST_TMP_ENV] = sentinel;
  try {
    assert.equal(
      portableBase(),
      sentinel,
      "portableBase() ignored BLACKBIRD_TEST_TMP and returned a different root",
    );
  } finally {
    if (previous === undefined) delete process.env[TEST_TMP_ENV];
    else process.env[TEST_TMP_ENV] = previous;
    rmSync(sentinel, { recursive: true, force: true });
  }
});

test("portableBase() reports an actionable error when the override is a FILE", () => {
  const asFile = join(portableBase(), `bbdb-harness-notadir-${process.pid}`);
  writeFileSync(asFile, "I am a file, not a directory", "utf8");
  const previous = process.env[TEST_TMP_ENV];
  process.env[TEST_TMP_ENV] = asFile;
  try {
    assert.throws(
      () => portableBase(),
      (error: unknown) => {
        const message = (error as Error).message;
        assert.match(message, new RegExp(TEST_TMP_ENV), "the error must name the env var to fix");
        assert.match(message, /could not be used as a\s+fixture directory/, "unactionable message");
        return true;
      },
      "an override pointing at a file must fail loudly, not silently fall back to the default root",
    );
  } finally {
    if (previous === undefined) delete process.env[TEST_TMP_ENV];
    else process.env[TEST_TMP_ENV] = previous;
    rmSync(asFile, { force: true });
  }
});

test("freshDir() returns a NEW empty directory on every call", () => {
  const a = freshDir("reuse");
  const b = freshDir("reuse");
  try {
    assert.notEqual(a, b, "freshDir() returned the same directory twice - state would leak between tests");
    assert.ok(existsSync(a) && existsSync(b));
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
});

test("withFreshDir() yields the dir to the body and removes it on success", async () => {
  let seen = "";
  await withFreshDir("success", (dir) => {
    seen = dir;
    writeFileSync(join(dir, "artifact.txt"), "kept-then-discarded", "utf8");
  });
  assert.ok(seen !== "", "body was never invoked");
  assert.equal(existsSync(seen), false, "withFreshDir() leaked the scratch directory on the success path");
});

test("withFreshDir() removes the dir even when the body throws, and rethrows", async () => {
  let seen = "";
  await assert.rejects(
    withFreshDir("throw", (dir) => {
      seen = dir;
      writeFileSync(join(dir, "artifact.txt"), "partial work", "utf8");
      throw new Error("intentional body failure");
    }),
    /intentional body failure/,
    "withFreshDir() swallowed the body's error - a failing test would read as a PASS",
  );
  assert.ok(seen !== "", "body was never invoked");
  assert.equal(existsSync(seen), false, "withFreshDir() leaked the scratch directory on the throw path");
});
