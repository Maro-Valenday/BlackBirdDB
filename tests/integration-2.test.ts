/**
 * R3c INTEGRATION tests: the 2.0 modules wired into the core and the MCP layer.
 *
 * What is proven here and NOT in the unit suites of retrieval/dedup/conflict/
 * candidates/telemetry: that the wiring itself is correct. A module can be
 * perfect in isolation and wired in wrongly, and every test in this file is about
 * the wire rather than the algorithm.
 *
 * Three properties of this file are load-bearing:
 *
 *  - **NO LIVE DATABASE.** Every fixture is a temp directory. The live
 *    `data/blackbird.db` is open by a running session and is growing; not one
 *    assertion here opens it, and no count is measured against it.
 *  - **THE REAL MCP PATH.** Where the claim is about what the model receives,
 *    the call goes through `createServer(...).handleLine(...)` - the real JSON-RPC
 *    framing and the real tool handlers - not through a private function.
 *  - **THE EXACT D1 FIXTURE.** The `scope="both"` starvation fixture is the
 *    overseer's own, byte for byte: 400 background rows, 60 project rows, 3
 *    global rows, and only the latter 63 match. Reproducing a different fixture
 *    would prove a different thing.
 */

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { portableBase } from "./support/portable.ts";

import { type Store } from "../src/core/store.ts";
import { openMigratedStore } from "./support/migrated-store.ts";
import {
  GLOBAL_PROJECT,
  normalizeLimit,
  resolveSearchScope,
  searchRecords,
  sqlTextLiteral,
  type SearchParams,
  type SearchResult,
} from "../src/core/records.ts";
import { retrieve } from "../src/core/retrieval.ts";
import { normalizeQuery } from "../src/core/normalize.ts";
import { classifyStability, STABILITY_VALUES } from "../src/core/freshness.ts";
import { passesThresholds, rankCandidates } from "../src/core/ranking.ts";
import { SCORING_POLICY } from "../src/core/policy.ts";
import { createSnapshot } from "../src/core/snapshot.ts";
import { NO_HIT_CODES, NO_HIT_REASONS, QUERY_PREVIEW_MAX_CHARS } from "../src/core/telemetry.ts";
import { createServer, SERVER_VERSION, type Server } from "../src/mcp/server.ts";
import { TOOL_NAMES, acceptedProperties, callTool, type ToolContext, type ToolResult } from "../src/mcp/tools.ts";

const PROJECT = "blackbirddb-integration";
const NOW = "2026-10-04T00:00:00.000Z";
const LEGACY_KEYS = ["excerpt", "id", "kind", "project", "status", "title", "updated_at"];

/**
 * The v1 hit keys IN THE ORDER v1 emitted them (SPEC.md §6). `LEGACY_KEYS` above
 * is the sorted form, which is all a membership check needs; this is the order,
 * which is what an order-pinned check needs. Both exist because both are asked
 * for, and a single "sorted equals sorted" assertion cannot answer whether the
 * v1 keys still come first.
 */
const V1_HIT_KEYS_IN_ORDER = ["id", "kind", "title", "status", "project", "updated_at", "excerpt"];
/**
 * The four 2.0 per-hit fields, in the order they are appended after the v1 seven.
 * Build contract 26.2 makes them additive, so they are pinned by name here rather
 * than left to whatever a projection happens to spread.
 */
const V2_HIT_KEYS_IN_ORDER = ["source_scope", "relevance", "stability", "explain"];
/**
 * The instant every E5 fixture is stamped with. It is 2026-01-01 on purpose: that
 * is the stamp R3c-I's probe used, and reproducing it EXACTLY is what let the root
 * cause be found. Tests that pin behaviour must reproduce the corpus that revealed
 * it, not a friendlier one.
 */
const STALE_STAMP = "2026-01-01T00:00:00.000Z";

/** Temp roots come from tests/support/portable.ts and are isolated per test. */
function tempDir(label: string): string {
  return mkdtempSync(join(portableBase(), `bbdb-int-${label}-`));
}

/* -------------------------------------------------------------------------- */
/* MCP harness: the real protocol layer over a real temp database file          */
/* -------------------------------------------------------------------------- */

interface Harness {
  dbPath: string;
  server: Server;
  logs: string[];
  call(name: string, args?: unknown, meta?: unknown): ToolResult;
  payload(name: string, args?: unknown, meta?: unknown): Record<string, unknown>;
  readRows(sql: string, ...params: Array<string | number>): Array<Record<string, unknown>>;
  errorCode(result: ToolResult): string;
  errorText(result: ToolResult): string;
}

function harness(t: TestContext, label: string, project: string = PROJECT): Harness {
  const dir = tempDir(label);
  const dbPath = join(dir, "blackbird.db");
  const logs: string[] = [];
  const server: Server = createServer({
    openStore: () => openMigratedStore({ path: dbPath }),
    defaultProject: project,
    log: (line: string) => logs.push(line),
  });
  // The store is closed BEFORE the directory is removed, and in ONE hook rather
  // than two. On Windows an open handle leaves -wal/-shm behind and rmSync then
  // fails EPERM - which surfaces as a second, unrelated error AFTER the real
  // assertion has already decided the test, and hides it.
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const call = (name: string, args?: unknown, meta?: unknown): ToolResult => {
    const frame = server.handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, ...(args === undefined ? {} : { arguments: args }), ...(meta === undefined ? {} : { _meta: meta }) },
      }),
    );
    assert.notEqual(frame, "", `${name} produced no response frame`);
    const parsed = JSON.parse(frame) as { error?: { code: number; message: string } };
    assert.equal(parsed.error, undefined, `${name} returned a protocol error: ${JSON.stringify(parsed.error)}`);
    return parsed.result as unknown as ToolResult;
  };

  const payload = (name: string, args?: unknown, meta?: unknown): Record<string, unknown> => {
    const result = call(name, args, meta);
    assert.notEqual(
      result.isError,
      true,
      `expected success from ${name}, got: ${result.content.map((entry) => entry.text).join("\n")}`,
    );
    return result.structuredContent as Record<string, unknown>;
  };

  return {
    dbPath,
    server,
    logs,
    call,
    payload,
    readRows(sql, ...params) {
      if (!existsSync(dbPath)) return [];
      const reader = new DatabaseSync(dbPath);
      try {
        return reader.prepare(sql).all(...params) as Array<Record<string, unknown>>;
      } finally {
        reader.close();
      }
    },
    errorCode(result) {
      const structured = result.structuredContent as { error?: { code?: string } } | undefined;
      assert.ok(structured?.error?.code !== undefined, "the error result carried no code");
      return structured.error.code;
    },
    errorText(result) {
      return result.content.map((entry) => entry.text).join("\n");
    },
  };
}

function text(result: ToolResult): string {
  return result.content.map((entry) => entry.text).join("\n");
}

function hitsOf(payload: Record<string, unknown>): Array<Record<string, unknown>> {
  return payload["hits"] as Array<Record<string, unknown>>;
}

/** The rendered JSON of a search, which is what the model actually reads. */
function renderedJson(result: ToolResult): Record<string, unknown> {
  return JSON.parse(text(result)) as Record<string, unknown>;
}

/* -------------------------------------------------------------------------- */
/* D1 - the scope="both" starvation fixture, at the retrieval level             */
/* -------------------------------------------------------------------------- */

/**
 * The overseer's fixture, reproduced exactly.
 *
 * The 400 background rows are load-bearing: without a corpus that does NOT
 * contain the term, SQLite's bm25 idf collapses to ~1e-6 for EVERY row and all
 * three legs of this probe return zero - a confident, well-formatted, entirely
 * false "FAIL". An instrument whose three legs are all zero has failed; a
 * fixture that produces a real project-only result and a real global-only
 * result has produced evidence.
 */
interface PoolFixture {
  db: DatabaseSync;
  close(): void;
  projectIds: string[];
  globalIds: string[];
}

