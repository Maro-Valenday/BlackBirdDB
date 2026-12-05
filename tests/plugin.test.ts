/**
 * Auto-snapshot plugin tests (SPEC.md §8).
 *
 * ## What is MEASURED here vs what is asserted here
 *
 * The trigger names, the `data` (not `properties`) envelope, the split of tool
 * identity across `session.tool.input.started` / `session.tool.called`, the
 * host-wide stream and the "a non-zero exit arrives as `session.tool.success`
 * with `metadata.exit`" trap were all measured against real OpenCode v2.0.22
 * sessions. This file encodes those MEASURED facts as the stimuli and asserts
 * the behaviour the plugin is supposed to have about them. Documentation claims
 * are never used as stimuli.
 *
 * ## No timers, guaranteed termination
 *
 * The plugin owns no timers: it takes an injected `now` and exposes an explicit
 * `flush()`. Every test here uses a counter clock and awaits `flush()` after
 * every single event, so the process cannot hang and nothing is left pending.
 * `dispose()` is always called in `t.after`, which closes the SQLite handle, so
 * no file lock and no stray process survives a run.
 *
 * ## Row counts come from the FILE
 *
 * Dedup claims, "nothing was written" claims and stored-field claims are read
 * back by opening the SQLite file read-only AFTER the plugin's handle is closed.
 * A return value that merely claims `created:false` or `skipped:"no-project"`
 * can never make one of these tests pass on its own.
 *
 * ## Every refusal has a positive twin
 *
 * Each test that proves the plugin refuses something is paired with one that
 * proves the accepted case reaches the database, so a suite that refuses
 * everything would be visibly red rather than quietly green.
 *
 * ## The plugin module is loaded dynamically, on purpose
 *
 * `../src/plugin/index.ts` is imported inside the tests rather than at the top
 * of the file. A module that cannot even be parsed would otherwise take the
 * whole file down before a single test name is printed, which destroys the
 * evidence: with a dynamic import the configuration-layer tests still report
 * individually, and a load failure is attributed to the plugin tests that need
 * it, with the parser's own message. `config.ts` is a static import because it
 * is the layer that must work for those tests to mean anything.
 */

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { BlackBirdError } from "../src/core/store.ts";
import { openMigratedStore } from "./support/migrated-store.ts";
import { portableBase } from "./support/portable.ts";
import { buildSnapshotDocument, createSnapshot } from "../src/core/snapshot.ts";
import {
  DEFAULT_COMPACTED_EVENTS,
  DEFAULT_IDLE_EVENTS,
  DEFAULT_READ_ONLY_TOOLS,
  DEFAULT_SIGNIFICANT_OPS_TRIGGER,
  DEFAULT_STEP_EVENTS,
  DEFAULT_TOOL_EVENTS,
  PROJECT_ENV_VAR,
  TRIGGER_ENV_VAR,
  resolveConfig,
  type PluginConfig,
  type PluginConfigOverrides,
} from "../src/plugin/config.ts";

// Type-only: erased at load, so these never pull the module in at runtime.
import type { SnapshotObserver } from "../src/plugin/index.ts";

// ---------------------------------------------------------------------------
// module loading
// ---------------------------------------------------------------------------

type PluginModule = typeof import("../src/plugin/index.ts");

let pluginModule: Promise<PluginModule> | undefined;

/** Memoised so a parse failure is attempted once and attributed to every test. */
function loadPlugin(): Promise<PluginModule> {
  pluginModule ??= import("../src/plugin/index.ts");
  return pluginModule;
}

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

const TEMP_BASE = portableBase();
const SESSION_ID = "ses_plugin_fixture";
const PROJECT = "plugin-fixture";
const FOREIGN_DIR = "D:\\workspace-fixtures\\some-other-project";
const T0 = Date.UTC(2026, 9, 2, 9, 0, 0);
const T0_ISO = "2026-10-02T09:00:00.000Z";
const ONE_HOUR_MS = 3_600_000;

interface EventOptions {
  directory?: string;
  created?: number;
  omitLocation?: boolean;
}

interface ToolOutcome {
  type?: string;
  metadata?: Record<string, unknown>;
  content?: string;
  error?: string;
  created?: number;
  directory?: string;
  callId?: string;
  sessionId?: string;
}

interface Harness {
  readonly mod: PluginModule;
  readonly dir: string;
  readonly path: string;
  readonly logs: string[];
  readonly clock: { now(): Date; advance(ms: number): void };
  config(overrides?: PluginConfigOverrides): PluginConfig;
  observer(overrides?: PluginConfigOverrides): Promise<SnapshotObserver>;
  ev(type: string, data: Record<string, unknown>, opts?: EventOptions): Record<string, unknown>;
  toolCall(name: string, input: Record<string, unknown>, outcome?: ToolOutcome): Array<Record<string, unknown>>;
  drive(observer: SnapshotObserver, events: Array<Record<string, unknown>>): Promise<void>;
  feed(observer: SnapshotObserver, events: Array<Record<string, unknown>>): void;
  dbExists(): boolean;
  /**
   * Put this fixture's database at the CURRENT schema, explicitly.
   *
   * Needed by the two tests that drive the real `plugin.setup()` entry point.
   * `setup()` constructs its own `SnapshotObserver` internally and offers no
   * `openStoreFn` seam, so it necessarily reaches `openStore()`, which refuses
   * rather than migrating. Making the schema current up front is the honest way
   * to say "this test is about project naming, not about migration".
   *
   * Deliberately NOT done inside `harness()`: eleven assertions in this file
   * require the database file not to exist until a snapshot is actually written.
   * Seeding eagerly would destroy all eleven.
   */
  seedSchema(): void;
  rows(sql?: string): Array<Record<string, unknown>>;
  snapshotRows(): Array<Record<string, unknown>>;
  snapshotCount(): number;
  storedDocument(index?: number): Record<string, unknown>;
}

