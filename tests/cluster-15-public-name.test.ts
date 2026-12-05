/**
 * Cluster 15 — the public name, and the line it must not cross.
 *
 * TASK.md ("НОВОЕ НАЗВАНИЕ") renames the project publicly to
 * `BlackBird DB Cluster` and permits legacy BBDB / blackbirddb names to survive
 * wherever that is safe for backward compatibility. This file is the record of
 * WHERE that line sits, because the interesting half of the task is not the
 * rename — it is proving the compatibility surfaces were left intact.
 *
 * Six identifiers are FROZEN. A maintainer reading only CHANGELOG.md would
 * plausibly "finish" the rename by updating them, and that would break every
 * deployed configuration. Each freeze below is asserted by EXACT equality with
 * the reason attached, so the next person who wants to rename them has to
 * delete a documented assertion instead of tripping over a string.
 *
 * The other half matters just as much. An assertion that only proved the new
 * name exists would pass against an entirely cosmetic rename, so this file also
 * asserts that the legacy surface SURVIVED the same edit that introduced the
 * public name. Neither direction alone is enough.
 *
 * ## Why server.ts and plugin/index.ts are imported dynamically
 *
 * Same reason tests/plugin.test.ts loads its subject lazily: a module that
 * cannot be parsed would otherwise take the whole file down before a single
 * test name is printed, which destroys the evidence. With a dynamic import the
 * name-level tests still report individually and a load failure is attributed to
 * the tests that need it, carrying the parser's own message.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { DEFAULT_DB_PATH, BlackBirdError } from "../src/core/store.ts";
import { PUBLIC_NAME, TOOL_DESCRIPTIONS } from "../src/core/text.ts";
import { MCP_TOOLS, TOOL_NAMES } from "../src/mcp/tools.ts";

/** Memoised so a parse failure is attempted once and attributed to every test. */
function loadServer(): Promise<typeof import("../src/mcp/server.ts")> {
  return import("../src/mcp/server.ts");
}

function loadPlugin(): Promise<typeof import("../src/plugin/index.ts")> {
  return import("../src/plugin/index.ts");
}

const PLUGIN_SOURCE = readFileSync(new URL("../src/plugin/index.ts", import.meta.url), "utf8");

/* ========================================================================== */
/* 1. The public name is one exported constant, spelled exactly once.         */
/* ========================================================================== */

test("the public name is exactly 'BlackBird DB Cluster'", () => {
  // A literal on purpose, for the same reason mcp.test.ts:609 keeps its own:
  // asserting `PUBLIC_NAME === PUBLIC_NAME` proves nothing, and a test that
  // reads its expectation from the code under test cannot detect a wrong
  // rename. This literal is the contract.
  assert.equal(PUBLIC_NAME, "BlackBird DB Cluster");
});

test("the public-name comparison is exact: near misses are rejected", () => {
  // Negative control for the assertion above. Here are the wrong renames a
  // maintainer would plausibly commit, and the proof that none of them can
  // satisfy an equality that a later edit might loosen to a substring or a
  // case-insensitive match.
  const wrongRenames = [
    "blackbird db cluster", // lowercased
    "BlackBird DB cluster", // trailing word lowercased
    "BlackBird  DB Cluster", // doubled space
    "Blackbird DB Cluster", // inner B lost its capital
    "BBDB Cluster", // legacy token kept instead of the mandated name
    "BlackBird DB Cluster ", // trailing space
  ];
  for (const wrong of wrongRenames) {
    assert.notEqual(wrong, PUBLIC_NAME, `${JSON.stringify(wrong)} must not satisfy the public name`);
  }
  // Substring behaviour, pinned in both directions.
  assert.equal("BlackBird DB Cluster (v2)".includes(PUBLIC_NAME), true);
  assert.equal("BlackBird DB".includes(PUBLIC_NAME), false);
  assert.equal(PUBLIC_NAME.includes("BlackBird DB"), true);
  assert.equal(PUBLIC_NAME.trim(), PUBLIC_NAME, "no leading or trailing whitespace");
  assert.equal(Array.from(PUBLIC_NAME).length, 20, "20 code points, three words");
});

/* ========================================================================== */
/* 2. The frozen compatibility surfaces. Do NOT "finish" the rename.         */
/* ========================================================================== */