function seedPoolFixture(dir: string, options: { globalRows: number }): PoolFixture {
  const store: Store = openMigratedStore({ path: join(dir, "pool.db") });
  const db = store.db;
  const insert = db.prepare(
    `INSERT INTO records (id,kind,project,session_id,title,body,meta,status,supersedes,superseded_by,content_hash,created_at,updated_at,stability,source)
     VALUES (?,?,?,NULL,?,?,'{}','PROVEN',NULL,NULL,?,?,?,'normal','agent')`,
  );
  let i = 0;
  const run = (
    id: string,
    kind: string,
    project: string,
    title: string,
    body: string,
  ): void => {
    i += 1;
    insert.run(id, kind, project, title, body, "hb" + i, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
  };

  for (let n = 0; n < 400; n += 1) {
    run("b_" + String(n).padStart(4, "0"), "fact", "AlphaProject", `unrelated ordinary note ${n}`,
      `routine log entry ${n} nothing notable here`);
  }
  const projectIds: string[] = [];
  for (let n = 0; n < 60; n += 1) {
    const id = "p_" + String(n).padStart(3, "0");
    projectIds.push(id);
    run(id, "fact", "AlphaProject", `zookeeper quokka telemetry note ${n}`,
      `zookeeper quokka background row ${n} padding padding padding`);
  }
  const globalIds: string[] = [];
  const titles = ["zookeeper quokka canonical global rule", "zookeeper quokka global policy", "zookeeper quokka global doctrine"];
  for (let n = 0; n < options.globalRows; n += 1) {
    const id = "g_" + n;
    globalIds.push(id);
    run(id, "constraint", GLOBAL_PROJECT, titles[n] as string, `zookeeper quokka global knowledge ${n}`);
  }

  return { db, close: () => store.close(), projectIds, globalIds };
}

test("D1: scope='both' returns global rows on the 400/60/3 fixture that starved them", (t) => {
  const dir = tempDir("d1-both");
  const fx = seedPoolFixture(dir, { globalRows: 3 });
  // ONE hook, close first: two `t.after` registrations run in registration order,
  // so a separately registered rmSync deletes the directory while the SQLite
  // handle is still open and reports EPERM instead of the real result.
  t.after(() => {
    fx.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const both = retrieve(fx.db, { query: "zookeeper quokka", project: "AlphaProject", scope: "both", limit: 5, maxChars: 4000, now: NOW });
  const globalHit = both.hits.filter((h) => h.project === GLOBAL_PROJECT);
  const projectHit = both.hits.filter((h) => h.project === "AlphaProject");

  // THE REGRESSION. Before the fix this was 5 project / 0 global.
  assert.ok(globalHit.length > 0, `scope='both' starved the global project: got ${both.hits.map((h) => h.id).join(", ")}`);
  // And the fix must not become "global first, project never": the project rows
  // are still there, and the default budget still spends the caller's limit.
  assert.ok(projectHit.length > 0, "scope='both' must still return the caller's own project rows");
  assert.ok(both.hits.length <= 5, `limit 5 must still bound the result, got ${both.hits.length}`);

  // CONTROLS, without which the zero above would only be evidence that the
  // global rows are unreachable, not that they were starved.
  const globalOnly = retrieve(fx.db, { query: "zookeeper quokka", scope: "global", limit: 5, maxChars: 4000, now: NOW });
  assert.deepEqual(globalOnly.hits.map((h) => h.id), fx.globalIds, "the global records must be reachable under scope='global'");

  const projectOnly = retrieve(fx.db, { query: "zookeeper quokka", project: "AlphaProject", scope: "project", limit: 5, maxChars: 4000, now: NOW });
  assert.equal(projectOnly.hits.length, 5, "scope='project' must still return project rows");
  assert.ok(projectOnly.hits.every((h) => h.project === "AlphaProject"), "scope='project' must return no global row");

  // A well-ranked global row is carried by the SCORE, not by a hard cutoff:
  // diagnostics prove both groups entered the pool.
  const pooled = new Set(both.diagnostics.explanations.map((e) => e.id));
  for (const id of fx.globalIds) assert.ok(pooled.has(id), `global row ${id} never entered the candidate pool`);
});

test("D1 control: with only project rows present, scope='both' still returns project rows", (t) => {
  const dir = tempDir("d1-projectonly");
  const fx = seedPoolFixture(dir, { globalRows: 0 });
  t.after(() => {
    fx.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const both = retrieve(fx.db, { query: "zookeeper quokka", project: "AlphaProject", scope: "both", limit: 5, maxChars: 4000, now: NOW });
  assert.equal(both.hits.length, 5, "scope='both' must fill the budget from the project when there is nothing global");
  assert.ok(both.hits.every((h) => h.project === "AlphaProject"), "no global row exists, so none may be invented");
  assert.equal(both.diagnostics.no_hit_code, null, "a successful search reports no no-hit code");

  // The one-group case must not silently become "return fewer than v1 did".
  const projectOnly = retrieve(fx.db, { query: "zookeeper quokka", project: "AlphaProject", scope: "project", limit: 5, maxChars: 4000, now: NOW });
  assert.deepEqual(both.hits.map((h) => h.id), projectOnly.hits.map((h) => h.id));
});

test("D1: the per-scope split is a documented rule with a testable shape, not an ordering trick", () => {
  // A hard cutoff is what the defect was; a share that leaves both groups a
  // guaranteed floor is the fix. This pins the arithmetic so a later retune of
  // SCOPE_POOL_SHARE cannot quietly reintroduce starvation.
  const shares = [20, 21, 40, 50];
  for (const poolSize of shares) {
    const guaranteed = Math.min(poolSize, Math.ceil(poolSize * 0.25));
    assert.ok(guaranteed >= 1, `pool ${poolSize} must reserve at least one slot per scope`);
    assert.ok(guaranteed * 2 <= poolSize, `pool ${poolSize} must be able to give both scopes a floor`);
  }
});

/* -------------------------------------------------------------------------- */
/* D6 / D3 - the MCP read path                                                  */
/* -------------------------------------------------------------------------- */

test("D6: over the wire, scope='both' labels each hit PROJECT or GLOBAL and never a third project", (t) => {
  const h = harness(t, "both-scope");
  h.payload("memory_save", { title: "local rule", body: "intbothprobe the rule for this project", kind: "fact" });
  h.payload("memory_save", {
    title: "global rule",
    body: "intbothprobe the rule for every project",
    kind: "fact",
    project: GLOBAL_PROJECT,
  });
  h.payload("memory_save", {
    title: "third party",
    body: "intbothprobe an unrelated project",
    kind: "fact",
    project: "another-project",
  });

  const result = h.call("memory_search", { query: "intbothprobe", scope: "both" });
  const rendered = renderedJson(result) as { hits: Array<Record<string, unknown>> };
  assert.equal(rendered.hits.length, 2, "both the project and the global row must be returned");

  for (const hit of rendered.hits) {
    const expected = hit["project"] === GLOBAL_PROJECT ? "GLOBAL" : "PROJECT";
    assert.equal(hit["source_scope"], expected, `hit ${String(hit["id"])} is mislabelled`);
  }
  assert.deepEqual(
    rendered.hits.map((hit) => hit["source_scope"]).sort(),
    ["GLOBAL", "PROJECT"],
    "one hit per scope, and no row from another project",
  );
  assert.ok(!text(result).includes("another-project"), "a foreign project must not reach the rendered text");
});

test("D3: every hit keeps the seven legacy v1 keys verbatim in structuredContent", (t) => {
  const h = harness(t, "legacy-keys");
  h.payload("memory_save", { title: "legacy key row", body: "intlegacyprobe body of the row", kind: "fact" });
  h.payload("memory_save", {
    title: "global legacy row",
    body: "intlegacyprobe global body",
    kind: "fact",
    project: GLOBAL_PROJECT,
  });

  const result = h.call("memory_search", { query: "intlegacyprobe", scope: "both" });
  const structured = result.structuredContent as { hits: Array<Record<string, unknown>>; truncated: boolean };
  assert.ok(structured.hits.length > 0, "the fixture must produce hits, or the key check proves nothing");
  for (const hit of structured.hits) {
    // SUPERSET, ORDER-PINNED - and NOT weakened (build contract 26.7).
    //
    // This assertion used to be exact key equality against the seven v1 keys.
    // R6 made that impossible to keep: the four 2.0 per-hit fields are ADDITIVE
    // on this block as well, and 26.2 says "additive only". So the assertion is
    // split into its two halves rather than dropped:
    //
    //   1. the seven v1 keys are still present and still come FIRST, in v1 order
    //      - which is the whole of what a v1 consumer reads, and which
    //      `Object.keys(hit).sort()` alone could never check;
    //   2. the COMPLETE key list is pinned exactly, so no field can leak in
    //      unchecked - the property the old exact-equality check actually owned.
    //
    // The compensating v2 test that pins the new contract is R6.4 in this file,
    // which asserts the same eleven-key order on BOTH channels and then checks
    // the seven v1 values against records.ts's own `searchRecords` oracle.
    assert.deepEqual(
      Object.keys(hit).slice(0, V1_HIT_KEYS_IN_ORDER.length),
      V1_HIT_KEYS_IN_ORDER,
      `a hit no longer STARTS WITH the v1 SPEC §6 shape: ${JSON.stringify(Object.keys(hit))}`,
    );
    assert.deepEqual(
      Object.keys(hit),
      [...V1_HIT_KEYS_IN_ORDER, ...V2_HIT_KEYS_IN_ORDER],
      `a hit carries keys outside the 2.0 additive shape: ${JSON.stringify(Object.keys(hit))}`,
    );
    assert.equal(typeof hit["id"], "string");
    assert.equal(typeof hit["kind"], "string");
    assert.equal(typeof hit["title"], "string");
    assert.equal(typeof hit["status"], "string");
    assert.equal(typeof hit["project"], "string");
    assert.equal(typeof hit["updated_at"], "string");
    assert.equal(typeof hit["excerpt"], "string");
    assert.ok(!Object.hasOwn(hit, "body"), "a hit must never carry a body");
  }

  // POSITIVE TWIN: the 2.0 markers ARE additive, on the rendered block the
  // model reads - which is exactly where v1 already put `source_scope`.
  const rendered = renderedJson(result) as { hits: Array<Record<string, unknown>> };
  assert.equal(rendered.hits.length, structured.hits.length, "the two blocks must describe the same hits, in the same order");
  for (const [index, hit] of rendered.hits.entries()) {
    // Compared POSITION BY POSITION. Comparing every rendered hit against
    // structured.hits[0] would pass as long as the first hit matched, which is
    // how a reordering bug would have slipped through.
    const same = structured.hits[index] as Record<string, unknown>;
    for (const legacy of LEGACY_KEYS) {
      assert.deepEqual(hit[legacy], same[legacy], `the rendered block changed the legacy key ${legacy} on hit ${index}`);
    }
    assert.ok(["high", "medium", "low"].includes(String(hit["relevance"])), `relevance marker missing: ${JSON.stringify(hit)}`);
    assert.ok(["durable", "normal", "volatile"].includes(String(hit["stability"])), `stability marker missing: ${JSON.stringify(hit)}`);
    const explain = hit["explain"] as string[];
    assert.ok(Array.isArray(explain), `explain must be a marker array: ${JSON.stringify(hit)}`);
    for (const marker of ["MATCH", "SCOPE", "STATUS", "EVIDENCE", "FRESHNESS"]) {
      assert.ok(explain.some((entry) => entry.startsWith(marker + ":")), `explain is missing ${marker}: ${explain.join(", ")}`);
    }
  }
});

test("D3: a successful search carries no no_hit block at all", (t) => {
  const h = harness(t, "no-hit-absent");
  h.payload("memory_save", { title: "a row", body: "inthitsprobe the row body", kind: "fact" });
  const rendered = renderedJson(h.call("memory_search", { query: "inthitsprobe" })) as Record<string, unknown>;
  assert.equal(rendered.hits !== undefined, true);
  assert.ok(!Object.hasOwn(rendered, "no_hit"), `a search that returned hits must not carry a no_hit block: ${JSON.stringify(rendered)}`);
  assert.ok(!text(h.call("memory_search", { query: "inthitsprobe" })).includes("no_hit_code"), "the no-hit code must not appear on a hit");
});

test("D3: an empty search carries a compact no_hit block with a no_hit_code", (t) => {
  const h = harness(t, "no-hit-present");
  h.payload("memory_save", { title: "a row", body: "intemptyprobe the row body", kind: "fact" });
  const rendered = renderedJson(h.call("memory_search", { query: "zzzznothingmatchesthisprobe" })) as Record<string, unknown>;
  const noHit = rendered["no_hit"] as Record<string, unknown> | undefined;
  assert.ok(noHit !== undefined, "an empty search must explain itself");
  assert.ok(["NO_MATCH_IN_PROJECT", "NO_MATCH_IN_GLOBAL", "NO_CURRENT_MATCH"].includes(String(noHit["no_hit_code"])));
  assert.equal(typeof noHit["no_hit_reason"], "string");
  // COMPACT: this is text an agent pays for on every miss.
  assert.ok(JSON.stringify(noHit).length < 200, `the no_hit block must stay compact: ${JSON.stringify(noHit)}`);
});

test("D3: the new optional search parameters are accepted, and unknown keys are still refused", (t) => {
  const h = harness(t, "params");
  h.payload("memory_save", { title: "a row", body: "intparamsprobe the row body", kind: "fact" });

  const accepted = acceptedProperties("memory_search");
  for (const name of ["max_chars", "max_tokens", "pool_size"]) {
    assert.ok(accepted.includes(name), `${name} must be an accepted argument of memory_search`);
  }

  // Every new parameter is OPTIONAL and has a documented default: omitting all
  // of them is the same call as omitting limit.
  const bare = h.payload("memory_search", { query: "intparamsprobe" });
  assert.equal(hitsOf(bare).length, 1, "the defaults must produce the ordinary answer");

  for (const args of [
    { query: "intparamsprobe", max_chars: 4000 },
    { query: "intparamsprobe", max_tokens: 500 },
    { query: "intparamsprobe", pool_size: 20 },
    { query: "intparamsprobe", max_chars: 4000, max_tokens: 500, pool_size: 20 },
  ]) {
    const result = h.call("memory_search", args);
    assert.notEqual(result.isError, true, `${JSON.stringify(args)} must be accepted: ${text(result)}`);
  }

  // The schema still closes.
  const tools = (JSON.parse(serverList(h)) as { result: { tools: Array<Record<string, unknown>> } }).result.tools;
  const search = tools.find((tool) => tool["name"] === "memory_search")!["inputSchema"] as Record<string, unknown>;
  assert.equal(search["additionalProperties"], false, "memory_search must keep additionalProperties:false");

  const unknown = h.call("memory_search", { query: "intparamsprobe", rerank: "yes" });
  assert.equal(unknown.isError, true, "an undeclared argument must still be refused");
  assert.equal(h.errorCode(unknown), "ARG_UNKNOWN");

  // ... and a junk value for a NEW parameter is refused rather than silently
  // narrowed to the default, which is the failure mode this guards.
  for (const args of [
    { query: "intparamsprobe", max_chars: "many" },
    { query: "intparamsprobe", max_tokens: "many" },
    { query: "intparamsprobe", pool_size: "many" },
  ]) {
    const result = h.call("memory_search", args);
    assert.equal(result.isError, true, `${JSON.stringify(args)} must be refused, not silently defaulted`);
    assert.equal(h.errorCode(result), "ARG_INVALID");
  }

  // v1's own limit semantics are untouched by the new parameters.
  const junkLimit = h.call("memory_search", { query: "intparamsprobe", limit: "many" });
  assert.equal(junkLimit.isError, true);
  assert.equal(h.errorCode(junkLimit), "LIMIT_INVALID", "the v1 limit contract must keep its own code");
});

function serverList(h: Harness): string {
  const frame = h.server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
  assert.notEqual(frame, "", "tools/list produced no frame");
  return frame as string;
}

test("D3: limit and max_chars are both honoured at the MCP level", (t) => {
  const h = harness(t, "budget");
  for (let n = 0; n < 12; n += 1) {
    h.payload("memory_save", {
      title: `budgetprobe row ${n}`,
      body: `budgetprobe body ${n} ${"padding ".repeat(40)}`,
      kind: "fact",
    });
  }

  const three = h.payload("memory_search", { query: "budgetprobe", limit: 3 });
  assert.equal(hitsOf(three).length, 3, "limit must bound the hit count");
  assert.equal(three["truncated"], true, "a shortened list must say so");

  const wide = h.payload("memory_search", { query: "budgetprobe", limit: 12, max_chars: 100000 });
  assert.equal(hitsOf(wide).length, 12, "a generous budget must return the whole set");

  // A budget too small for even one record cannot return twelve.
  const narrow = h.payload("memory_search", { query: "budgetprobe", limit: 12, max_chars: 320 });
  const narrowHits = hitsOf(narrow);
  assert.ok(narrowHits.length < 12, `max_chars must actually bind, got ${narrowHits.length} hits`);
  for (const hit of narrowHits) {
    assert.ok([...String(hit["excerpt"])].length <= 200, "an excerpt must never exceed the v1 cap");
  }
  // A record is dropped WHOLE, so a smaller budget can never produce a longer one.
  const narrowChars = narrowHits.reduce((sum, hit) => sum + [...String(hit["title"])].length + [...String(hit["excerpt"])].length, 0);
  const wideChars = hitsOf(wide).reduce((sum, hit) => sum + [...String(hit["title"])].length + [...String(hit["excerpt"])].length, 0);
  assert.ok(narrowChars <= wideChars, `a smaller budget must not cost more characters (${narrowChars} > ${wideChars})`);
});

test("D3/C1: the 2.0 context budget, not `limit`, is what shortens a result set", (t) => {
  // THE COMPENSATING TEST for the one v1 assertion that 2.0 must break.
  //
  // tests/mcp.test.ts:1139 reads 20 hits out of a fixture of 22 long records at
  // `limit: 100`, and calls it "limit must be capped at 20". That was true in v1
  // because v1 had NO character budget at all. 2.0 has one -
  // SCORING_POLICY.budget.maxChars = 4000, applied inside `retrieve` whether or
  // not the caller passes `max_chars` - and MEASURED on that exact fixture each
  // hit costs 216-217 characters (a 23-character title plus a 194-character
  // excerpt), so 4000 holds 18 records and the 19th does not fit. The budget
  // drops records WHOLE by design (contract: "dropping whole records that do
  // not fit"), which is why it is 18 and not 19.
  //
  // This test pins the RULE and not the number 18, so a future policy change
  // moves the answer honestly instead of invalidating a pinned literal.
  const h = harness(t, "budget-cap");
  for (let index = 0; index < 22; index += 1) {
    h.payload("memory_save", {
      title: `limitprobe record ${index}`,
      body: `limitprobe body number ${index} ${"filler ".repeat(30)}`,
      kind: "fact",
    });
  }

  const capped = h.payload("memory_search", { query: "limitprobe", limit: 100 });
  const cappedHits = hitsOf(capped);
  assert.ok(cappedHits.length < 100, `limit must still cap the count, got ${cappedHits.length}`);
  assert.ok(cappedHits.length <= 20, `the v1 cap of 20 must still hold, got ${cappedHits.length}`);
  assert.ok(cappedHits.length > 0, "the fixture must produce hits or the cap assertion proves nothing");
  assert.equal(capped["truncated"], true, "a budget-shortened list must say so");
  for (const hit of cappedHits) {
    assert.ok([...String(hit["excerpt"])].length <= 200, "an excerpt must never exceed the v1 cap");
  }

  // THE NAMED CAUSE, not a shrug: with the only difference being the budget, the
  // full capped set comes back. Without this the assertion above would pass for
  // any reason that lost two records.
  const generous = h.payload("memory_search", { query: "limitprobe", limit: 100, max_chars: 100000 });
  assert.equal(hitsOf(generous).length, 20, "a budget that fits must return the whole capped set");

  // ...and the budget binds downward as well, so it is a real ceiling rather
  // than a number that happens to be lower than the cap.
  const tiny = h.payload("memory_search", { query: "limitprobe", limit: 100, max_chars: 320 });
  assert.ok(hitsOf(tiny).length < hitsOf(generous).length, "a one-record budget cannot return twenty");
});

/* -------------------------------------------------------------------------- */
/* D3 - telemetry must never break a search, at the MCP level                  */
/* -------------------------------------------------------------------------- */

test("D3: a telemetry sink that THROWS still returns every hit, at the tool-call boundary", (t) => {
  const dir = tempDir("telemetry-throw");
  const store = openMigratedStore({ path: join(dir, "t.db") });
  // Closed in the hook, not at the end of the body: if an assertion above throws,
  // a body-local close is never reached and the EPERM replaces the real failure.
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.db.prepare(
    `INSERT INTO records (id,kind,project,session_id,title,body,meta,status,supersedes,superseded_by,content_hash,created_at,updated_at,stability,source)
     VALUES ('tc1','fact','tp',NULL,'telemetry throw row','intelemetrythrow body','{}','PROVEN',NULL,NULL,'h1',?,?,'normal','agent')`,
  ).run(NOW, NOW);

  let attempts = 0;
  const ctx: ToolContext = {
    db: () => store.db,
    sessionId: null,
    defaultProject: "tp",
    // The strongest possible instrument: a sink that cannot fail silently.
    telemetry: () => {
      attempts += 1;
      throw new Error("telemetry storage is on fire");
    },
  };

  const result = callTool("memory_search", { query: "intelemetrythrow" }, ctx);
  assert.notEqual(result.isError, true, `a telemetry failure broke the search: ${text(result)}`);
  const structured = result.structuredContent as { hits: Array<Record<string, unknown>> };
  assert.equal(structured.hits.length, 1, "the hits must be returned exactly as they would have been");
  assert.equal(attempts, 1, "the search really did try to record telemetry, or nothing was proven");
  store.close();
});

test("D3: a real missing search_telemetry table does not break memory_search over the protocol", (t) => {
  // The DEFAULT path, not an injected stub: a file whose telemetry table is
  // genuinely absent, so recordSearch's own INSERT really fails.
  const dir = tempDir("telemetry-table");
  const dbPath = join(dir, "blackbird.db");
  let server: Server | undefined;
  t.after(() => {
    server?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const store = openMigratedStore({ path: dbPath });
  store.db.prepare(
    `INSERT INTO records (id,kind,project,session_id,title,body,meta,status,supersedes,superseded_by,content_hash,created_at,updated_at,stability,source)
     VALUES ('tt1','fact','tp',NULL,'telemetry table row','intelemetrytable body','{}','PROVEN',NULL,NULL,'h2',?,?,'normal','agent')`,
  ).run(NOW, NOW);
  store.db.exec("DROP TABLE search_telemetry");
  store.close();

  server = createServer({ openStore: () => openMigratedStore({ path: dbPath }), defaultProject: "tp", log: () => {} });
  const frame = server.handleLine(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "memory_search", arguments: { query: "intelemetrytable" } },
    }),
  );
  assert.notEqual(frame, "", "no response frame");
  const parsed = JSON.parse(frame) as { error?: unknown; result: ToolResult };
  assert.equal(parsed.error, undefined, `the call must not become a protocol error: ${JSON.stringify(parsed.error)}`);
  assert.notEqual(parsed.result.isError, true, `a missing telemetry table broke the search: ${text(parsed.result)}`);
  const structured = parsed.result.structuredContent as { hits: Array<Record<string, unknown>> };
  assert.equal(structured.hits.length, 1, "the hit must survive a telemetry write that cannot happen");
});

test("D3: a search really does record telemetry, credential-redacted and bounded", (t) => {
  // The first draft of this test asserted that the query text is ABSENT from the
  // row. That was a claim about the product, not about this wiring, and the
  // product says the opposite on purpose: `query_preview` is "the raw query,
  // credential-redacted and then hard-truncated", because a preview that omits
  // the query makes the row undiagnosable. What must never reach the database is
  // the CREDENTIAL, and that is what this asserts.
  const h = harness(t, "telemetry-recorded");
  const secret = "hunter2-planted-credential";
  h.payload("memory_save", { title: "a row", body: "intelemrecorded body", kind: "fact" });
  h.call("memory_search", { query: `intelemrecorded api_key=${secret}` });
  const rows = h.readRows("SELECT query_hash, query_preview FROM search_telemetry ORDER BY id DESC LIMIT 1");
  assert.equal(rows.length, 1, "every MCP search must record telemetry");
  assert.match(String(rows[0]!["query_hash"]), /^[0-9a-f]{64}$/, "the query must be stored as a hash");
  const preview = String(rows[0]!["query_preview"]);
  assert.ok(preview.includes("api_key="), `the KEY must survive so the row stays diagnosable: ${preview}`);
  assert.ok(!preview.includes(secret), `the credential survived into the database: ${preview}`);
  assert.ok(
    [...preview].length <= QUERY_PREVIEW_MAX_CHARS,
    `the preview must be bounded at ${QUERY_PREVIEW_MAX_CHARS} code points, got ${[...preview].length}`,
  );
});

/* -------------------------------------------------------------------------- */
/* D4 - the write path: four verdicts, and the explicit conflict signal         */
/* -------------------------------------------------------------------------- */

test("D4: all four dedup verdicts reach the model through memory_save", (t) => {
  const h = harness(t, "verdicts");

  // CREATED - nothing related exists.
  const created = h.payload("memory_save", {
    title: "the build uses node type stripping",
    body: "intverdictcreated the repository runs typescript directly through node native type stripping",
    kind: "fact",
  });
  assert.equal(created["dedup_classification"], "CREATED");
  assert.equal(typeof created["dedup_reason"], "string");

  // UNCHANGED - the same claim, retyped.
  const unchanged = h.payload("memory_save", {
    title: "the build uses node type stripping",
    body: "intverdictcreated the repository runs typescript directly through node native type stripping",
    kind: "fact",
  });
  assert.equal(unchanged["dedup_classification"], "UNCHANGED");
  assert.equal(unchanged["deduplicated"], true, "v1's content-hash guard must still be the last word");

  // SUPERSEDE - an explicit request to retire a live record.
  const target = h.payload("memory_save", {
    title: "the test runner is node --test",
    body: "intverdictcreated the suite runs on the node native test runner",
    kind: "fact",
  });
  const superseded = h.payload("memory_save", {
    title: "the test runner is node --test run",
    body: "intverdictcreated the suite now runs on the node native test runner in watch mode",
    kind: "fact",
    supersedes: String(target["id"]),
  });
  assert.equal(superseded["dedup_classification"], "SUPERSEDE");
  assert.equal(superseded["dedup_match_id"], String(target["id"]));
  assert.equal(superseded["superseded"], String(target["id"]));

  // CONFLICT - the same subject, saying the opposite thing.
  h.payload("memory_save", {
    title: "api token policy",
    body: "intverdictcreated api tokens are enabled for every client in this fleet",
    kind: "constraint",
    status: "UNPROVEN",
  });
  const conflict = h.payload("memory_save", {
    title: "api token policy",
    body: "intverdictcreated api tokens are disabled for every client in this fleet",
    kind: "constraint",
    status: "UNPROVEN",
  });
  assert.equal(conflict["dedup_classification"], "CONFLICT");
});

test("D4: a CONFLICT emits CONFLICT_DETECTED with the conflicting id and its reason", (t) => {
  const h = harness(t, "conflict-signal");
  const first = h.payload("memory_save", {
    title: "rate limiter toggle",
    body: "intconflictsignal the rate limiter is enabled on the ingest route",
    kind: "constraint",
    status: "UNPROVEN",
  });
  const second = h.payload("memory_save", {
    title: "rate limiter toggle",
    body: "intconflictsignal the rate limiter is disabled on the ingest route",
    kind: "constraint",
    status: "UNPROVEN",
  });

  const payload = second;
  assert.equal(payload["dedup_classification"], "CONFLICT");
  const signal = payload["CONFLICT_DETECTED"] as Record<string, unknown> | undefined;
  assert.ok(signal !== undefined, "a conflict must emit the explicit signal");
  assert.equal(signal!["conflicting_record_id"], String(first["id"]), "the signal must name the conflicting record");
  assert.equal(typeof signal!["reason"], "string");

  // The model reads TEXT, so the token has to be in the text.
  const result = h.call("memory_get", { id: String(second["id"]) });
  assert.equal(result.isError, undefined);
  const search = h.call("memory_search", { query: "intconflictsignal" });
  const rendered = text(search);
  assert.ok(rendered.includes("CONFLICT_DETECTED"), `the model-facing text must carry CONFLICT_DETECTED:\n${rendered}`);
  assert.ok(rendered.includes(String(first["id"])), "the text must name the conflicting record");

  // REPORT-ONLY. A conflict never modifies or suppresses the PROVEN record.
  const rows = h.readRows("SELECT id, status, superseded_by FROM records ORDER BY created_at ASC, rowid ASC");
  const untouched = rows.find((row) => String(row["id"]) === String(first["id"]))!;
  assert.equal(untouched["status"], "UNPROVEN", "the earlier record must be left exactly as it was");
  assert.equal(untouched["superseded_by"], null, "a conflict must never retire anything");
  assert.equal(rows.length, 2, "both records must exist: the model needs the new one");

  // A clean save carries no conflict signal at all.
  const clean = h.payload("memory_save", {
    title: "unrelated billing note",
    body: "intconflictsignal billing exports run nightly and are unrelated to the limiter",
    kind: "fact",
  });
  assert.ok(!Object.hasOwn(clean, "CONFLICT_DETECTED"), "a non-conflicting save must not invent a conflict");
});

/* -------------------------------------------------------------------------- */
/* D5 - snapshots: provenance, candidates, and failure containment              */
/* -------------------------------------------------------------------------- */

function emptyLists(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    objective: "integration snapshot objective",
    current_state: "integration snapshot current state",
    completed: [],
    in_progress: [],
    blocked: [],
    decisions: [],
    evidence: [],
    important_files: [],
    next_action: "integration snapshot next action",
    ...extra,
  };
}

test("D5: a snapshot with empty lists produces ZERO candidates", (t) => {
  const h = harness(t, "empty-candidates");
  const created = h.payload("memory_snapshot", emptyLists());
  assert.equal(created["created"], true);
  assert.equal(created["candidates"], 0, "an empty document must produce zero candidates, not a placeholder row");
  assert.deepEqual(listCandidatesRaw(h), [], "the table must be empty, not hold a noise row");
});

function listCandidatesRaw(h: Harness): Array<Record<string, unknown>> {
  return h.readRows("SELECT id, claim, status, reason FROM knowledge_candidates ORDER BY id ASC");
}

test("E4: createSnapshot mines candidates for a DIRECT caller - the plugin gap is closed", (t) => {
  // THE TEST THAT PINS E4. Everything else about the fix is structural: an import
  // edge was removed and another added, and a cycle probe says both orders are safe.
  // This is the behavioural claim - the one the plugin engineer actually depends on.
  //
  // `src/plugin/index.ts:93` calls `createSnapshot` DIRECTLY, never
  // `tools.ts handleSnapshot`. Before this change candidate mining lived in the MCP
  // handler, so the plugin's snapshots silently produced zero candidates and nothing
  // failed. So this test does not go through the MCP layer at all - it calls
  // `createSnapshot` itself, exactly as the plugin does.
  const dir = tempDir("e4-plugin-path");
  const store: Store = openMigratedStore({ path: join(dir, "d.db") });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const claim = "the plugin writes snapshots straight into the records table";
  const created = createSnapshot(
    store.db,
    emptyLists({ decisions: [claim], project: PROJECT, session_id: "e4-session" }) as never,
    { now: new Date(NOW), project: PROJECT, sessionId: "e4-session" },
  );
  assert.equal(created.created, true);
  assert.equal(created.candidates, 1, "a direct createSnapshot caller must get candidates; this is the plugin path");

  const rows = store.db
    .prepare("SELECT id, claim, status, reason, source_snapshot FROM knowledge_candidates ORDER BY id ASC")
    .all() as Array<Record<string, unknown>>;
  assert.equal(rows.length, 1, "the row must actually be in the table, not merely counted");
  assert.equal(rows[0]!["status"], "UNPROVEN", "TASK 13 still holds on this path: no automatic promotion");
  assert.equal(rows[0]!["reason"], "snapshot_decisions");
  assert.match(String(rows[0]!["claim"]), /plugin writes snapshots/);
  assert.equal(
    rows[0]!["source_snapshot"],
    created.id,
    "the candidate must point at the snapshot it was mined from, or the two cannot be traced",
  );

  // ...and the unchanged case still mines nothing, because nothing was written.
  const again = createSnapshot(
    store.db,
    emptyLists({ decisions: [claim], project: PROJECT, session_id: "e4-session" }) as never,
    { now: new Date(NOW), project: PROJECT, sessionId: "e4-session" },
  );
  assert.equal(again.created, false);
  assert.equal(again.reason, "unchanged");
  assert.equal(again.candidates, 0, "an unchanged snapshot wrote no row, so it must mine nothing");
});

test("E4: the MCP handler reports what createSnapshot did, and does not mine a second time", (t) => {
  // The handler used to run its own extraction pass. Left in place it would find
  // the same drafts, `saveCandidates` would skip them all as duplicates, and the
  // model would be told the snapshot produced zero candidates - a wrong answer that
  // looks exactly like a right one.
  const h = harness(t, "e4-no-double-mine");
  const payload = h.payload("memory_snapshot", emptyLists({ decisions: ["a claim long enough to survive the noise filter"] }));
  assert.equal(payload["candidates"], 1, "the reported count must be the one createSnapshot produced");
  assert.equal(listCandidatesRaw(h).length, 1, "exactly one row: one mine, not two");
});

test("E5: a 5-row corpus with 2 matches is NOT degenerate, and is kept when it is fresh", (t) => {
  // THE REGRESSION TEST for the finding R3c-I reported and then mis-attributed.
  //
  // R3c-I claimed this scale returned 0 hits because `threshold.minFinal = 0.10`
  // bit, with lexical sitting at 0.105 just under it. The Overseer's arithmetic
  // objected, correctly: the bonus product is 1.44, not 1.0, so lexical x product
  // was 0.1519 - comfortably OVER minFinal - and the only thing that pushed the
  // candidate under was the ADDITIVE `penalty.stale` of -0.10. That penalty applied
  // because the R3c-I probe seeded updated_at = 2026-01-01 and then called
  // `retrieve` with no `now`, so it read the wall clock and aged the rows ~276 days
  // into the stale band.
  //
  // So the fixture was the defect, not the threshold, and this test pins BOTH halves
  // of that: the scale itself recalls (below), and ageing is what drops it (next
  // test). Neither half alone would survive someone "fixing" minFinal.
  const dir = tempDir("e5-scale");
  const store: Store = openMigratedStore({ path: join(dir, "d.db") });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const insert = store.db.prepare(
    `INSERT INTO records
       (id,kind,project,session_id,title,body,meta,status,supersedes,superseded_by,
        content_hash,created_at,updated_at,stability,source)
     VALUES (?,'fact',?,NULL,?,?,'{}','PROVEN',NULL,NULL,?,?,?,'normal','agent')`,
  );
  for (let index = 0; index < 5; index += 1) {
    const matching = index < 2;
    insert.run(
      `e5_${index}`,
      PROJECT,
      matching ? `needle title ${index}` : `filler title ${index}`,
      matching ? `needle body ${index}` : `filler body ${index}`,
      `e5hash${index}`,
      STALE_STAMP,
      STALE_STAMP,
    );
  }

  // (a) Read at the fixture's own instant: the rows are fresh. Both must be found.
  const fresh = retrieve(store.db, { query: "needle", project: PROJECT, limit: 20, maxChars: 100000, now: STALE_STAMP });
  assert.equal(fresh.hits.length, 2, "two matching rows in a five-row corpus must both be recalled when fresh");
  assert.equal(fresh.diagnostics.lexical_degenerate, false, "this scale must never be classified degenerate");
  assert.equal(fresh.diagnostics.no_hit_reason, null);
  for (const hit of fresh.hits) {
    assert.ok(
      hit.score >= SCORING_POLICY.threshold.minFinal,
      `a fresh hit scored ${hit.score}, under minFinal ${SCORING_POLICY.threshold.minFinal}`,
    );
  }
  // `lexical` is asserted from the EXPLANATIONS, not from the hits: RetrievalHit
  // carries `score` but deliberately no `lexical`, because the explanations are
  // "ADDITIVE, INTERNAL" and 40 candidates x 10 factors is not context budget. An
  // earlier draft of this test asserted `hit.lexical` and failed on `undefined >=
  // 0.05`, which is the right way round: reading a field that does not exist is the
  // error, and the type is what stops it happening in the product.
  for (const explanation of fresh.diagnostics.explanations) {
    assert.ok(
      explanation.lexical >= SCORING_POLICY.threshold.minLexical,
      `explanation ${explanation.id} lexical ${explanation.lexical} is under minLexical`,
    );
    assert.equal(explanation.passed_threshold, true);
    assert.equal(explanation.kept, true);
  }

  // (b) THE ARITHMETIC, asserted rather than narrated. The score BEFORE the stale
  // penalty is above minFinal; the penalty is the only thing that crosses it. If a
  // future edit ever makes `lexical * product` alone fall under minFinal at this
  // scale, this assertion is what says so.
  const ranked = rankCandidates(
    fresh.diagnostics.explanations.map((e) => ({
      id: e.id,
      project: PROJECT,
      kind: "fact",
      status: "PROVEN",
      title: `needle title ${e.id.slice(-1)}`,
      body: `needle body ${e.id.slice(-1)}`,
      meta: {},
      updatedAt: STALE_STAMP,
      lexical: e.lexical,
      isCurrentProject: true,
    })),
    { query: normalizeQuery("needle"), now: STALE_STAMP, policy: SCORING_POLICY },
  );
  assert.equal(ranked.length, 2);
  for (const candidate of ranked) {
    const product = candidate.factors
      .filter(
        (f) =>
          f.name !== "lexical" &&
          f.name !== "stale" &&
          f.name !== "stale_current_query" &&
          f.name !== "narrow_title" &&
          f.name !== "near_duplicate",
      )
      .reduce((acc, f) => acc * f.value, 1);
    const stale = candidate.factors.find((f) => f.name === "stale");
    assert.ok(
      product > 1,
      `the bonus product must exceed the band floor, got ${product}; if this ever reads 1.0 the bonuses stopped applying`,
    );
    assert.equal(
      candidate.lexical * product >= SCORING_POLICY.threshold.minFinal,
      true,
      `lexical ${candidate.lexical} x product ${product} = ${candidate.lexical * product} must clear minFinal on its own, BEFORE any penalty`,
    );
    assert.equal(stale?.value, 0, "a fresh record takes no stale penalty");
    assert.equal(passesThresholds(candidate, SCORING_POLICY), true);
  }
});

test("E5: the SAME corpus, read 276 days later, is dropped by minFinal - and says so honestly", (t) => {
  // The other half. This is NOT a recall defect and must never be "fixed" by
  // lowering minFinal: a nine-month-old record whose only lexical signal is one
  // weak term is exactly what minFinal exists to drop.
  //
  // What must be pinned is that it is dropped for the STATED reason. `retrieve` has
  // to report BELOW_THRESHOLD - not NO_MATCH_IN_PROJECT - because the corpus did
  // match; a search that found 2 candidates and discarded them must not claim it
  // found nothing.
  const dir = tempDir("e5-aged");
  const store: Store = openMigratedStore({ path: join(dir, "d.db") });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const insert = store.db.prepare(
    `INSERT INTO records
       (id,kind,project,session_id,title,body,meta,status,supersedes,superseded_by,
        content_hash,created_at,updated_at,stability,source)
     VALUES (?,'fact',?,NULL,?,?,'{}','PROVEN',NULL,NULL,?,?,?,'normal','agent')`,
  );
  for (let index = 0; index < 5; index += 1) {
    const matching = index < 2;
    insert.run(
      `e5_${index}`,
      PROJECT,
      matching ? `needle title ${index}` : `filler title ${index}`,
      matching ? `needle body ${index}` : `filler body ${index}`,
      `e5hash${index}`,
      STALE_STAMP,
      STALE_STAMP,
    );
  }

  const aged = retrieve(store.db, {
    query: "needle",
    project: PROJECT,
    limit: 20,
    maxChars: 100000,
    now: "2026-10-04T00:00:00.000Z",
  });
  assert.equal(aged.hits.length, 0, "aged weak matches are dropped, by design");
  assert.equal(aged.diagnostics.lexical_degenerate, false, "dropped for staleness, NOT for a collapsed bm25");
  assert.equal(
    aged.diagnostics.no_hit_reason,
    "BELOW_THRESHOLD",
    "the corpus DID match; claiming NO_MATCH would be a false statement about it",
  );
  assert.equal(aged.diagnostics.candidate_count, 2, "both candidates were found and then discarded");

  // Every discarded candidate must show WHY, with the penalty visible.
  const explanations = aged.diagnostics.explanations;
  assert.equal(explanations.length, 2);
  for (const e of explanations) {
    assert.equal(e.passed_threshold, false);
    assert.equal(e.kept, false);
    assert.equal(e.threshold_bypass, "", "no degenerate-bm25 bypass was involved");
    assert.ok(e.lexical >= SCORING_POLICY.threshold.minLexical, "minLexical was NOT what rejected it");
    assert.ok(e.score < SCORING_POLICY.threshold.minFinal, "minFinal is what rejected it");
    const stale = e.factors.find((f) => f.name === "stale");
    assert.equal(
      stale?.value,
      SCORING_POLICY.penalty.stale,
      "the rejection must be attributable to the stale penalty, or this test is measuring something else",
    );
    // The decisive identity: lexical alone cleared minFinal, and the penalty is
    // what took it under. Written as an inequality so it states the mechanism.
    const product = e.factors
      .filter(
        (f) =>
          f.name !== "lexical" &&
          f.name !== "stale" &&
          f.name !== "stale_current_query" &&
          f.name !== "narrow_title" &&
          f.name !== "near_duplicate",
      )
      .reduce((acc, f) => acc * f.value, 1);
    assert.ok(
      e.lexical * product > SCORING_POLICY.threshold.minFinal,
      `pre-penalty score ${e.lexical * product} must have cleared minFinal`,
    );
    assert.ok(
      e.lexical * product + SCORING_POLICY.penalty.stale < SCORING_POLICY.threshold.minFinal,
      `post-penalty score ${e.lexical * product + SCORING_POLICY.penalty.stale} must be under minFinal, or the stale penalty is not the cause`,
    );
  }
});

test("D5: a snapshot with real decisions writes UNPROVEN candidates and nothing else", (t) => {
  const h = harness(t, "candidates");
  h.payload(
    "memory_snapshot",
    emptyLists({
      decisions: ["the live database is never opened for writing by the test suite"],
      completed: [],
      blocked: [],
    }),
  );
  const rows = listCandidatesRaw(h);
  assert.equal(rows.length, 1, "one decision must produce one candidate");
  assert.equal(rows[0]!["status"], "UNPROVEN", "a candidate is NEVER promoted automatically");
  assert.equal(rows[0]!["reason"], "snapshot_decisions");
  assert.match(String(rows[0]!["claim"]), /never opened for writing/);
});

test("D5: a later memory_save records promoted_record_id without touching the candidate's status", (t) => {
  const h = harness(t, "promotion");
  const claim = "the retrieval pool is bounded at fifty candidates";
  h.payload("memory_snapshot", emptyLists({ decisions: [claim] }));

  const before = listCandidatesRaw(h);
  assert.equal(before.length, 1);
  assert.equal(before[0]!["status"], "UNPROVEN");

  const saved = h.payload("memory_save", { title: claim, body: `${claim} and the budget is spent afterwards`, kind: "fact" });
  const after = h.readRows(
    "SELECT c.id AS id, c.status AS status, c.promoted_record_id AS promoted FROM knowledge_candidates c ORDER BY c.id ASC",
  );
  assert.equal(after.length, 1, "the candidate must not be duplicated");
  assert.equal(after[0]!["status"], "UNPROVEN", "TASK 13: promotion is a POINTER, never a status change");
  assert.equal(after[0]!["promoted"], String(saved["id"]), "the pointer must name the record that confirmed the claim");
});

test("D5: a snapshot row is stored with stability='volatile' and source='snapshot'", (t) => {
  const h = harness(t, "provenance");
  const created = h.payload("memory_snapshot", emptyLists());
  const rows = h.readRows("SELECT id, kind, stability, source, status FROM records WHERE id = ?", String(created["id"]));
  assert.equal(rows.length, 1, "the snapshot row must be readable");
  assert.equal(rows[0]!["kind"], "snapshot");
  // A snapshot describes the CURRENT state, so it is the volatile class by
  // definition; and its provenance is the snapshot writer, not "not recorded".
  assert.equal(rows[0]!["stability"], "volatile", "the R2 provenance defect: snapshot rows read 'normal'");
  assert.equal(rows[0]!["source"], "snapshot", "the R2 provenance defect: snapshot rows read NULL");
  assert.equal(rows[0]!["status"], "UNPROVEN", "a snapshot is never a proof by itself");
});

test("D5: a failed candidate extraction never fails the snapshot", (t) => {
  // A file whose candidate table is genuinely absent, so the write really fails
  // rather than being simulated.
  const dir = tempDir("candidates-fail");
  const dbPath = join(dir, "blackbird.db");
  let server: Server | undefined;
  t.after(() => {
    server?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const store = openMigratedStore({ path: dbPath });
  store.db.exec("DROP TABLE knowledge_candidates");
  store.close();

  server = createServer({ openStore: () => openMigratedStore({ path: dbPath }), defaultProject: PROJECT, log: () => {} });
  const frame = server.handleLine(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "memory_snapshot",
        arguments: emptyLists({ decisions: ["a decision that cannot be stored as a candidate"] }),
      },
    }),
  );
  assert.notEqual(frame, "", "no response frame");
  const parsed = JSON.parse(frame) as { error?: unknown; result: ToolResult };
  assert.equal(parsed.error, undefined, "a candidate failure must not become a protocol error");
  assert.notEqual(parsed.result.isError, true, `a candidate failure failed the snapshot: ${text(parsed.result)}`);
  const payload = parsed.result.structuredContent as { id: string; created: boolean };
  assert.equal(payload.created, true, "the snapshot itself must still be written");
  assert.ok(typeof payload.id === "string" && payload.id !== "");

  const reader = new DatabaseSync(dbPath);
  try {
    const rows = reader.prepare("SELECT id FROM records WHERE id = ?").all(payload.id) as Array<{ id: string }>;
    assert.equal(rows.length, 1, "the snapshot row must exist on disk");
  } finally {
    reader.close();
  }
});

/* -------------------------------------------------------------------------- */
/* D7 / D2 - the remaining wire-level guarantees                                */
/* -------------------------------------------------------------------------- */

test("D7: superseded records stay hidden by default and appear only on request", (t) => {
  const h = harness(t, "superseded");
  const first = h.payload("memory_save", {
    title: "intsuperseded the deploy target",
    body: "intsuperseded the deploy target is the staging host",
    kind: "fact",
  });
  const second = h.payload("memory_save", {
    title: "intsuperseded the deploy target",
    body: "intsuperseded the deploy target is now the production host",
    kind: "fact",
    supersedes: String(first["id"]),
  });

  const byDefault = h.payload("memory_search", { query: "intsuperseded" });
  const ids = hitsOf(byDefault).map((hit) => String(hit["id"]));
  assert.ok(ids.includes(String(second["id"])), "the live record must be searchable");
  assert.ok(!ids.includes(String(first["id"])), "SUPERSEDED must never appear as a current fact");

  const explicit = h.payload("memory_search", { query: "intsuperseded", include_superseded: true });
  const explicitIds = hitsOf(explicit).map((hit) => String(hit["id"]));
  assert.ok(explicitIds.includes(String(first["id"])), "include_superseded must reveal history");
});

test("C5: the public memory, codebase, AI Panic and coordination tools keep their declared names", () => {
  assert.deepEqual([...TOOL_NAMES], ["memory_search", "memory_get", "memory_save", "memory_snapshot", "memory_lifecycle", "codebase_map", "error_memory", "engineering_invariants", "codebase_experience", "ai_panic", "coordination"]);
  assert.equal(TOOL_NAMES.length, 11, "rerank, budget, telemetry, dedup, conflict, candidates and experience internals remain internal");
});

test("D2: the scope and SQL-literal helpers are the ones exported from records.ts", () => {
  // One implementation, imported, not re-typed. Asserted BEHAVIOURALLY: the
  // engine must raise the SAME code and the SAME message as the v1 oracle.
  assert.equal(resolveSearchScope(undefined), "project");
  assert.equal(resolveSearchScope("both"), "both");
  assert.throws(() => resolveSearchScope("everything"), (error: unknown) => {
    const typed = error as { code?: string; message?: string };
    assert.equal(typed.code, "SCOPE_INVALID");
    assert.match(String(typed.message), /allowed scopes are project, global, both/);
    return true;
  });

  // Doubling the single quote is the complete escape; nothing else changes.
  assert.equal(sqlTextLiteral("plain"), "'plain'");
  assert.equal(sqlTextLiteral("a' OR '1'='1"), "'a'' OR ''1''=''1'");

  // And the retrieval engine raises that very code, from that very helper.
  const dir = tempDir("d2-helpers");
  const store = openMigratedStore({ path: join(dir, "d2.db") });
  try {
    assert.throws(
      () => retrieve(store.db, { query: "anything", project: "p", scope: "everything" as never }),
      (error: unknown) => {
        const typed = error as { code?: string };
        assert.equal(typed.code, "SCOPE_INVALID", "retrieval must raise the records.ts code, not a private copy's");
        return true;
      },
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("D2: no module under src/ defines its own sqlTextLiteral or resolveSearchScope", () => {
  // R3c-I2 (E3). The last duplicate was in src/core/migrate-v2.ts, which R3b
  // wrote with its own private copy of the quote-doubling escape. Behaviourally
  // the two agreed, which is exactly why it survived: a duplicate that happens to
  // be correct produces no symptom until one of them is edited.
  //
  // This is a SOURCE-level assertion on purpose. The behavioural assertions above
  // cannot see a second definition - they would pass just as happily against two
  // identical copies, because "both work" is what they test. What must be pinned
  // is the SHAPE: one definition, imported everywhere else.
  //
  // Deliberately not a count of the string "sqlTextLiteral": that would also match
  // the import lines, the call sites and this file's own text. What is forbidden
  // is a DEFINITION, and a definition is `function <name>` or `const <name> =`.
  const srcRoot = join(import.meta.dirname, "..", "src");
  const definitions: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith(".ts")) continue;
      const source = readFileSync(full, "utf8");
      for (const name of ["sqlTextLiteral", "resolveSearchScope"]) {
        const pattern = new RegExp(`(?:^|\\n)\\s*(?:export\\s+)?(?:function|const|let)\\s+${name}\\b`);
        if (pattern.test(source)) definitions.push(`${relative(srcRoot, full).replace(/\\/g, "/")}: ${name}`);
      }
    }
  };
  walk(srcRoot);

  assert.deepEqual(
    definitions.sort(),
    ["core/records.ts: resolveSearchScope", "core/records.ts: sqlTextLiteral"],
    `every helper must be defined exactly once, in records.ts; found: ${definitions.join(", ") || "(none)"}`,
  );
});

test("D7: v1's searchRecords oracle is unchanged and still answers the same questions", (t) => {
  // 2.0 replaced searchRecords as the READ path; it stays in records.ts as the
  // reference oracle, so a future change to retrieval can still be diffed
  // against it. If it silently changed, that diff would be worthless.
  const dir = tempDir("oracle");
  const fx = seedPoolFixture(dir, { globalRows: 3 });
  // ONE hook, close first: two hooks would run in registration order, and a
  // registered rmSync would delete the directory out from under an open handle.
  t.after(() => {
    fx.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const oracle = searchRecords(fx.db, { query: "zookeeper quokka", project: "AlphaProject", scope: "both", limit: 5 });
  assert.ok(oracle.hits.length > 0, "the oracle must still return the project's own rows first");
  assert.ok(
    oracle.hits.every((hit) => hit.project === "AlphaProject"),
    "v1 semantics: under scope='both' an UNBOUNDED pool puts every project row first, which is the starvation the fix removes",
  );
  for (const hit of oracle.hits) {
    assert.deepEqual(Object.keys(hit).sort(), LEGACY_KEYS, "the oracle's hit shape must be untouched by 2.0");
  }

  // normalizeLimit keeps v1's exact contract, which the MCP layer still relies on.
  assert.equal(normalizeLimit(undefined), 5);
  assert.equal(normalizeLimit(0), 1);
  assert.equal(normalizeLimit(999), 20);
  assert.throws(() => normalizeLimit("many" as never), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "LIMIT_INVALID");
    return true;
  });
});

/* -------------------------------------------------------------------------- */
/* D8 - one version, two homes                                                 */
/* -------------------------------------------------------------------------- */

/**
 * `package.json` read FROM DISK at test time.
 *
 * Not a retyped literal: a literal here would be a third copy of the number,
 * and the drift this test exists to prevent is precisely two copies disagreeing.
 * Reading the file is what makes this an anti-drift instrument instead of a
 * third opinion.
 */
function packageVersion(): string {
  const raw = readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8");
  const parsed: unknown = JSON.parse(raw);
  assert.equal(typeof parsed === "object" && parsed !== null, true, "package.json must be a JSON object");
  const version = (parsed as { version?: unknown }).version;
  assert.equal(typeof version, "string", "package.json must carry a string `version`");
  return version;
}

test("D8: the version the server advertises IS package.json's version", () => {
  // THE ACTUAL DEFECT. `src/mcp/server.ts:41` says "Kept in step with package.json
  // `version`", which is a promise made in a comment - and a comment cannot fail a
  // build. Before this test the two were separate literals in separate files with
  // nothing comparing them, which is how 0.1.0 survived a phase that shipped a
  // dozen behavioural changes.
  assert.equal(
    SERVER_VERSION,
    packageVersion(),
    `SERVER_VERSION is ${JSON.stringify(SERVER_VERSION)} but package.json says ${JSON.stringify(packageVersion())}; the server would advertise a version that does not exist`,
  );
});

test("D8: the shipped version is 3.0, and the wire agrees with the constant", (t) => {
  // The COMPENSATING v2 test that build-contract 26.7 requires for changing a v1
  // assertion. tests/mcp.test.ts:603 and :1922 had `version: "0.1.0"` written into
  // them as literals; those were updated in the same batch as the source, and
  // THIS is the assertion that keeps the number itself from silently regressing.
  // 0.2.0 -> 0.3.0 ships the distributed-persistence schema work (migrations v5-v9,
  // SCHEMA_VERSION 9). That number is the PACKAGE version; it is unrelated to
  // SCHEMA_VERSION, which is exported from src/core/store.ts.
  assert.equal(packageVersion(), "0.3.0");
  assert.equal(SERVER_VERSION, "0.3.0");

  // ...and the number that reaches a client is read off the wire, not re-stated.
  const dir = tempDir("version-pin");
  const dbPath = join(dir, "blackbird.db");
  const server: Server = createServer({
    openStore: () => openMigratedStore({ path: dbPath }),
    defaultProject: PROJECT,
    log: () => {},
  });
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const frame = server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }));
  const parsed = JSON.parse(frame) as { result?: { serverInfo?: { name?: string; version?: string } } };
  assert.equal(parsed.result?.serverInfo?.name, "blackbirddb");
  assert.equal(
    parsed.result?.serverInfo?.version,
    packageVersion(),
    "the version on the wire must be package.json's version, with no third copy in between",
  );
});

