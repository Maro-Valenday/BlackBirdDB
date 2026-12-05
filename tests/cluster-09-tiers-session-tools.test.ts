/**
 * Cluster 09 — TASK.md §8 Memory Tiers, §9 Session State, §12 Tool Search /
 * Deferred Tools (SPEC-3.0-CLUSTER.md §1 fixture rule, §2 DDL, §4 rows "—"/8/9,
 * §5 rules 1/2/3/4/5).
 *
 * WHAT THIS FILE IS FOR
 * ---------------------
 * Three sections, one test file, and each section's headline requirement is an
 * ASSERTION rather than a paragraph:
 *
 *   §8  "По умолчанию retrieval: L0 + L1 + L2" and "L3 загружать только при
 *       необходимости"  ->  DEFAULT_TIER_SCOPE excludes L3 (T-2), and
 *       `l3Justification` REFUSES with a closed-set reason (T-7..T-11).
 *
 *   §9  "Не путать session state с long-term memory"  ->  session state produces
 *       no `records` row (S-3), never appears in a memory search (S-4, with a
 *       negative control so it is not vacuous), and survives a compaction AND a
 *       real close/reopen (S-6).
 *
 *   §12 "Все инструменты не должны автоматически попадать в prompt"  ->  only the
 *       four base tools are exposed for a task that identifies nothing (X-4), and
 *       the capability layer leaves the public MCP registry unchanged
 *       (X-2).
 *
 * EVERY FIXTURE RESOLVES THROUGH tests/support/portable.ts (SPEC §1)
 * -----------------------------------------------------------------
 * Test 0 reads this file's OWN SOURCE and asserts it contains no absolute path on a
 * drive and does resolve fixtures through the helper, so the rule cannot rot. The
 * forbidden drive prefix is BUILT from parts rather than written out, so the check
 * does not contain the string it forbids. Drive `D:` was full earlier on this host
 * and has since been freed; the portable helper is what makes the suite survive
 * that returning.
 *
 * DEGRADATION IS INJECTED, NOT DESCRIBED (SPEC §5 rule 4, TASK §23)
 * ------------------------------------------------------------------
 * Five injected failures, each asserting both what was refused AND that the normal
 * path continued:
 *   S-9   a CLOSED handle            -> SESSION_DB_ERROR from every DB function
 *   S-10  a pre-v3 DATABASE          -> the same code, a false capability check,
 *                                       and `records` still working
 *   X-7   an ABSENT catalogue source -> the builtin catalogue, `degraded: false`
 *                                       (absent is the default, not a failure)
 *   X-8   a THROWING source          -> the builtin catalogue, `degraded: true`,
 *                                       reason SOURCE_THREW, message preserved
 *   X-9   a MALFORMED source         -> the builtin catalogue, reason
 *                                       SOURCE_MALFORMED
 * plus T-12 (a corrupt lifecycle column does not take ranking down) and S-8 (a
 * corrupt stored JSON column is refused, not smoothed).
 *
 * NEGATIVE CONTROLS ARE PRESENT WHERE A GREEN RESULT WOULD OTHERWISE BE VACUOUS
 * --------------------------------------------------------------------------
 *   - T-1 asserts L3 IS in TIERS, so T-2's "excluded from the default scope"
 *     cannot pass by TIERS having shrunk to three members.
 *   - S-4 saves a REAL record carrying the session-state-only token and shows the
 *     same search DOES hit, so "zero hits" is a fact about session state rather
 *     than a broken search.
 *   - X-4 asserts the four base tools ARE exposed, so "nothing else exposed" is not
 *     an artefact of everything being withheld.
 *   - S-6 asserts the pre-compaction state was genuinely non-empty before claiming
 *     it survived unchanged.
 *
 * ONE DECISION THIS FILE MAKES EXPLICIT (the brief asked which it is)
 * -------------------------------------------------------------------
 * `writeSessionState` is IDEMPOTENT on session_id, NOT VERSIONED. S-5 asserts both
 * halves of that: an identical second write leaves one byte-identical row, and a
 * changed field is REPLACED rather than merged.
 *
 * TYPE-SAFETY GAP, STATED NOT PAPERED OVER
 * ---------------------------------------
 * Node 24 strips types; it does not check them, and `tsc` is unavailable on this
 * host. So "the types are right" is NOT a claim this file makes. What IS claimed
 * here is measured: every behaviour below was executed.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { MIGRATIONS, BlackBirdError, openStore } from "../src/core/store.ts";
import { openMigratedStore } from "./support/migrated-store.ts";
import { saveRecord, searchRecords } from "../src/core/records.ts";
import { LIFECYCLE_STATUSES, STABILITY_VALUES } from "../src/core/freshness.ts";
import { MCP_TOOLS, TOOL_NAMES } from "../src/mcp/tools.ts";
import { DEFAULT_READ_ONLY_TOOLS, resolveConfig } from "../src/plugin/config.ts";

import {
  DEFAULT_TIER_SCOPE,
  HISTORICAL_ANCHORS,
  L3_JUSTIFICATION_REASONS,
  L3_REFUSAL_REASONS,
  SPECULATIVE_MARKERS,
  TIER_BY_STABILITY,
  TIER_MEANING,
  TIERS,
  TIERS_VERSION,
  effectiveTierScope,
  isTier,
  l3Justification,
  tierAllows,
  tierForRecord,
} from "../src/cluster/tiers.ts";
import {
  SESSION_JSON_FIELDS,
  SESSION_STATE_FIELDS,
  isSessionStateAvailable,
  readSessionState,
  survivesCompaction,
  writeSessionState,
} from "../src/cluster/session.ts";
import {
  BASE_TOOLS,
  CAPABILITIES,
  DEFERRED_TOOLS,
  SEARCHABLE_TOOLS,
  TOOL_CATALOGUE,
  TOOL_SEARCH_MIN_SCORE,
  exposeTools,
  readOnlyToolNames,
  requiredCapabilities,
  searchTools,
} from "../src/cluster/tools.ts";

import { freshDir, portableBase, withFreshDir } from "./support/portable.ts";

const NOW = "2026-10-05T09:00:00.000Z";
const LATER = "2026-10-05T12:00:00.000Z";

/* ========================================================================== */
/* helpers                                                                    */
/* ========================================================================== */

/** A store on a portable scratch dir, always closed before the dir is removed. */
async function withStore(
  label: string,
  body: (db: DatabaseSync, dir: string) => void | Promise<void>,
): Promise<void> {
  await withFreshDir(label, async (dir) => {
    const store = openMigratedStore({ path: join(dir, "blackbird.db") });
    try {
      await body(store.db, dir);
    } finally {
      store.close();
    }
  });
}

/** Same, for a handle the test builds itself (a pre-v3 database). */
async function withHandle(
  label: string,
  make: (dir: string) => DatabaseSync,
  body: (db: DatabaseSync, dir: string) => void | Promise<void>,
): Promise<void> {
  await withFreshDir(label, async (dir) => {
    const db = make(dir);
    try {
      await body(db, dir);
    } finally {
      try {
        db.close();
      } catch {
        // Already closed by the body.
      }
    }
  });
}