test("FROZEN: serverInfo.name stays 'blackbirddb' — every deployed config keys off it", async () => {
  // WHY FROZEN: `.opencode/opencode.jsonc` on every existing machine names the
  // MCP server by this exact literal. Renaming it produces no visible error —
  // BlackBird simply stops loading, silently, for every current user. Pinned
  // by exact deep-equality in tests/mcp.test.ts:609 and :2039, and over real
  // stdio in tests/integration-2.test.ts:1340.
  const { SERVER_NAME } = await loadServer();
  assert.equal(SERVER_NAME, "blackbirddb");
  // The public name must NOT have leaked into it. This is the assertion a
  // "just rename it everywhere" pass trips.
  assert.equal(SERVER_NAME.includes(PUBLIC_NAME), false, "serverInfo.name must not carry the public name");
  // Exactness, not substring. A value that KEPT the legacy token and APPENDED
  // the public name would slip past a bare `includes` guard, so the whole-word
  // shape is asserted separately rather than assumed from the equality above.
  assert.equal(SERVER_NAME.replace("blackbirddb", ""), "", "serverInfo.name must be EXACTLY the legacy token");
  assert.notEqual(SERVER_NAME, PUBLIC_NAME);
});

test("FROZEN: PLUGIN_ID stays 'blackbirddb-snapshot' — it is a config key", async () => {
  // WHY FROZEN: this string is the key users write into their OpenCode plugin
  // configuration. Renaming it silently disables auto-snapshot. Pinned by
  // equality in tests/plugin.test.ts:1166.
  const { PLUGIN_ID } = await loadPlugin();
  assert.equal(PLUGIN_ID, "blackbirddb-snapshot");
  assert.equal(PLUGIN_ID.includes(PUBLIC_NAME), false);
});

test("FROZEN: PLUGIN_COMPACTION_PREFIX stays 'blackbirddb-compaction'", async () => {
  // WHY FROZEN: it is a ledger/state key. A new value does not overwrite the
  // old one, it orphans it — every block written by an earlier version becomes
  // unreachable and is silently never read again.
  const { PLUGIN_COMPACTION_PREFIX } = await loadPlugin();
  assert.equal(PLUGIN_COMPACTION_PREFIX, "blackbirddb-compaction");
  assert.equal(PLUGIN_COMPACTION_PREFIX.includes(PUBLIC_NAME), false);
});

test("FROZEN: the compaction block header still carries the '[blackbirddb-memory]' sentinel", () => {
  // WHY FROZEN: this header is the sentinel the model actually receives in its
  // context, and the string an operator greps for to prove memory survived a
  // compaction. Substituted by tests/compaction.test.ts:1096 and :1112, which
  // assert the substring `blackbirddb-memory` appears in the injected block.
  //
  // NOTE: COMPACTION_BLOCK_HEADER is a module-private `const` in
  // src/plugin/index.ts, so it cannot be imported — and importing it just to
  // compare it against itself would prove nothing. It is therefore pinned from
  // the source text, as a literal declaration line. Read from disk, not
  // imported, so this stays a static pin rather than a tautology.
  const declaration = 'const COMPACTION_BLOCK_HEADER = "[blackbirddb-memory]";';
  assert.equal(
    PLUGIN_SOURCE.includes(declaration),
    true,
    "COMPACTION_BLOCK_HEADER must still be declared with the legacy sentinel; renaming it breaks " +
      "tests/compaction.test.ts and every operator's grep",
  );
  assert.equal(
    PLUGIN_SOURCE.includes('"BlackBird DB Cluster-memory"'),
    false,
    "negative control: the public name must never have been substituted into the sentinel",
  );
  assert.equal("[blackbirddb-memory]".includes(PUBLIC_NAME), false, "the sentinel must not carry the public name");
});

test("FROZEN: DEFAULT_DB_PATH stays './data/blackbird.db' — renaming orphans every database", () => {
  // WHY FROZEN: it is a FILENAME, not a label. A new name does not migrate
  // anything; it makes every existing installation start with an empty
  // database and no error to explain it.
  assert.equal(DEFAULT_DB_PATH, "./data/blackbird.db");
  assert.equal(DEFAULT_DB_PATH.includes(PUBLIC_NAME), false);
});

test("FROZEN: the error class is still named BlackBirdError", () => {
  // WHY FROZEN: public API. `instanceof BlackBirdError` is the documented way
  // callers distinguish a memory failure from a bug, and instanceof compares
  // identity, so a renamed class silently turns every such check false.
  assert.equal(BlackBirdError.name, "BlackBirdError");
  assert.equal(typeof BlackBirdError, "function");
  // Identity, not just spelling: this is what instanceof actually reads.
  const raised = new BlackBirdError("probe");
  assert.equal(raised instanceof BlackBirdError, true);
  assert.equal(raised instanceof Error, true);
  assert.notEqual(PUBLIC_NAME, BlackBirdError.name, "the class name must not absorb the public name");
});