async function harness(t: TestContext, label: string): Promise<Harness> {
  const mod = await loadPlugin();
  const dir = mkdtempSync(join(TEMP_BASE, `bbdb-plugin-${label}-`));
  const path = join(dir, "blackbird.db");
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const logs: string[] = [];
  const observers: SnapshotObserver[] = [];
  let clockMs = T0;
  let seq = 0;
  let callSeq = 0;

  // One hook that closes every handle this harness created BEFORE removing the
  // directory. On Windows an open SQLite handle makes rmSync fail with EPERM,
  // and a leaked handle would outlive the test file.
  t.after(() => {
    for (const obs of observers) {
      try {
        obs.dispose();
      } catch {
        /* disposal must not mask a test result */
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const clock = {
    now: (): Date => new Date(clockMs),
    advance(ms: number): void {
      clockMs += ms;
    },
  };

  /**
   * `debounceMs: 0` by default so no counting test is confounded by debouncing;
   * the debounce rule has a test of its own that turns it back on.
   */
  const config = (overrides: PluginConfigOverrides = {}): PluginConfig =>
    resolveConfig({ options: { project: PROJECT, dbPath: path, debounceMs: 0, ...overrides }, env: {} });

  const observer = async (overrides: PluginConfigOverrides = {}): Promise<SnapshotObserver> => {
    const obs = new mod.SnapshotObserver({
      config: config(overrides),
      cwd: dir,
      now: clock.now,
      log: (line: string): void => void logs.push(line),
      env: {},
      // WHY THIS IS HERE, AND WHY IT DOES NOT WEAKEN THE LAZINESS TESTS.
      //
      // `SnapshotObserver` used to reach `openStore()`, which migrated whatever
      // file it opened. That capability is gone: ordinary runtime now only
      // CHECKS the schema and refuses. So an observer pointed at a fresh fixture
      // path can no longer make itself writable, and 23 tests in this file were
      // failing with "no such table: records" - the plugin correctly refused,
      // wrote nothing, and the reader then opened an empty file.
      //
      // `openStoreFn` is the seam the plugin already provides for exactly this
      // ("Bypasses `openStore`; the tests supply their own handle",
      // src/plugin/index.ts:239). Supplying it here makes the CURRENT schema an
      // explicit precondition of the fixture instead of a side effect of the
      // code under test.
      //
      // It does NOT pre-create the database. `ensureStore()` is still lazy
      // behind its own `storeAttempted` guard (src/plugin/index.ts:457), so this
      // opener is only ever reached when a snapshot is actually being written.
      // All eleven `assert.equal(h.dbExists(), false, ...)` assertions in this
      // file - "the store must never even be opened", "the store is opened
      // lazily", "the store is never opened when the trigger is gated off" -
      // therefore still hold, and still mean what they meant.
      openStoreFn: (p: string) => openMigratedStore({ path: p }),
    });
    observers.push(obs);
    return obs;
  };

  const ev = (
    type: string,
    data: Record<string, unknown>,
    opts: EventOptions = {},
  ): Record<string, unknown> => {
    seq += 1;
    const event: Record<string, unknown> = {
      id: `evt_${seq}`,
      created: opts.created ?? clockMs,
      type,
      data,
    };
    if (opts.omitLocation !== true) event.location = { directory: opts.directory ?? dir };
    return event;
  };

  /** The real three-event shape of one tool call, joined by `data.id`. */
  const toolCall = (
    name: string,
    input: Record<string, unknown>,
    outcome: ToolOutcome = {},
  ): Array<Record<string, unknown>> => {
    callSeq += 1;
    const id = outcome.callId ?? `call_${callSeq}`;
    const session = outcome.sessionId ?? SESSION_ID;
    const created = outcome.created ?? clockMs;
    const shared = { created, directory: outcome.directory };
    const resultType = outcome.type ?? "session.tool.success";
    const resultData: Record<string, unknown> = { id, sessionID: session };
    if (outcome.metadata !== undefined) resultData.metadata = outcome.metadata;
    if (outcome.content !== undefined) resultData.content = outcome.content;
    if (outcome.error !== undefined) resultData.error = outcome.error;
    return [
      ev("session.tool.input.started", { id, sessionID: session, name }, shared),
      ev("session.tool.called", { id, sessionID: session, input }, shared),
      ev(resultType, resultData, shared),
    ];
  };

  const feed = (obs: SnapshotObserver, events: Array<Record<string, unknown>>): void => {
    for (const event of events) obs.handleEvent(event);
  };

  /** One event, then drain: the cadence the real event stream produces. */
  const drive = async (obs: SnapshotObserver, events: Array<Record<string, unknown>>): Promise<void> => {
    for (const event of events) {
      obs.handleEvent(event);
      await obs.flush();
    }
  };

  const dbExists = (): boolean => existsSync(path);

  const seedSchema = (): void => {
    openMigratedStore({ path }).close();
  };

  const rows = (sql = "SELECT id, kind, project, session_id, status, body, content_hash, created_at FROM records"): Array<Record<string, unknown>> => {
    if (!dbExists()) return [];
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      return db.prepare(sql).all() as Array<Record<string, unknown>>;
    } finally {
      db.close();
    }
  };

  const snapshotRows = (): Array<Record<string, unknown>> =>
    rows("SELECT id, project, session_id, status, body, content_hash, created_at FROM records WHERE kind = 'snapshot' ORDER BY created_at, id");

  const snapshotCount = (): number => Number(rows("SELECT count(*) AS c FROM records")[0]?.["c"] ?? 0);

  const storedDocument = (index = 0): Record<string, unknown> => {
    const row = snapshotRows()[index];
    assert.ok(row !== undefined, `expected a snapshot row at index ${index}`);
    return JSON.parse(String(row!["body"])) as Record<string, unknown>;
  };

  return {
    mod,
    dir,
    path,
    logs,
    clock,
    config,
    observer,
    ev,
    toolCall,
    drive,
    feed,
    dbExists,
    seedSchema,
    rows,
    snapshotRows,
    snapshotCount,
    storedDocument,
  };
}

/** Snapshot attempts that were neither skipped nor refused, by trigger name. */
function triggersOf(observer: SnapshotObserver): string[] {
  return observer.attempts.map((attempt) => attempt.trigger);
}

function countTrigger(observer: SnapshotObserver, trigger: string): number {
  return observer.attempts.filter((attempt) => attempt.trigger === trigger).length;
}

// ---------------------------------------------------------------------------
// A. Configuration: the MEASURED trigger names, not the documented ones
// ---------------------------------------------------------------------------

test("resolveConfig() leaves project null rather than inventing one, because project is REQUIRED with no default", () => {
  const config = resolveConfig({ options: {}, env: {} });
  assert.equal(config.project, null);
  assert.notEqual(config.project, "unknown", "the folder name and a constant are both forbidden defaults");
});

test("resolveConfig() accepts a project from an explicit option or from BLACKBIRD_PROJECT, and the option wins", () => {
  const fromOption = resolveConfig({ options: { project: "from-option" }, env: {} });
  const fromEnv = resolveConfig({ options: {}, env: { [PROJECT_ENV_VAR]: "from-env" } });
  const both = resolveConfig({ options: { project: "from-option" }, env: { [PROJECT_ENV_VAR]: "from-env" } });
  assert.equal(fromOption.project, "from-option");
  assert.equal(fromEnv.project, "from-env");
  assert.equal(both.project, "from-option");
  assert.match(fromOption.project ?? "", /^\S+$/);
});

test("resolveConfig() keeps host-controlled memory runtime adapters OFF unless explicitly enabled", () => {
  const defaults = resolveConfig({ options: {}, env: {} });
  assert.equal(defaults.memoryRuntime, false);
  assert.equal(defaults.memoryRuntimeCodex, false);
  assert.equal(defaults.memoryRuntimeOpenCode, false);
  const enabled = resolveConfig({ env: {
    BBDB_MEMORY_RUNTIME: "on",
    BBDB_MEMORY_RUNTIME_CODEX: "true",
    BBDB_MEMORY_RUNTIME_OPENCODE: "1",
  } });
  assert.equal(enabled.memoryRuntime, true);
  assert.equal(enabled.memoryRuntimeCodex, true);
  assert.equal(enabled.memoryRuntimeOpenCode, true);
});

test("resolveConfig() defaults the idle trigger to the MEASURED session.execution.succeeded, not only to the never-delivered session.idle", () => {
  const config = resolveConfig({ options: {}, env: {} });
  assert.deepEqual([...config.idleEvents], [...DEFAULT_IDLE_EVENTS]);
  assert.ok(config.idleEvents.includes("session.execution.succeeded"), "the name the probe actually saw must be wired");
  assert.notDeepEqual(
    [...config.idleEvents],
    ["session.idle"],
    "a trigger set of only the undelivered name would silently lose every idle-time snapshot",
  );
});

test("resolveConfig() listens for a non-zero shell exit by defaulting tool triggers to BOTH session.tool.success and session.tool.failed", () => {
  const config = resolveConfig({ options: {}, env: {} });
  assert.deepEqual([...config.toolEvents], [...DEFAULT_TOOL_EVENTS]);
  assert.ok(config.toolEvents.includes("session.tool.success"), "a failing command arrives as success with metadata.exit");
  assert.ok(config.toolEvents.includes("session.tool.failed"), "tool ERRORS still arrive as .failed");
});

test("resolveConfig() classifies exactly read/grep/glob/list/search as read-only and lower-cases the names", () => {
  const config = resolveConfig({ options: {}, env: {} });
  assert.deepEqual([...config.readOnlyTools], [...DEFAULT_READ_ONLY_TOOLS]);
  assert.equal(config.readOnlyTools.includes("write"), false, "anything not listed counts as significant");
  assert.equal(config.readOnlyTools.includes("bash"), false);
  const upper = resolveConfig({ options: { readOnlyTools: ["READ", "Glob"] }, env: {} });
  assert.deepEqual([...upper.readOnlyTools], ["read", "glob"], "names arrive from the host in any case");
});

test("resolveConfig() leaves onStep FALSE by default and still wires session.step.ended, because the event fires once per assistant step", () => {
  const config = resolveConfig({ options: {}, env: {} });
  assert.equal(config.onStep, false);
  assert.deepEqual([...config.stepEvents], [...DEFAULT_STEP_EVENTS]);
  assert.ok(config.stepEvents.includes("session.step.ended"), "the name is known, it is simply not a default trigger");
  const on = resolveConfig({ options: { onStep: true }, env: {} });
  assert.equal(on.onStep, true, "the twin: an explicit option does turn it on");
});

test("resolveConfig() keeps the compacted triggers tolerant of session.compacted and session.compaction.ended", () => {
  const config = resolveConfig({ options: {}, env: {} });
  assert.deepEqual([...config.compactedEvents], [...DEFAULT_COMPACTED_EVENTS]);
  assert.ok(config.compactedEvents.includes("session.compacted"));
  assert.ok(config.compactedEvents.includes("session.compaction.ended"));
});

test("resolveConfig() takes the N-operations threshold from BLACKBIRD_SNAPSHOT_EVERY_N when no option is given, and the option wins", () => {
  const fallback = resolveConfig({ options: {}, env: {} });
  assert.equal(fallback.significantOps, DEFAULT_SIGNIFICANT_OPS_TRIGGER);
  const fromEnv = resolveConfig({ options: {}, env: { [TRIGGER_ENV_VAR]: "7" } });
  assert.equal(fromEnv.significantOps, 7);
  const both = resolveConfig({ options: { significantOps: 3 }, env: { [TRIGGER_ENV_VAR]: "7" } });
  assert.equal(both.significantOps, 3);
});

test("resolveConfig() clamps a zero or negative significantOps to 0 (disabled) instead of one that snapshots per operation", () => {
  assert.equal(resolveConfig({ options: { significantOps: 0 }, env: {} }).significantOps, 0);
  assert.equal(resolveConfig({ options: { significantOps: -5 }, env: {} }).significantOps, 0);
  assert.equal(resolveConfig({ options: { significantOps: 2.9 }, env: {} }).significantOps, 2);
});

// ---------------------------------------------------------------------------
// B. Directory filtering: the stream is HOST-WIDE
// ---------------------------------------------------------------------------

test("an event whose location.directory belongs to another project is dropped before any snapshot attempt, and creates no database file", async (t) => {
  const h = await harness(t, "foreign");
  const observer = await h.observer();
  t.after(() => observer.dispose());

  await h.drive(observer, [
    ...h.toolCall("bash", { command: "rm -rf /" }, { metadata: { exit: 0 }, directory: FOREIGN_DIR }),
    h.ev("session.execution.succeeded", { sessionID: SESSION_ID }, { directory: FOREIGN_DIR }),
  ]);

  assert.equal(observer.attempts.length, 0, "a foreign-directory event must not even be counted as an attempt");
  assert.equal(h.dbExists(), false, "the store must never even be opened for another project");
  assert.deepEqual(triggersOf(observer), []);
});

test("the same two events carrying THIS project's location.directory are accepted and write exactly one row", async (t) => {
  const h = await harness(t, "own-dir");
  const observer = await h.observer({ significantOps: 1 });
  t.after(() => observer.dispose());

  await h.drive(observer, h.toolCall("bash", { command: "ls" }, { metadata: { exit: 0 } }));
  await h.drive(observer, [h.ev("session.execution.succeeded", { sessionID: SESSION_ID })]);

  observer.dispose();
  assert.deepEqual(triggersOf(observer), ["significant-ops", "idle"], "both of our own events were processed");
  assert.equal(
    h.snapshotCount(),
    2,
    "two triggers, two rows: the second document's current_state records 0 operations since the previous snapshot, which is different content",
  );
  assert.equal(h.snapshotRows()[0]!["project"], PROJECT);
});

test("a directory that differs from ours only by letter case and a trailing separator is still this project", async (t) => {
  const h = await harness(t, "dir-normalised");
  const observer = await h.observer();
  t.after(() => observer.dispose());

  await h.drive(observer, [h.ev("session.execution.succeeded", { sessionID: SESSION_ID }, { directory: `${h.dir.toUpperCase()}\\` })]);

  observer.dispose();
  assert.equal(h.snapshotCount(), 1, "Windows paths are case-insensitive and OpenCode emits a trailing separator");
});

test("the directory filter cannot separate two agents sharing this directory: a foreign session id in OUR directory is still accepted", async (t) => {
  const h = await harness(t, "dir-boundary");
  const observer = await h.observer();
  t.after(() => observer.dispose());

  await h.drive(observer, [
    h.ev("session.execution.succeeded", { sessionID: "ses_belonging_to_another_agent" }),
  ]);

  observer.dispose();
  assert.equal(h.snapshotCount(), 1);
  assert.equal(
    h.snapshotRows()[0]!["session_id"],
    "ses_belonging_to_another_agent",
    "documented boundary: the measured filter is directory-scoped, and the v2 envelope offers nothing better to filter on",
  );
});

// ---------------------------------------------------------------------------
// C. Read-only tools are not significant operations
// ---------------------------------------------------------------------------

test("a read-only tool call is not a significant operation: with the threshold at 1 it produces no attempt and no database file", async (t) => {
  const h = await harness(t, "readonly");
  const observer = await h.observer({ significantOps: 1 });
  t.after(() => observer.dispose());

  await h.drive(observer, [
    ...h.toolCall("read", { filePath: "README.md" }),
    ...h.toolCall("grep", { pattern: "todo" }),
    ...h.toolCall("glob", { pattern: "**/*.ts" }),
    ...h.toolCall("list", { path: "src" }),
    ...h.toolCall("search", { query: "snapshot" }),
  ]);

  assert.equal(countTrigger(observer, "significant-ops"), 0, "five read-only calls are not one significant operation");
  assert.equal(h.dbExists(), false, "no snapshot was even attempted");
});

test("a write tool call IS a significant operation: with the threshold at 1 it produces exactly one attempt and one row listing the file", async (t) => {
  const h = await harness(t, "write");
  const observer = await h.observer({ significantOps: 1 });
  t.after(() => observer.dispose());

  await h.drive(observer, h.toolCall("write", { filePath: "src/core/store.ts" }));

  observer.dispose();
  assert.equal(countTrigger(observer, "significant-ops"), 1);
  assert.equal(h.snapshotCount(), 1);
  const doc = h.storedDocument();
  assert.deepEqual(doc["important_files"], ["src/core/store.ts"]);
  const evidence = doc["evidence"] as Array<Record<string, unknown>>;
  assert.equal(evidence.length, 1);
  assert.match(String(evidence[0]!["claim"]), /wrote src\/core\/store\.ts/);
  assert.equal(evidence[0]!["status"], "UNPROVEN", "an edit is never proof that anything works");
});

test("a read and a write in one session leave exactly one significant operation and put only the written path in important_files", async (t) => {
  const h = await harness(t, "read-then-write");
  const observer = await h.observer({ significantOps: 1 });
  t.after(() => observer.dispose());

  await h.drive(observer, h.toolCall("read", { filePath: "README.md" }));
  await h.drive(observer, h.toolCall("write", { filePath: "src/plugin/index.ts" }));

  observer.dispose();
  assert.equal(countTrigger(observer, "significant-ops"), 1, "the read did not advance the counter to the threshold");
  assert.equal(h.snapshotCount(), 1);
  assert.deepEqual(
    h.storedDocument()["important_files"],
    ["src/plugin/index.ts"],
    "a read-only path must never be recorded as an important file",
  );
});

// ---------------------------------------------------------------------------
// D. A failing command is STILL significant (the exit trap)
// ---------------------------------------------------------------------------

test("a command that exited non-zero, delivered as session.tool.success with metadata.exit, still counts as a significant operation", async (t) => {
  const h = await harness(t, "exit-nonzero");
  const observer = await h.observer({ significantOps: 1 });
  t.after(() => observer.dispose());

  await h.drive(observer, [
    ...h.toolCall("bash", { command: "npm run verify" }, { metadata: { exit: 3 }, content: "3 tests failed" }),
  ]);

  observer.dispose();
  assert.equal(countTrigger(observer, "significant-ops"), 1, "a failed verification is exactly when a snapshot matters most");
  assert.equal(h.snapshotCount(), 1);
});

test("a command that exited non-zero is recorded as UNPROVEN with the exit code in its claim, and is never promoted to PROVEN", async (t) => {
  const h = await harness(t, "exit-unproven");
  const observer = await h.observer({ significantOps: 1 });
  t.after(() => observer.dispose());

  await h.drive(observer, [
    ...h.toolCall("bash", { command: "npm run verify" }, { metadata: { exit: 3 }, content: "3 tests failed" }),
  ]);

  observer.dispose();
  const evidence = h.storedDocument()["evidence"] as Array<Record<string, unknown>>;
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0]!["status"], "UNPROVEN", "exit 3 proves that the command failed, not that anything works");
  assert.match(String(evidence[0]!["claim"]), /shell exited 3: npm run verify/);
  assert.match(String(evidence[0]!["evidence"]), /metadata\.exit=3/);
});

test("a command that exited zero is recorded as PROVEN, which is the twin of the non-zero case", async (t) => {
  const h = await harness(t, "exit-zero");
  const observer = await h.observer({ significantOps: 1 });
  t.after(() => observer.dispose());

  await h.drive(observer, [
    ...h.toolCall("bash", { command: "npm run verify" }, { metadata: { exit: 0 }, content: "all tests passed" }),
  ]);

  observer.dispose();
  const evidence = h.storedDocument()["evidence"] as Array<Record<string, unknown>>;
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0]!["status"], "PROVEN", "the claim is scoped to the observation, which exit 0 does prove");
  assert.match(String(evidence[0]!["evidence"]), /metadata\.exit=0/);
});

