/**
 * TASK 22 - the OPTIONAL compaction integration, and the plugin-side safety
 * check it depends on.
 *
 * ## What is MEASURED (stimuli are never documentation)
 *
 * Read out of the shipped OpenCode v2.0.22 install, or observed live by the
 * probe recorded in
 * the local probe artifact directory :
 *
 *  - `ctx.session.hook(name, cb)` EXISTS. The shipped plugin-loader source calls
 *    it `session.hook(te, (be) => Promise.resolve(pe(be)), _e)` - the callback
 *    receives EXACTLY ONE argument, forwarded verbatim.
 *  - That argument for `compaction` was observed live with own property names
 *    `["sessionID","model","system","messages","options","agent","tools"]`, with
 *    `system` an ARRAY of length 4.
 *  - There is NO `output` parameter and no `output.context` on the v2 form. The
 *    `output.context` array belongs to the v1 `experimental.session.compacting`
 *    hook, absent from this install (0 occurrences in the 197.6 MB binary,
 *    0 firings). TASK 22 forbids a fallback substitute, so none exists.
 *  - THE MUTATION POINT is `payload.system[0]`: the shipped built-in
 *    OptimizePlugin registers ONE callback on "context", "compaction" AND
 *    "generate", reads `p.system[0]`, and writes `p.system[0]` with a new
 *    `text` built as `${c.text}` plus a blank line plus the extra text.
 *  - `setup()`'s return value is consumed as a CLEANUP FUNCTION. The shipped
 *    loader's release is `(te) => te ? Promise.resolve(te()) : <void>` - a
 *    TRUTHINESS test, NOT `typeof te === "function"`. So the v1 `{dispose}`
 *    object, a truthy non-callable, is passed to `te()` and throws
 *    `TypeError: te is not a function`, and `dispose` is never called.
 *    Hence the return value here is a CALLABLE that also carries `.dispose`.
 *
 * ## Why the new names are literals here rather than imports
 *
 * This file is written BEFORE the implementation, so it cannot name-bind exports
 * that do not exist yet. The env var names are therefore spelled out literally:
 * the contract under test IS "resolveConfig reads exactly this env var name",
 * so a rename in config.ts turns these tests red instead of drifting silently.
 * The module's own new constants are read as RUNTIME PROPERTIES off the
 * dynamically imported namespace, where a missing export is `undefined` and a
 * failed assertion rather than a parse error that kills the whole file.
 *
 * ## Evidence class of this file
 *
 * Every test drives the plugin against a SYNTHETIC ctx built from the measured
 * shape. That is a MECHANISM result, not a DELIVERY result: no compaction has
 * been run against a live OpenCode with THIS module loaded. A green file says
 * the plugin does the right thing with the shape the probe measured; it does NOT
 * say the memory text reaches a generated summary. See OPEN ROWS at the bottom.
 */

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

import { openStore } from "../src/core/store.ts";
import { openMigratedStore } from "./support/migrated-store.ts";
import { portableBase } from "./support/portable.ts";
import { saveRecord } from "../src/core/records.ts";
import { retrieve } from "../src/core/retrieval.ts";
import { isoTimestamp } from "../src/core/text.ts";
import { resolveConfig } from "../src/plugin/config.ts";

type PluginModule = typeof import("../src/plugin/index.ts");

let pluginModule: Promise<PluginModule> | undefined;

/** Dynamic, so a parse failure is attributed per test instead of killing the file. */
function loadPlugin(): Promise<PluginModule> {
  pluginModule ??= import("../src/plugin/index.ts");
  return pluginModule;
}

const TEMP_BASE = portableBase();
const PROJECT = "compaction-fixture";
const FOREIGN_PROJECT = "some-other-project";
const QUERY = "zebra";

/**
 * Ranking takes time as an INPUT, so a moving clock is a moving fixture. Every
 * observer here gets this one frozen clock and the ranking-comparison test hands
 * the very same instant to its own `retrieve` call, which makes "identical
 * inputs, identical block" a claim about the pipeline rather than about how long
 * two calls happened to take. It is taken AFTER module load, so the seeded rows
 * are never newer than the instant freshness is computed against.
 */
const FIXED_NOW_MS = Date.now();
const FIXED_NOW_ISO = isoTimestamp(new Date(FIXED_NOW_MS));

/** The env var names resolveConfig must read. */
const ENV_FLAG = "BLACKBIRD_COMPACTION";
const ENV_RECORDS = "BLACKBIRD_COMPACTION_RECORDS";
/** TASK 22: "3-5 most valuable records"; 5 is the hard ceiling. */
const CAP_DEFAULT = 3;
const CAP_MAX = 5;
/** The default size of the injected block. */
const BLOCK_DEFAULT_CHARS = 800;

/** What setup() must return: callable, with `.dispose` and a disposal counter. */
interface Cleanup {
  (): Promise<void>;
  dispose: () => Promise<void>;
  disposals: () => number;
}

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

interface Host {
  readonly dir: string;
  readonly path: string;
  dbExists(): boolean;
  rows(sql?: string): Array<Record<string, unknown>>;
  identity(): string[];
  /**
   * Register something that must be released BEFORE the directory is removed.
   *
   * ORDER IS LOAD-BEARING. node:test runs `after` hooks in registration order,
   * so if the directory removal were its own hook registered here, it would run
   * BEFORE a later observer's dispose and every one of those would fail with
   * `EPERM` on Windows, because an open SQLite handle makes `rmSync` fail.
   * plugin.test.ts already carries this warning; this is the same rule in a
   * second place.
   */
  release(fn: () => void): void;
}