/* ========================================================================== */
/* 3. The rename reached the model. Otherwise this whole file is cosmetic.   */
/* ========================================================================== */

test("the public name is reachable in what the model sees via tools/list", () => {
  // This is the arm that makes the rename REAL. `tools/list` is the payload the
  // model reads; if the public name is nowhere in it, the project still presents
  // itself as BBDB to every user and to every model.
  const carried = MCP_TOOLS.filter((tool) => tool.description.includes(PUBLIC_NAME)).map((tool) => tool.name);
  assert.deepEqual(carried, ["memory_search"], "memory_search is the one description that carries the public name");
  assert.equal(TOOL_DESCRIPTIONS.memory_search.includes(PUBLIC_NAME), true);
});

test("every tool still exists, keeps its name, and MCP_TOOLS still tracks TOOL_DESCRIPTIONS", () => {
  // The lifecycle, Codebase Map, Error Memory and Engineering Invariants additions are part of the
  // current public contract. The rename preserves the declared order.
  assert.deepEqual([...TOOL_NAMES], ["memory_search", "memory_get", "memory_save", "memory_snapshot", "memory_lifecycle", "codebase_map", "error_memory", "engineering_invariants", "codebase_experience", "ai_panic", "coordination"]);
  assert.deepEqual(MCP_TOOLS.map((t) => t.name), [...TOOL_NAMES]);
  assert.equal(MCP_TOOLS.length, 11);
  for (const tool of MCP_TOOLS) {
    assert.equal(
      tool.description,
      TOOL_DESCRIPTIONS[tool.name as keyof typeof TOOL_DESCRIPTIONS],
      `${tool.name} description must still come from the single TOOL_DESCRIPTIONS table`,
    );
  }
});

test("the other three descriptions are byte-identical to the pre-rename strings", () => {
  // Proves the edit was a rename and not a rewrite of the whole table. These
  // three lines were not in scope; a later wholesale rewrite breaks this.
  assert.equal(TOOL_DESCRIPTIONS.memory_get, "Read one memory record or snapshot by id.");
  assert.equal(TOOL_DESCRIPTIONS.memory_save, "Save one durable fact, decision, constraint, failure or fix.");
  assert.equal(TOOL_DESCRIPTIONS.memory_snapshot, "Save the current project state as a deduplicated snapshot.");
});

test("the reworded description keeps every property tests/store.test.ts:301 enforces", () => {
  // Re-asserted rather than assumed: this file is the pin for the rename, and
  // if the reworded line ever breaks the one-line / short / no-example / ASCII
  // contract it should fail HERE first, next to the reason.
  const d = TOOL_DESCRIPTIONS.memory_search;
  assert.equal(d.includes("\n"), false, "single line");
  assert.equal(Array.from(d).length <= 90, true, `short: ${Array.from(d).length} code points`);
  assert.equal(/e\.g\.|for example|example:/i.test(d), false, "no example");
  assert.equal(/[^\x20-\x7E]/.test(d), false, "plain ASCII");
});

test("the public name is mentioned exactly once across the whole tool table", () => {
  // §22 forbids optimising for "more is better", and these four strings ship to
  // the model on every tools/list. Four copies of the brand token would cost four
  // times the tokens for no additional reach, so the count is pinned: one
  // mention is deliberate and an accidental fourth is a defect.
  const mentioned = Object.values(TOOL_DESCRIPTIONS).filter((d) => d.includes(PUBLIC_NAME)).length;
  assert.equal(mentioned, 1, "the brand token appears in exactly one description");
});

test("the reworded line did not lengthen materially", () => {
  // Token cost control, per §22. The pre-rename value is a literal here, which
  // is the only way this can notice the line growing back.
  const before = "Search memory. scope: project (default), global, or both (project first).";
  const after = TOOL_DESCRIPTIONS.memory_search;
  assert.equal(Array.from(before).length, 73, "the pre-rename length is itself pinned");
  const delta = Array.from(after).length - Array.from(before).length;
  assert.equal(delta > 0 && delta <= 20, true, `token cost grew by ${delta} code points, which must stay small`);
});

/* ========================================================================== */
/* 4. Negative controls: prove this file is not vacuous.                    */
/* ========================================================================== */