test("a tool ERROR arriving as session.tool.failed is recorded BLOCKED and lands in blocked, never promoted", async (t) => {
  const h = await harness(t, "tool-failed");
  const observer = await h.observer({ significantOps: 1 });
  t.after(() => observer.dispose());

  await h.drive(observer, [
    ...h.toolCall("bash", { command: "rm -rf /" }, { type: "session.tool.failed", error: "permission denied" }),
  ]);

  observer.dispose();
  const doc = h.storedDocument();
  const evidence = doc["evidence"] as Array<Record<string, unknown>>;
  assert.equal(evidence[0]!["status"], "BLOCKED");
  assert.match(String(evidence[0]!["evidence"]), /permission denied/);
  const blocked = doc["blocked"] as string[];
  assert.equal(blocked.length, 1);
  assert.match(blocked[0] ?? "", /bash failed/);
});

// ---------------------------------------------------------------------------
// E. The N-operations threshold fires exactly once per N
// ---------------------------------------------------------------------------

test("the N-operations trigger fires exactly once for every N significant operations (6 ops, N=3 gives 2 snapshots)", async (t) => {
  const h = await harness(t, "threshold-exactly");
  const observer = await h.observer({ significantOps: 3 });
  t.after(() => observer.dispose());

  for (let i = 0; i < 6; i += 1) {
    h.clock.advance(1000);
    await h.drive(observer, [
      ...h.toolCall("bash", { command: `step ${i}` }, { metadata: { exit: 0 } }),
    ]);
  }

  observer.dispose();
  assert.equal(countTrigger(observer, "significant-ops"), 2, "the counter must reset after each snapshot");
  assert.equal(h.snapshotCount(), 2);
});