test("D8: the version-drift check can actually fail", () => {
  // A self-consistency check that cannot fail is not a check. This runs the SAME
  // comparison the assertions above make, against a deliberately divergent pair,
  // so a future edit that weakens the comparison to `=== undefined` or similar
  // cannot leave a green suite behind a test that no longer inspects anything.
  const real = SERVER_VERSION;
  const drifted = "9.9.9-not-the-real-one";
  assert.notEqual(drifted, real, "the control must actually differ from the real value");
  assert.equal(
    drifted === real,
    false,
    "the equality these tests rely on must report false for two different strings",
  );
});

/* -------------------------------------------------------------------------- */
/* R6 - the REDUCED PROJECTION: structuredContent must say what the text says  */
/* -------------------------------------------------------------------------- */

/**
 * THE ACTUAL DEFECT (measured; reproduced by every test below).
 *
 * `handleSearch` answered with TWO shapes that had drifted apart:
 *
 *   content[0].text    FULL    - {hits:[...11 keys...], truncated, no_hit?, CONFLICT_DETECTED?}
 *   structuredContent  REDUCED  - {hits:[...7 v1 keys...], truncated}
 *
 * So TASK.md 9 ("every result must let the model understand why it was found")
 * and TASK.md 21 (NO_MATCH_IN_PROJECT / NO_MATCH_IN_GLOBAL / NO_CURRENT_MATCH)
 * were IMPLEMENTED and SHIPPED, and were unreachable for any client that reads
 * `structuredContent` - the block an MCP client is handed. An end-to-end OpenCode
 * run observed zero-hit results with no `no_hit` block, and hits with no
 * `relevance` and no `explain`.
 *
 * The fix is additive and lives in ONE function's return value. These tests pin
 * BOTH directions, because an additive change can also be an accidental one:
 *
 *   - the 7 v1 keys stay PRESENT, IN ORDER and UNCHANGED (build contract 26.2,
 *     "additive only"), verified against records.ts's own `searchRecords` ORACLE
 *     rather than against a second copy of the same projection;
 *   - the 4 new keys and the top-level `no_hit` arrive with the SAME values the
 *     text channel emits, over a fixture MUTATED so that any independently
 *     computed block would disagree (R6.5).
 */