/** A database at schema v2 — no `record_meta`, no `session_state`, nothing from v3. */
function openLegacyV2(dir: string): DatabaseSync {
  const db = new DatabaseSync(join(dir, "legacy-v2.db"));
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
  for (let v = 1; v <= 2; v++) {
    MIGRATIONS[v - 1]!.up(db);
    db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(v, "2026-01-01T00:00:00.000Z");
  }
  return db;
}

function countOf(db: DatabaseSync, sql: string, ...params: Array<string | number>): number {
  return Number((db.prepare(sql).get(...(params as never)) as { c: number }).c);
}

/** Assert `body` raises a BlackBirdError carrying exactly `code`. */
function assertRefusal(code: string, body: () => unknown, what: string): BlackBirdError {
  let caught: unknown;
  try {
    body();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof BlackBirdError, `${what}: expected a BlackBirdError, got ${String(caught)}`);
  assert.equal((caught as BlackBirdError).code, code, `${what}: wrong error code (${(caught as BlackBirdError).message})`);
  return caught as BlackBirdError;
}

/** A complete §9 state, for round trips. */
function fullState() {
  return {
    goal: "implement the cluster tier layer",
    status: "in_progress",
    active_files: ["src/cluster/tiers.ts", "tests/cluster-09-tiers-session-tools.test.ts"],
    active_entities: ["memory tier", "session state"],
    current_plan: "static gates first, then runtime evidence",
    open_questions: ["should L3 be reachable without a stated reason?"],
    last_action: "wrote tiers.ts",
    next_action: "run the regression files",
  };
}

/* ========================================================================== */
/* 0. fixture hygiene — this file obeys the rule it is measured by             */
/* ========================================================================== */

test("every fixture comes from the portable root, and this file hard-codes no drive", () => {
  const base = portableBase();
  assert.ok(base.length > 0, "portableBase() returned an empty root");

  const source = readFileSync(new URL(import.meta.url), "utf8");
  const forbiddenDrivePrefix = `${"D"}:${"\\"}`;
  assert.equal(
    source.includes(forbiddenDrivePrefix),
    false,
    "this file must not hard-code an absolute path on a specific drive (SPEC §1)",
  );
  assert.ok(
    /from "\.\/support\/portable\.ts"/.test(source),
    "and it must resolve fixtures through the portable helper",
  );
});

/* ========================================================================== */
/* §8 Memory Tiers                                                            */
/* ========================================================================== */

test("T-1 TIERS is §8's four tiers, in §8's order, frozen — and L3 IS a member", () => {
  assert.deepEqual([...TIERS], ["L0", "L1", "L2", "L3"]);
  assert.ok(Object.isFrozen(TIERS), "TIERS must be frozen");
  assert.equal(TIERS_VERSION, 1);
  // §8's own glosses, so a renamed tier is a failing test rather than a silent drift.
  assert.equal(TIER_MEANING["L0"], "current session / working state");
  assert.equal(TIER_MEANING["L1"], "hot project memory");
  assert.equal(TIER_MEANING["L2"], "stable project knowledge");
  assert.equal(TIER_MEANING["L3"], "historical/archive");

  // NEGATIVE CONTROL for T-2: L3 exists as a value. Without this, "the default
  // scope excludes L3" would also pass if TIERS had shrunk to L0/L1/L2.
  assert.equal(tierAllows([...TIERS], "L3"), true, "L3 must be a real tier");
  assert.equal(isTier("L3"), true);
  assert.equal(isTier("L4"), false);
});

test("T-2 §8 DEFAULT: the retrieval scope is L0+L1+L2 and L3 is NOT in it", () => {
  assert.deepEqual([...DEFAULT_TIER_SCOPE], ["L0", "L1", "L2"]);
  assert.ok(Object.isFrozen(DEFAULT_TIER_SCOPE));
  assert.equal(DEFAULT_TIER_SCOPE.includes("L3"), false, "L3 must be excluded by default");
  for (const tier of TIERS) {
    assert.equal(
      tierAllows(DEFAULT_TIER_SCOPE, tier),
      tier !== "L3",
      `tierAllows(DEFAULT_TIER_SCOPE, ${tier}) disagrees with the default`,
    );
  }
});

test("T-3 tierAllows is a total membership test: it never throws and never guesses", () => {
  assert.equal(tierAllows(["L0"], "L0"), true);
  assert.equal(tierAllows([], "L0"), false);
  assert.equal(tierAllows(["L1", "L2"], "L3"), false);

  // Garbage in, false out. A guard that throws would be the thing that breaks a
  // retrieval path (§23).
  for (const bad of [undefined, null, 0, "", "L9", {}, ["L3", 7], "l3"]) {
    assert.equal(tierAllows(bad as never, "L1"), false, `tierAllows(${JSON.stringify(bad)}) must be false, not a throw`);
    assert.equal(tierAllows(["L1"] as never, bad), false, `tierAllows(_, ${JSON.stringify(bad)}) must be false`);
  }
});

test("T-4 tier<-stability is DERIVED, and the one judgement call is stated: no record is L0", () => {
  // Every STABILITY_VALUES member has a tier, and it is a member of TIERS.
  for (const stability of STABILITY_VALUES) {
    assert.ok(isTier(TIER_BY_STABILITY[stability]), `${stability} maps to a non-tier`);
  }
  // durable -> L2 (stable project knowledge) is the derivation.
  assert.equal(TIER_BY_STABILITY["durable"], "L2");
  assert.equal(TIER_BY_STABILITY["normal"], "L1");

  // The JUDGEMENT CALL, asserted so it cannot be changed silently: a volatile record
  // is hot project memory (L1), NOT session working state (L0). §9 keeps working
  // state in session_state, which never becomes a records row.
  assert.equal(TIER_BY_STABILITY["volatile"], "L1");
  for (const tier of Object.values(TIER_BY_STABILITY)) {
    assert.notEqual(tier, "L0", "no STABILITY value may map a records row to L0 (§9 owns L0)");
  }
  assert.ok(Object.isFrozen(TIER_BY_STABILITY));
});

test("T-5 tier<-lifecycle is DERIVED: ARCHIVED is the only route to L3, and it is a real member", () => {
  assert.ok(
    (LIFECYCLE_STATUSES as readonly string[]).includes("ARCHIVED"),
    "ARCHIVED must be a member of the vocabulary cluster-meta owns, or L3 is unreachable",
  );
  assert.equal(tierForRecord({ lifecycle_status: "ARCHIVED" }), "L3");

  // The other four say whether a claim is current, not how deep in the archive it is.
  for (const lifecycle of ["ACTIVE", "SUPERSEDED", "CONTESTED", "EXPIRED"] as const) {
    assert.notEqual(
      tierForRecord({ lifecycle_status: lifecycle, stability: "durable" }),
      "L3",
      `${lifecycle} must not archive a record`,
    );
  }
  // L3 is reachable ONLY through ARCHIVED, never through a record's own text.
  assert.notEqual(tierForRecord({ kind: "failure", stability: "durable" }), "L3");
});

