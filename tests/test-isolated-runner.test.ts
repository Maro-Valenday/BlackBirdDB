import assert from "node:assert/strict";
import { isAbsolute, relative, resolve, sep } from "node:path";
import test from "node:test";

test("isolated runner excludes host credentials and confines configured paths", () => {
  const root = process.env.BBDB_TEST_ROOT;
  assert.ok(root, "BBDB_TEST_ROOT must be set by the isolated runner");
  assert.equal(process.env.BBDB_HOST_PROBE_SECRET, undefined);
  assert.equal(process.env.OPENAI_API_KEY, undefined);
  assert.equal(process.env.BBDB_LIVE_MODE, undefined);
  assert.equal(process.env.NODE_OPTIONS, undefined);

  const confinedPaths = [
    "APPDATA",
    "BLACKBIRD_TEST_TMP",
    "CODEX_HOME",
    "GIT_CONFIG_GLOBAL",
    "HOME",
    "LOCALAPPDATA",
    "NPM_CONFIG_GLOBALCONFIG",
    "NPM_CONFIG_USERCONFIG",
    "TEMP",
    "TMP",
    "TMPDIR",
    "USERPROFILE",
    "XDG_CACHE_HOME",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "BBDB_WORKSPACE_TMP_ROOT",
    "BLACKBIRD_DB",
    "BLACKBIRD_BAE_DB",
    "BLACKBIRD_BAE_CAPABILITY_DB",
    "BLACKBIRD_AI_PANIC_DB",
    "BBDB_EXPERIENCE_DB",
    "BLACKBIRD_COORDINATION_DB",
    "BBDB_OBSERVABILITY_PATH",
    "BBDB_DIAGNOSTIC_ROOT",
    "BBDB_DIAGNOSTIC_EXTRA_ROOTS",
  ];

  for (const name of confinedPaths) {
    const value = process.env[name];
    assert.ok(value, `${name} must be set`);
    assert.ok(isAbsolute(value), `${name} must be absolute`);
    const relativePath = relative(resolve(root), resolve(value));
    assert.ok(
      relativePath === "" || (!relativePath.startsWith(`..${sep}`) && relativePath !== ".."),
      `${name} must resolve beneath BBDB_TEST_ROOT`,
    );
  }

  assert.equal(process.env.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(process.env.BBDB_LEGACY_SIDECAR_STORES, "false");
  assert.equal(process.env.BBDB_DIAGNOSTIC_ALLOW_DISPOSABLE_WRITES, "true");
  assert.equal(process.env.BBDB_DIAGNOSTIC_ALLOW_INJECTED_OPENERS, "true");
});