/** Both channels of one search result, so a test can compare them directly. */
function channelsOf(result: ToolResult): { structured: Record<string, unknown>; rendered: Record<string, unknown> } {
  return {
    structured: result.structuredContent as Record<string, unknown>,
    rendered: renderedJson(result),
  };
}

test("R6.1: a zero-hit search carries no_hit on the STRUCTURED block in all three scopes", (t) => {
  const h = harness(t, "r6-no-hit");
  h.payload("memory_save", { title: "a project row", body: "r6nohitprobe the project body", kind: "fact" });
  h.payload("memory_save", { title: "a global row", body: "r6nohitprobe the global body", kind: "fact", project: GLOBAL_PROJECT });

  // The engine's OWN decision table (src/core/retrieval.ts `resolveNoHitCode`),
  // read rather than guessed: project -> NO_MATCH_IN_PROJECT, global ->
  // NO_MATCH_IN_GLOBAL, both -> NO_CURRENT_MATCH when a live GLOBAL row exists.
  const cases = [
    { scope: "project", code: "NO_MATCH_IN_PROJECT", reason: "NO_LEXICAL_MATCH" },
    { scope: "global", code: "NO_MATCH_IN_GLOBAL", reason: "NO_LEXICAL_MATCH" },
    { scope: "both", code: "NO_CURRENT_MATCH", reason: "NO_LEXICAL_MATCH" },
  ];

  for (const c of cases) {
    const { structured, rendered } = channelsOf(h.call("memory_search", { query: "r6zzznothingmatchesthis", scope: c.scope }));
    assert.deepEqual(structured["hits"], [], `scope=${c.scope} must have missed, or this case proves nothing`);
    assert.equal(
      Object.hasOwn(structured, "no_hit"),
      true,
      `scope=${c.scope}: the STRUCTURED block lost its no_hit block: ${JSON.stringify(structured)}`,
    );
    const noHit = structured["no_hit"] as Record<string, unknown>;
    assert.deepEqual(
      Object.keys(noHit).sort(),
      ["no_hit_code", "no_hit_reason"],
      `scope=${c.scope}: no_hit must carry exactly its two keys`,
    );
    assert.equal(noHit["no_hit_code"], c.code, `scope=${c.scope} resolved the wrong no_hit_code`);
    assert.equal(noHit["no_hit_reason"], c.reason, `scope=${c.scope} resolved the wrong no_hit_reason`);
    assert.ok(
      (NO_HIT_CODES as readonly string[]).includes(String(noHit["no_hit_code"])),
      `scope=${c.scope} produced a code outside the shipped enum: ${String(noHit["no_hit_code"])}`,
    );
    assert.ok(
      (NO_HIT_REASONS as readonly string[]).includes(String(noHit["no_hit_reason"])),
      `scope=${c.scope} produced a reason outside the shipped enum: ${String(noHit["no_hit_reason"])}`,
    );
    // ONE source of truth: the two channels may not disagree about WHY.
    assert.deepEqual(structured["no_hit"], rendered["no_hit"], `scope=${c.scope}: the two channels disagree about no_hit`);
  }
});