test("the N-operations trigger does not fire on any operation before the Nth (2 ops, N=3 gives nothing at all)", async (t) => {
  const h = await harness(t, "threshold-before");
  const observer = await h.observer({ significantOps: 3 });
  t.after(() => observer.dispose());

  for (let i = 0; i < 2; i += 1) {
    await h.drive(observer, h.toolCall("bash", { command: `step ${i}` }, { metadata: { exit: 0 } }));
  }

  assert.equal(observer.attempts.length, 0);
  assert.equal(h.dbExists(), false, "the store is opened lazily, so no file is created for a sub-threshold session");
});

test("read-only operations do not advance the N-operations counter: five reads with N=3 still fire nothing", async (t) => {
  const h = await harness(t, "threshold-readonly");
  const observer = await h.observer({ significantOps: 3 });
  t.after(() => observer.dispose());

  for (let i = 0; i < 5; i += 1) {
    await h.drive(observer, h.toolCall("read", { filePath: `file-${i}.ts` }));
  }

  assert.equal(observer.attempts.length, 0);
  const doc = observer.buildDocument(SESSION_ID) as Record<string, unknown>;
  assert.match(
    String(doc["current_state"]),
    /0 significant tool operation\(s\)/,
    "the counter is observed directly in the composed document",
  );
});

test("two snapshot requests inside the debounce window collapse to one, and a request after the window is written", async (t) => {
  const h = await harness(t, "debounce");
  const observer = await h.observer({ debounceMs: 5000 });
  t.after(() => observer.dispose());

  await h.drive(observer, [h.ev("session.execution.succeeded", { sessionID: SESSION_ID })]);
  h.clock.advance(1000);
  await h.drive(observer, [h.ev("session.execution.succeeded", { sessionID: SESSION_ID })]);
  h.clock.advance(6000);
  await h.drive(observer, [h.ev("session.execution.succeeded", { sessionID: SESSION_ID })]);

  observer.dispose();
  assert.equal(observer.attempts.filter((a) => a.skipped === "debounced").length, 1);
  assert.equal(h.snapshotCount(), 1, "the third request is past the window but has no new observation, so the core deduplicates it");
});

// ---------------------------------------------------------------------------
// F. Trigger names: what the v2 stream actually delivers
// ---------------------------------------------------------------------------

test("session.execution.succeeded writes exactly one row on the default configuration", async (t) => {
  const h = await harness(t, "succeeded");
  const observer = await h.observer();
  t.after(() => observer.dispose());

  await h.drive(observer, [h.ev("session.execution.succeeded", { sessionID: SESSION_ID })]);

  observer.dispose();
  assert.deepEqual(triggersOf(observer), ["idle"]);
  assert.equal(h.snapshotCount(), 1);
  assert.equal(h.storedDocument()["session_id"], SESSION_ID);
});

test("the idle-time snapshot does not depend on session.idle ever being delivered", async (t) => {
  const h = await harness(t, "idle-independent");
  // Exactly the MEASURED trigger set: session.idle removed entirely.
  const observer = await h.observer({ idleEvents: ["session.execution.succeeded"] });
  t.after(() => observer.dispose());

  await h.drive(observer, [h.ev("session.execution.succeeded", { sessionID: SESSION_ID })]);

  observer.dispose();
  assert.equal(h.snapshotCount(), 1, "with the undelivered name removed entirely, the snapshot still happens");
});

test("session.idle IS wired as a tolerated trigger name, so this suite does not claim the plugin refuses it", async (t) => {
  const h = await harness(t, "idle-tolerated");
  const observer = await h.observer();
  t.after(() => observer.dispose());

  assert.ok(resolveConfig({ options: {}, env: {} }).idleEvents.includes("session.idle"));
  await h.drive(observer, [h.ev("session.idle", { sessionID: SESSION_ID })]);

  observer.dispose();
  assert.equal(
    h.snapshotCount(),
    1,
    "the MEASURED fact is that session.idle is never DELIVERED, not that the plugin ignores it; asserting a refusal here would be a false test",
  );
});

test("session.step.ended writes nothing while onStep is false", async (t) => {
  const h = await harness(t, "step-off");
  const observer = await h.observer();
  t.after(() => observer.dispose());

  for (let i = 0; i < 5; i += 1) {
    await h.drive(observer, [h.ev("session.step.ended", { sessionID: SESSION_ID, finish: "stop" })]);
  }

  assert.equal(observer.attempts.length, 0);
  assert.equal(h.dbExists(), false, "5 assistant steps in a row must not mint 5 snapshots by default");
});

test("session.step.ended writes one snapshot per ASSISTANT STEP once onStep is true, which is why it is off by default", async (t) => {
  const h = await harness(t, "step-on");
  const observer = await h.observer({ onStep: true });
  t.after(() => observer.dispose());

  for (let i = 0; i < 5; i += 1) {
    h.clock.advance(1000);
    await h.drive(observer, [h.ev("session.step.ended", { sessionID: SESSION_ID, finish: "stop" })]);
  }

  observer.dispose();
  assert.equal(countTrigger(observer, "step"), 5, "the measured 5 events for a 4-tool-call turn become 5 snapshot attempts");
});

