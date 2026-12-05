import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * Keep the default test command away from the checkout's primary database.
 * Child processes inherit the same temporary paths, including MCP and hook
 * probes that resolve their database from the environment.
 */
const runId = `test-${randomUUID()}`;
const root = mkdtempSync(join(tmpdir(), `blackbirddb-${runId}-`));
const canonicalRoot = realpathSync.native(root);
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
function discoverTests(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return discoverTests(path);
    return entry.isFile() && /^(?:test(?:[-_].*)?|.+(?:[-_.](?:test|spec)))\.(?:[cm]?[jt]s|tsx)$/iu.test(entry.name)
      ? [path]
      : [];
  }).sort();
}
const productionDatabasePath = resolve(repositoryRoot, "data", "blackbird.db");
const DEFAULT_TEST_CONCURRENCY = 2;
const requestedConcurrency = process.env.BBDB_TEST_CONCURRENCY?.trim();
const testConcurrency = requestedConcurrency === undefined || requestedConcurrency === ""
  ? DEFAULT_TEST_CONCURRENCY
  : (() => {
    if (!/^\d+$/u.test(requestedConcurrency)) throw new Error("BBDB_TEST_CONCURRENCY_INVALID");
    const value = Number(requestedConcurrency);
    const max = Math.min(64, Math.max(1, availableParallelism() * 2));
    if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error("BBDB_TEST_CONCURRENCY_INVALID");
    return value;
  })();
const paths = {
  appData: join(canonicalRoot, "app-data"),
  codexHome: join(canonicalRoot, "codex-home"),
  database: join(canonicalRoot, "database"),
  home: join(canonicalRoot, "home"),
  localAppData: join(canonicalRoot, "local-app-data"),
  npm: join(canonicalRoot, "npm"),
  temp: join(canonicalRoot, "temp"),
  testTmp: join(canonicalRoot, "test-tmp"),
  workspaceTmp: join(canonicalRoot, "workspace-tmp"),
};
for (const path of Object.values(paths)) mkdirSync(path, { recursive: true });
const harnessContext = {
  kind: "TEST_HARNESS" as const,
  runId,
  run_id: runId,
  origin_kind: "TEST_HARNESS" as const,
  environment_class: "TEST" as const,
  attestation_level: "HARNESS_BOUND" as const,
  attestation_method: "test-isolated-runner",
  attestation_reference: runId,
  canonical_root: canonicalRoot,
  database_identity: `TEST_HARNESS_ROOT:${canonicalRoot}`,
  database_role: "TEST_HARNESS",
  allowedRoots: [canonicalRoot],
  productionDatabasePath,
};
const platformEnv = new Set([
  "PATH", "SYSTEMROOT", "WINDIR", "PATHEXT", "COMSPEC", "PROCESSOR_ARCHITECTURE",
  "PROCESSOR_IDENTIFIER", "NUMBER_OF_PROCESSORS", "OS",
]);
const env: Record<string, string> = {};
for (const [name, value] of Object.entries(process.env)) {
  if (value !== undefined && platformEnv.has(name.toUpperCase())) env[name] = value;
}
const homeDrive = resolve(paths.home).slice(0, 2);
Object.assign(env, {
  APPDATA: paths.appData,
  BLACKBIRD_TEST_TMP: paths.testTmp,
  CODEX_HOME: paths.codexHome,
  GIT_CONFIG_GLOBAL: join(paths.home, ".gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  HOME: paths.home,
  HOMEDRIVE: homeDrive,
  HOMEPATH: resolve(paths.home).slice(2),
  LOCALAPPDATA: paths.localAppData,
  NPM_CONFIG_GLOBALCONFIG: join(paths.npm, "global.npmrc"),
  NPM_CONFIG_USERCONFIG: join(paths.npm, "user.npmrc"),
  NODE_ENV: "test",
  TEMP: paths.temp,
  TMP: paths.temp,
  TMPDIR: paths.temp,
  USERPROFILE: paths.home,
  XDG_CACHE_HOME: join(paths.home, ".cache"),
  XDG_CONFIG_HOME: join(paths.home, ".config"),
  XDG_DATA_HOME: join(paths.home, ".local", "share"),
  BBDB_WORKSPACE_TMP_ROOT: paths.workspaceTmp,
  BLACKBIRD_DB: join(paths.database, "blackbird.sqlite"),
  BLACKBIRD_BAE_DB: join(paths.database, "bae.sqlite"),
  BLACKBIRD_BAE_CAPABILITY_DB: join(paths.database, "bae-capability.sqlite"),
  BLACKBIRD_AI_PANIC_DB: join(paths.database, "ai-panic.sqlite"),
  BBDB_EXPERIENCE_DB: join(paths.database, "experience.sqlite"),
  BLACKBIRD_COORDINATION_DB: join(paths.database, "coordination.sqlite"),
  BBDB_OBSERVABILITY_PATH: join(paths.database, "observability.sqlite"),
  // Do not inherit compatibility mode from the host; it can redirect tests
  // to user-local sidecar databases outside this temporary root.
  BBDB_LEGACY_SIDECAR_STORES: "false",
  BBDB_TEST_RUN_ID: runId,
  BBDB_TEST_ROOT: canonicalRoot,
  BBDB_TEST_HARNESS_CONTEXT: JSON.stringify(harnessContext),
  BBDB_PRODUCTION_DB_PATH: productionDatabasePath,
  BBDB_DIAGNOSTIC_MODE: "true",
  BBDB_DIAGNOSTIC_ROOT: canonicalRoot,
  BBDB_DIAGNOSTIC_PRODUCTION_DB: productionDatabasePath,
  BBDB_DIAGNOSTIC_EXTRA_ROOTS: canonicalRoot,
  BBDB_DIAGNOSTIC_ALLOW_DISPOSABLE_WRITES: "true",
  BBDB_DIAGNOSTIC_ALLOW_INJECTED_OPENERS: "true",
});

try {
  const requestedTests = process.argv.slice(2);
  // Keep the default invocation below Windows' command-line length limit. Node's
  // test runner expands glob arguments itself, so one bounded pattern preserves
  // recursive discovery without materialising hundreds of absolute paths.
  const testTargets = requestedTests.length === 0
    ? [join(repositoryRoot, "tests", "**", "*.{test,spec}.{js,mjs,cjs,ts,tsx}")]
    : requestedTests;
  if (testTargets.length === 0) throw new Error("NO_TEST_FILES_DISCOVERED");
  const result = spawnSync(process.execPath, [
    ...(testConcurrency === undefined ? [] : [`--test-concurrency=${testConcurrency}`]),
    "--test",
    ...testTargets,
  ], {
    cwd: process.cwd(),
    env,
    stdio: "inherit",
  });
  if (result.error !== undefined) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(root, { recursive: true, force: true });
}