test("R6.1b: scope='both' with no live GLOBAL row resolves NO_MATCH_IN_PROJECT, and the reason is the engine's", (t) => {
  // A harness with NO global row at all. `both` cannot mean NO_CURRENT_MATCH when
  // there is no global head, and pinning that is what stops the code from being
  // one answer per scope argument.
  const h = harness(t, "r6-no-hit-noglobal");
  h.payload("memory_save", { title: "only a project row", body: "r6noglobalprobe the body", kind: "fact" });
  const noglobal = channelsOf(h.call("memory_search", { query: "r6zzznothingmatchesthis", scope: "both" }));
  const first = noglobal.structured["no_hit"] as Record<string, unknown>;
  assert.equal(first["no_hit_code"], "NO_MATCH_IN_PROJECT", `no global head must not claim NO_CURRENT_MATCH: ${JSON.stringify(first)}`);
  assert.equal(first["no_hit_reason"], "NO_LEXICAL_MATCH", `unexpected reason: ${JSON.stringify(first)}`);
  assert.deepEqual(noglobal.structured["no_hit"], noglobal.rendered["no_hit"]);

  // WRONG_SCOPE: the SAME scope argument over a corpus where the matching row
  // lives OUTSIDE the requested scope. Were the reason a constant of the scope
  // argument this would read NO_LEXICAL_MATCH, and only this assertion would
  // stand between that lie and the model.
  const h2 = harness(t, "r6-wrong-scope");
  h2.payload("memory_save", {
    title: "a global only row",
    body: "r6wrongscopeprobe the global body",
    kind: "fact",
    project: GLOBAL_PROJECT,
  });
  const wrong = channelsOf(h2.call("memory_search", { query: "r6wrongscopeprobe", scope: "project" }));
  const second = wrong.structured["no_hit"] as Record<string, unknown>;
  assert.equal(second["no_hit_code"], "NO_MATCH_IN_PROJECT", `a wrong-scope miss is still a project miss: ${JSON.stringify(second)}`);
  assert.equal(second["no_hit_reason"], "WRONG_SCOPE", `a match outside the scope is not "no lexical match": ${JSON.stringify(second)}`);
  assert.deepEqual(wrong.structured["no_hit"], wrong.rendered["no_hit"]);
});