async function host(t: TestContext, label: string): Promise<Host> {
  const dir = mkdtempSync(join(TEMP_BASE, `bbdb-compaction-${label}-`));
  const path = join(dir, "blackbird.db");
  const releasers: Array<() => void> = [];
  t.after(() => {
    for (const release of releasers.reverse()) {
      try {
        release();
      } catch {
        /* a failed release must not mask the real test result */
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const rows = (sql = "SELECT * FROM records"): Array<Record<string, unknown>> => {
    if (!existsSync(path)) return [];
    const store = openStore({ path, readonly: true });
    try {
      return store.db.prepare(sql).all() as Array<Record<string, unknown>>;
    } finally {
      store.close();
    }
  };
  return {
    dir,
    path,
    dbExists: (): boolean => existsSync(path),
    rows,
    release: (fn: () => void): void => {
      releasers.push(fn);
    },
    identity: (): string[] =>
      rows()
        .map((r) => `${String(r["id"])}|${String(r["status"])}|${String(r["updated_at"])}`)
        .sort(),
  };
}

/**
 * Seed the memory the compaction block must select from, then CLOSE the handle so
 * the observer opens the file itself. Every record shares one lexical token so
 * bm25 ranks them against each other and the cap is genuinely exercised.
 */
/**
 * `label` exists because a project-isolation fixture that gives both projects
 * IDENTICAL titles proves nothing: the block is then forbidden a string the
 * project's own record legitimately contains, and the test fails (or passes) for
 * reasons unrelated to scoping. Foreign rows must be nameable.
 *
 * WHAT THIS FIXTURE DELIBERATELY DOES NOT DECIDE, AND WHY A TEST MAY NOT ASK IT
 * ---------------------------------------------------------------------------
 * Every body here mentions the query term ONCE and every title carries it, so
 * for the single-token query this file uses, FTS5 hands all of them the SAME
 * bm25. `lexical_degenerate` is therefore true, all the live candidates score
 * BIT-IDENTICALLY, and the only thing ordering them is `byScoreThenId`'s
 * `id ASC` (src/core/ranking.ts). Record ids are random - `newRecordId()` is
 * `"rec_" + randomUUID()...` (src/core/text.ts) and `saveRecord` takes no id
 * argument - so WHICH candidate loses the last slot is a uniform 1-in-N coin
 * flip that no clock control can influence: the frozen `now` is EARLIER than
 * every seeded row, so `freshnessScore`'s `Math.max(0, ...)` clamps every age
 * to zero and freshness is exactly 1.0000 for all of them. Measured, not
 * assumed: 4 of 16 single-file runs dropped one specific candidate at random,
 * and the ordering was bit-identical in all of them.
 *
 * So this helper is for fixtures that assert a COUNT or a byte-identity, never
 * for one that asserts WHICH record survives. A fixture that needs a decided
 * order must create one - `tieredMemory` below, or an explicit evidence
 * marker - and must state the precondition that proves it.
 */
function seedMemory(h: Host, count: number, project = PROJECT, label = "topic"): string[] {
  const store = openMigratedStore({ path: h.path });
  try {
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const res = saveRecord(store.db, {
        title: `${label}${i} ${QUERY}`,
        body: `${QUERY} shared token for record ${i} ${"y".repeat(i + 1)}`,
        kind: "fact",
        project,
      });
      ids.push(res.record.id);
    }
    return ids;
  } finally {
    store.close();
  }
}

/**
 * Seed `count` candidates whose RANK ORDER IS FIXED BY CONTENT ALONE.
 *
 * `tier0` mentions the query term `count` times, `tier1` mentions it
 * `count - 1` times, and so on down to one mention, while every body carries
 * the SAME fixed-length filler - so term frequency is the only thing that varies
 * and document length cannot move the order. Measured on this SQLite build,
 * more mentions of the query term yields a strictly higher bm25 and therefore a
 * strictly higher final score: the scores come out distinct and strictly
 * descending, `tier0` first. That is what makes "which records the cap drops"
 * a decidable question, with no clock and no record id in the answer.
 *
 * The test that uses it ASSERTS that strict descent instead of trusting it, so
 * a future bm25 change turns this fixture's ordering assumption red rather than
 * silently reshuffling which record gets dropped.
 */
function tieredMemory(h: Host, count: number, project = PROJECT): string[] {
  const store = openMigratedStore({ path: h.path });
  try {
    const filler = Array.from({ length: 12 }, (_, k) => `filler${k}`).join(" ");
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const mentions = Array.from({ length: count - i }, () => QUERY).join(" ");
      const res = saveRecord(store.db, {
        title: `tier${i} ${QUERY}`,
        body: `${mentions} ${filler}`,
        kind: "fact",
        project,
      });
      ids.push(res.record.id);
    }
    return ids;
  } finally {
    store.close();
  }
}

/**
 * `retrieve()`'s own ranking of the fixture, under the plugin's OWN parameters.
 *
 * Used as a PRECONDITION, never as the assertion: it states what the ranking
 * decided, so a test can assert an identity on top of a decided ranking rather
 * than on a coin flip.
 */
function rankingOf(
  h: Host,
  config: ReturnType<typeof resolveConfig>,
): import("../src/core/retrieval.ts").RetrievalResult {
  const store = openStore({ path: h.path, readonly: true });
  try {
    return retrieve(store.db, {
      query: QUERY,
      project: PROJECT,
      scope: "project",
      includeSuperseded: false,
      limit: config.compactionMaxRecords,
      maxChars: config.compactionMaxChars,
      now: FIXED_NOW_ISO,
    });
  } finally {
    store.close();
  }
}

/**
 * The MEASURED compaction-hook payload: own property names
 * `["sessionID","model","system","messages","options","agent","tools"]` with
 * `system` an array.
 */
function payload(system?: unknown): Record<string, unknown> {
  return {
    sessionID: "ses_compaction_fixture",
    model: { id: "fixture-model", providerID: "fixture", variant: "small" },
    system: system ?? [{ text: `SYSTEM_BASE_TEXT ${QUERY}` }, { text: "second" }],
    messages: [],
    options: { maxTokens: 32000 },
    agent: "build",
    tools: {},
  };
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

function captureStdout(t: TestContext): string[] {
  const lines: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  (process.stdout as unknown as { write: unknown }).write = (chunk: unknown): boolean => {
    lines.push(String(chunk));
    return true;
  };
  t.after(() => {
    (process.stdout as unknown as { write: unknown }).write = original;
  });
  return lines;
}

/**
 * `plugin.setup()` reads the REAL process.env, so a host that happened to export
 * these variables would answer these tests instead of the code under test.
 */
function withoutCompactionEnv(t: TestContext): void {
  for (const name of [ENV_FLAG, ENV_RECORDS, "BLACKBIRD_PROJECT"]) {
    const had = Object.prototype.hasOwnProperty.call(process.env, name);
    const prior = process.env[name];
    delete process.env[name];
    t.after(() => {
      if (had && prior !== undefined) process.env[name] = prior;
    });
  }
}

class ControlledEvents implements AsyncIterable<unknown> {
  private readonly buffer: unknown[] = [];
  private readonly waiting: Array<(result: IteratorResult<unknown>) => void> = [];

  push(event: unknown): void {
    const waiter = this.waiting.shift();
    if (waiter !== undefined) waiter({ value: event, done: false });
    else this.buffer.push(event);
  }

  [Symbol.asyncIterator](): AsyncIterator<unknown> {
    return {
      next: (): Promise<IteratorResult<unknown>> => {
        if (this.buffer.length > 0) return Promise.resolve({ value: this.buffer.shift(), done: false });
        return new Promise<IteratorResult<unknown>>((resolve) => this.waiting.push(resolve));
      },
      return: (): Promise<IteratorResult<unknown>> => Promise.resolve({ value: undefined, done: true }),
    };
  }
}

async function settle(turns = 20): Promise<void> {
  for (let i = 0; i < turns; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

interface HookRecorder {
  readonly ctx: Record<string, unknown>;
  readonly registrations: Array<{ name: string; callback: (p: unknown) => unknown }>;
}

/** A host ctx whose `session.hook` records every registration by name. */
function hostWithHooks(h: Host): HookRecorder {
  const registrations: Array<{ name: string; callback: (p: unknown) => unknown }> = [];
  return {
    registrations,
    ctx: {
      location: { directory: h.dir, project: { id: "opaque-hash", directory: h.dir, canonical: h.dir } },
      options: { dbPath: h.path, debounceMs: 0, significantOps: 0 },
      event: { subscribe: (): AsyncIterable<unknown> => new ControlledEvents() },
      session: {
        hook: (name: string, callback: (p: unknown) => unknown): Record<string, unknown> => {
          registrations.push({ name, callback });
          return { dispose: (): void => void 0 };
        },
      },
    },
  };
}

/** An observer with the feature forced ON, which is what most tests below need. */
async function observerOn(
  t: TestContext,
  h: Host,
  overrides: Record<string, unknown> = {},
): Promise<import("../src/plugin/index.ts").SnapshotObserver> {
  const mod = await loadPlugin();
  const config = resolveConfig({
    options: {
      project: PROJECT,
      dbPath: h.path,
      compactionContext: true,
      compactionQuery: QUERY,
      ...overrides,
    },
    env: {},
  });
  return observer(t, h, config, mod, (): void => void 0);
}

async function observer(
  t: TestContext,
  h: Host,
  config: ReturnType<typeof resolveConfig>,
  mod: PluginModule,
  log: (line: string) => void,
  extra: Record<string, unknown> = {},
): Promise<import("../src/plugin/index.ts").SnapshotObserver> {
  const obs = new mod.SnapshotObserver({
    config,
    cwd: h.dir,
    log,
    now: (): Date => new Date(FIXED_NOW_MS),
    openStoreFn: (p: string) => openMigratedStore({ path: p }),
    ...extra,
  });
  h.release(() => {
    try {
      obs.dispose();
    } catch {
      /* disposal must not mask a test result */
    }
  });
  return obs;
}

// ---------------------------------------------------------------------------
// A. config: the opt-in flag, its env var, and the clamps
// ---------------------------------------------------------------------------

test("resolveConfig() leaves the compaction context OFF by default, so v1 behaviour is unchanged for anyone who has not opted in", () => {
  assert.equal(resolveConfig({}).compactionContext, false);
  assert.equal(resolveConfig({ options: {}, env: {} }).compactionContext, false);
});

test(`BLACKBIRD_COMPACTION enables it on every on-spelling the host itself accepts`, () => {
  for (const value of ["on", "1", "true", "yes", "ON", "True"]) {
    assert.equal(
      resolveConfig({ env: { [ENV_FLAG]: value } }).compactionContext,
      true,
      `${value} must enable the compaction context`,
    );
  }
});

test("every off-spelling, and a value that is not a boolean at all, resolves to OFF and never to ON", () => {
  for (const value of ["off", "0", "false", "no", "", "maybe", "enabled"]) {
    assert.equal(
      resolveConfig({ env: { [ENV_FLAG]: value } }).compactionContext,
      false,
      `${value} must NOT enable the compaction context`,
    );
  }
});

test("an unparseable BLACKBIRD_COMPACTION_RECORDS falls back to the default, following this file's existing readNumber convention", () => {
  // BLACKBIRD_SNAPSHOT_EVERY_N already resolves a non-numeric env value to
  // undefined, which then becomes the default. The compaction knob uses the same
  // rule rather than inventing a stricter one, so one bad value cannot decide.
  for (const value of ["abc", "", "NaN", "1e"]) {
    assert.equal(
      resolveConfig({ env: { [ENV_RECORDS]: value } }).compactionMaxRecords,
      CAP_DEFAULT,
      `${value} must not be able to set the cap`,
    );
  }
});

test("the compactionContext option wins over BLACKBIRD_COMPACTION in BOTH directions, not only the enabling one", () => {
  assert.equal(
    resolveConfig({ options: { compactionContext: true }, env: { [ENV_FLAG]: "off" } })
      .compactionContext,
    true,
    "an explicit option must be able to turn it on",
  );
  assert.equal(
    resolveConfig({ options: { compactionContext: false }, env: { [ENV_FLAG]: "on" } })
      .compactionContext,
    false,
    "an explicit option must be able to keep it OFF against an ON env var",
  );
});

test("the record cap defaults to 3 and can never leave the TASK 22 band of 3-5", () => {
  assert.equal(resolveConfig({}).compactionMaxRecords, CAP_DEFAULT);

  // Below the floor is clamped UP into the band: a cap of 0 would inject nothing
  // while still letting the feature claim it works.
  for (const value of [0, -1, -99]) {
    assert.equal(resolveConfig({ options: { compactionMaxRecords: value } }).compactionMaxRecords, 1);
  }
  for (const value of [1, 2, 3, 4, 5]) {
    assert.equal(resolveConfig({ options: { compactionMaxRecords: value } }).compactionMaxRecords, value);
  }
  for (const value of [6, 50, 1000]) {
    assert.equal(
      resolveConfig({ options: { compactionMaxRecords: value } }).compactionMaxRecords,
      CAP_MAX,
      "above the ceiling is clamped down, never honoured",
    );
  }
});

test("BLACKBIRD_COMPACTION_RECORDS is honoured, still clamped to 5, and loses to the option", () => {
  assert.equal(resolveConfig({ env: { [ENV_RECORDS]: "4" } }).compactionMaxRecords, 4);
  assert.equal(resolveConfig({ env: { [ENV_RECORDS]: "9" } }).compactionMaxRecords, CAP_MAX);
  assert.equal(
    resolveConfig({ options: { compactionMaxRecords: 3 }, env: { [ENV_RECORDS]: "5" } })
      .compactionMaxRecords,
    3,
  );
});

test("the injected block is bounded by default and clamped when a caller asks for more", () => {
  assert.equal(resolveConfig({}).compactionMaxChars, BLOCK_DEFAULT_CHARS);
  assert.equal(resolveConfig({ options: { compactionMaxChars: 40 } }).compactionMaxChars, 200);
  assert.equal(resolveConfig({ options: { compactionMaxChars: 99999 } }).compactionMaxChars, 4000);
});

test("a blank or non-string compactionQuery resolves to null, never to an empty string retrieve() would reject", () => {
  assert.equal(resolveConfig({}).compactionQuery, null);
  assert.equal(resolveConfig({ options: { compactionQuery: "   " } }).compactionQuery, null);
  assert.equal(resolveConfig({ options: { compactionQuery: 7 } }).compactionQuery, null);
  assert.equal(resolveConfig({ options: { compactionQuery: QUERY } }).compactionQuery, QUERY);
});

// ---------------------------------------------------------------------------
// B. registration: the surface is feature-detected, and OFF means untouched
// ---------------------------------------------------------------------------

test("setup() registers the MEASURED v2 compaction hook exactly once when the surface is present and the feature is on", async (t) => {
  const mod = await loadPlugin();
  const h = await host(t, "register-on");
  const stderr = captureStderr(t);
  withoutCompactionEnv(t);
  // The opt-in has to be stated. Without this line the feature is OFF, nothing
  // is registered, and the assertion below would have failed for the WRONG
  // reason - a test that only passes when its subject exists is worthless here.
  process.env[ENV_FLAG] = "on";
  const rec = hostWithHooks(h);

  const cleanup = (await mod.plugin.setup(rec.ctx)) as unknown as Cleanup;
  await settle();

  assert.equal(mod.COMPACTION_HOOK_NAME, "compaction", "the MEASURED v2 name, not TASK 22's v1 name");
  assert.deepEqual(rec.registrations.map((r) => r.name), ["context", "compaction"], "each v2 hook registered once");
  await cleanup.dispose();
  assert.deepEqual(
    stderr.filter((line) => line.includes(mod.PLUGIN_ERROR_PREFIX)),
    [],
    "a clean registration logs no error line",
  );
});

test("the registered host callback injects the local policy into the measured system[0].text slot", async (t) => {
  const mod = await loadPlugin();
  const h = await host(t, "callback-policy");
  seedMemory(h, 2);
  withoutCompactionEnv(t);
  process.env[ENV_FLAG] = "on";
  const rec = hostWithHooks(h);
  rec.ctx["options"] = { dbPath: h.path, compactionContext: true, project: PROJECT, compactionQuery: QUERY };
  const cleanup = (await mod.plugin.setup(rec.ctx)) as unknown as Cleanup;
  await settle();

  assert.equal(rec.registrations.length, 2);
  const p = payload();
  rec.registrations.find((r) => r.name === "context")!.callback(p);
  rec.registrations.find((r) => r.name === "compaction")!.callback(p);
  const text = String((p["system"] as Array<Record<string, unknown>>)[0]?.["text"]);
  assert.ok(text.includes("blackbirddb-memory"));
  assert.equal(text.split("[blackbirddb-policy]").length - 1, 1);
  assert.equal(text.split(mod.AI_PANIC_RUNTIME_POLICY_MARKER).length - 1, 1);
  assert.match(text, /requirement-linked DAG/);
  assert.match(text, /unavailable dispatcher or final analyzer remains BLOCKED/);
  assert.match(text, /search scoped memory/);
  assert.match(text, /discover\/load relevant skills/);
  assert.equal((p["system"] as Array<Record<string, unknown>>)[1]?.["text"], "second");
  await cleanup();
});

test("NEGATIVE CONTROL: with compaction off, setup() registers only the normal policy hook", async (t) => {
  const mod = await loadPlugin();
  const h = await host(t, "register-off");
  const stderr = captureStderr(t);
  withoutCompactionEnv(t);
  const rec = hostWithHooks(h);

  const cleanup = (await mod.plugin.setup(rec.ctx)) as unknown as Cleanup;
  await settle();

  assert.deepEqual(rec.registrations.map((r) => r.name), ["context"]);
  await cleanup.dispose();
  assert.ok(
    !stderr.some((line) => line.includes("compaction")),
    `an opted-out host must see no new output: ${stderr.join(" | ")}`,
  );
});

test("normal context policy is bounded, idempotent and never opens the SQLite store", async (t) => {
  const mod = await loadPlugin();
  const h = await host(t, "context-policy");
  withoutCompactionEnv(t);
  const rec = hostWithHooks(h);
  const cleanup = (await mod.plugin.setup(rec.ctx)) as unknown as Cleanup;
  const p = payload();
  const cb = rec.registrations.find((r) => r.name === "context")!.callback;
  cb(p);
  const first = String((p["system"] as Array<Record<string, unknown>>)[0]?.["text"]);
  cb(p);
  assert.equal(String((p["system"] as Array<Record<string, unknown>>)[0]?.["text"]), first);
  assert.equal(first.split(mod.LOCAL_MEMORY_POLICY_MARKER).length - 1, 1);
  assert.equal(first.split(mod.AI_PANIC_RUNTIME_POLICY_MARKER).length - 1, 1);
  assert.ok(first.length < 1000);
  assert.equal(h.dbExists(), false);
  assert.equal(mod.appendLocalMemoryPolicy({ system: [] }), false);
  await cleanup();
});

test("a missing ctx.session.hook logs exactly ONE line, registers nothing, throws nothing, and still returns a usable cleanup", async (t) => {
  const mod = await loadPlugin();
  const h = await host(t, "surface-missing");
  const stderr = captureStderr(t);
  withoutCompactionEnv(t);
  process.env[ENV_FLAG] = "on";
  const rec = hostWithHooks(h);
  delete rec.ctx["session"];

  const cleanup = (await mod.plugin.setup(rec.ctx)) as unknown as Cleanup;
  await settle();

  const lines = stderr.filter((line) => line.includes("compaction"));
  assert.equal(lines.length, 1, `exactly one line, not a stream: ${lines.join(" | ")}`);
  assert.match(lines[0] ?? "", /ctx\.session\.hook is unavailable/);
  await assert.doesNotReject(() => cleanup.dispose());
  assert.equal(h.dbExists(), false, "a host without the surface still serves snapshots and writes nothing on its own");
});

test("a NON-CALLABLE ctx.session.hook is treated as absent and never invoked", async (t) => {
  const mod = await loadPlugin();
  const h = await host(t, "surface-not-callable");
  const stderr = captureStderr(t);
  withoutCompactionEnv(t);
  process.env[ENV_FLAG] = "on";
  const rec = hostWithHooks(h);
  rec.ctx["session"] = { hook: "not a function" };

  const cleanup = (await mod.plugin.setup(rec.ctx)) as unknown as Cleanup;
  await settle();

  const lines = stderr.filter((line) => line.includes("compaction"));
  assert.equal(lines.length, 1);
  assert.match(lines[0] ?? "", /ctx\.session\.hook is unavailable/);
  await assert.doesNotReject(() => cleanup.dispose());
});

test("a ctx.session.hook that THROWS is contained: one line, nothing registered, no crash out of setup, and a usable cleanup", async (t) => {
  const mod = await loadPlugin();
  const h = await host(t, "surface-throws");
  const stderr = captureStderr(t);
  withoutCompactionEnv(t);
  process.env[ENV_FLAG] = "on";
  const rec = hostWithHooks(h);
  rec.ctx["session"] = {
    hook: (): never => {
      throw new Error("host refused the registration");
    },
  };

  const cleanup = (await mod.plugin.setup(rec.ctx)) as unknown as Cleanup;
  await settle();

  assert.equal(rec.registrations.length, 0);
  const lines = stderr.filter((line) => line.includes("compaction"));
  assert.equal(lines.length, 1, `exactly one line: ${lines.join(" | ")}`);
  await assert.doesNotReject(() => cleanup.dispose());
});

// ---------------------------------------------------------------------------
// C. the setup() return slot: the {dispose} hazard, corrected
// ---------------------------------------------------------------------------

test("setup() returns a CALLABLE cleanup, because the v2 loader tests the return value for TRUTHINESS and then CALLS it", async (t) => {
  const mod = await loadPlugin();
  const h = await host(t, "callable-return");
  withoutCompactionEnv(t);
  const rec = hostWithHooks(h);

  const cleanup = (await mod.plugin.setup(rec.ctx)) as unknown as Cleanup;

  // The shipped release is `(te) => te ? Promise.resolve(te()) : void`. A truthy
  // NON-callable here is `te()` on an object -> TypeError, and the v1 `{dispose}`
  // object is exactly that. So the returned value MUST be a function.
  assert.equal(typeof cleanup, "function", "the return slot must survive truthiness-then-call");
  assert.equal(
    cleanup.dispose,
    cleanup,
    "dispose must be the SAME function, so both invocation paths run one guarded teardown",
  );
  await cleanup.dispose();
});

test("invoking the cleanup as a FUNCTION disposes exactly once, and every later invocation is a no-op", async (t) => {
  const mod = await loadPlugin();
  const h = await host(t, "dispose-once");
  withoutCompactionEnv(t);
  const rec = hostWithHooks(h);

  const cleanup = (await mod.plugin.setup(rec.ctx)) as unknown as Cleanup;

  await cleanup();
  assert.equal(cleanup.disposals(), 1, "the function-invocation path disposes exactly once");
  await cleanup.dispose();
  await cleanup();
  await cleanup.dispose();
  assert.equal(cleanup.disposals(), 1, "four teardown routes must still produce one disposal");
});

test("the no-event.subscribe early return is the SAME callable shape, so a host without the v2 stream also unloads cleanly", async (t) => {
  const mod = await loadPlugin();
  const h = await host(t, "callable-early-return");
  const stderr = captureStderr(t);
  withoutCompactionEnv(t);

  const cleanup = (await mod.plugin.setup({
    location: { directory: h.dir, project: { id: "opaque", directory: h.dir, canonical: h.dir } },
    options: { project: PROJECT, dbPath: h.path },
  })) as unknown as Cleanup;

  assert.equal(typeof cleanup, "function", "the early return must not fall back to the v1 object shape");
  assert.ok(
    stderr.some((line) => line.includes("ctx.event.subscribe is unavailable")),
    "the refusal is still reported on this path",
  );
  await cleanup();
  assert.equal(cleanup.disposals(), 1);
  await cleanup.dispose();
  assert.equal(cleanup.disposals(), 1);
});

test("SnapshotObserver.dispose() is idempotent, so a double teardown cannot reach the SQLite handle twice", async (t) => {
  const mod = await loadPlugin();
  const h = await host(t, "observer-idempotent");
  const config = resolveConfig({ options: { project: PROJECT, dbPath: h.path }, env: {} });
  const obs = await observer(t, h, config, mod, (): void => void 0);

  obs.handleEvent({
    type: "session.execution.succeeded",
    created: Date.UTC(2026, 9, 2, 9, 0, 0),
    location: { directory: h.dir },
    data: { sessionID: "ses_compaction_fixture" },
  });
  await obs.flush();
  assert.equal(h.identity().length, 1, "the positive twin: the handle really was open and did write");

  obs.dispose();
  assert.doesNotThrow(() => obs.dispose(), "the second dispose must be a no-op, not an error");
  assert.doesNotThrow(() => obs.dispose());
});

// ---------------------------------------------------------------------------
// D. selection: the retrieval ranking, under the cap
// ---------------------------------------------------------------------------

test("the block carries at most the cap: eight seeded memories with a cap of 3 select exactly three", async (t) => {
  const h = await host(t, "cap-three");
  seedMemory(h, 8);
  const obs = await observerOn(t, h, { compactionMaxRecords: 3 });

  const attempt = obs.buildCompactionBlock(payload());

  assert.equal(attempt.reason, "ok");
  assert.equal(attempt.records, 3, "the cap is the cap, not a suggestion");
  assert.equal(attempt.block?.split("\n").filter((line) => line.startsWith("- ")).length, 3);
});

test("a cap of 5 still bounds the block, and the default an unconfigured plugin resolves is 3", async (t) => {
  const mod = await loadPlugin();
  const h = await host(t, "cap-five");
  seedMemory(h, 12);
  const obs = await observerOn(t, h, { compactionMaxRecords: 5 });

  assert.equal(obs.buildCompactionBlock(payload()).records, 5);
  assert.equal(mod.DEFAULT_COMPACTION_RECORDS, CAP_DEFAULT, "the module and the config agree on the default");
  assert.equal(resolveConfig({ options: { compactionContext: true } }).compactionMaxRecords, CAP_DEFAULT);
});

test("selection is DETERMINISTIC: the same store and payload give a byte-identical block, including from a fresh observer", async (t) => {
  const h = await host(t, "deterministic");
  seedMemory(h, 9);
  const first = await observerOn(t, h);

  const a = first.buildCompactionBlock(payload()).block;
  const b = first.buildCompactionBlock(payload()).block;
  assert.ok(a !== null && a.length > 0);
  assert.equal(a, b, "two runs over the same inputs must not differ by a single character");

  const second = await observerOn(t, h);
  assert.equal(a, second.buildCompactionBlock(payload()).block, "a FRESH observer selects the same records in the same order");
});

test("the block is exactly retrieve()'s ranking, capped - not a second, private ranking path", async (t) => {
  const h = await host(t, "ranking-source");
  seedMemory(h, 7);
  const obs = await observerOn(t, h, { compactionMaxRecords: 3 });

  const store = openStore({ path: h.path, readonly: true });
  // The plugin's OWN parameters, so "the block is retrieve()'s ranking" is an
  // equality of inputs rather than an approximation of them.
  const expected = retrieve(store.db, {
    query: QUERY,
    project: PROJECT,
    scope: "project",
    includeSuperseded: false,
    limit: 3,
    maxChars: BLOCK_DEFAULT_CHARS,
    now: FIXED_NOW_ISO,
  });
  store.close();

  const attempt = obs.buildCompactionBlock(payload());
  const block = attempt.block ?? "";
  const order = expected.hits.map((hit) => block.indexOf(hit.title));

  assert.equal(expected.hits.length, 3, "the fixture must actually rank three hits");
  assert.ok(
    order.every((at) => at >= 0),
    `every ranked record must appear in the block: ${expected.hits.map((hit) => hit.title).join(" | ")}`,
  );
  assert.deepEqual(order, [...order].sort((a, b) => a - b), "and in retrieve()'s own rank order");
  assert.equal(attempt.records, expected.hits.length);
});

test("a SUPERSEDED record never reaches the block", async (t) => {
  const h = await host(t, "superseded");
  const ids = seedMemory(h, 6);
  const store = openStore({ path: h.path });
  try {
    saveRecord(store.db, {
      title: `replacement for the retired topic ${QUERY}`,
      body: `${QUERY} replacement body`,
      kind: "fact",
      project: PROJECT,
      supersedes: ids[0],
      // THE ONE FIELD THAT MAKES THE ASSERTION BELOW A CONSEQUENCE INSTEAD OF A
      // COIN FLIP. Every body in this fixture carries `QUERY` exactly once, so
      // bm25 gives every live candidate the same lexical, `freshness` is 1.0000
      // for all of them (the frozen `now` predates every row, and
      // `freshnessScore` clamps a negative age to zero), and all six LIVE
      // candidates therefore score BIT-IDENTICALLY. Measured: with a bare
      // replacement, the id ASC tie-break over random UUIDs dropped it in 4 of 16
      // runs of this file.
      // `evidence_quality` is a declared multiplicative bonus (policy.ts) that
      // only a record carrying verified evidence can earn, so the replacement is
      // STRICTLY first - which is the claim this test is actually about: the
      // retiring of a record hands its slot to its replacement.
      evidence: "compaction.test.ts asserts the ranking, so this file is the evidence",
      meta: { evidence_kind: "test_run" },
    });
  } finally {
    store.close();
  }
  assert.equal(
    h.rows(`SELECT status FROM records WHERE id = '${ids[0]}'`)[0]?.["status"],
    "SUPERSEDED",
    "the fixture really did retire that record",
  );

  const config = resolveConfig({
    options: { project: PROJECT, dbPath: h.path, compactionContext: true, compactionQuery: QUERY, compactionMaxRecords: 5 },
    env: {},
  });
  const obs = await observer(t, h, config, await loadPlugin(), (): void => void 0);

  // PRECONDITION. Without it the assertion below would be asserting that a
  // 1-in-6 draw came out a particular way. If this ever fails, the fixture no
  // longer decides the order and the identity assertions must not be trusted.
  const ranked = rankingOf(h, config);
  const live = h
    .rows("SELECT id FROM records WHERE status <> 'SUPERSEDED'")
    .map((r) => String(r["id"]));
  const liveScores = ranked.diagnostics.explanations.filter((e) => live.includes(e.id));
  const replacementId = String(
    h.rows(`SELECT id FROM records WHERE title = 'replacement for the retired topic ${QUERY}'`)[0]?.["id"],
  );
  assert.equal(live.length, 6, "six live candidates still compete for five slots");
  assert.equal(liveScores.length, 6, "every live candidate must reach phase B");
  // The five BARE claims are expected to tie with EACH OTHER - they are
  // interchangeable, so which of them loses the last slot cannot change what
  // this test asserts. The one ordering the fixture MUST establish is that the
  // replacement is strictly above all five, because then the replacement cannot
  // be the one that loses the slot no matter how the tie among the rest breaks.
  const replacementScore = liveScores.find((e) => e.id === replacementId)?.score;
  const bareScores = liveScores.filter((e) => e.id !== replacementId).map((e) => e.score);
  assert.ok(
    bareScores.every((score) => typeof replacementScore === "number" && replacementScore > score),
    `the replacement must outrank every bare claim, or its presence in the block is a draw: ${JSON.stringify({
      replacement: replacementScore,
      bare: bareScores,
    })}`,
  );
  assert.equal(
    ranked.diagnostics.explanations[0]?.id,
    replacementId,
    "and it must therefore be the TOP-ranked live candidate",
  );

  const block = obs.buildCompactionBlock(payload()).block ?? "";

  assert.ok(!block.includes(`topic0 ${QUERY}`), "a SUPERSEDED record must not be injected as a current fact");
  assert.ok(block.includes(`replacement for the retired topic ${QUERY}`), "and its replacement IS injected");
  assert.ok(!block.includes("SUPERSEDED"), "no status marker of a retired record reaches the context");
});

/**
 * WHICH records the cap drops, not merely how many.
 *
 * The two cap tests above this one assert a COUNT, which every set of N
 * candidates satisfies; neither can tell a correct cut from a lucky one. This one
 * names the three that lose their slot, and it can, because `tieredMemory`
 * fixes the rank order by CONTENT rather than leaving it to the id ASC tie-break
 * over random UUIDs. The strict-descent precondition below is what makes the
 * identity assertions sound: if the ladder ever stopped ranking strictly, the
 * dropped set would be a coin flip again and this test says so instead of
 * quietly asserting whichever way it landed.
 */
test("the cap drops a DECIDED set: eight candidates ordered by content, five slots, so the three dropped are named", async (t) => {
  const h = await host(t, "cap-identity");
  tieredMemory(h, 8);
  const config = resolveConfig({
    options: { project: PROJECT, dbPath: h.path, compactionContext: true, compactionQuery: QUERY, compactionMaxRecords: 5 },
    env: {},
  });
  const obs = await observer(t, h, config, await loadPlugin(), (): void => void 0);

  const ranked = rankingOf(h, config);
  const scores = ranked.diagnostics.explanations.map((e) => e.score);
  assert.equal(
    scores.length,
    8,
    "all eight candidates must reach phase B, or there is nothing to choose between",
  );
  assert.ok(
    scores.every((score, i) => i === 0 || scores[i - 1]! > score),
    `the content ladder must rank strictly, or which record the cap drops is decided by random ids: ${JSON.stringify(scores)}`,
  );

  const attempt = obs.buildCompactionBlock(payload());
  const block = attempt.block ?? "";
  const kept = block.split("\n").filter((line) => line.startsWith("- "));
  const dropped = Array.from({ length: 8 }, (_, i) => `tier${i} ${QUERY}`).filter(
    (title) => !block.includes(title),
  );

  assert.equal(attempt.reason, "ok");
  assert.equal(attempt.records, 5, "the cap is the cap");
  assert.equal(kept.length, 5);
  assert.deepEqual(
    kept.map((line) => line.slice(2, line.indexOf(" | "))),
    Array.from({ length: 5 }, (_, i) => `tier${i} ${QUERY}`),
    "the block holds the five HIGHEST-ranked candidates, in rank order",
  );
  assert.deepEqual(
    dropped,
    [`tier5 ${QUERY}`, `tier6 ${QUERY}`, `tier7 ${QUERY}`],
    "and it is the THREE LOWEST that lose their slot - by rank, not by record id",
  );
  for (const title of dropped) {
    assert.ok(
      h.rows(`SELECT id FROM records WHERE title = '${title}'`).length === 1,
      `${title} must still exist in memory; the cap drops it from the BLOCK, it does not delete it`,
    );
  }
});

test("the block is project-scoped: another project's memory is absent, while this project's own memory is present", async (t) => {
  const h = await host(t, "isolation");
  seedMemory(h, 4);
  seedMemory(h, 4, FOREIGN_PROJECT, "alien");
  const obs = await observerOn(t, h, { compactionMaxRecords: 5 });

  const block = obs.buildCompactionBlock(payload()).block ?? "";
  const foreign = h
    .rows(`SELECT title FROM records WHERE project = '${FOREIGN_PROJECT}'`)
    .map((r) => String(r["title"]));
  const total = h.rows().length;

  assert.equal(foreign.length, 4, "the foreign fixture really is in the same file");
  assert.equal(total, 8);
  for (const title of foreign) {
    assert.ok(!block.includes(title), `a foreign project's memory must never be injected: ${title}`);
  }
  assert.ok(block.includes(`topic0 ${QUERY}`), "the positive twin: this project's own memory IS injected");

  // THE DISCRIMINATING TWIN, without which the loop above proves nothing: the very
  // same file, the very same query, the very same cap - only the project differs.
  // If the foreign titles do NOT appear here, then the negative assertion above
  // is satisfied because the rows are unreachable for some OTHER reason (a dead
  // index, a lexical miss) and the test would keep passing even if scoping broke.
  const foreignObs = await observerOn(t, h, { compactionMaxRecords: 5, project: FOREIGN_PROJECT });
  const foreignBlock = foreignObs.buildCompactionBlock(payload()).block ?? "";
  assert.ok(foreignBlock.includes(`alien0 ${QUERY}`), "the foreign block MUST carry the foreign memory");
  assert.ok(
    !foreignBlock.includes(`topic0 ${QUERY}`),
    "and must NOT carry this project's memory: the two blocks must differ",
  );
  assert.notEqual(foreignBlock, block);
});

test("the block is a small bounded string: no record BODY is injected wholesale and the character budget holds", async (t) => {
  const h = await host(t, "bounded");
  const store = openMigratedStore({ path: h.path });
  try {
    for (let i = 0; i < 6; i += 1) {
      saveRecord(store.db, {
        title: `bounded topic ${i} ${QUERY}`,
        body: `${QUERY}${"Q".repeat(4000)} tail${i}`,
        kind: "fact",
        project: PROJECT,
      });
    }
  } finally {
    store.close();
  }
  const obs = await observerOn(t, h, { compactionMaxRecords: 3 });

  const attempt = obs.buildCompactionBlock(payload());
  const block = attempt.block ?? "";

  assert.ok(block.length > 0);
  assert.ok(block.length <= BLOCK_DEFAULT_CHARS, `the block must be small: ${block.length} chars`);
  assert.ok(!block.includes("Q".repeat(200)), "no body may be injected wholesale");
  assert.equal(attempt.chars, block.length, "the reported size is the real string length, not an estimate");
});

test("a retrieve() that throws does not break compaction and does not throw out of the hook", async (t) => {
  const mod = await loadPlugin();
  const h = await host(t, "retrieve-throws");
  seedMemory(h, 4);
  const logs: string[] = [];
  const config = resolveConfig({
    options: { project: PROJECT, dbPath: h.path, compactionContext: true, compactionQuery: QUERY },
    env: {},
  });
  const obs = await observer(t, h, config, mod, (line): void => {
    logs.push(line);
  }, {
    retrieveFn: (): never => {
      throw new Error("the store went away mid-compaction");
    },
  });

  const p = payload();
  const before = JSON.stringify(p["system"]);
  assert.doesNotThrow(() => obs.handleCompaction(p), "the hook callback must never throw");

  const attempt = obs.compactionAttempts.at(-1);
  assert.equal(attempt?.reason, "retrieve-failed");
  assert.equal(attempt?.injected, false);
  assert.equal(attempt?.block, null);
  assert.equal(JSON.stringify(p["system"]), before, "a failed retrieval must leave the payload exactly as it found it");
  assert.equal(logs.filter((line) => line.includes("compaction")).length, 1, `one line only: ${logs.join(" | ")}`);
  assert.ok(logs.some((line) => line.includes(mod.PLUGIN_ERROR_PREFIX)), "and it is an ERROR line, not a silent skip");
});

test("a store that cannot be opened yields one line and no injection instead of a crash", async (t) => {
  const mod = await loadPlugin();
  const h = await host(t, "store-unavailable");
  seedMemory(h, 2);
  const logs: string[] = [];
  const config = resolveConfig({
    options: { project: PROJECT, dbPath: h.path, compactionContext: true, compactionQuery: QUERY },
    env: {},
  });
  const obs = await observer(t, h, config, mod, (line): void => {
    logs.push(line);
  }, {
    openStoreFn: (): never => {
      throw new Error("cannot open");
    },
  });

  assert.doesNotThrow(() => obs.handleCompaction(payload()));
  assert.equal(obs.compactionAttempts.at(-1)?.reason, "store-unavailable");
  assert.equal(obs.compactionAttempts.at(-1)?.injected, false);
  assert.equal(logs.filter((line) => line.includes("compaction")).length, 1);
});

test("an observer with no resolvable project refuses the compaction block instead of inventing a scope", async (t) => {
  const mod = await loadPlugin();
  const h = await host(t, "no-project");
  seedMemory(h, 3);
  const config = resolveConfig({
    options: { dbPath: h.path, compactionContext: true, compactionQuery: QUERY },
    env: {},
  });
  assert.equal(config.project, null, "project is REQUIRED with no default");
  const obs = await observer(t, h, config, mod, (): void => void 0);

  const attempt = obs.buildCompactionBlock(payload());
  assert.equal(attempt.reason, "no-project");
  assert.equal(attempt.records, 0);
});

test("with no configured query and a payload whose system[0] carries no text, nothing is retrieved and nothing is injected", async (t) => {
  const h = await host(t, "no-query");
  seedMemory(h, 3);
  const obs = await observerOn(t, h, { compactionQuery: undefined });

  const attempt = obs.buildCompactionBlock(payload([{ role: "system" }]));
  assert.equal(attempt.reason, "no-query");
  assert.equal(attempt.block, null);
  assert.equal(h.identity().length, 3, "and the three seeded records are untouched");
});

// ---------------------------------------------------------------------------
// E. the mutation point: payload.system[0].text
// ---------------------------------------------------------------------------

test("the hook appends to payload.system[0].text, preserving the host's own text and every other system entry", async (t) => {
  const h = await host(t, "mutation");
  seedMemory(h, 4);
  const obs = await observerOn(t, h, { compactionMaxRecords: 2 });

  const p = payload();
  const system = p["system"] as Array<Record<string, unknown>>;
  const secondBefore = system[1];
  obs.handleCompaction(p);

  assert.equal(system.length, 2, "the array length is the host's, not ours");
  assert.equal(system[1], secondBefore, "only index 0 is touched");
  const text = String(system[0]?.["text"]);
  assert.ok(
    text.startsWith(`SYSTEM_BASE_TEXT ${QUERY}`),
    "the host's original system text is PRESERVED, exactly as the built-in OptimizePlugin appends",
  );
  assert.ok(text.includes("blackbirddb-memory"), "the memory block is appended");
  assert.equal(obs.compactionAttempts.at(-1)?.injected, true);
  assert.equal(obs.compactionAttempts.at(-1)?.reason, "ok");
});

test("the append preserves sibling keys on system[0] rather than replacing the entry with a bare object", async (t) => {
  const h = await host(t, "mutation-preserve");
  seedMemory(h, 3);
  const obs = await observerOn(t, h);

  const p = payload([{ type: "text", text: `SYSTEM_BASE_TEXT ${QUERY}`, cache: "ephemeral" }]);
  obs.handleCompaction(p);

  const head = (p["system"] as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
  assert.equal(head["type"], "text", "a sibling key the host put there must survive");
  assert.equal(head["cache"], "ephemeral");
  assert.ok(String(head["text"]).includes("blackbirddb-memory"));
});

test("when system[0].text is not a string the block is NOT written anywhere, and one line reports it per skip", async (t) => {
  const h = await host(t, "mutation-absent");
  seedMemory(h, 3);
  const logs: string[] = [];
  const mod = await loadPlugin();
  const config = resolveConfig({
    options: { project: PROJECT, dbPath: h.path, compactionContext: true, compactionQuery: QUERY },
    env: {},
  });
  const obs = await observer(t, h, config, mod, (line): void => {
    logs.push(line);
  });

  // A field written to the wrong object is a SILENT NO-OP, which is the failure
  // mode TASK 36 forbids. So the shape is verified before anything is written,
  // and an unrecognised shape is left byte-identical.
  const cases: unknown[] = [[{ role: "system", value: "no text key" }], ["not-an-array"], [], 7, {}];
  for (const bad of cases) {
    const p = payload(bad);
    const before = JSON.stringify(p["system"]);
    obs.handleCompaction(p);
    assert.equal(
      JSON.stringify(p["system"]),
      before,
      `an unrecognised shape must be left byte-identical: ${JSON.stringify(bad)}`,
    );
    assert.equal(obs.compactionAttempts.at(-1)?.injected, false);
  }
  assert.equal(
    logs.filter((line) => line.includes("not written")).length,
    cases.length,
    `one line per skip: ${logs.join(" | ")}`,
  );
});

test("handleCompaction never throws on a payload that is not an object at all", async (t) => {
  const h = await host(t, "payload-junk");
  seedMemory(h, 2);
  const obs = await observerOn(t, h);

  for (const junk of [null, undefined, 42, "text", [], true]) {
    assert.doesNotThrow(() => obs.handleCompaction(junk), `payload ${String(junk)} must be survivable`);
  }
  assert.equal(obs.compactionAttempts.length, 6);
});

test("the compaction path never writes to stdout, because the MCP server owns it", async (t) => {
  const h = await host(t, "stdout");
  seedMemory(h, 4);
  const stdout = captureStdout(t);
  const obs = await observerOn(t, h);

  obs.handleCompaction(payload());
  await assert.doesNotReject(() => obs.flush());

  assert.deepEqual(stdout, [], "nothing from this path may reach stdout");
});

test("the compaction path creates and modifies NO record: the row identity set is exactly what the fixture seeded", async (t) => {
  const h = await host(t, "read-only");
  seedMemory(h, 5);
  const before = h.identity();
  const obs = await observerOn(t, h, { compactionMaxRecords: 3 });

  obs.handleCompaction(payload());
  await obs.flush();

  assert.equal(before.length, 5);
  assert.deepEqual(h.identity(), before, "compaction must be a pure read of memory");
});

// ---------------------------------------------------------------------------
// F. the default-off control, on the observer path
// ---------------------------------------------------------------------------

test("NEGATIVE CONTROL: with the feature off, an observer builds no block, writes nothing, never opens the store and logs nothing", async (t) => {
  const mod = await loadPlugin();
  const h = await host(t, "observer-off");
  seedMemory(h, 4);
  let opened = 0;
  const logs: string[] = [];
  const config = resolveConfig({ options: { project: PROJECT, dbPath: h.path }, env: {} });
  assert.equal(config.compactionContext, false);

  const obs = new mod.SnapshotObserver({
    config,
    cwd: h.dir,
    log: (line): void => {
      logs.push(line);
    },
    openStoreFn: (p: string) => {
      opened += 1;
      return openMigratedStore({ path: p });
    },
  });
  t.after(() => {
    try {
      obs.dispose();
    } catch {
      /* ignore */
    }
  });

  const p = payload();
  const before = JSON.stringify(p["system"]);
  obs.handleCompaction(p);

  const attempt = obs.compactionAttempts.at(-1);
  assert.equal(attempt?.reason, "disabled");
  assert.equal(attempt?.block, null);
  assert.equal(attempt?.records, 0);
  assert.equal(attempt?.injected, false);
  assert.equal(JSON.stringify(p["system"]), before, "nothing is written to the payload");
  assert.equal(opened, 0, "not even the store is opened for a disabled feature");
  assert.deepEqual(logs, [], "and nothing is logged, so an opted-out host sees no new output at all");
});

// ---------------------------------------------------------------------------
// OPEN ROWS - deliberately NOT closed by this file
// ---------------------------------------------------------------------------
//
//  1. EFFECT ON THE GENERATED SUMMARY IS UNPROVEN. No compaction has been run
//     with THIS module loaded. `payload.system[0].text` is the mutation point,
//     established from first-party source in the shipped bundle plus the shape
//     the probe observed; whether the summariser's output actually carries the
//     memory text is NOT measured. COMPACTION stays PARTIAL.
//  2. THE MANUAL COMPACTION PATH IS UNMEASURED. Every manual compaction in the
//     probe returned `compaction.unavailable / Nothing to compact yet`; delivery
//     was observed only on the `auto` path.
//  3. The v1 name `experimental.session.compacting` is deliberately NOT
//     registered: 0 occurrences in the 197.6 MB binary, 0 firings. TASK 22
//     forbids a fallback substitute and none was added.
//  4. That `retrieve()` itself performs no writes is asserted at the ROW level
//     (the read-only test) rather than at the SQL-trace level.