test("an event type that is in no trigger set writes nothing, and the next valid event is still written", async (t) => {
  const h = await harness(t, "unlisted-event");
  const observer = await h.observer();
  t.after(() => observer.dispose());

  await h.drive(observer, [
    h.ev("todo.updated", { sessionID: SESSION_ID, todos: [] }),
    h.ev("session.execution.succeeded", { sessionID: SESSION_ID }),
  ]);

  observer.dispose();
  assert.deepEqual(triggersOf(observer), ["idle"], "the unlisted event is ignored, not turned into a snapshot");
  assert.equal(h.snapshotCount(), 1);
});

test("an event with no sessionID is ignored, and the next well-formed event is still written", async (t) => {
  const h = await harness(t, "no-session");
  const observer = await h.observer();
  t.after(() => observer.dispose());

  await h.drive(observer, [
    h.ev("session.execution.succeeded", {}),
    h.ev("session.execution.succeeded", { sessionID: SESSION_ID }),
  ]);

  observer.dispose();
  assert.deepEqual(triggersOf(observer), ["idle"]);
  assert.equal(h.snapshotCount(), 1);
});

// ---------------------------------------------------------------------------
// G. project is REQUIRED: refused, never defaulted
// ---------------------------------------------------------------------------

test("a snapshot attempt with no resolvable project is refused with a no-project skip, logs one prefixed line, and writes nothing", async (t) => {
  const h = await harness(t, "no-project");
  const mod = await loadPlugin();
  const observer = new mod.SnapshotObserver({
    config: resolveConfig({ options: { dbPath: h.path, debounceMs: 0 }, env: {} }),
    cwd: h.dir,
    now: h.clock.now,
    log: (line: string): void => void h.logs.push(line),
    env: {},
  });
  t.after(() => observer.dispose());

  await h.drive(observer, [h.ev("session.execution.succeeded", { sessionID: SESSION_ID })]);

  observer.dispose();
  assert.deepEqual(triggersOf(observer), ["idle"]);
  assert.equal(observer.attempts[0]!.skipped, "no-project");
  assert.equal(observer.attempts[0]!.created, undefined, "nothing was created, so nothing claims to have been");
  assert.equal(h.dbExists(), false);
  const lines = h.logs.filter((line) => line.includes(mod.PLUGIN_ERROR_PREFIX));
  assert.equal(lines.length, 1, "exactly one line, not a retry storm");
  assert.match(lines[0] ?? "", /no project resolved/);
  assert.match(lines[0] ?? "", /trigger=idle/);
});

test("the same attempt with a project resolved writes the row, which is the positive twin of the refusal", async (t) => {
  const h = await harness(t, "with-project");
  const observer = await h.observer();
  t.after(() => observer.dispose());

  await h.drive(observer, [h.ev("session.execution.succeeded", { sessionID: SESSION_ID })]);

  observer.dispose();
  assert.equal(observer.attempts[0]!.skipped, undefined);
  assert.equal(observer.attempts[0]!.created, true);
  assert.equal(h.snapshotCount(), 1);
  assert.equal(h.snapshotRows()[0]!["project"], PROJECT);
  assert.deepEqual(h.logs.filter((line) => line.includes(h.mod.PLUGIN_ERROR_PREFIX)), []);
});

test("the SQLite handle is opened at most once per observer instance, so a long session cannot produce a retry storm", async (t) => {
  const h = await harness(t, "store-once");
  const mod = await loadPlugin();
  let opens = 0;
  const observer = new mod.SnapshotObserver({
    config: h.config({ significantOps: 1 }),
    cwd: h.dir,
    now: h.clock.now,
    log: (line: string): void => void h.logs.push(line),
    env: {},
    // The seam the plugin exists to expose for tests; counting calls through it
    // is the only direct observation of "opened at most once".
    openStoreFn: (path: string) => {
      opens += 1;
      return openMigratedStore({ path });
    },
  });
  t.after(() => observer.dispose());

  // Four separate write triggers, spread across the session.
  for (let i = 0; i < 4; i += 1) {
    h.clock.advance(1000);
    await h.drive(observer, h.toolCall("bash", { command: `step ${i}` }, { metadata: { exit: 0 } }));
  }
  const attempts = observer.attempts.filter((a) => a.ok).length;

  observer.dispose();
  assert.ok(attempts >= 4, `expected several write attempts, got ${attempts}`);
  assert.equal(opens, 1, "the handle is reused, not reopened for every write");
});

test("createSnapshot itself rejects a document whose project is missing, so the plugin's refusal is a real constraint", (t) => {
  const dir = mkdtempSync(join(TEMP_BASE, "bbdb-plugin-core-"));
  const store = openMigratedStore({ path: join(dir, "core.db") });
  // Registered as ONE hook, close before rm: on Windows an open SQLite handle
  // makes rmSync fail with EPERM.
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // Every field except the one the core requires and does not default.
  const document = buildSnapshotDocument(
    {
      objective: "objective",
      current_state: "state",
      completed: [],
      in_progress: [],
      blocked: [],
      decisions: [],
      evidence: [],
      important_files: [],
      next_action: "next",
      session_id: SESSION_ID,
    },
    {},
  );

  assert.equal("project" in document, false, "the core assembler leaves the field out rather than inventing it");
  assert.throws(
    () => createSnapshot(store.db, document, {}),
    (error: unknown) => {
      assert.ok(error instanceof BlackBirdError);
      assert.match(error.message, /project/);
      return true;
    },
  );

  // The twin: the same document with a project is accepted.
  const accepted = buildSnapshotDocument({ ...document, project: PROJECT }, {});
  assert.equal(createSnapshot(store.db, accepted, {}).created, true);
});

test("enabled:false loads the plugin and does nothing, and its twin writes the row", async (t) => {
  const h = await harness(t, "disabled");
  const off = await h.observer({ enabled: false });
  t.after(() => off.dispose());
  await h.drive(off, [h.ev("session.execution.succeeded", { sessionID: SESSION_ID })]);
  assert.equal(off.attempts[0]!.skipped, "disabled");
  assert.equal(h.dbExists(), false);

  const on = await h.observer();
  t.after(() => on.dispose());
  await h.drive(on, [h.ev("session.execution.succeeded", { sessionID: SESSION_ID })]);
  on.dispose();
  assert.equal(h.snapshotCount(), 1);
});

// ---------------------------------------------------------------------------
// H. Dedup and the evidence[].at reuse rule
// ---------------------------------------------------------------------------

/** One bash call with a fixed id and a fixed observation instant. */
function round(h: Harness, created: number): Array<Record<string, unknown>> {
  return h.toolCall("bash", { command: "npm test" }, { metadata: { exit: 0 }, created, callId: "call_fixed" });
}

test("two plugin-driven snapshots of the same observations at different instants leave exactly ONE row in the SQLite file", async (t) => {
  const h = await harness(t, "dedup");
  const observer = await h.observer({ significantOps: 1 });
  t.after(() => observer.dispose());

  await h.drive(observer, round(h, T0));
  assert.equal(h.snapshotCount(), 1);

  // Same call id, same command, same exit - but observed an hour later. A plugin
  // that re-stamped evidence[].at would hash a different document here and
  // write a second row.
  h.clock.advance(ONE_HOUR_MS);
  await h.drive(observer, round(h, T0 + ONE_HOUR_MS));

  observer.dispose();
  assert.equal(observer.attempts.filter((a) => a.created === true).length, 1);
  assert.equal(h.snapshotCount(), 1, "dedup is proven by the file, not by the return value");
  assert.equal(h.snapshotRows()[0]!["created_at"], T0_ISO, "the row that survives is the first one");
});

test("the stored evidence keeps the FIRST observation instant, so the second tick did not re-stamp evidence[].at", async (t) => {
  const h = await harness(t, "at-reuse");
  const observer = await h.observer({ significantOps: 1 });
  t.after(() => observer.dispose());

  await h.drive(observer, round(h, T0));
  h.clock.advance(ONE_HOUR_MS);
  await h.drive(observer, round(h, T0 + ONE_HOUR_MS));
  observer.dispose();

  const evidence = h.storedDocument()["evidence"] as Array<Record<string, unknown>>;
  assert.equal(evidence.length, 1);
  assert.equal(
    evidence[0]!["at"],
    T0_ISO,
    "evidence[].at is inside the content hash, so a re-stamp would have minted a second snapshot instead",
  );
  assert.match(String(evidence[0]!["evidence"]), new RegExp(`at ${T0_ISO}`));
});