test("T-6 tierForRecord falls back to the shipped classifier when no stability is declared", () => {
  assert.equal(tierForRecord({ kind: "constraint" }), "L2", "constraints classify durable -> L2");
  assert.equal(tierForRecord({ kind: "fact" }), "L1");
  assert.equal(tierForRecord({ kind: "failure" }), "L1", "a volatile failure is hot memory, not L0");
  assert.equal(tierForRecord({}), "L1", "an unclassifiable record falls to the DDL's own default tier");
  // A declared stability WINS over the text, so a caller can correct the classifier.
  assert.equal(tierForRecord({ kind: "fact", stability: "durable" }), "L2");
});

test("T-7 §8's L3 gate REFUSES by default: no reason means NO_REASON and the default scope stands", () => {
  const decision = l3Justification({ task: "what is the current schema version?" });
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, "NO_REASON");
  assert.deepEqual([...decision.scope], ["L0", "L1", "L2"], "a refusal must leave §8's default scope intact");
  assert.equal(tierAllows(decision.scope, "L3"), false);
  assert.deepEqual([...decision.acceptable_reasons], [...L3_JUSTIFICATION_REASONS]);
});

test("T-8 the refusal reasons are a CLOSED set, and each one is reachable", () => {
  assert.ok(Object.isFrozen(L3_JUSTIFICATION_REASONS));
  assert.ok(Object.isFrozen(L3_REFUSAL_REASONS));

  // A reason nobody can trigger is decoration, so every member is EXERCISED. Two
  // cases deliberately share REASON_INVALID (a number and a blank string are
  // different mistakes with one reason), so this counts COVERAGE, not uniqueness.
  const wanted = new Set<string>(L3_REFUSAL_REASONS);
  const cases: Array<{ task: string; reason?: unknown }> = [
    { task: "current state?" },                                            // NO_REASON
    { task: "what changed last quarter?", reason: 42 },                   // REASON_INVALID
    { task: "what changed last quarter?", reason: "   " },                // REASON_INVALID
    { task: "what changed last quarter?", reason: "BECAUSE" },            // REASON_UNKNOWN
    { task: "", reason: "REGRESSION_HUNT" },                              // EMPTY_TASK
    // SPECULATIVE_TASK needs a marker and NO anchor. "archive" and "history" are
    // themselves anchors, so a task mentioning either is GRANTED — measured, not
    // assumed: see the mirrored pair in T-9.
    { task: "maybe glance at the old notes sometime", reason: "REGRESSION_HUNT" },
  ];
  for (const input of cases) {
    const decision = l3Justification(input);
    assert.equal(decision.allowed, false, `${JSON.stringify(input)} should have been refused`);
    assert.ok(
      (L3_REFUSAL_REASONS as readonly string[]).includes(decision.reason),
      `unexpected refusal reason ${decision.reason}`,
    );
    wanted.delete(decision.reason);
    assert.ok(decision.message.length > 0, "a refusal must say what to change");
    assert.deepEqual([...decision.acceptable_reasons], [...L3_JUSTIFICATION_REASONS]);
  }
  assert.deepEqual([...wanted], [], `these refusal reasons were never exercised: ${[...wanted].join(", ")}`);
});

test("T-9 the same stated reason is refused for a speculative task and GRANTED for a grounded one", () => {
  // Same reason, opposite outcomes: the task text is what the predicate weighs, not
  // the reason string alone. Both halves are the conjunction documented in the
  // module header, and both must be true or the gate is a keyword filter.
  const speculative = l3Justification({ task: "maybe glance at the old notes sometime", reason: "REGRESSION_HUNT" });
  assert.equal(speculative.allowed, false);
  assert.equal(speculative.reason, "SPECULATIVE_TASK");

  // The MIDDLE case, which is what proves the conjunction rather than a keyword
  // list: a marker AND an anchor in the SAME task is GRANTED. This is the pair an
  // earlier draft of the module header got wrong — it offered a task containing
  // "archive" as its refused example, and "archive" is itself an anchor.
  const mixed = l3Justification({
    task: "maybe be worth checking the archive after the migration",
    reason: "REGRESSION_HUNT",
  });
  assert.equal(mixed.allowed, true, "an anchor must override a speculative phrasing");
  assert.equal(mixed.reason, "REGRESSION_HUNT");

  const grounded = l3Justification({ task: "what did the regression hunt find last month?", reason: "REGRESSION_HUNT" });
  assert.equal(grounded.allowed, true, "an anchor must rescue a speculative phrasing");
  assert.equal(grounded.reason, "REGRESSION_HUNT");
  assert.deepEqual([...grounded.scope], ["L0", "L1", "L2", "L3"]);
});

test("T-10 every stated reason is GRANTED on a grounded task, so no member is decorative", () => {
  for (const reason of L3_JUSTIFICATION_REASONS) {
    const decision = l3Justification({ task: "review the migration history of the tier table", reason });
    assert.equal(decision.allowed, true, `${reason} was refused on a grounded task`);
    assert.equal(decision.reason, reason);
    assert.equal(tierAllows(decision.scope, "L3"), true);
  }
});

test("T-11 l3Justification never throws, and whole-word matching cannot be faked by substrings", () => {
  // Total by contract (§23): every shape of garbage is an answer.
  const garbage: Array<unknown> = [
    undefined,
    null,
    0,
    "",
    "task",
    { task: 1, reason: 2 },
    { task: "???", reason: "REGRESSION_HUNT" },
    { task: "history", reason: "REGRESSION_HUNT", scope: "L3" },
  ];
  for (const input of garbage) {
    const decision = l3Justification(input as never);
    assert.equal(typeof decision.allowed, "boolean", `l3Justification(${JSON.stringify(input)}) must answer`);
    assert.ok(typeof decision.reason === "string" && decision.reason.length > 0);
  }

  // Whole-word only: a marker inside a longer word must not trip SPECULATIVE_TASK.
  // Without this, "mayhem" would read as "maybe".
  assert.equal(
    l3Justification({ task: "mayhem in the archive service", reason: "REGRESSION_HUNT" }).reason,
    "REGRESSION_HUNT",
    "a speculative marker must match whole words only",
  );
  assert.ok(SPECULATIVE_MARKERS.includes("maybe"));
  assert.ok(HISTORICAL_ANCHORS.includes("history"));
});

test("T-12 a CORRUPT lifecycle column is ignored, not fatal — §23's ranking path survives", () => {
  // Refusing here would mean one bad column takes down every ranking path.
  const decision = tierForRecord({ lifecycle_status: "ARCHIVED_MAYBE", stability: "durable" });
  assert.equal(decision, "L2");
  assert.equal(tierForRecord({ lifecycle_status: 42 }), "L1");
  assert.equal(tierForRecord(null as never), "L1");
  // A garbage STABILITY is re-classified, never trusted.
  assert.equal(tierForRecord({ stability: "extremely_durable", kind: "constraint" }), "L2");
});

test("T-13 effectiveTierScope reaches the §8 default by three independent paths", () => {
  // (a) omission
  assert.deepEqual([...effectiveTierScope()], ["L0", "L1", "L2"]);
  // (b) a REFUSAL
  const refused = effectiveTierScope({ l3: { task: "current state?", reason: "FEELING" } });
  assert.equal(tierAllows(refused, "L3"), false, "a refused L3 request must not widen the scope");
  // (c) a grant
  const granted = effectiveTierScope({ l3: { task: "the migration history", reason: "SUPERSESSION_AUDIT" } });
  assert.equal(tierAllows(granted, "L3"), true);
  // An explicit caller scope that already asks for L3 is respected, not second-guessed.
  assert.deepEqual([...effectiveTierScope({ scope: ["L0", "L3"] })], ["L0", "L3"]);
  // And the default itself is handed out as a copy, so a caller cannot mutate it.
  const first = effectiveTierScope() as unknown as TierLike[];
  assert.ok(Object.isFrozen(first));
  assert.notEqual(first, DEFAULT_TIER_SCOPE as unknown, "the default must not be handed out by reference");
});