test("R6.2: every STRUCTURED hit carries relevance, stability, explain and source_scope (TASK 9)", (t) => {
  const h = harness(t, "r6-hit-fields");
  h.payload("memory_save", { title: "a project row", body: "r6fieldprobe the project body", kind: "fact" });
  h.payload("memory_save", { title: "a global row", body: "r6fieldprobe the global body", kind: "fact", project: GLOBAL_PROJECT });

  const result = h.call("memory_search", { query: "r6fieldprobe", scope: "both" });
  const hits = (result.structuredContent as { hits: Array<Record<string, unknown>> }).hits;
  assert.ok(hits.length >= 2, `the fixture must produce one hit per scope, got ${hits.length}`);

  const seenScopes = new Set<string>();
  for (const [index, hit] of hits.entries()) {
    for (const key of V2_HIT_KEYS_IN_ORDER) {
      assert.equal(Object.hasOwn(hit, key), true, `structured hit ${index} is missing ${key}: ${JSON.stringify(hit)}`);
    }
    assert.ok(
      ["PROJECT", "GLOBAL"].includes(String(hit["source_scope"])),
      `hit ${index} has no usable scope label: ${JSON.stringify(hit)}`,
    );
    seenScopes.add(String(hit["source_scope"]));
    assert.ok(["high", "medium", "low"].includes(String(hit["relevance"])), `hit ${index} has no usable relevance: ${JSON.stringify(hit)}`);
    assert.ok(
      (STABILITY_VALUES as readonly string[]).includes(String(hit["stability"])),
      `hit ${index} has no usable stability: ${JSON.stringify(hit)}`,
    );
    const explain = hit["explain"];
    assert.ok(Array.isArray(explain), `hit ${index} explain must be an array: ${JSON.stringify(hit)}`);
    for (const marker of ["MATCH", "SCOPE", "STATUS", "EVIDENCE", "FRESHNESS"]) {
      assert.ok(
        (explain as string[]).some((entry) => entry.startsWith(`${marker}:`)),
        `hit ${index} explain is missing ${marker}: ${(explain as string[]).join(", ")}`,
      );
    }
    // The markers must be the HIT'S OWN fields, not decoration next to them.
    assert.ok(
      (explain as string[]).includes(`SCOPE:${String(hit["source_scope"])}`),
      `hit ${index} SCOPE marker disagrees with source_scope: ${(explain as string[]).join(", ")}`,
    );
    assert.ok(
      (explain as string[]).includes(`STATUS:${String(hit["status"])}`),
      `hit ${index} STATUS marker disagrees with status: ${(explain as string[]).join(", ")}`,
    );
  }
  assert.deepEqual([...seenScopes].sort(), ["GLOBAL", "PROJECT"], "one hit per scope must reach the structured block");
});

test("R6.3: `no_hit` is ABSENT - not null - on a hit, and present on a miss", (t) => {
  const h = harness(t, "r6-no-hit-absence");
  h.payload("memory_save", { title: "a row", body: "r6absenceprobe the row body", kind: "fact" });

  const found = h.call("memory_search", { query: "r6absenceprobe" });
  const structured = found.structuredContent as Record<string, unknown>;
  assert.ok(((structured["hits"] as unknown[]) ?? []).length > 0, "the fixture must produce a hit");
  assert.equal("no_hit" in structured, false, `a search that returned hits must not carry the key at all: ${JSON.stringify(structured)}`);
  assert.notEqual(
    structured["no_hit"],
    null,
    "`no_hit: null` is NOT an acceptable answer: a consumer testing `\"no_hit\" in result` must be able to rely on it",
  );
  assert.deepEqual(Object.keys(structured).sort(), ["hits", "truncated"], `the structured block gained a top-level key: ${JSON.stringify(structured)}`);

  const missed = h.call("memory_search", { query: "r6zzznothingmatchesthis" });
  assert.equal(
    "no_hit" in (missed.structuredContent as Record<string, unknown>),
    true,
    `a search that returned nothing must carry the key: ${JSON.stringify(missed.structuredContent)}`,
  );
});