test("a genuinely new observation after a deduplicated one still writes a row, proving the store was not merely frozen", async (t) => {
  const h = await harness(t, "dedup-twin");
  const observer = await h.observer({ significantOps: 1 });
  t.after(() => observer.dispose());

  await h.drive(observer, round(h, T0));
  h.clock.advance(ONE_HOUR_MS);
  await h.drive(observer, round(h, T0 + ONE_HOUR_MS));
  assert.equal(h.snapshotCount(), 1);

  h.clock.advance(ONE_HOUR_MS);
  await h.drive(observer, h.toolCall("bash", { command: "npm run build" }, { metadata: { exit: 0 } }));
  observer.dispose();

  assert.equal(h.snapshotCount(), 2, "a new command is new content and must be stored");
  assert.equal(h.snapshotRows().length, 2);
});

test("Ledger.observe keeps the original at for a repeated key and gives a distinct key its own at", async (t) => {
  const mod = await loadPlugin();
  const ledger = new mod.Ledger(8);
  ledger.observe({ key: "a", at: T0_ISO, claim: "first", status: "PROVEN", evidence: "" });
  ledger.observe({ key: "a", at: "2026-10-02T10:00:00.000Z", claim: "second", status: "UNPROVEN", evidence: "x" });
  ledger.observe({ key: "b", at: "2026-10-02T10:00:00.000Z", claim: "other", status: "UNPROVEN", evidence: "" });

  assert.equal(ledger.timeOf("a"), T0_ISO, "the repeat did not overwrite the instant");
  assert.deepEqual(ledger.list(), [
    { key: "a", at: T0_ISO, claim: "first", status: "PROVEN", evidence: "" },
    { key: "b", at: "2026-10-02T10:00:00.000Z", claim: "other", status: "UNPROVEN", evidence: "" },
  ]);
  assert.equal(ledger.timeOf("missing"), null);
});

test("Ledger evicts the oldest entry at its bound and keeps insertion order, so the evidence list stays bounded", async (t) => {
  const mod = await loadPlugin();
  const ledger = new mod.Ledger(2);
  ledger.observe({ key: "a", at: "1", claim: "a", status: "UNPROVEN", evidence: "" });
  ledger.observe({ key: "b", at: "2", claim: "b", status: "UNPROVEN", evidence: "" });
  ledger.observe({ key: "c", at: "3", claim: "c", status: "UNPROVEN", evidence: "" });
  assert.deepEqual(ledger.list().map((item) => item.key), ["b", "c"]);
});

// ---------------------------------------------------------------------------
// I. Containment: one bad observation cannot kill the stream or the plugin
// ---------------------------------------------------------------------------

test("handleEvent never throws: an event it cannot ingest is logged once and the NEXT event is still processed", async (t) => {
  const h = await harness(t, "contain-event");
  const observer = await h.observer();
  t.after(() => observer.dispose());

  // created: 1e20 is a finite number, so it passes the guard and reaches
  // new Date(created).toISOString(), which throws RangeError deep in ingest.
  assert.throws(() => new Date(1e20).toISOString(), RangeError, "this is the throw the containment is measured against");
  assert.doesNotThrow(() =>
    observer.handleEvent({
      id: "evt_bad",
      created: 1e20,
      type: "session.created",
      location: { directory: h.dir },
      data: { sessionID: SESSION_ID, title: "x" },
    }),
  );

  await h.drive(observer, [h.ev("session.execution.succeeded", { sessionID: SESSION_ID })]);
  observer.dispose();

  const lines = h.logs.filter((line) => line.includes(h.mod.PLUGIN_ERROR_PREFIX));
  assert.equal(lines.length, 1);
  assert.match(lines[0] ?? "", /event-handler-failed/);
  assert.equal(h.snapshotCount(), 1, "the event after the throw was still processed end to end");
});

test("a null, a string, a number and an array are all ignored without throwing, and the next real event is still written", async (t) => {
  const h = await harness(t, "junk");
  const observer = await h.observer();
  t.after(() => observer.dispose());

  for (const junk of [null, undefined, 42, "session.idle", [], { type: 7 }, { data: { sessionID: SESSION_ID } }]) {
    assert.doesNotThrow(() => observer.handleEvent(junk), `handleEvent threw on ${JSON.stringify(junk)}`);
  }
  await h.drive(observer, [h.ev("session.execution.succeeded", { sessionID: SESSION_ID })]);

  observer.dispose();
  assert.deepEqual(triggersOf(observer), ["idle"]);
  assert.equal(h.snapshotCount(), 1);
});