type TierLike = string[];

/* ========================================================================== */
/* §9 Session State                                                           */
/* ========================================================================== */

test("S-1 SessionState carries EXACTLY §9's eight fields, in §9's order", () => {
  assert.deepEqual(
    [...SESSION_STATE_FIELDS],
    [
      "goal",
      "status",
      "active_files",
      "active_entities",
      "current_plan",
      "open_questions",
      "last_action",
      "next_action",
    ],
  );
  assert.ok(Object.isFrozen(SESSION_STATE_FIELDS));
  // §9's DDL marks exactly three of them `-- JSON array`.
  assert.deepEqual([...SESSION_JSON_FIELDS], ["active_files", "active_entities", "open_questions"]);

  // The written state round-trips with exactly those keys — no ninth field, no alias.
  assert.deepEqual(Object.keys(fullState()).sort(), [...SESSION_STATE_FIELDS].sort());
});

test("S-2 the real table agrees: writeSessionState/readSessionState round-trip all eight fields", async () => {
  await withStore("round-trip", (db) => {
    const written = writeSessionState(db, "ses_roundtrip", fullState(), { now: NOW });
    assert.equal(written.session_id, "ses_roundtrip");
    assert.equal(written.updated_at, NOW, "updated_at must be the injected value, not a clock read");

    const read = readSessionState(db, "ses_roundtrip");
    assert.ok(read !== null, "the row must be readable");
    assert.deepEqual({ ...read }, { ...written }, "the read must equal the write field for field");
    assert.deepEqual(read!.active_files, fullState().active_files);
    assert.deepEqual(read!.open_questions, fullState().open_questions);
    assert.equal(read!.goal, fullState().goal);
    assert.equal(read!.next_action, fullState().next_action);

    // An absent session is null, not an error: two DIFFERENT answers.
    assert.equal(readSessionState(db, "ses_never_written"), null);
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM session_state"), 1);
  });
});

test("S-3 §9's PROHIBITION is structural: session state writes NOTHING to `records`", async () => {
  await withStore("no-records-row", (db) => {
    const before = countOf(db, "SELECT COUNT(*) AS c FROM records");
    assert.equal(before, 0);

    writeSessionState(db, "ses_no_memory", fullState(), { now: NOW });
    writeSessionState(db, "ses_no_memory", { goal: "changed" }, { now: LATER });

    assert.equal(
      countOf(db, "SELECT COUNT(*) AS c FROM records"),
      0,
      "session state must never emit a records row — that is the §9 conflation",
    );
    // And it never creates FTS content either, which is what makes S-4 possible.
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM records_fts"), 0);
    // session_state itself DID get its row, so this is not a silent no-op.
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM session_state"), 1);
  });
});

test("S-4 session state NEVER appears in a memory search — with a negative control", async () => {
  await withStore("no-memory-search", (db) => {
    // A token that exists ONLY in session state, so it cannot hit by accident.
    const token = "zzqqsessionstateonly";
    writeSessionState(
      db,
      "ses_search",
      { goal: `work on ${token}`, current_plan: `plan mentions ${token} again` },
      { now: NOW },
    );

    const hits = searchRecords(db, { query: token, project: "BlackBirdDB" });
    assert.equal(hits.hits.length, 0, `session state leaked into search: ${JSON.stringify(hits.hits)}`);

    // NEGATIVE CONTROL: the SAME token in a REAL record DOES hit, so the zero above
    // is a fact about session state and not about a search that finds nothing.
    saveRecord(db, { title: `control ${token}`, body: `body ${token}`, kind: "fact", project: "BlackBirdDB" });
    const control = searchRecords(db, { query: token, project: "BlackBirdDB" });
    assert.equal(control.hits.length, 1, "the control record must be findable by the same query");
    assert.match(control.hits[0]!.title, /control/);

    // The control hit is a records row; the session row is not, and the row counts
    // now say so.
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM records"), 1);
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM session_state"), 1);
  });
});

test("S-5 DECIDED: writeSessionState is IDEMPOTENT on session_id, not versioned", async () => {
  await withStore("idempotent", (db) => {
    const first = writeSessionState(db, "ses_idem", fullState(), { now: NOW });
    const second = writeSessionState(db, "ses_idem", fullState(), { now: NOW });

    // One row, not two. A versioned write would leave two rows here.
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM session_state"), 1, "an identical write must not add a row");
    assert.deepEqual({ ...second }, { ...first }, "an identical write must be byte-identical");

    // REPLACEMENT, not merge: the second write names only `goal`, and every omitted
    // field becomes NULL/[] rather than silently inheriting the previous value.
    const replaced = writeSessionState(db, "ses_idem", { goal: "new goal" }, { now: LATER });
    assert.equal(replaced.goal, "new goal");
    assert.equal(replaced.status, null, "an omitted scalar must be CLEARED, not merged");
    assert.deepEqual(replaced.active_files, [], "an omitted list must be cleared, not merged");
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM session_state"), 1, "still exactly one row");
    // There is no revision/version column anywhere in the shipped DDL — the claim
    // "not versioned" is checked against the schema, not just against behaviour.
    const columns = (db.prepare("PRAGMA table_info(session_state)").all() as Array<{ name: string }>).map((c) => c.name);
    assert.equal(
      columns.filter((name) => /revision|version/i.test(name)).length,
      0,
      "a version column would contradict the idempotence decision",
    );
  });
});

test("S-6 the JSON-array fields REFUSE garbage with a typed error and leave the row untouched", async () => {
  await withStore("validation", (db) => {
    writeSessionState(db, "ses_valid", fullState(), { now: NOW });
    const before = readSessionState(db, "ses_valid");

    // A bare string is the shape a shell-friendly API is tempted to accept.
    for (const bad of ["src/index.ts", 42, { a: 1 }, true]) {
      const refusal = assertRefusal(
        "SESSION_FIELD_INVALID",
        () => writeSessionState(db, "ses_valid", { active_files: bad as never }, { now: LATER }),
        `active_files = ${JSON.stringify(bad)}`,
      );
      assert.equal(refusal.details["field"], "active_files");
    }
    // An array with a non-string member is refused too, by index.
    const elementRefusal = assertRefusal(
      "SESSION_FIELD_INVALID",
      () => writeSessionState(db, "ses_valid", { open_questions: ["ok", 7] as never }, { now: LATER }),
      "open_questions[1]",
    );
    assert.equal(elementRefusal.details["index"], 1);
    // A scalar field refuses a non-string.
    assertRefusal("SESSION_FIELD_INVALID", () => writeSessionState(db, "ses_valid", { goal: 5 as never }), "goal");
    // So does an empty session id.
    assertRefusal("SESSION_FIELD_INVALID", () => writeSessionState(db, "" as never, {}), "empty sessionId");

    // Every refusal left the existing row EXACTLY as it was.
    assert.deepEqual({ ...readSessionState(db, "ses_valid")! }, { ...before! });
    assert.equal(readSessionState(db, "ses_valid")!.updated_at, NOW, "a refused write must not restamp updated_at");

    // A real array still round-trips, including duplicates and an empty array.
    writeSessionState(db, "ses_dupes", { active_files: ["a", "a", "b"], active_entities: [] }, { now: NOW });
    const dupes = readSessionState(db, "ses_dupes")!;
    assert.deepEqual(dupes.active_files, ["a", "a", "b"], "duplicates are content, not noise");
    assert.deepEqual(dupes.active_entities, []);
  });
});