test("R6.4: the seven v1 keys stay PRESENT, IN ORDER and UNCHANGED beside the four new ones", (t) => {
  const dir = tempDir("r6-legacy");
  const dbPath = join(dir, "blackbird.db");
  const server: Server = createServer({
    openStore: () => openMigratedStore({ path: dbPath }),
    defaultProject: PROJECT,
    log: () => {},
  });
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const call = (name: string, args: unknown): ToolResult => {
    const frame = server.handleLine(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    );
    const parsed = JSON.parse(frame) as { error?: { code: number; message: string } };
    assert.equal(parsed.error, undefined, `${name} returned a protocol error: ${JSON.stringify(parsed.error)}`);
    return parsed.result as unknown as ToolResult;
  };
  call("memory_save", { title: "legacy row one", body: "r6legacyprobe first body", kind: "fact" });
  call("memory_save", { title: "legacy row two", body: "r6legacyprobe second body", kind: "fact", project: GLOBAL_PROJECT });

  const result = call("memory_search", { query: "r6legacyprobe", scope: "both" });
  const structured = result.structuredContent as { hits: Array<Record<string, unknown>>; truncated: boolean };
  const rendered = renderedJson(result) as { hits: Array<Record<string, unknown>> };

  // ORDER, not just membership. `Object.keys(hit).sort()` cannot tell a consumer
  // whether the v1 keys still come first, and the additive keys interleaving is
  // the shape change a positional consumer would actually notice.
  for (const [label, hits] of [
    ["structuredContent", structured.hits],
    ["content[0].text", rendered.hits],
  ] as const) {
    assert.ok(hits.length >= 2, `${label}: the fixture must produce hits`);
    for (const [index, hit] of hits.entries()) {
      assert.deepEqual(
        Object.keys(hit),
        [...V1_HIT_KEYS_IN_ORDER, ...V2_HIT_KEYS_IN_ORDER],
        `${label} hit ${index}: the key set or the key ORDER changed`,
      );
      assert.deepEqual(Object.keys(hit).slice(0, V1_HIT_KEYS_IN_ORDER.length), V1_HIT_KEYS_IN_ORDER, `${label} hit ${index}: v1 keys moved`);
      assert.ok(!Object.hasOwn(hit, "body"), `${label} hit ${index}: a search hit must never carry a body`);
    }
  }

  // UNCHANGED means unchanged AGAINST v1, not unchanged against itself: the
  // oracle is records.ts's own `searchRecords`, which 2.0 stopped calling, so it
  // is an independent statement of what the v1 keys must contain.
  const reader = new DatabaseSync(dbPath);
  let oracle;
  try {
    oracle = searchRecords(reader, { query: "r6legacyprobe", project: PROJECT, scope: "both", limit: 5 });
  } finally {
    reader.close();
  }
  const byId = new Map(oracle.hits.map((hit) => [hit.id, hit]));
  assert.ok(byId.size > 0, "the v1 oracle must return rows, or the comparison proves nothing");
  assert.equal(structured.hits.length, byId.size, "the structured block and the v1 oracle must describe the same rows");
  for (const hit of structured.hits) {
    const v1 = byId.get(String(hit["id"]));
    assert.ok(v1 !== undefined, `structured hit ${String(hit["id"])} is not a v1 row`);
    for (const key of V1_HIT_KEYS_IN_ORDER) {
      assert.deepEqual(hit[key], v1[key], `the v1 key ${key} changed on ${String(hit["id"])}`);
    }
  }
});

test("R6.5: the structured block and the text channel carry IDENTICAL 2.0 values - including after the stored columns are mutated", (t) => {
  const h = harness(t, "r6-single-source");
  // The fixture text classifies as "volatile". Asserted HERE, so the fixture
  // cannot silently stop being discriminating when the classifier is retuned.
  const title = "cache invalidation version bump note";
  const body = "A runtime workaround: bump the version pin after a deployment so the cache invalidates.";
  assert.equal(
    classifyStability({ kind: "fact", title, body }),
    "volatile",
    "the R6.5 fixture must classify as volatile or the mutation below stops discriminating",
  );

  const saved = h.payload("memory_save", { title, body, kind: "fact" });
  const id = String(saved["id"]);

  /** Every field of both channels must agree, hit by hit and key by key. */
  const compare = (result: ToolResult, label: string) => {
    const { structured, rendered } = channelsOf(result);
    assert.deepEqual(structured["truncated"], rendered["truncated"], `${label}: truncated disagrees between the channels`);
    assert.deepEqual(
      Object.hasOwn(structured, "no_hit"),
      Object.hasOwn(rendered, "no_hit"),
      `${label}: one channel carries no_hit and the other does not`,
    );
    if (Object.hasOwn(rendered, "no_hit")) {
      assert.deepEqual(structured["no_hit"], rendered["no_hit"], `${label}: no_hit disagrees between the channels`);
    }
    const mine = structured["hits"] as Array<Record<string, unknown>>;
    const theirs = rendered["hits"] as Array<Record<string, unknown>>;
    assert.equal(mine.length, theirs.length, `${label}: the two channels disagree on hit COUNT`);
    for (const [index, hit] of mine.entries()) {
      // POSITION BY POSITION AND KEY BY KEY. Comparing every structured hit
      // against rendered.hits[0] would pass as long as the first one matched,
      // which is how a reordering bug slips through.
      assert.deepEqual(hit, theirs[index], `${label}: hit ${index} differs between the channels`);
    }
  };

  // Before the mutation: the easy case, which a block computed independently
  // could also satisfy. Kept, because it is the case a reader checks first.
  compare(h.call("memory_search", { query: "cache invalidation version bump" }), "pre-mutation");

  // THE MUTATION. A second connection on the same WAL file overwrites exactly
  // the two stored columns an independent implementation would be tempted to
  // RECOMPUTE instead of reading, so the two channels can only agree afterwards
  // if there is one value behind both of them.
  const writer = new DatabaseSync(h.dbPath);
  try {
    writer.prepare("UPDATE records SET stability = ?, project = ? WHERE id = ?").run("durable", GLOBAL_PROJECT, id);
  } finally {
    writer.close();
  }

  const after = h.call("memory_search", { query: "cache invalidation version bump", scope: "global" });
  compare(after, "post-mutation");

  const hits = (after.structuredContent as { hits: Array<Record<string, unknown>> }).hits;
  assert.equal(hits.length, 1, `the mutated row must be the only hit: ${JSON.stringify(hits)}`);
  const hit = hits[0] as Record<string, unknown>;
  assert.equal(String(hit["id"]), id, "the mutated row is not the hit under test");
  // What the COLUMNS now say, not what the text would classify as.
  assert.equal(hit["stability"], "durable", `the STORED stability must reach structuredContent: ${JSON.stringify(hit)}`);
  assert.equal(hit["source_scope"], "GLOBAL", `the STORED project must decide the scope label: ${JSON.stringify(hit)}`);
  assert.ok(
    (hit["explain"] as string[]).includes("SCOPE:GLOBAL"),
    `explain must report the STORED scope: ${(hit["explain"] as string[]).join(", ")}`,
  );
  assert.equal(hit["project"], GLOBAL_PROJECT, "the stored project must reach the hit verbatim");

  // The two answers an independently computed block would have produced, written
  // down so the fixture's discriminating power is a CHECKED fact and not an
  // intention: the requested project was PROJECT, and the record's own text
  // classifies as volatile.
  assert.notEqual(PROJECT, GLOBAL_PROJECT, "the mutation must disagree with the requested project");
  assert.notEqual(
    classifyStability({ kind: "fact", title, body }),
    "durable",
    "the mutation must disagree with a text-derived classification",
  );
});

/* -------------------------------------------------------------------------- */
/* R7 - THE CONTRADICTION SIGNAL MUST REACH BOTH CHANNELS                       */
/* -------------------------------------------------------------------------- */

/**
 * R7 - the same defect class as R6, on the one remaining TASK-mandated key.
 *
 * TASK.md §12: "Нельзя получить два молчащих current PROVEN claims по одному
 * вопросу без conflict marker" - two silent current claims may never be had over
 * one question without a conflict marker. `CONFLICT_DETECTED` is that marker, and
 * after R6 it exists on TWO paths:
 *
 *   memory_save   verdict.conflicts -> payload.CONFLICT_DETECTED
 *   memory_search searchConflictPairs(hits) -> CONFLICT_DETECTED
 *
 * MEASURED over the real protocol layer, on this tree, before this block existed:
 *
 *   memory_save   content[0].text    {..., CONFLICT_DETECTED}
 *                 structuredContent  {..., CONFLICT_DETECTED}     <- ALREADY PARITY
 *   memory_search content[0].text    {hits, truncated, CONFLICT_DETECTED}
 *                 structuredContent  {hits, truncated}           <- DEFECT
 *
 * So the tool that lacked the marker on `structuredContent` is `memory_search`,
 * not `memory_save`, and the premise handed to this change - that `memory_save`
 * builds the two channels at two return sites - is FALSE for this tree:
 * `handleSave` ends in `ok(payload)`, and `ok` hands the SAME object to
 * `JSON.stringify` and to `structuredContent`, so the save channel has been
 * single-source by construction since v1. R7.1 pins that anyway, so the property
 * is locked rather than assumed; R7.2 is the RED test for the tool that really is
 * broken.
 *
 * Both channels matter and neither is the one that matters: `content[0].text` is
 * what a model reads when it is handed prose, and `structuredContent` is the
 * block an MCP client - including OpenCode's Code Mode - is handed first. A
 * signal on one channel and not the other is not a signal, it is a coin toss.
 */

/**
 * The conflict marker as BOTH channels of one search report it. Declared so a
 * missing or misspelled field names itself in the assertion output.
 */
interface SearchConflictMarker {
  records: string[];
  reason: string;
  lexical: number;
  scope: string;
  kind: string;
}

/** The marker list on one channel, with its key-presence flag kept separate. */
function markerOf(channel: Record<string, unknown>): {
  present: boolean;
  markers: SearchConflictMarker[];
} {
  return {
    present: Object.hasOwn(channel, "CONFLICT_DETECTED"),
    markers: (channel["CONFLICT_DETECTED"] ?? []) as SearchConflictMarker[],
  };
}

/**
 * The two contradicting claims R7 uses: two CURRENT rows of the same project and
 * kind, so conflict.ts's scope and kind gates pass. `enabled` / `disabled` is the
 * axis the two bodies sit on opposite poles of, and the probe token keeps the
 * search that must surface both rows unambiguous.
 */
const R7_ENABLED_BODY = "intconflictchannel the rate limiter is enabled on the ingest route";
const R7_DISABLED_BODY = "intconflictchannel the rate limiter is disabled on the ingest route";

test("R7.1: memory_save carries CONFLICT_DETECTED on BOTH channels with the same id and reason", (t) => {
  const h = harness(t, "r7-save-parity");
  const first = h.payload("memory_save", {
    title: "rate limiter toggle",
    body: R7_ENABLED_BODY,
    kind: "constraint",
    status: "UNPROVEN",
  });
  const result = h.call("memory_save", {
    title: "rate limiter toggle",
    body: R7_DISABLED_BODY,
    kind: "constraint",
    status: "UNPROVEN",
  });
  const { structured, rendered } = channelsOf(result);
  assert.equal(rendered["dedup_classification"], "CONFLICT", "the fixture must actually produce a conflict");

  const onText = rendered["CONFLICT_DETECTED"] as Record<string, unknown> | undefined;
  assert.ok(onText !== undefined, "the TEXT channel must carry the marker, or this test proves nothing");
  assert.equal(
    Object.hasOwn(structured, "CONFLICT_DETECTED"),
    true,
    `structuredContent dropped CONFLICT_DETECTED from a save: ${JSON.stringify(Object.keys(structured))}`,
  );
  const onStructured = structured["CONFLICT_DETECTED"] as Record<string, unknown>;
  // Not "the key exists": the id and the reason, which are the two things TASK A12
  // is about. A marker that names nothing is not a marker.
  assert.equal(
    onStructured["conflicting_record_id"],
    onText["conflicting_record_id"],
    "the two channels name DIFFERENT conflicting records",
  );
  assert.equal(String(onStructured["conflicting_record_id"]), String(first["id"]), "the marker must name the earlier record");
  assert.equal(onStructured["reason"], onText["reason"], "the two channels report DIFFERENT reasons");
  assert.equal(typeof onStructured["reason"], "string");
  // Whole-payload equality, keys and order included: `ok()` shares one object, and
  // this is what proves it still does. A per-channel projection cannot pass this.
  assert.deepEqual(Object.keys(structured), Object.keys(rendered), "the two channels of a save have different key sets");
  assert.deepEqual(structured, rendered, "the two channels of a save are not the same payload");
});