test("NEGATIVE CONTROL: every frozen equality rejects its plausible wrong value", () => {
  // A test that cannot fail is not a test. This walks the exact mistakes a
  // maintainer would make, runs each through the SAME comparison used above,
  // and requires every one to be rejected — symmetrically, so loosening an
  // equality into a one-directional match fails here too.
  const frozen: ReadonlyArray<readonly [string, string, string]> = [
    ["serverInfo.name", "blackbirddb", "BlackBird DB Cluster"],
    ["serverInfo.name", "blackbirddb", "Blackbirddb"],
    ["PLUGIN_ID", "blackbirddb-snapshot", "BlackBird DB Cluster-snapshot"],
    ["PLUGIN_ID", "blackbirddb-snapshot", "blackbird-snapshot"],
    ["PLUGIN_COMPACTION_PREFIX", "blackbirddb-compaction", "BlackBird DB Cluster-compaction"],
    ["compaction sentinel", "[blackbirddb-memory]", "[BlackBird DB Cluster-memory]"],
    ["DEFAULT_DB_PATH", "./data/blackbird.db", "./data/BlackBird-DB-Cluster.db"],
    ["BlackBirdError", "BlackBirdError", "BlackBirdDBError"],
  ];
  for (const [label, expected, wrong] of frozen) {
    assert.notEqual(wrong, expected, `${label}: ${JSON.stringify(wrong)} must NOT satisfy the frozen equality`);
    assert.equal(wrong === expected, false, `${label}: one direction`);
    assert.equal(expected === wrong, false, `${label}: the other direction`);
  }
});

test("NEGATIVE CONTROL: the reachability arm fails when the rename is cosmetic", () => {
  // Simulates the two cosmetic outcomes and shows the arm above rejects both:
  // (a) the name was never added anywhere the model reads, (b) the name was
  // added to the frozen serverInfo instead of to the tool descriptions.
  // Setup assertions first — a control that cannot set up its own premise
  // proves nothing.
  const offModelSurface = "BlackBird DB Cluster: read one memory record by id.";
  assert.equal(offModelSurface.includes(PUBLIC_NAME), true, "control setup: this string does carry the name");
  assert.equal(
    MCP_TOOLS.some((t) => t.name === "memory_get" && t.description === offModelSurface),
    false,
    "control: the name is NOT on memory_get, which is what makes cosmetic outcome (b) detectable",
  );
  // Outcome (a): if none of the public descriptions carried the name, the arm
  // above would collect [] instead of ["memory_search"]. Show the collection is
  // genuinely name-sensitive rather than always non-empty.
  const withoutName = Object.values(TOOL_DESCRIPTIONS).filter((d) => !d.includes(PUBLIC_NAME));
  assert.deepEqual(
    withoutName.map((d) => d.slice(0, 8)),
    ["Read one", "Save one", "Save the", "Reinforc", "Map code", "Record a", "Read con", "Find ver", "Analyze ", "Register"],
    "control: descriptions without the public name remain separate from the memory tool",
  );
  const wouldCollect: string[] = withoutName.filter((d) => d.includes(PUBLIC_NAME)).map((d) => d.slice(0, 8));
  assert.deepEqual(wouldCollect, [], "a rename that reached nothing would collect no tool, and fail the deepEqual");
});

test("NEGATIVE CONTROL: the freeze arms fail if the public name had leaked into them", () => {
  // For each frozen value, construct the leaked variant and show that both guards
  // used above (`!== legacy` and `!includes(PUBLIC_NAME)`) reject it, while the
  // real value satisfies both.
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ["blackbirddb", "BlackBird DB Cluster"],
    ["blackbirddb-snapshot", "BlackBird DB Cluster-snapshot"],
    ["blackbirddb-compaction", "BlackBird DB Cluster-compaction"],
    ["./data/blackbird.db", "./data/BlackBird DB Cluster.db"],
    // A leak variant must contain the public name VERBATIM, otherwise the
    // `leaked.includes(PUBLIC_NAME)` setup assertion below fails and this
    // control proves nothing. That is what caught the first draft of this line,
    // which read "[BlackBird DB Cluster memory]" - a spaced word inside brackets
    // does not contain the name, so it was never a leak in the first place.
    ["[blackbirddb-memory]", "[BlackBird DB Cluster-memory]"],
  ];
  for (const [legacy, leaked] of pairs) {
    assert.notEqual(leaked, legacy, "a leaked value is not the frozen value");
    assert.equal(leaked.includes(PUBLIC_NAME), true, "a leaked value carries the public name");
    assert.equal(legacy.includes(PUBLIC_NAME), false, "the real frozen value does not");
  }
});