test("S-7 §23: a CORRUPT stored JSON column is REFUSED on read, never smoothed to []", async () => {
  await withStore("corrupt-json", (db) => {
    writeSessionState(db, "ses_corrupt", fullState(), { now: NOW });
    // A hand-written row: valid SQLite, unparseable meaning.
    db.prepare("UPDATE session_state SET open_questions = ? WHERE session_id = ?").run("{not json", "ses_corrupt");

    const refusal = assertRefusal("SESSION_FIELD_CORRUPT", () => readSessionState(db, "ses_corrupt"), "unparseable JSON");
    assert.equal(refusal.details["field"], "open_questions");

    // A JSON value that parses but is NOT an array is refused on the same principle:
    // reporting "no open questions" is the one answer guaranteed to be wrong.
    db.prepare("UPDATE session_state SET open_questions = ? WHERE session_id = ?").run('"a string"', "ses_corrupt");
    assertRefusal("SESSION_FIELD_CORRUPT", () => readSessionState(db, "ses_corrupt"), "JSON that is not an array");

    db.prepare("UPDATE session_state SET open_questions = ? WHERE session_id = ?").run("[1, 2]", "ses_corrupt");
    assertRefusal("SESSION_FIELD_CORRUPT", () => readSessionState(db, "ses_corrupt"), "JSON array of non-strings");

    // NULL, on the other hand, is a legitimate value of a list and reads as [].
    db.prepare("UPDATE session_state SET open_questions = NULL WHERE session_id = ?").run("ses_corrupt");
    assert.deepEqual(readSessionState(db, "ses_corrupt")!.open_questions, []);

    // §23: after four refusals the pure path still works.
    assert.equal(isSessionStateAvailable(db), true);
  });
});

test("S-8 §9 DURABILITY: a state written before a compaction is complete and restorable after it", async () => {
  await withStore("compaction", (db) => {
    const written = writeSessionState(db, "ses_compact", fullState(), { now: NOW });

    // NON-VACUOUS BASELINE: the pre-event state is genuinely populated, so a later
    // "nothing changed" result means something.
    assert.ok(written.active_files.length > 0 && written.goal !== null && written.open_questions.length > 0);
    assert.ok(Object.values(fullState()).some((value) => Array.isArray(value) ? value.length > 0 : value !== null));

    const outcome = survivesCompaction(db, "ses_compact", written, { at: LATER, kind: "compaction" });
    assert.equal(outcome.present, true, "the row must still be there after the event");
    assert.equal(outcome.restorable, true, "nothing may be lost — §9 says it must restore easily");
    assert.deepEqual([...outcome.changed_fields], [], "no §9 field may change across a compaction");
    assert.deepEqual([...outcome.lost_fields], []);
    assert.equal(outcome.written_before_event, true, "the state predates the event");
    assert.ok(outcome.restored !== null);
    assert.deepEqual(outcome.restored!.active_files, fullState().active_files);
    assert.deepEqual(outcome.restored!.open_questions, fullState().open_questions);
    assert.equal(outcome.restored!.next_action, fullState().next_action);
    assert.equal(outcome.kind, "compaction");
    assert.equal(outcome.at, LATER);
  });
});

