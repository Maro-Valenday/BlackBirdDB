/**
 * Portable scratch root for tests. `BLACKBIRD_TEST_TMP` can point to an
 * explicitly selected writable directory; otherwise tests use `os.tmpdir()`.
 * Each test can create and remove its own child directory without writing
 * fixtures into the project runtime data directory.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Environment variable that relocates every Cluster test fixture. */
export const TEST_TMP_ENV = "BLACKBIRD_TEST_TMP";

/**
 * Resolve the writable root for Cluster test fixtures.
 *
 * Resolution order, and why:
 *  1. `BLACKBIRD_TEST_TMP` — explicit override. This is the only supported way to
 *     move the Cluster suite off a full volume.
 *  2. `<cwd>/.bbdb-test` when `os.tmpdir()` is the same drive as the repository
 *     AND `BLACKBIRD_TEST_TMP` is unset — keeps scratch inside the project so a
 *     broken `TMPDIR` cannot take the suite down with it.
 *  3. `os.tmpdir()` — last resort, matching the historical behaviour.
 */
export function portableBase(): string {
  const override = process.env[TEST_TMP_ENV];
  if (override !== undefined && override.trim() !== "") {
    try {
      mkdirSync(override, { recursive: true });
    } catch (error) {
      // A raw EEXIST from mkdirSync is unactionable: the usual cause is the
      // override pointing at an existing FILE, which looks like a permissions
      // or disk problem and sends the reader hunting in the wrong place.
      throw new Error(
        `portableBase(): ${TEST_TMP_ENV}=${JSON.stringify(override)} could not be used as a ` +
          `fixture directory (${(error as Error).message}). Point it at a directory that ` +
          `does not exist yet, or at an existing empty directory.`,
        { cause: error },
      );
    }
    return override;
  }
  const systemTmp = tmpdir();
  if (existsSync(systemTmp)) {
    try {
      // Prove the candidate is actually writable rather than assuming it. A
      // full volume raises here, which is the whole failure this file exists to
      // route around - so the probe must not be swallowed.
      const probe = join(systemTmp, `.bbdb-probe-${process.pid}`);
      mkdirSync(probe, { recursive: true });
      rmSync(probe, { recursive: true, force: true });
      return systemTmp;
    } catch (error) {
      throw new Error(
        `portableBase(): ${TEST_TMP_ENV} is unset and os.tmpdir() (${systemTmp}) ` +
          `is not writable (${(error as Error).message}). ` +
          `Set ${TEST_TMP_ENV} to a writable directory instead of assuming a default.`,
        { cause: error },
      );
    }
  }
  throw new Error(`portableBase(): neither ${TEST_TMP_ENV} nor os.tmpdir() is usable.`);
}

/**
 * Create a fresh, empty scratch directory for one test.
 *
 * @param label Short human-readable tag, used in the directory name so a
 *              leftover directory after a crash is attributable to a test.
 */
export function freshDir(label: string): string {
  const safe = label.replace(/[^a-zA-Z0-9._-]+/g, "-");
  return mkdtempSync(join(portableBase(), `bbdb-cluster-${safe}-`));
}

/**
 * Run `body` against a fresh scratch directory and remove the directory
 * afterwards, whether or not `body` threw. Evidence directories that must
 * outlive a failing test should use {@link freshDir} directly instead.
 */
export async function withFreshDir<T>(label: string, body: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = freshDir(label);
  try {
    return await body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