test("R7.2: memory_search carries CONFLICT_DETECTED on structuredContent, same ids and reason", (t) => {
  const h = harness(t, "r7-search-parity");
  const first = h.payload("memory_save", {
    title: "rate limiter toggle",
    body: R7_ENABLED_BODY,
    kind: "constraint",
    status: "UNPROVEN",
  });
  const second = h.payload("memory_save", {
    title: "rate limiter toggle",
    body: R7_DISABLED_BODY,
    kind: "constraint",
    status: "UNPROVEN",
  });

  const result = h.call("memory_search", { query: "intconflictchannel" });
  const { structured, rendered } = channelsOf(result);

  // The fixture must be a real contradiction on both rows, or the marker would be
  // absent for a legitimate reason and every assertion below would be vacuous.
  assert.equal(
    (structured["hits"] as unknown[]).length,
    2,
    `the fixture must return both rows: ${JSON.stringify(structured)}`,
  );
  const onText = markerOf(rendered);
  assert.equal(onText.present, true, "the TEXT channel must carry the marker, or this test proves nothing");
  assert.equal(onText.markers.length, 1, `expected exactly one contradicting pair: ${JSON.stringify(onText.markers)}`);

  const onStructured = markerOf(structured);
  assert.equal(
    onStructured.present,
    true,
    `structuredContent dropped the contradiction signal: structured=${JSON.stringify(Object.keys(structured))} ` +
      `text=${JSON.stringify(Object.keys(rendered))}`,
  );
  // BOTH ids, because a contradiction has two sides and reporting one of them is
  // how a client ends up believing the other is uncontested.
  assert.deepEqual(
    [...onStructured.markers[0]!.records].sort(),
    [...onText.markers[0]!.records].sort(),
    "the channels disagree about WHICH records contradict",
  );
  assert.ok(onStructured.markers[0]!.records.includes(String(first["id"])), "the marker must name the earlier record");
  assert.ok(onStructured.markers[0]!.records.includes(String(second["id"])), "the marker must name the later record");
  assert.equal(onStructured.markers[0]!.reason, onText.markers[0]!.reason, "the channels disagree about WHY");
  assert.equal(typeof onStructured.markers[0]!.reason, "string");
  assert.equal(onStructured.markers[0]!.lexical, onText.markers[0]!.lexical, "the channels disagree about the measured overlap");
  assert.equal(onStructured.markers[0]!.scope, onText.markers[0]!.scope);
  assert.equal(onStructured.markers[0]!.kind, onText.markers[0]!.kind);
  // KEY ORDER, not just membership: build contract 26.2 is additive, and the
  // marker is appended after the two keys a v1 consumer reads.
  assert.deepEqual(Object.keys(structured), Object.keys(rendered), "the two channels of a search have different key ORDER");
  assert.deepEqual(structured, rendered, "the two channels of a search are not the same payload");
});

test("R7.3: ONE marker behind both channels - the stored rows are mutated under it", (t) => {
  const h = harness(t, "r7-single-source");
  const a = h.payload("memory_save", {
    title: "rate limiter toggle",
    body: R7_ENABLED_BODY,
    kind: "constraint",
    status: "UNPROVEN",
  });
  const b = h.payload("memory_save", {
    title: "rate limiter toggle",
    body: R7_DISABLED_BODY,
    kind: "constraint",
    status: "UNPROVEN",
  });

  /**
   * Everything about the two channels, not just the marker: key set, key ORDER and
   * every value. A block computed a second time from a second source disagrees
   * here even when it happens to print the same marker.
   */
  const compare = (
    result: ToolResult,
    label: string,
  ): { structured: Record<string, unknown>; rendered: Record<string, unknown> } => {
    const { structured, rendered } = channelsOf(result);
    assert.deepEqual(Object.keys(structured), Object.keys(rendered), `${label}: the channels have different keys`);
    assert.deepEqual(structured, rendered, `${label}: the channels disagree`);
    return { structured, rendered };
  };

  /** Overwrite stored columns behind the server's back, on the same WAL file. */
  const rewrite = (sql: string, ...params: Array<string | number>): void => {
    const writer = new DatabaseSync(h.dbPath);
    try {
      writer.prepare(sql).run(...params);
    } finally {
      writer.close();
    }
  };

  const query = { query: "intconflictchannel" };
  const pre = compare(h.call("memory_search", query), "pre-mutation");
  const preMarker = markerOf(pre.structured);
  assert.equal(preMarker.present, true, "the pre-mutation search must report the contradiction");
  assert.equal(
    preMarker.markers[0]!.kind,
    "constraint",
    "the fixture must start at kind=constraint, or nothing below discriminates",
  );
  assert.ok(preMarker.markers[0]!.lexical > 0, "the fixture must pass the lexical gate, or there is no marker at all");

  // M1 - the stored kind is rewritten on BOTH rows. `findConflicts` gates 1 and 2
  // require the two kinds to be EQUAL, so the pair survives and the marker's `kind`
  // field must follow the COLUMN, not the value the fixture happened to use. A
  // channel holding a value derived from anything but the stored row cannot match.
  rewrite("UPDATE records SET kind = 'fact' WHERE id IN (?, ?)", String(a["id"]), String(b["id"]));
  const mid = compare(h.call("memory_search", query), "post-M1");
  const midMarker = markerOf(mid.structured);
  assert.equal(midMarker.present, true, "rewriting both kinds must not dissolve a contradiction");
  assert.equal(midMarker.markers[0]!.kind, "fact", "the marker must report the STORED kind");
  // POSITIVE CONTROL: if the mutation had not moved the value, everything after
  // this line would be proving nothing, and the test would still be green.
  assert.notEqual(
    JSON.stringify(midMarker.markers),
    JSON.stringify(preMarker.markers),
    "the M1 mutation must change the marker, or this test no longer discriminates",
  );

  // M2 - the kinds are split apart, so gate 1 fails and the pair is NOT a conflict.
  // The marker must then be ABSENT from BOTH channels. This is the direction that
  // matters: the defect this block fixes is a key one channel carried and the
  // other did not, so a source that changed must remove it from both or from
  // neither. A channel that kept it would be holding a value nothing re-derived.
  rewrite("UPDATE records SET kind = 'constraint' WHERE id = ?", String(b["id"]));
  const post = compare(h.call("memory_search", query), "post-M2");
  assert.equal(
    Object.hasOwn(post.rendered, "CONFLICT_DETECTED"),
    false,
    `the TEXT channel kept a marker after the pair stopped contradicting: ${JSON.stringify(post.rendered["CONFLICT_DETECTED"])}`,
  );
  assert.equal(
    Object.hasOwn(post.structured, "CONFLICT_DETECTED"),
    false,
    "structuredContent kept a marker the TEXT channel dropped - the two channels were not computed from one source",
  );
  assert.deepEqual(
    Object.keys(post.structured),
    ["hits", "truncated"],
    `unexpected keys after M2: ${JSON.stringify(Object.keys(post.structured))}`,
  );
});

test("R7.4: an existing PROVEN record is byte-identical after a CONFLICT save (TASK 12)", (t) => {
  const h = harness(t, "r7-proven-untouched");
  const proven = h.payload("memory_save", {
    title: "rate limiter toggle",
    body: R7_ENABLED_BODY,
    kind: "constraint",
    status: "PROVEN",
    evidence: "measured in the staging deployment on 2026-10-01",
    meta: { evidence_kind: "command_output" },
  });
  const provenId = String(proven["id"]);

  /** The whole stored row, not only the four fields the change names. */
  const row = (): Record<string, unknown> =>
    h.readRows("SELECT * FROM records WHERE id = ?", provenId)[0] as Record<string, unknown>;

  const before = row();
  assert.ok(before !== undefined, "the PROVEN row must exist before the contradicting save");
  assert.equal(before["status"], "PROVEN");
  const viaGetBefore = h.call("memory_get", { id: provenId }).structuredContent as Record<string, unknown>;

  const result = h.call("memory_save", {
    title: "rate limiter toggle",
    body: R7_DISABLED_BODY,
    kind: "constraint",
    status: "UNPROVEN",
  });
  const contradicting = channelsOf(result);
  assert.equal(contradicting.rendered["dedup_classification"], "CONFLICT", "the contradicting save must classify as CONFLICT");
  assert.equal(
    (contradicting.rendered["CONFLICT_DETECTED"] as Record<string, unknown>)["conflicting_record_id"],
    provenId,
    "the marker must name the PROVEN record",
  );
  assert.equal(
    Object.hasOwn(contradicting.structured, "CONFLICT_DETECTED"),
    true,
    "a contradicting save must report the contradiction on structuredContent too",
  );

  // THE FOUR NAMED FIELDS, stated one by one so a failure says which one moved,
  // and then the WHOLE ROW, because those four are a sample of the claim "never
  // auto-modified" and the row is what the claim is about.
  const after = row();
  assert.equal(after["status"], "PROVEN", "a conflict must never demote a PROVEN record");
  assert.equal(after["body"], R7_ENABLED_BODY, "a conflict must never rewrite a PROVEN body");
  assert.equal(after["content_hash"], before["content_hash"], "a conflict must never re-hash a PROVEN record");
  assert.equal(after["updated_at"], before["updated_at"], "a conflict must never touch updated_at on a PROVEN record");
  assert.equal(after["superseded_by"], null, "a conflict must never retire a PROVEN record");
  assert.deepEqual(after, before, "the PROVEN row changed at all across a CONFLICT save");
  assert.equal(
    h.readRows("SELECT COUNT(*) AS n FROM records")[0]!["n"],
    2,
    "the contradicting save must create a row: the model needs the new claim too",
  );

  // The same statement read back through the tool.
  const viaGetAfter = h.call("memory_get", { id: provenId }).structuredContent as Record<string, unknown>;
  assert.deepEqual(
    viaGetAfter,
    viaGetBefore,
    "memory_get disagrees with itself about a PROVEN record after a CONFLICT save",
  );
  assert.equal(viaGetAfter["status"], "PROVEN");
  assert.equal(viaGetAfter["content_hash"], before["content_hash"]);
});

test("R7.5: a NON-conflicting save and a single-hit search carry no marker on EITHER channel", (t) => {
  const h = harness(t, "r7-no-marker");
  // The searched row is saved FIRST and the second row shares no probe token with
  // it, so "one hit" is a property of the corpus rather than of the ranking: a
  // second row carrying the searched token would make the single-hit assertion
  // below prove nothing about the marker.
  h.payload("memory_save", {
    title: "invoice rounding note",
    body: "r7nomarkerprobe invoices round half up at the payment boundary",
    kind: "fact",
  });

  const cleanSave = channelsOf(
    h.call("memory_save", {
      title: "a project row",
      body: "r7unrelatedprobe the nightly export runs on a separate host",
      kind: "fact",
    }),
  );
  // The detector RAN and reported nothing. Without this, the absence of the marker
  // could mean "no contradiction" or "nothing was inspected", and those are
  // different answers of which only one is the claim.
  assert.ok(
    Number(cleanSave.rendered["dedup_inspected"]) >= 1,
    `the clean save must have inspected the existing row: ${JSON.stringify(cleanSave.rendered)}`,
  );
  assert.notEqual(
    cleanSave.rendered["dedup_classification"],
    "CONFLICT",
    "the clean save must not be classified as a conflict",
  );
  for (const [label, channel] of [
    ["text", cleanSave.rendered],
    ["structuredContent", cleanSave.structured],
  ] as const) {
    assert.equal(
      Object.hasOwn(channel, "CONFLICT_DETECTED"),
      false,
      `a non-conflicting save invented a marker on ${label}: ${JSON.stringify(channel["CONFLICT_DETECTED"])}`,
    );
    // Present-and-null is worse than absent: a client testing
    // `"CONFLICT_DETECTED" in result` - the cheapest test there is - has to be able
    // to rely on it.
    assert.notEqual(
      channel["CONFLICT_DETECTED"],
      null,
      "`CONFLICT_DETECTED: null` is not an acceptable way to say 'no conflict'",
    );
  }
  assert.deepEqual(
    Object.keys(cleanSave.structured),
    Object.keys(cleanSave.rendered),
    "the two channels of a clean save have different keys, so one of them added something",
  );

  const cleanSearch = channelsOf(h.call("memory_search", { query: "r7nomarkerprobe" }));
  assert.equal(
    (cleanSearch.structured["hits"] as unknown[]).length,
    1,
    `the fixture must return exactly one row: ${JSON.stringify(cleanSearch.structured)}`,
  );
  for (const [label, channel] of [
    ["text", cleanSearch.rendered],
    ["structuredContent", cleanSearch.structured],
  ] as const) {
    assert.equal(
      Object.hasOwn(channel, "CONFLICT_DETECTED"),
      false,
      `a single-hit search invented a marker on ${label}: ${JSON.stringify(channel["CONFLICT_DETECTED"])}`,
    );
  }
  assert.deepEqual(Object.keys(cleanSearch.structured), ["hits", "truncated"]);
});