test("S-9 §9 DURABILITY across a REAL restart: close the store, reopen the file, restore", async () => {
  // Not a simulation. A new DatabaseSync over the same path is what §9's
  // "compaction/restart" means at the storage layer, and it exercises the WAL and
  // the NOT NULL updated_at for real.
  const dir = freshDir("restart");
  try {
    const path = join(dir, "blackbird.db");
    const before = (() => {
      const store = openMigratedStore({ path });
      try {
        return writeSessionState(store.db, "ses_restart", fullState(), { now: NOW });
      } finally {
        store.close();
      }
    })();

    const store = openStore({ path });
    try {
      const outcome = survivesCompaction(store.db, "ses_restart", before, { at: LATER, kind: "restart" });
      assert.equal(outcome.present, true);
      assert.equal(outcome.restorable, true);
      assert.deepEqual([...outcome.changed_fields], []);
      assert.deepEqual([...outcome.lost_fields], []);
      assert.equal(outcome.restored!.goal, before.goal);
      assert.deepEqual(outcome.restored!.active_files, before.active_files);
      assert.deepEqual(outcome.restored!.active_entities, before.active_entities);
      assert.equal(outcome.restored!.current_plan, before.current_plan);
      assert.equal(outcome.restored!.status, before.status);
      assert.equal(outcome.restored!.last_action, before.last_action);
      assert.equal(outcome.restored!.updated_at, NOW, "the stamp survived the restart");
      // And it is still not memory.
      assert.equal(countOf(store.db, "SELECT COUNT(*) AS c FROM records"), 0);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("S-10 survivesCompaction reports LOST fields field-by-field, and an absent row is not an error", async () => {
  await withStore("lost-fields", (db) => {
    const before = writeSessionState(db, "ses_lost", fullState(), { now: NOW });
    // A caller that abandons the session's goal must be able to SEE that it was lost.
    writeSessionState(db, "ses_lost", { goal: "still here", next_action: "next" }, { now: LATER });

    const outcome = survivesCompaction(db, "ses_lost", before, { at: LATER });
    assert.equal(outcome.present, true);
    assert.equal(outcome.restorable, false, "a lost field must NOT be reported as restorable");
    assert.deepEqual([...outcome.lost_fields], [
      "status",
      "active_files",
      "active_entities",
      "current_plan",
      "open_questions",
      "last_action",
    ]);
    assert.deepEqual(
      [...outcome.changed_fields],
      ["goal", "next_action"],
      "a field that still holds a DIFFERENT value changed; it was not lost",
    );
    assert.equal(outcome.restored!.goal, "still here");

    // An absent row is an ordinary answer on a restore path.
    const absent = survivesCompaction(db, "ses_never", fullState(), { at: LATER });
    assert.equal(absent.present, false);
    assert.equal(absent.restorable, false);
    assert.equal(absent.restored, null);
    assert.equal(absent.written_before_event, false);

    // Both arguments are validated with a typed error.
    assertRefusal("SESSION_FIELD_INVALID", () => survivesCompaction(db, "ses_lost", null as never, { at: LATER }), "before=null");
    assertRefusal("SESSION_FIELD_INVALID", () => survivesCompaction(db, "ses_lost", fullState(), { at: "" }), "event.at blank");
    assertRefusal("SESSION_FIELD_INVALID", () => survivesCompaction(db, "ses_lost", fullState(), {} as never), "event.at missing");
  });
});

test("S-11 D-1 a CLOSED handle yields a typed SESSION_DB_ERROR and the pure path still works", () => {
  const dir = freshDir("closed-session");
  let db: DatabaseSync;
  try {
    const store = openMigratedStore({ path: join(dir, "closed.db") });
    db = store.db;
    writeSessionState(db, "ses_closed", fullState(), { now: NOW });
    store.close();

    // Measured on node v24.20.0: a handle used after close() raises a bare Error
    // with code ERR_INVALID_STATE and message "database is not open". Unconverted it
    // would reach a caller with no project code to branch on.
    const refusal = assertRefusal("SESSION_DB_ERROR", () => readSessionState(db, "ses_closed"), "readSessionState");
    assert.match(String(refusal.details["cause"]), /not open|closed/i, "the original SQLite message is preserved");
    assert.equal(refusal.details["native_code"], "ERR_INVALID_STATE");
    assert.equal(refusal.details["operation"], "readSessionState");

    assertRefusal("SESSION_DB_ERROR", () => writeSessionState(db, "ses_closed", { goal: "x" }), "writeSessionState");
    assertRefusal(
      "SESSION_DB_ERROR",
      () => survivesCompaction(db, "ses_closed", fullState(), { at: LATER }),
      "survivesCompaction",
    );
    // The capability check answers false instead of raising — that is the point of
    // it: the caller's next move is a fallback, and a throw here would prevent it.
    assert.equal(isSessionStateAvailable(db), false);

    // "feature fails -> normal path continues": §8's pure tier logic never had a
    // handle, and it is untouched.
    assert.equal(tierForRecord({ lifecycle_status: "ARCHIVED" }), "L3");
    assert.equal(l3Justification({ task: "x" }).reason, "NO_REASON");
    assert.equal(exposeTools("github issue").prompt.includes("github"), true);
  } finally {
    try {
      db.close();
    } catch {
      // Already closed.
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("S-12 D-2 a pre-v3 database is a typed refusal, a false capability check, and an untouched `records`", async () => {
  await withHandle("pre-v3-session", openLegacyV2, (db) => {
    // Measured, not assumed: the fixture really is at v2 with no v3 tables.
    assert.deepEqual(
      (db.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as Array<{ version: number }>).map(
        (r) => Number(r.version),
      ),
      [1, 2],
    );
    // NEGATIVE CONTROL: a query against the absent table RAISES, so "no rows" can
    // never be confused with "table missing".
    assert.throws(() => db.prepare("SELECT * FROM session_state").all(), /no such table/i);
    assert.equal(isSessionStateAvailable(db), false, "the capability check says unavailable");

    const refusal = assertRefusal("SESSION_DB_ERROR", () => readSessionState(db, "anything"), "readSessionState on v2");
    assert.match(String(refusal.details["cause"]), /no such table/i, "the missing table is named");
    assertRefusal("SESSION_DB_ERROR", () => writeSessionState(db, "anything", fullState()), "writeSessionState on v2");
    assertRefusal(
      "SESSION_DB_ERROR",
      () => survivesCompaction(db, "anything", fullState(), { at: LATER }),
      "survivesCompaction on v2",
    );

    // §23: the shipped record path still works on this same database.
    const id = saveRecord(db, { title: "a v2-era record", body: "written before session_state existed", kind: "fact", project: "BlackBirdDB" }).record.id;
    assert.equal(typeof id, "string");
    assert.equal(searchRecords(db, { query: "v2-era", project: "BlackBirdDB" }).hits.length, 1, "the normal path continues");
  });
});

/* ========================================================================== */
/* §12 Tool Search / Deferred Tools                                           */
/* ========================================================================== */

test("X-1 §12's three classes exist, are non-empty, and are frozen", () => {
  // always — §12's base examples, verbatim.
  assert.deepEqual(
    BASE_TOOLS.map((entry) => entry.name),
    ["filesystem", "grep", "bash", "memory_search"],
  );
  // deferred + searchable — §12's on-demand examples.
  const deferredNames = DEFERRED_TOOLS.map((entry) => entry.name);
  for (const name of ["github", "deployment", "discord"]) {
    assert.ok(deferredNames.includes(name), `${name} is §12's example and must be in DEFERRED_TOOLS`);
  }
  assert.ok(
    DEFERRED_TOOLS.some((entry) => entry.capability === "database"),
    "§12 names database-specialised tools; they must be present",
  );

  // searchable must be NON-EMPTY or the query->tool step is vacuous.
  assert.equal(SEARCHABLE_TOOLS.length, 4);
  assert.deepEqual(
    SEARCHABLE_TOOLS.map((entry) => entry.capability),
    ["database", "database", "database", "database"],
    "the searchable class is the database-specialised one",
  );
  // SEARCHABLE_TOOLS is a derived VIEW of DEFERRED_TOOLS, not a second table.
  for (const entry of SEARCHABLE_TOOLS) {
    assert.ok(
      DEFERRED_TOOLS.some((candidate) => candidate.name === entry.name && candidate.class === "searchable"),
      `${entry.name} must be searchable in both tables`,
    );
  }

  for (const table of [BASE_TOOLS, DEFERRED_TOOLS, SEARCHABLE_TOOLS, TOOL_CATALOGUE, CAPABILITIES]) {
    assert.ok(Object.isFrozen(table), "every catalogue table must be frozen");
  }
  // Names are unique — the ranking depends on it for a total order.
  const names = TOOL_CATALOGUE.map((entry) => entry.name);
  assert.equal(new Set(names).size, names.length, "tool names must be unique");
  // Every tool names a real capability from §12's own vocabulary.
  for (const entry of TOOL_CATALOGUE) {
    assert.ok((CAPABILITIES as readonly string[]).includes(entry.capability), `${entry.name} has a non-§12 capability`);
  }
});

test("X-2 the §12 capability layer does not mutate the public MCP registry", () => {
  // The capability layer is metadata-only. `TOOL_NAMES` is read from the frozen
  // MCP module; nothing here writes to it.
  assert.deepEqual([...TOOL_NAMES], ["memory_search", "memory_get", "memory_save", "memory_snapshot", "memory_lifecycle", "codebase_map", "error_memory", "engineering_invariants", "codebase_experience", "ai_panic", "coordination"]);
  assert.equal(MCP_TOOLS.length, 11);

  // The only name this module shares with the MCP registry is the one §12's base
  // list already named — a real, existing tool, not a new one.
  const overlap = BASE_TOOLS.map((entry) => entry.name).filter((name) => (TOOL_NAMES as readonly string[]).includes(name));
  assert.deepEqual(overlap, ["memory_search"], "exactly one base tool is an existing MCP tool");
  const deferredOverlap = DEFERRED_TOOLS.map((entry) => entry.name).filter((name) => (TOOL_NAMES as readonly string[]).includes(name));
  assert.deepEqual(deferredOverlap, [], "no deferred tool pretends to be an MCP tool");

  // Run the whole pipeline. If it touched the registry, the count below would move.
  exposeTools("read the file then grep the pattern, then query postgres");
  exposeTools("deploy to production and post to discord");
  exposeTools("recall what we decided about the session state");

  assert.deepEqual([...TOOL_NAMES], ["memory_search", "memory_get", "memory_save", "memory_snapshot", "memory_lifecycle", "codebase_map", "error_memory", "engineering_invariants", "codebase_experience", "ai_panic", "coordination"]);
  assert.equal(MCP_TOOLS.length, 11, "running the capability layer registered no tool");
  // And there is still nothing to call: metadata, no handlers.
  assert.equal((TOOL_CATALOGUE[0] as unknown as { handler?: unknown }).handler, undefined);
  assert.equal((TOOL_CATALOGUE[0] as unknown as { inputSchema?: unknown }).inputSchema, undefined);
});

test("X-3 §12 step 2: requiredCapabilities is deterministic and in declaration order", () => {
  // Same set, different word order -> identical array.
  const a = requiredCapabilities("deploy the service and open a github issue");
  const b = requiredCapabilities("open a github issue and deploy the service");
  assert.deepEqual([...a], [...b], "output order must not depend on how the task words it");
  // And it is a projection of CAPABILITIES, in CAPABILITIES order.
  assert.deepEqual([...a], CAPABILITIES.filter((capability) => a.includes(capability)));

  // An empty task identifies nothing, which is a real answer.
  assert.deepEqual([...requiredCapabilities("")], []);
  assert.deepEqual([...requiredCapabilities("hello there")], []);
  assert.deepEqual([...requiredCapabilities(null as never)], [], "garbage in, empty answer out, never a throw");

  // `extra` can only ADD, and only real capabilities count.
  assert.deepEqual([...requiredCapabilities("hello", ["database"])], ["database"]);
  assert.deepEqual([...requiredCapabilities("", ["database", "NOPE"])], ["database"]);
  assert.ok(Object.isFrozen(requiredCapabilities("github")));
});

test("X-4 §12's rule: a task that identifies nothing gets ONLY the four base tools", () => {
  const exposure = exposeTools("good morning");
  assert.deepEqual([...exposure.capabilities], [], "no capability was identified");

  // NEGATIVE CONTROL: the base tools ARE exposed, so this is not "everything is
  // withheld".
  assert.deepEqual([...exposure.prompt], ["filesystem", "grep", "bash", "memory_search"]);
  assert.equal(exposure.exposed.length, 4);
  for (const entry of exposure.exposed) {
    assert.equal(entry.via, "always");
  }

  // Everything else is withheld, and every withheld tool says WHY.
  assert.equal(exposure.withheld.length, DEFERRED_TOOLS.length);
  for (const entry of exposure.withheld) {
    assert.equal(entry.reason, "CAPABILITY_NOT_IDENTIFIED", `${entry.name} has no stated reason`);
  }
  // §12's headline, as a number: 4 of 11 tools, not 11 of 11.
  assert.equal(exposure.prompt.length, 4);
  assert.equal(TOOL_CATALOGUE.length, 11);
  assert.equal(exposure.no_search_match, false);
});

test("X-5 a deferred tool is exposed BY CAPABILITY; a searchable one must also be NAMED", () => {
  // github: capability alone is enough, nothing describes the tool.
  const github = exposeTools("check the github issues on the repo");
  assert.ok(github.capabilities.includes("github"));
  assert.ok(github.prompt.includes("github"), "a deferred tool is exposed by capability");
  const githubEntry = github.exposed.find((entry) => entry.name === "github")!;
  assert.equal(githubEntry.via, "capability");
  assert.equal(githubEntry.class, "deferred");
  // …and it does NOT drag in the unrelated classes.
  assert.equal(github.prompt.includes("discord"), false);
  assert.equal(github.prompt.includes("deployment"), false);

  // "use a database" identifies the capability but names no database: the search
  // must come back EMPTY, explicitly, and no database tool may be exposed.
  const vague = exposeTools("use a database to store this");
  assert.ok(vague.capabilities.includes("database"), "the capability IS identified");
  assert.equal(vague.no_search_match, true, "an identified-but-unnamed search is reported, not hidden");
  assert.equal(vague.searched[0]!.reason, "NO_TERM_MATCH");
  for (const name of ["postgres_query", "mysql_query", "sqlite_query", "redis_command"]) {
    assert.equal(vague.prompt.includes(name), false, `${name} must not be exposed on "a database"`);
    const withheld = vague.withheld.find((entry) => entry.name === name)!;
    assert.equal(withheld.reason, "NO_SEARCH_MATCH");
  }
});

test("X-6 the query->tool step is DETERMINISTIC and its empty cases are explicit", () => {
  // Two identical searches are byte-identical.
  const first = searchTools("run a postgres query");
  const second = searchTools("run a postgres query");
  assert.equal(JSON.stringify(first), JSON.stringify(second), "the search must be deterministic");
  assert.equal(first.reason, "MATCHED");
  assert.ok(first.hits.length > 0);
  assert.ok(first.pool_size >= first.hits.length);

  // Ranking is (score DESC, name ASC) — a total order, so no tie is left open.
  const scores = first.hits.map((hit) => hit.score);
  assert.deepEqual(scores, [...scores].sort((a, b) => b - a), "hits must be ordered by score descending");
  for (const hit of first.hits) {
    assert.ok(hit.score >= TOOL_SEARCH_MIN_SCORE, "every hit clears the stated threshold");
    assert.ok(hit.matched_keywords.length > 0, "a hit must say which keywords matched");
  }

  // Empty case 1: no searchable term at all.
  const noTerms = searchTools("???");
  assert.deepEqual([...noTerms.hits], []);
  assert.equal(noTerms.reason, "ALL_TERMS_EMPTY", "an empty result must still carry a reason");

  // Empty case 2: the task identifies no capability any searchable tool serves.
  const noCapability = searchTools("edit the file");
  assert.deepEqual([...noCapability.hits], []);
  assert.equal(noCapability.reason, "NO_SEARCHABLE_CAPABILITY");
  assert.equal(noCapability.pool_size, 0);

  // Empty case 3: terms present, nothing matched.
  const noMatch = searchTools("use a database");
  assert.deepEqual([...noMatch.hits], []);
  assert.equal(noMatch.reason, "NO_TERM_MATCH");
  assert.ok(noMatch.pool_size > 0, "the pool was non-empty; nothing matched it — a different fact");

  // Three DIFFERENT reasons for three different emptinesses: an empty array alone
  // would be indistinguishable from a search that never ran.
  assert.equal(new Set([noTerms.reason, noCapability.reason, noMatch.reason]).size, 3);
  // Only searchable tools are in the pool: a deferred tool must not be searchable.
  assert.equal(noMatch.pool_size, SEARCHABLE_TOOLS.length);
});

test("X-7 §12: an ABSENT catalogue source is the default, not a degradation", () => {
  const exposure = exposeTools("anything");
  assert.equal(exposure.catalogue_report.origin, "builtin");
  assert.equal(exposure.catalogue_report.degraded, false);
  assert.equal(exposure.catalogue_report.degraded_reason, null);
  assert.equal(exposure.catalogue_report.size, TOOL_CATALOGUE.length);
  assert.deepEqual([...exposure.prompt], ["filesystem", "grep", "bash", "memory_search"]);
});

test("X-8 §23: a THROWING catalogue source degrades and the normal path continues", () => {
  const exposure = exposeTools("open a github issue", {
    catalogue: () => {
      throw new Error("host tool registry is unavailable");
    },
  });
  assert.equal(exposure.catalogue_report.origin, "builtin");
  assert.equal(exposure.catalogue_report.degraded, true);
  assert.equal(exposure.catalogue_report.degraded_reason, "SOURCE_THREW");
  assert.match(String(exposure.catalogue_report.cause), /tool registry is unavailable/, "the message is preserved");

  // "feature fails -> normal path continues": the exposure is still a full answer.
  assert.ok(exposure.prompt.includes("github"), "a failing source must not cost the caller its result");
  assert.ok(exposure.prompt.includes("filesystem"));
  assert.equal(exposure.catalogue_report.size, TOOL_CATALOGUE.length);
});

test("X-9 §23: a MALFORMED catalogue source degrades the same way", () => {
  for (const bad of [() => "not an array", () => [], () => [null, 42, { name: "" }], "not even a function" as never]) {
    const exposure = exposeTools("deploy to production", { catalogue: bad as never });
    assert.equal(exposure.catalogue_report.degraded, true, `${String(bad)} must degrade`);
    assert.equal(exposure.catalogue_report.degraded_reason, "SOURCE_MALFORMED");
    assert.equal(exposure.catalogue_report.origin, "builtin");
    assert.ok(exposure.prompt.includes("deployment"), "the normal path continues");
    assert.equal(exposure.prompt.length, 5, "four base tools plus the one deferred capability");
  }
  // A PARTIAL catalogue is honoured, not rejected: usable entries only.
  const partial = exposeTools("check the github issues", {
    catalogue: () => [DEFERRED_TOOLS[0]!, { name: "broken" } as never],
  });
  assert.equal(partial.catalogue_report.origin, "injected");
  assert.equal(partial.catalogue_report.degraded, false);
  assert.equal(partial.catalogue_report.size, 1);
  assert.deepEqual([...partial.prompt], ["github"]);
});

test("X-10 the `read_only` report comes from the PLUGIN's own table, not a second copy of it", () => {
  // §12: "use the existing OpenCode context/tool hooks if they are available."
  // `src/plugin/config.ts` is the surface that is available, and this module reads
  // its resolution rather than declaring its own read-only list.
  const fromPlugin = resolveConfig({ env: {} }).readOnlyTools;
  assert.deepEqual([...readOnlyToolNames()], [...fromPlugin], "this layer must report exactly what the plugin resolves");
  assert.deepEqual([...readOnlyToolNames()], [...DEFAULT_READ_ONLY_TOOLS]);
  assert.ok(Object.isFrozen(readOnlyToolNames()));

  const exposure = exposeTools("read the file");
  const grep = exposure.exposed.find((entry) => entry.name === "grep")!;
  const filesystem = exposure.exposed.find((entry) => entry.name === "filesystem")!;
  assert.equal(grep.read_only, true, "the plugin classifies `grep` as read-only");
  assert.equal(filesystem.read_only, false, "`filesystem` is not in the plugin's read-only list");

  // And the list is INJECTABLE, so a host can supply its own without a code change.
  const injected = exposeTools("read the file", {
    config: resolveConfig({ env: {}, options: { readOnlyTools: ["filesystem"] } }),
  });
  assert.equal(injected.exposed.find((entry) => entry.name === "filesystem")!.read_only, true);
  assert.equal(injected.exposed.find((entry) => entry.name === "grep")!.read_only, false);
});

test("X-11 the whole §12 layer is pure: same input, same output, twice over", () => {
  const task = "grep the pattern, then query postgres, then post to discord";
  const a = exposeTools(task);
  const b = exposeTools(task);
  assert.equal(JSON.stringify(a), JSON.stringify(b), "exposeTools must be deterministic");
  assert.ok(Object.isFrozen(a));
  assert.ok(Object.isFrozen(a.exposed) && Object.isFrozen(a.withheld) && Object.isFrozen(a.prompt));

  // A frozen input cannot be mutated into a different answer.
  const taskBefore = task;
  exposeTools(task);
  assert.equal(task, taskBefore);

  // No clock: the exposure carries no timestamp of its own.
  assert.equal(Object.keys(a).includes("now"), false);
  assert.equal(Object.keys(a).includes("at"), false);
  assert.equal(JSON.stringify(a).includes(new Date().getUTCFullYear().toString() + "-"), false, "no date may leak in");
});

/* ========================================================================== */
/* 99. the import-direction and dependency rules (SPEC §5)                    */
/* ========================================================================== */

test("Z-1 no module of mine imports src/cluster/** into src/core/**, and §12 adds no dependency", () => {
  // §5 rule 1. Checked against the real source of every file I own, plus a sweep of
  // core for the forbidden direction.
  const files = [
    "src/cluster/tiers.ts",
    "src/cluster/session.ts",
    "src/cluster/tools.ts",
  ];
  // Only lines that actually BEGIN an import or a re-export are scanned. An earlier
  // revision matched /from\s+"([^"]+)"/ over the raw source and fired on PROSE
  // inside a doc comment (tiers.ts's own header contains the words `from "does this`
  // across a wrapped line), which is the wrong instrument: a comment is not an
  // import, and a check that reads comments cannot certify an import graph.
  const importPattern = /^[ \t]*(?:import|export)[^\n]*?from\s+"([^"]+)"/gm;
  for (const relative of files) {
    const source = readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");
    const found = [...source.matchAll(importPattern)];
    assert.ok(found.length > 0, `${relative} declared no imports, so this check would be vacuous`);
    for (const match of found) {
      const specifier = match[1]!;
      assert.ok(
        specifier.startsWith("../core/") || specifier.startsWith("../plugin/") || specifier === "node:sqlite",
        `${relative} imports ${specifier}, which is outside the allowed set`,
      );
    }
  }

  // §5 rule 2: zero runtime dependencies. package.json must still declare none.
  const pkg = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  assert.deepEqual(pkg.dependencies ?? {}, {}, "no runtime dependency may be added");
  assert.deepEqual(pkg.devDependencies ?? {}, {}, "and no dev dependency either");

  // The §23 seam for §12 is a FUNCTION, not a new registry: assert the module has no
  // MCP import at all, which is what makes "zero new MCP tools" structural.
  const toolsSource = readFileSync(new URL("../src/cluster/tools.ts", import.meta.url), "utf8");
  assert.equal(
    /^[ \t]*(?:import|export)[^\n]*?from\s+"[^"]*\/mcp\//m.test(toolsSource),
    false,
    "cluster/tools.ts must not import src/mcp/** — §12 must not grow the tool registry",
  );
  // And session.ts must have no way to write a records row: it imports no records API.
  const sessionSource = readFileSync(new URL("../src/cluster/session.ts", import.meta.url), "utf8");
  assert.equal(
    /^[ \t]*(?:import|export)[^\n]*?from\s+"[^"]*\/core\/records\.ts"/m.test(sessionSource),
    false,
    "cluster/session.ts must not import core/records.ts (§9 forbids the conflation)",
  );
  assert.equal(
    /(INSERT\s+INTO|UPDATE|DELETE\s+FROM)[\s(]records/i.test(sessionSource),
    false,
    "cluster/session.ts must contain no SQL against `records`",
  );
});