test("consumeEventStream keeps delivering after onEvent throws, and reports the failure once", async () => {
  const mod = await loadPlugin();
  const seen: number[] = [];
  const errors: string[] = [];
  async function* source(): AsyncGenerator<unknown> {
    yield { n: 1 };
    yield { n: 2 };
    yield { n: 3 };
  }
  const controller = new AbortController();
  mod.consumeEventStream(
    source(),
    controller.signal,
    (event) => {
      const n = (event as { n: number }).n;
      seen.push(n);
      if (n === 2) throw new Error("observation exploded");
    },
    (error) => void errors.push(String(error)),
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.deepEqual(seen, [1, 2, 3], "the stream did not stop at the throw");
  assert.equal(errors.length, 1);
  assert.match(errors[0] ?? "", /observation exploded/);
});

test("consumeEventStream reports nothing when no event throws, which is the positive twin", async () => {
  const mod = await loadPlugin();
  const seen: number[] = [];
  const errors: string[] = [];
  async function* source(): AsyncGenerator<unknown> {
    yield { n: 1 };
    yield { n: 2 };
  }
  mod.consumeEventStream(
    source(),
    new AbortController().signal,
    (event) => void seen.push((event as { n: number }).n),
    (error) => void errors.push(String(error)),
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.deepEqual(seen, [1, 2]);
  assert.deepEqual(errors, []);
});

test("consumeEventStream stops on abort even while the iterator is pending, leaving nothing waiting", async () => {
  const mod = await loadPlugin();
  const seen: number[] = [];
  const controller = new AbortController();
  const never: AsyncIterable<unknown> = {
    [Symbol.asyncIterator]: () => ({ next: (): Promise<IteratorResult<unknown>> => new Promise(() => {}) }),
  };
  mod.consumeEventStream(never, controller.signal, () => void seen.push(1), () => {});
  controller.abort();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(seen, [], "the process can exit because the abort resolved the race");
});

// ---------------------------------------------------------------------------
// J. plugin.setup: the exported entry point over a real event stream
// ---------------------------------------------------------------------------

class ControlledEvents implements AsyncIterable<unknown> {
  private readonly buffer: unknown[] = [];
  private readonly waiting: Array<(result: IteratorResult<unknown>) => void> = [];
  private closed = false;

  push(event: unknown): void {
    const waiter = this.waiting.shift();
    if (waiter !== undefined) waiter({ value: event, done: false });
    else this.buffer.push(event);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiting.length > 0) this.waiting.shift()!({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<unknown> {
    return {
      next: (): Promise<IteratorResult<unknown>> => {
        if (this.buffer.length > 0) return Promise.resolve({ value: this.buffer.shift(), done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise<IteratorResult<unknown>>((resolve) => this.waiting.push(resolve));
      },
      return: (): Promise<IteratorResult<unknown>> => {
        this.close();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

async function settle(turns = 40): Promise<void> {
  for (let i = 0; i < turns; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

function captureStderr(t: TestContext): string[] {
  const lines: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  (process.stderr as unknown as { write: unknown }).write = (chunk: unknown): boolean => {
    lines.push(String(chunk));
    return true;
  };
  t.after(() => {
    (process.stderr as unknown as { write: unknown }).write = original;
  });
  return lines;
}

/**
 * `plugin.setup()` resolves the env from the real `process.env`, so a host that
 * happens to export BLACKBIRD_PROJECT would silently answer these tests instead
 * of the code path under test. Removed for the duration, restored afterwards.
 */
function withoutProjectEnv(t: TestContext): void {
  const had = Object.prototype.hasOwnProperty.call(process.env, PROJECT_ENV_VAR);
  const prior = process.env[PROJECT_ENV_VAR];
  delete process.env[PROJECT_ENV_VAR];
  t.after(() => {
    if (had && prior !== undefined) process.env[PROJECT_ENV_VAR] = prior;
  });
}

/**
 * The LAST PATH SEGMENT, derived here independently of src/plugin/config.ts so
 * the expectation cannot drift with the implementation under test.
 */
function lastSegment(absolute: string): string {
  const trimmed = absolute.replace(/[\\/]+$/, "");
  const cut = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  return cut >= 0 ? trimmed.slice(cut + 1) : trimmed;
}

function hostContext(dir: string, path: string, subscribe: (o: { signal: AbortSignal }) => AsyncIterable<unknown>): Record<string, unknown> {
  return {
    // The MEASURED v2.0.22 ctx shape: no ctx.client, no ctx.directory, no ctx.project.
    location: { directory: dir, project: { id: PROJECT, directory: dir, canonical: dir } },
    options: { project: PROJECT, dbPath: path, debounceMs: 0, significantOps: 1 },
    event: { subscribe },
  };
}

test("plugin.setup() subscribes with an AbortSignal, writes a row from a delivered event, and dispose() stops and drains", async (t) => {
  const mod = await loadPlugin();
  const h = await harness(t, "setup");
  // `plugin.setup()` builds its own observer and offers no `openStoreFn` seam, so
  // it reaches `openStore()`, which refuses instead of migrating. State the
  // schema as a precondition of this test rather than letting the code under
  // test produce it. Placed HERE, not in `harness()`, so the eleven
  // `dbExists() === false` laziness assertions elsewhere in this file keep
  // testing what they were written to test.
  h.seedSchema();
  const stderr = captureStderr(t);
  const stream = new ControlledEvents();
  let seenSignal: AbortSignal | undefined;

  const handles = await mod.plugin.setup(
    hostContext(h.dir, h.path, (o) => {
      seenSignal = o.signal;
      return stream;
    }),
  );
  await settle();

  assert.equal(mod.plugin.id, mod.PLUGIN_ID);
  assert.equal(mod.plugin.id, "blackbirddb-snapshot");
  assert.ok(seenSignal instanceof AbortSignal, "setup must subscribe with the measured { signal } shape");

  stream.push(
    h.ev("session.tool.input.started", { id: "c1", sessionID: SESSION_ID, name: "bash" }),
  );
  stream.push(h.ev("session.tool.called", { id: "c1", sessionID: SESSION_ID, input: { command: "ls" } }));
  stream.push(h.ev("session.tool.success", { id: "c1", sessionID: SESSION_ID, metadata: { exit: 0 } }));
  await settle();
  await handles.dispose!();
  await settle();

  assert.equal(h.snapshotCount(), 1, "the exported entry point wrote a real row from a real stream");
  assert.equal(h.snapshotRows()[0]!["project"], PROJECT);
  const logged = stderr.filter((line) => line.includes(mod.PLUGIN_ID));
  assert.ok(logged.length >= 1, "the plugin logs the outcome through the real stderr path");
  assert.equal(stderr.filter((line) => line.includes(mod.PLUGIN_ERROR_PREFIX)).length, 0);

  // After dispose the stream is aborted: a further push must not create a row.
  stream.push(h.ev("session.execution.succeeded", { sessionID: SESSION_ID }));
  await settle();
  assert.equal(h.snapshotCount(), 1);
});

test("OpenCode Agent Runs remain STARTING without verified identity and share a verified host process across sessions", async (t) => {
  const mod = await loadPlugin();
  const h = await harness(t, "agent-run-process-identity");
  h.seedSchema();
  const initializedGit = spawnSync("git", ["-C", h.dir, "init", "--quiet"], { encoding: "utf8" });
  assert.equal(initializedGit.status, 0, initializedGit.stderr);
  const initialCommit = spawnSync("git", ["-C", h.dir, "-c", "user.name=BBDB Test", "-c", "user.email=bbdb-test@example.invalid", "commit", "--allow-empty", "--quiet", "-m", "registry test"], { encoding: "utf8" });
  assert.equal(initialCommit.status, 0, initialCommit.stderr);

  const unknown = mod.createOpenCodeAgentRunAdapter(h.dir, [], () => undefined, h.path, null);
  assert.ok(unknown);
  unknown.handle(h.ev("session.created", { sessionID: "opencode-session-unknown" }));
  unknown.close();

  const unverifiedRun = h.rows("SELECT status,pid FROM agent_runs WHERE session_id='opencode-session-unknown'")[0];
  assert.equal(unverifiedRun?.["status"], "STARTING");
  assert.equal(unverifiedRun?.["pid"], null);

  const runtimeProcess = {
    pid: 88_001,
    ppid: 87_000,
    process_created_at: "2026-10-02T08:59:00.000Z",
    executable_path: "C:\\Program Files\\OpenCode\\opencode.exe",
  };
  const verified = mod.createOpenCodeAgentRunAdapter(h.dir, [], () => undefined, h.path, runtimeProcess);
  assert.ok(verified);
  verified.handle(h.ev("session.created", { sessionID: "opencode-session-a" }));
  verified.handle(h.ev("session.execution.succeeded", { sessionID: "opencode-session-a" }));
  verified.handle(h.ev("session.created", { sessionID: "opencode-session-b" }));
  verified.close();

  const verifiedRuns = h.rows("SELECT status,pid,process_created_at,executable_path,exit_code,git_root,git_branch,git_worktree FROM agent_runs WHERE session_id IN ('opencode-session-a','opencode-session-b') ORDER BY session_id");
  assert.equal(verifiedRuns.length, 2);
  assert.ok(verifiedRuns.every((run) => run["status"] === "RUNNING"));
  assert.ok(verifiedRuns.every((run) => run["exit_code"] === null));
  assert.ok(verifiedRuns.every((run) => run["pid"] === runtimeProcess.pid));
  assert.ok(verifiedRuns.every((run) => run["process_created_at"] === runtimeProcess.process_created_at));
  assert.ok(verifiedRuns.every((run) => run["executable_path"] === runtimeProcess.executable_path));
  assert.ok(verifiedRuns.every((run) => run["git_root"] === join(h.dir, ".git")));
  assert.ok(verifiedRuns.every((run) => run["git_worktree"] === h.dir));
  assert.ok(verifiedRuns.every((run) => typeof run["git_branch"] === "string" && run["git_branch"] !== ""));

  const completions = h.rows(`SELECT COUNT(*) AS count FROM agent_run_events e
    JOIN agent_runs r USING(run_id)
    WHERE r.session_id='opencode-session-a' AND e.event_type='RUN_COMPLETED'`)[0];
  assert.equal(completions?.["count"], 0, "execution success is not a verified OpenCode session-end event");

  const links = h.rows(`SELECT l.run_id,p.process_key,p.pid,l.process_role
    FROM agent_run_processes l JOIN agent_processes p USING(process_key)
    WHERE l.run_id IN (SELECT run_id FROM agent_runs WHERE session_id IN ('opencode-session-a','opencode-session-b'))
    ORDER BY l.run_id`);
  assert.equal(links.length, 2);
  assert.equal(new Set(links.map((link) => link["process_key"])).size, 1, "both sessions should share the one verified OpenCode host process");
  assert.ok(links.every((link) => link["pid"] === runtimeProcess.pid && link["process_role"] === "AGENT"));
});

test("plugin.setup() on a ctx without event.subscribe stays alive, logs one prefixed line, and still returns a working dispose", async (t) => {
  const mod = await loadPlugin();
  const h = await harness(t, "setup-no-stream");
  const stderr = captureStderr(t);

  const handles = await mod.plugin.setup({
    location: { directory: h.dir, project: { id: PROJECT, directory: h.dir, canonical: h.dir } },
    options: { project: PROJECT, dbPath: h.path },
    // No event key at all: a host without the v2 stream must not fail the load.
  });

  const lines = stderr.filter((line) => line.includes(mod.PLUGIN_ERROR_PREFIX));
  assert.equal(lines.length, 1);
  assert.match(lines[0] ?? "", /ctx\.event\.subscribe is unavailable/);
  assert.equal(typeof handles.dispose, "function");
  await assert.doesNotReject(() => handles.dispose!());
  assert.equal(h.dbExists(), false, "an inactive plugin writes nothing");
});

test("plugin.setup() refuses to write when no project can be resolved from options, env, directory or ctx, and reports it", async (t) => {
  const mod = await loadPlugin();
  const h = await harness(t, "setup-no-project");
  const stderr = captureStderr(t);
  withoutProjectEnv(t);
  const stream = new ControlledEvents();

  // ALL FOUR project sources are empty here: no options.project, no
  // BLACKBIRD_PROJECT, and - the part this fixture previously got wrong - no
  // location.directory either, because `baseName(location.directory)` now
  // resolves a project on its own. A host that supplies no location at all
  // genuinely reaches the guard.
  const handles = await mod.plugin.setup({
    location: {},
    options: { dbPath: h.path, debounceMs: 0 },
    event: { subscribe: () => stream },
  });
  await settle();

  // With no location.directory the observer's cwd falls back to process.cwd(),
  // so this event carries no location: the directory filter treats a missing
  // location as ours, and the event reaches the guard instead of being dropped
  // as a foreign-directory event.
  stream.push(h.ev("session.execution.succeeded", { sessionID: SESSION_ID }, { omitLocation: true }));
  await settle();
  await handles.dispose!();
  await settle();

  assert.ok(
    stderr.some((line) => line.includes("no project resolved")),
    "the refusal is reported through the real stderr path, not silently swallowed",
  );
  assert.equal(h.dbExists(), false);
});

test("resolveConfig() derives the project from baseName(location.directory), in preference to the opaque ctx project id", () => {
  const dir = "D:\\workspace-fixtures\\BlackBirdDB";
  const opaqueHash = "1f858a9214d09648b8b97d0c9fab1b01a2875a3b";

  // The split-namespace defect in one assertion: the directory basename and the
  // opaque ctx hash are different keys, so one project's memory was
  // unreachable from the other writer.
  assert.equal(
    resolveConfig({ options: {}, env: {}, projectDirectory: dir, projectId: opaqueHash }).project,
    "BlackBirdDB",
    "the directory basename wins, because that is the key src/mcp/tools.ts derives",
  );
  assert.equal(resolveConfig({ options: {}, env: {}, projectDirectory: dir }).project, "BlackBirdDB");
  assert.equal(
    resolveConfig({ options: {}, env: {} }).project,
    null,
    "no directory, no env, no option and no ctx id: still refused, so the guard is not dead code",
  );

  // The explicit option still outranks the derived name.
  assert.equal(
    resolveConfig({ options: { project: "explicit" }, env: {}, projectDirectory: dir, projectId: opaqueHash }).project,
    "explicit",
  );
  // ...and the env outranks the derived name.
  assert.equal(
    resolveConfig({ options: {}, env: { [PROJECT_ENV_VAR]: "from-env" }, projectDirectory: dir }).project,
    "from-env",
  );
  // The ctx id remains the last resort, so a host with no directory still works.
  assert.equal(resolveConfig({ options: {}, env: {}, projectId: opaqueHash }).project, opaqueHash);

  // Trailing separators and forward slashes resolve to the same key.
  assert.equal(resolveConfig({ options: {}, env: {}, projectDirectory: "D:/workspace-fixtures/BlackBirdDB/" }).project, "BlackBirdDB");
});

test("plugin.setup() files a snapshot under baseName(location.directory) when no project is configured anywhere", async (t) => {
  const mod = await loadPlugin();
  const h = await harness(t, "setup-dir-project");
  // See the note in the `setup()` test above: `setup()` has no `openStoreFn`
  // seam, so this fixture must already be at the current schema. Seeded here so
  // the file-exists laziness assertions elsewhere are untouched.
  h.seedSchema();
  const stderr = captureStderr(t);
  withoutProjectEnv(t);
  const stream = new ControlledEvents();

  // No options.project, no BLACKBIRD_PROJECT, and an OPAQUE HASH for
  // ctx.location.project.id - the exact host shape that made the plugin and the
  // MCP tools file one project under two different keys.
  const handles = await mod.plugin.setup({
    location: {
      directory: h.dir,
      project: { id: "1f858a9214d09648b8b97d0c9fab1b01a2875a3b", directory: h.dir, canonical: h.dir },
    },
    options: { dbPath: h.path, debounceMs: 0 },
    event: { subscribe: () => stream },
  });
  await settle();

  stream.push(h.ev("session.execution.succeeded", { sessionID: SESSION_ID }));
  await settle();
  await handles.dispose!();
  await settle();

  const expected = lastSegment(h.dir);
  assert.notEqual(expected, "", "the fixture directory must have a basename to resolve");
  assert.equal(h.snapshotCount(), 1, "a host that supplies a directory and no project name still snapshots instead of refusing");
  assert.equal(
    h.snapshotRows()[0]!["project"],
    expected,
    "the row must be filed under the directory basename, the same key src/mcp/tools.ts derives",
  );
  assert.notEqual(
    String(h.snapshotRows()[0]!["project"]),
    "1f858a9214d09648b8b97d0c9fab1b01a2875a3b",
    "filing under the opaque ctx hash is the split-namespace defect itself",
  );
  assert.equal(stderr.filter((line) => line.includes(mod.PLUGIN_ERROR_PREFIX)).length, 0, "a derived project is not a refusal");
});
/* --------------------------------------------------------------------------- */
/* Config knobs that must be HONOURED, not merely resolved.                    */
/* onIdle and onCompacted used to be read by config.ts and by nothing else, so */
/* an operator setting them to false got a silent no-op.                         */
/* --------------------------------------------------------------------------- */

test("onIdle=false skips the idle snapshot, and the knob really resolves to false", async (t) => {
  const h = await harness(t, "onidle-off");
  const observer = await h.observer({ onIdle: false });
  t.after(() => observer.dispose());

  assert.equal(observer.config.onIdle, false, "the option is resolved, not dropped");

  await h.drive(observer, [h.ev("session.idle", { sessionID: SESSION_ID })]);
  await h.drive(observer, [h.ev("session.execution.succeeded", { sessionID: SESSION_ID })]);

  assert.equal(observer.attempts.length, 0, "not even a snapshot was attempted for either idle name");
  assert.equal(h.dbExists(), false, "the store is never opened when the trigger is gated off");
});

test("onIdle=true (the default) takes the idle snapshot: the positive twin", async (t) => {
  const h = await harness(t, "onidle-on");
  const observer = await h.observer();
  t.after(() => observer.dispose());

  assert.equal(observer.config.onIdle, true, "default is on");

  await h.drive(observer, [h.ev("session.idle", { sessionID: SESSION_ID })]);

  observer.dispose();
  assert.equal(countTrigger(observer, "idle"), 1, "the very same event the gated test ignored");
  assert.equal(h.snapshotCount(), 1, "and it is a row in the file");
});

test("onCompacted=false skips the compaction snapshot, and the knob really resolves to false", async (t) => {
  const h = await harness(t, "oncompacted-off");
  const observer = await h.observer({ onCompacted: false });
  t.after(() => observer.dispose());

  assert.equal(observer.config.onCompacted, false, "the option is resolved, not dropped");

  await h.drive(observer, [
    h.ev("session.compacted", { sessionID: SESSION_ID }),
    h.ev("session.compaction.ended", { sessionID: SESSION_ID }),
  ]);

  assert.equal(observer.attempts.length, 0, "not even a snapshot was attempted for either compaction name");
  assert.equal(h.dbExists(), false, "the store is never opened when the trigger is gated off");
});

test("onCompacted=true (the default) takes the compaction snapshot: the positive twin", async (t) => {
  const h = await harness(t, "oncompacted-on");
  const observer = await h.observer();
  t.after(() => observer.dispose());

  assert.equal(observer.config.onCompacted, true, "default is on");

  await h.drive(observer, [h.ev("session.compacted", { sessionID: SESSION_ID })]);

  observer.dispose();
  assert.equal(countTrigger(observer, "compacted"), 1, "the very same event the gated test ignored");
  assert.equal(h.snapshotCount(), 1, "and it is a row in the file");
});
