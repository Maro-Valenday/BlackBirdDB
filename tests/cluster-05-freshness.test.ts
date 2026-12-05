/**
 * Cluster 05 — TASK.md §4 Memory freshness (SPEC-3.0-CLUSTER.md §2 DDL, §3
 * vocabulary, §4 row 4, §5 rules 3/4).
 *
 * WHAT THIS FILE IS FOR
 * ---------------------
 * §4 says three things the 2.0 core does not implement anywhere: freshness must
 * be computed from `last_verified_at` and not merely from `created_at`; the five
 * lifecycle states must be supported; and stale information must not be
 * physically deleted without necessity. Each of the three is a TEST here, not a
 * paragraph.
 *
 * THE ONE THAT MATTERS MOST — §4's disagreement
 * ---------------------------------------------
 * `freshnessScore` ages by `updated_at`; `freshnessScoreFromVerified` ages by
 * `last_verified_at`. Two records whose two timestamps point in OPPOSITE
 * directions must therefore be ordered differently by the two functions, and
 * the test asserts the reversal in both directions with measured numbers. An
 * implementation where the second function quietly called the first with the
 * same argument would pass every "is it in [0,1]" assertion and fail this one.
 *
 * FIXTURES (SPEC §1)
 * ------------------
 * Every fixture resolves through `./support/portable.ts`, which honours
 * `BLACKBIRD_TEST_TMP`. This file hard-codes no drive letter, and the rule is
 * enforced against this file's OWN SOURCE in test 0, so it cannot rot. The
 * needle is BUILT, not written out, so the check does not contain the string it
 * forbids. No pre-existing test file is touched by this one.
 *
 * DEGRADATION IS MEASURED, NOT DESCRIBED (SPEC §5 rule 4, TASK §23)
 * ---------------------------------------------------------------
 * Four injected failures, four assertions about what came back:
 *   D-1 a CLOSED handle     -> a `BlackBirdError` with a code, never a raw
 *                              `node:sqlite` error, from every DB function;
 *   D-2 a pre-v3 DATABASE   -> the same typed refusal, and
 *                              `isClusterMetaAvailable` answers false;
 *   D-3 a null valid_until  -> a documented usable answer, never a throw;
 *   D-4 a GARBAGE timestamp -> stored verbatim, then answered neutrally by
 *                              every reader, never a throw.
 * After each injected failure the PURE path is asserted to still work, which is
 * what "normal path continues" has to mean when the store is the thing that broke.
 *
 * NEGATIVE CONTROLS
 * -----------------
 * Each validator has a rejection test, and each rejection test has a positive
 * twin one line away, because a rule set that refused everything would otherwise
 * pass a suite of refusals alone. Discriminating power is shown by asserting that
 * a value the predicate accepts and a value one character away from it give
 * OPPOSITE answers.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { MIGRATIONS, BlackBirdError } from "../src/core/store.ts";
import { openMigratedStore } from "./support/migrated-store.ts";
import { getRecord, saveRecord } from "../src/core/records.ts";
import { RECORD_STATUSES } from "../src/core/evidence.ts";
import * as clusterMeta from "../src/core/cluster-meta.ts";
import {
  FRESHNESS_HALF_LIFE_DAYS,
  FRESHNESS_UNKNOWN_SCORE,
  LIFECYCLE_STATUSES,
  freshnessBand,
  freshnessScore,
  freshnessScoreFromVerified,
  isExpired,
  isLifecycleStatus,
  lifecycleFromDates,
} from "../src/core/freshness.ts";
import { freshDir, portableBase, withFreshDir } from "./support/portable.ts";

const NOW = "2026-10-04T00:00:00.000Z";
const DAY_MS = 86_400_000;

/** `daysAgo` as an ISO stamp relative to NOW, on exact day boundaries. */
function daysAgo(days: number): string {
  return new Date(Date.parse(NOW) - days * DAY_MS).toISOString();
}

/* ========================================================================== */
/* helpers                                                                     */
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
        // Already closed by the body; nothing left to release.
      }
    }
  });
}

/**
 * A database at schema v2 — no `record_meta`, no `record_provenance`, no
 * `record_links`. This is what a user upgrading from BBDB 2.0 opens, so it is
 * the honest shape of "the feature is unavailable".
 */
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

/** Names of `records` columns, in declaration order, read from the schema. */
function recordsColumns(db: DatabaseSync): string[] {
  return (db.prepare("PRAGMA table_info(records)").all() as Array<{ name: string }>).map((r) => r.name);
}

/**
 * The whole `records` table as one comparable string.
 *
 * Compared as JSON rather than with `deepEqual`, because node:sqlite hands back
 * NULL-prototype rows and `assert/strict`'s deepStrictEqual compares prototypes
 * — measured on this host in tests/cluster-01-schema-v3.test.ts. The claim under
 * test is "no byte of any record changed", and JSON is the instrument for it.
 */
function recordsFingerprint(db: DatabaseSync): string {
  return JSON.stringify(db.prepare("SELECT * FROM records ORDER BY id").all());
}

/** The `records` DDL text: the rebuild detector. */
function recordsDdl(db: DatabaseSync): string {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'records'").get() as { sql: string } | undefined;
  return row === undefined ? "" : String(row.sql);
}

function countOf(db: DatabaseSync, sql: string, ...params: string[]): number {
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

function makeRecord(db: DatabaseSync, title: string, body: string): string {
  return saveRecord(db, { title, body, kind: "fact", project: "BlackBirdDB" }).record.id;
}

/* ========================================================================== */
/* 0. fixture hygiene — this file obeys the rule it is measured by              */
/* ========================================================================== */

test("every fixture comes from the portable root, and this file hard-codes no drive", () => {
  const base = portableBase();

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

  // `freshDir` is imported and used here because an unused import would prove
  // nothing about the fixture rule. Real writability is asserted by making the
  // directory, not by asking whether the path exists.
  const a = freshDir("hygiene-a");
  const b = freshDir("hygiene-b");
  try {
    assert.notEqual(a, b, "freshDir returned the same directory twice — state would leak between tests");
    for (const dir of [a, b]) {
      assert.ok(
        dir.toLowerCase().startsWith(base.toLowerCase()),
        `scratch directory ${dir} did not come from the portable root ${base}`,
      );
    }
  } finally {
    for (const dir of [a, b]) rmSync(dir, { recursive: true, force: true });
  }
});

/* ========================================================================== */
/* 1. the lifecycle vocabulary                                                 */
/* ========================================================================== */

test("LIFECYCLE_STATUSES is exactly §4's five values, frozen, and shares only SUPERSEDED with the evidence set", () => {
  assert.deepEqual(
    [...LIFECYCLE_STATUSES],
    ["ACTIVE", "SUPERSEDED", "EXPIRED", "ARCHIVED", "CONTESTED"],
    "TASK §4 lines 167-173, in the order the brief lists them",
  );
  assert.ok(Object.isFrozen(LIFECYCLE_STATUSES), "the tuple is frozen: a caller cannot widen §4's vocabulary at runtime");

  // The assertion that is SPEC §3 rather than a transcription: the two status
  // sets share EXACTLY one member, and SPEC §3 calls that "a coincidence of the
  // word, not a merge". A future merge fails here.
  const lifecycle = new Set<string>(LIFECYCLE_STATUSES);
  const evidence = new Set<string>(RECORD_STATUSES);
  assert.deepEqual([...lifecycle].filter((s) => evidence.has(s)).sort(), ["SUPERSEDED"], "the ONLY shared member is SUPERSEDED");
  assert.deepEqual([...RECORD_STATUSES], ["PROVEN", "UNPROVEN", "BLOCKED", "SUPERSEDED"], "and RECORD_STATUSES is unwidened");

  // Identity, not equality: freshness.ts must RE-EXPORT cluster-meta's table, so
  // there is one declaration. If somebody copied the array, this fails.
  assert.equal(LIFECYCLE_STATUSES, clusterMeta.LIFECYCLE_STATUSES, "freshness.ts re-exports, it does not copy");
  assert.equal(isLifecycleStatus, clusterMeta.isLifecycleStatus, "and so does the membership test");
});

test("isLifecycleStatus accepts every member and rejects everything else (negative control with a positive twin)", () => {
  for (const status of LIFECYCLE_STATUSES) {
    assert.equal(isLifecycleStatus(status), true, `${status} is a member`);
  }
  // The discriminating power: one character away from a member is NOT a member.
  assert.equal(isLifecycleStatus("ARCHIVED"), true);
  assert.equal(isLifecycleStatus("ARCHIVE"), false, "the twin of the accepted value is refused");
  assert.equal(isLifecycleStatus("ARCHIVED "), false, "trailing whitespace is not a member");
  assert.equal(isLifecycleStatus("active"), false, "the vocabulary is case-SENSITIVE");
  for (const junk of ["", " PROVEN", null, undefined, 0, 1, {}, [], Symbol("ACTIVE"), () => "ACTIVE"]) {
    assert.equal(isLifecycleStatus(junk), false, `${String(junk)} is not a lifecycle status`);
  }
  // Never throws, whatever it is handed — a validator that throws can take down the
  // caller's normal path (TASK §23).
  assert.doesNotThrow(() => {
    for (const junk of [Symbol("x"), null, undefined, {}, []]) isLifecycleStatus(junk);
  });
});

/* ========================================================================== */
/* 2. isExpired — and the documented rule for a null / absent valid_until      */
/* ========================================================================== */

test("isExpired: absent, empty and unparseable valid_until all mean NOT expired", () => {
  // The rule under test, as a table so a change to any cell is visible.
  assert.equal(isExpired(null, NOW), false, "null valid_until => no declared end => not expired");
  assert.equal(isExpired(undefined, NOW), false, "undefined behaves as null");
  assert.equal(isExpired("", NOW), false, "an empty string is the same statement");
  assert.equal(isExpired("   ", NOW), false, "whitespace only too");

  // Garbage is not evidence that anything ended.
  for (const garbage of ["not-a-date", "2026-13-45T99:99:99Z", "soon", "NaN", "yesterday"]) {
    assert.equal(isExpired(garbage, NOW), false, `${garbage} is unreadable, so it expires nothing`);
  }
  // MEASURED, and deliberately NOT in the list above: `Date.parse("0")` returns
  // 946684800000 — V8 reads it as 2000-01-01 — so "0" is a PARSEABLE timestamp and
  // the rule "a readable end date is honoured" applies to it. The first version of
  // this test filed "0" under garbage and failed, which is the test being wrong
  // about the platform rather than the module being wrong about the data. It is
  // recorded here instead of quietly removed, because "which strings does the
  // engine accept" is exactly the fact a reader of this rule needs.
  assert.equal(isExpired("0", NOW), true, `"0" parses as 2000-01-01, so the window really did close`);
  // An unusable clock closes nothing.
  assert.equal(isExpired(daysAgo(1), "not-a-date"), false, "an unreadable now cannot close a window");
  assert.equal(isExpired(daysAgo(1), null as unknown as string), false);

  // The positive twin, and the discriminating power: a FUTURE end date and a PAST
  // one must give opposite answers on the same clock.
  assert.equal(isExpired(daysAgo(-30), NOW), false, "an end date 30 days in the future has not passed");
  assert.equal(isExpired(daysAgo(1), NOW), true, "an end date 1 day ago has passed");

  // The inclusive boundary, stated because the alternative is an invisible
  // off-by-one that only shows up when a job runs on the second.
  assert.equal(isExpired(NOW, NOW), true, "now == valid_until is EXPIRED, not one millisecond away from it");
  const justBefore = new Date(Date.parse(NOW) - 1).toISOString();
  assert.equal(isExpired(NOW, justBefore), false, "one millisecond before the boundary it is not expired");
});

test("isExpired never throws, and honours `now` as a parameter rather than reading a clock", () => {
  // A window far in the future: a wall-clock read would call this not-expired, and
  // the injected `now` is what makes the test discriminate.
  assert.equal(isExpired("2099-01-01T00:00:00.000Z", NOW), false, "not expired yet");
  assert.equal(isExpired("2099-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z"), true, "expired once `now` passes it");
  assert.doesNotThrow(() => isExpired(undefined as never, undefined as never));
});

/* ========================================================================== */
/* 3. lifecycleFromDates — a ladder that only ever names what dates can name    */
/* ========================================================================== */

test("lifecycleFromDates follows its ladder, rung by rung", () => {
  // Rung 1: an unreadable clock cannot place the record on a timeline.
  assert.equal(lifecycleFromDates(null, null, "not-a-date"), "CONTESTED", "rung 1: unreadable now");
  assert.equal(lifecycleFromDates(null, null, null as unknown as string), "CONTESTED");
  // Rung 2: a window somebody recorded and nobody can read.
  assert.equal(lifecycleFromDates("garbage", null, NOW), "CONTESTED", "rung 2: unreadable valid_from");
  assert.equal(lifecycleFromDates(null, "garbage", NOW), "CONTESTED", "rung 2: unreadable valid_until");
  // Rung 3: the window has closed. Inclusive.
  assert.equal(lifecycleFromDates(null, daysAgo(1), NOW), "EXPIRED", "rung 3: closed window");
  assert.equal(lifecycleFromDates(null, NOW, NOW), "EXPIRED", "rung 3 at the boundary");
  assert.equal(lifecycleFromDates(daysAgo(10), daysAgo(1), NOW), "EXPIRED", "a closed window wins over valid_from");
  // Rung 4: not yet in force. §4 has no state for this — reported as a data
  // question, and the gap is written down in the module and in the report.
  assert.equal(lifecycleFromDates(daysAgo(-30), null, NOW), "CONTESTED", "rung 4: dated into the future");
  // Rung 5: in force.
  assert.equal(lifecycleFromDates(null, null, NOW), "ACTIVE", "rung 5: no window at all");
  assert.equal(lifecycleFromDates(null, daysAgo(-30), NOW), "ACTIVE", "rung 5: open-ended window");
  assert.equal(lifecycleFromDates(daysAgo(30), daysAgo(-30), NOW), "ACTIVE", "rung 5: a window containing now");
});

test("lifecycleFromDates is deterministic, clock-free, and can never return an event-only state", () => {
  // Determinism: the same three inputs, five times, one answer.
  const first = lifecycleFromDates(daysAgo(30), daysAgo(-30), NOW);
  for (let i = 0; i < 5; i++) {
    assert.equal(lifecycleFromDates(daysAgo(30), daysAgo(-30), NOW), first, "same inputs, same output");
  }

  // The sweep that backs the module's central claim. SUPERSEDED and ARCHIVED
  // require an EVENT — a supersede edge, an archive action — and no date contains
  // an event. One hand-written pair of cases would prove nothing; a grid over
  // every combination of the interesting date shapes is what "can never return"
  // actually claims. CONTESTED is reachable (rungs 1, 2 and 4), so it is the one
  // non-ACTIVE/non-EXPIRED value the sweep is allowed to see.
  const stamps = [null, "", "garbage", daysAgo(-3650), daysAgo(-1), NOW, daysAgo(1), daysAgo(3650)];
  const seen = new Set<string>();
  let evaluated = 0;
  for (const from of stamps) {
    for (const until of stamps) {
      for (const now of stamps) {
        const value = lifecycleFromDates(from, until, now);
        assert.ok(
          value === "ACTIVE" || value === "EXPIRED" || value === "CONTESTED",
          `lifecycleFromDates produced ${value}, which dates alone cannot justify`,
        );
        seen.add(value);
        evaluated++;
      }
    }
  }
  assert.equal(evaluated, 8 * 8 * 8, "the sweep really covered every combination");
  assert.deepEqual([...seen].sort(), ["ACTIVE", "CONTESTED", "EXPIRED"], "and it saw all three reachable outcomes");
  assert.equal(seen.has("SUPERSEDED"), false, "no date combination produced SUPERSEDED");
  assert.equal(seen.has("ARCHIVED"), false, "no date combination produced ARCHIVED");
});

/* ========================================================================== */
/* 4. §4's actual claim: freshness is computed from last_verified_at          */
/* ========================================================================== */

test("freshnessScoreFromVerified applies the SAME decay to a different column, and the identity is structural", () => {
  // The delegation to freshnessScore is what makes "the two differ only in which
  // column supplies the age" a fact rather than a hope. If this ever fails, the
  // two functions have grown separate curves and the disagreement test below would
  // be comparing formulas instead of columns.
  const anchors = ["", "garbage", NOW, daysAgo(1), daysAgo(60), daysAgo(400), daysAgo(-5)];
  for (const stability of ["durable", "normal", "volatile"] as const) {
    for (const anchor of anchors) {
      for (const now of [NOW, "not-a-date"] as Array<string | Date>) {
        assert.equal(
          freshnessScoreFromVerified(anchor, stability, now),
          freshnessScore(anchor, stability, now),
          `the two functions must agree on the same anchor (${stability}, ${anchor}, ${String(now)})`,
        );
      }
    }
  }

  // Containment, and the reason to keep the function at all: it is a number.
  for (const anchor of anchors) {
    for (const stability of ["durable", "normal", "volatile"] as const) {
      const score = freshnessScoreFromVerified(anchor, stability, NOW);
      assert.ok(Number.isFinite(score), "finite");
      assert.ok(score >= 0 && score <= 1, `in [0,1], got ${score}`);
      assert.equal(typeof score, "number", "a score, never a status string");
    }
  }
});

test("an absent or unreadable last_verified_at scores the documented NEUTRAL midpoint — never 1, never 0", () => {
  for (const missing of [null, undefined, "", "garbage", "2026-13-45T99:99:99Z"]) {
    const score = freshnessScoreFromVerified(missing, "normal", NOW);
    assert.equal(score, FRESHNESS_UNKNOWN_SCORE, `${JSON.stringify(missing)} must score the neutral ${FRESHNESS_UNKNOWN_SCORE}`);
    assert.notEqual(score, 1, "an unverified record must never score as maximally fresh (§5)");
    assert.notEqual(score, 0, "nor must it be buried, which §3 forbids just as firmly");
  }
  // Monotonic: the older the verification, the larger the loss, at the boundaries
  // the decay actually defines.
  assert.equal(freshnessScoreFromVerified(NOW, "normal", NOW), 1, "verified now is 1");
  assert.equal(freshnessScoreFromVerified(daysAgo(60), "normal", NOW), 0.5, "one half-life of a normal record is exactly 0.5");
  assert.ok(freshnessScoreFromVerified(daysAgo(120), "normal", NOW) < 0.3, "two half-lives is well below the recent cut point");
});

test("§4 THE DISAGREEMENT: an old updated_at with a recent last_verified_at scores FRESHER than the mirror image", () => {
  // Two records whose two timestamps point in OPPOSITE directions. Everything
  // else — stability class, clock — is held identical, so any difference in the
  // ranking is attributable to the COLUMN and to nothing else.
  const OLD = 400;
  const RECENT = 2;
  const recency = daysAgo(RECENT);
  const staleness = daysAgo(OLD);

  // A: written long ago, re-verified a couple of days ago. B: written two days
  // ago, never re-verified since the first write 400 days ago.
  const updatedA = freshnessScore(staleness, "normal", NOW);
  const updatedB = freshnessScore(recency, "normal", NOW);
  const verifiedA = freshnessScoreFromVerified(recency, "normal", NOW);
  const verifiedB = freshnessScoreFromVerified(staleness, "normal", NOW);
  const detail = JSON.stringify({ updatedA, updatedB, verifiedA, verifiedB });

  // Direction 1: the shipped function says A is the stale one.
  assert.ok(updatedA < updatedB, `updated_at freshness must rank A below B: ${detail}`);
  assert.equal(freshnessBand(updatedA), "stale", "A reads as stale on updated_at");
  assert.equal(freshnessBand(updatedB), "recent", "B reads as recent on updated_at");

  // Direction 2: §4's function says A is the FRESH one — the exact reversal.
  assert.ok(verifiedA > verifiedB, `verified freshness must rank A ABOVE B: ${detail}`);
  assert.equal(freshnessBand(verifiedA), "recent", "A reads as recent on last_verified_at");
  assert.equal(freshnessBand(verifiedB), "stale", "B reads as stale on last_verified_at");

  // The reversal itself, as an ordering, so it cannot be satisfied by equal scores.
  assert.deepEqual([updatedA < updatedB ? "A<B" : "A>B", verifiedA > verifiedB ? "A>B" : "A<B"], ["A<B", "A>B"],
    "the two functions order the same two records in OPPOSITE directions");

  // The gap is not a rounding artefact: the reversal survives at every stability
  // class, so it is not an artefact of one half-life either.
  for (const stability of ["durable", "normal", "volatile"] as const) {
    assert.ok(
      freshnessScore(staleness, stability, NOW) < freshnessScore(recency, stability, NOW),
      `${stability}: updated_at ranks A below B`,
    );
    assert.ok(
      freshnessScoreFromVerified(recency, stability, NOW) > freshnessScoreFromVerified(staleness, stability, NOW),
      `${stability}: last_verified_at ranks A above B — §4's point, at every stability`,
    );
  }

  // The anchors are far enough apart that the test would be much weaker if they
  // were adjacent.
  assert.ok(FRESHNESS_HALF_LIFE_DAYS.normal < OLD, "'old' really is several half-lives back for a normal record");
});

/* ========================================================================== */
/* 5. record_meta — the writes, and the two things they must never do          */
/* ========================================================================== */

test("upsertRecordMeta round-trips, is idempotent, and defaults the two NOT NULL cluster ids to the record id", async () => {
  await withStore("meta", (db) => {
    const id = makeRecord(db, "a fresh cluster fact", "body about a numbat");
    assert.equal(clusterMeta.readRecordMeta(db, id), null, "a brand-new record has no meta row yet");

    const created = clusterMeta.upsertRecordMeta(db, id, {
      last_verified_at: NOW,
      valid_from: daysAgo(10),
      valid_until: daysAgo(-10),
      importance: 0.9,
      declared_confidence: 0.7,
      tier: "L2",
    });
    assert.equal(created.record_id, id);
    assert.equal(created.last_verified_at, NOW);
    assert.equal(created.lifecycle_status, "ACTIVE", "the documented DDL default");
    assert.equal(created.tier, "L2");
    assert.equal(created.canonical_id, id, "canonical_id defaults to the record id — a CHECKABLE 'not yet placed'");
    assert.equal(created.cluster_id, id, "cluster_id likewise");
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM record_meta"), 1, "exactly one row");

    // Idempotence: the SAME patch twice is one row with the same values — not two
    // rows, and not a second call that quietly changes something.
    const again = clusterMeta.upsertRecordMeta(db, id, {
      last_verified_at: NOW,
      valid_from: daysAgo(10),
      valid_until: daysAgo(-10),
      importance: 0.9,
      declared_confidence: 0.7,
      tier: "L2",
    });
    assert.deepEqual({ ...again }, { ...created }, "the same patch produces the same row");
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM record_meta"), 1, "still exactly one row");

    // A PARTIAL patch must leave unnamed columns alone — the other half of
    // idempotence, and what makes this safe to call from two places.
    const patched = clusterMeta.upsertRecordMeta(db, id, { last_verified_at: NOW });
    assert.equal(patched.importance, 0.9, "importance survived a patch that did not name it");
    assert.equal(patched.tier, "L2", "so did tier");
    assert.equal(patched.canonical_id, id, "and canonical_id");

    assert.deepEqual({ ...clusterMeta.readRecordMeta(db, id)! }, { ...patched }, "the read agrees with the write");
    assert.equal(clusterMeta.readRecordMeta(db, "rec_does_not_exist"), null, "an unknown id reads as null, not as an error");
  });
});

test("record_meta writes change NOTHING about `records`: not its columns, not its DDL, not a single row", async () => {
  await withStore("records-untouched", (db) => {
    const id = makeRecord(db, "a claim that must not disturb records", "the ledger keeps every row");
    const other = makeRecord(db, "an unrelated claim", "so that a count of one would be a weak assertion");

    // Measured BEFORE, by two independent instruments: the schema (column names,
    // plus the DDL text a rebuild would change) and the data (a JSON fingerprint
    // of every column of every row).
    const columnsBefore = recordsColumns(db);
    const countBefore = columnsBefore.length;
    const ddlBefore = recordsDdl(db);
    const rowsBefore = recordsFingerprint(db);
    const rowCountBefore = countOf(db, "SELECT COUNT(*) AS c FROM records");

    clusterMeta.upsertRecordMeta(db, id, { last_verified_at: NOW, importance: 0.99, lifecycle_status: "CONTESTED" });
    clusterMeta.setLifecycle(db, id, "ARCHIVED");
    clusterMeta.upsertRecordMeta(db, id, { last_verified_at: "garbage", valid_until: "garbage" });
    clusterMeta.setLifecycle(db, other, "SUPERSEDED");

    assert.deepEqual(recordsColumns(db), columnsBefore, "records' column names and order are unchanged");
    assert.equal(recordsColumns(db).length, countBefore, `records still has exactly ${countBefore} columns`);
    assert.equal(recordsDdl(db), ddlBefore, "the records DDL text is byte-identical — no rebuild happened");
    assert.equal(recordsFingerprint(db), rowsBefore, "EVERY column of EVERY record row is byte-identical");
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM records"), rowCountBefore, "and no row was added or removed");

    // The specific §3 prohibition, read back through the shipped reader.
    const stored = getRecord(db, id);
    assert.ok(stored !== null);
    assert.equal(stored.status, "UNPROVEN", "records.status is still the EVIDENCE VERDICT; the lifecycle word went to record_meta only");
    assert.equal(stored.updated_at, stored.created_at, "not even records.updated_at moved");
    assert.equal(clusterMeta.readRecordMeta(db, id)?.lifecycle_status, "ARCHIVED", "the lifecycle state IS recorded, in its own column");
    assert.equal(clusterMeta.readRecordMeta(db, other)?.lifecycle_status, "SUPERSEDED");
  });
});

test("setLifecycle is restricted to LIFECYCLE_STATUSES and refuses without touching the existing row", async () => {
  await withStore("lifecycle-guard", (db) => {
    const id = makeRecord(db, "a guarded record", "its lifecycle must only ever be one of five words");
    clusterMeta.setLifecycle(db, id, "CONTESTED");
    const before = { ...clusterMeta.readRecordMeta(db, id)! };

    // NEGATIVE CONTROL, with the positive twin one loop later: a rule set that
    // refused everything would pass a suite of refusals alone. The two evidence
    // verdicts are in this list because SPEC §3 forbids the merge in BOTH
    // directions — the lifecycle setter will not accept an evidence verdict either.
    for (const bad of ["BANANA", "active", "ARCHIVED ", "", "PROVEN", "UNPROVEN", 3, null, undefined, {}]) {
      assertRefusal("LIFECYCLE_STATUS_INVALID", () => clusterMeta.setLifecycle(db, id, bad as never), `setLifecycle(${JSON.stringify(bad)})`);
    }
    assert.deepEqual({ ...clusterMeta.readRecordMeta(db, id)! }, before, "every refusal left the row untouched");

    for (const good of LIFECYCLE_STATUSES) {
      assert.equal(clusterMeta.setLifecycle(db, id, good).lifecycle_status, good, `${good} is accepted and stored`);
    }
    // The positive twin of the loop above, on a fresh record: a first write with
    // no patch at all still produces a complete, readable row.
    const fresh = makeRecord(db, "a second guarded record", "it has no meta row yet");
    const created = clusterMeta.setLifecycle(db, fresh, "ACTIVE");
    assert.equal(created.lifecycle_status, "ACTIVE");
    assert.equal(created.canonical_id, fresh);
  });
});

/* ========================================================================== */
/* 6. §4: stale information is never physically deleted                         */
/* ========================================================================== */

test("§4 no-deletion: SUPERSEDED/EXPIRED/ARCHIVED records stay readable through getRecord, and nothing is deleted", async () => {
  await withStore("no-deletion", (db) => {
    const states = ["SUPERSEDED", "EXPIRED", "ARCHIVED", "CONTESTED"] as const;
    const saved: string[] = [];
    for (const status of states) {
      const id = makeRecord(db, `a record retired as ${status}`, `body naming the state ${status}`);
      saved.push(id);
      clusterMeta.upsertRecordMeta(db, id, { valid_from: daysAgo(100), valid_until: daysAgo(50), last_verified_at: daysAgo(400) });
      clusterMeta.setLifecycle(db, id, status);
    }

    const before = recordsFingerprint(db);
    const countBefore = countOf(db, "SELECT COUNT(*) AS c FROM records");

    // The claim: NONE of the functions this work added removes a record, whatever
    // state the record is in. Exercising them AGAIN after the "retirement" is
    // what makes this a claim about the functions rather than about the state they
    // happened to be called in.
    for (const id of saved) {
      assert.equal(clusterMeta.setLifecycle(db, id, clusterMeta.readRecordMeta(db, id)!.lifecycle_status).record_id, id);
      assert.equal(clusterMeta.upsertRecordMeta(db, id, { importance: 0.5 }).record_id, id);
      assert.equal(clusterMeta.readProvenance(db, id).length, 0);
      assert.equal(clusterMeta.readLinks(db, id).length, 0);
      assert.equal(clusterMeta.isClusterMetaAvailable(db), true);
    }

    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM records"), countBefore, "no record was deleted");
    assert.equal(recordsFingerprint(db), before, "and not one byte of any record changed");

    // The decisive leg: a retired record is still READABLE through the shipped
    // reader, with its evidence verdict intact. §4 retires a record's standing,
    // not its existence.
    for (const [index, status] of states.entries()) {
      const id = saved[index]!;
      const record = getRecord(db, id);
      assert.ok(record !== null, `${status}: getRecord still returns the record`);
      assert.equal(record.title, `a record retired as ${status}`);
      assert.equal(record.status, "UNPROVEN", `${status}: records.status is untouched by the lifecycle state`);
      assert.equal(clusterMeta.readRecordMeta(db, id)?.lifecycle_status, status);
    }

    // EXPIRED is reachable from the stored dates alone, without anybody setting it.
    const expiredMeta = clusterMeta.readRecordMeta(db, saved[1]!)!;
    assert.equal(lifecycleFromDates(expiredMeta.valid_from, expiredMeta.valid_until, NOW), "EXPIRED",
      "the stored window derives EXPIRED, and the row is still readable");
  });
});

/* ========================================================================== */
/* 7. degradation, measured (§23 / SPEC §5 rule 4)                             */
/* ========================================================================== */

test("D-1 a CLOSED handle yields a typed BlackBirdError from every DB function, and the pure path still works", () => {
  const dir = freshDir("closed-handle");
  let db: DatabaseSync;
  let id = "";
  try {
    const store = openMigratedStore({ path: join(dir, "closed.db") });
    db = store.db;
    id = makeRecord(db, "a record whose store will close", "the handle goes away under the next call");
    clusterMeta.upsertRecordMeta(db, id, { importance: 0.5 });
    store.close();

    // Measured on this host (node v24.20.0): a closed handle raises a bare
    // `Error` with code ERR_INVALID_STATE. Left unconverted it would reach an MCP
    // caller with no project code to branch on, so every one of these must come
    // back as a BlackBirdError carrying META_DB_ERROR — and the original must be
    // preserved in `details`, not swallowed.
    const refusal = assertRefusal("META_DB_ERROR", () => clusterMeta.readRecordMeta(db, id), "readRecordMeta");
    assert.match(String(refusal.details["cause"]), /not open|closed/i, "the original SQLite message is preserved");
    assert.equal(refusal.details["native_code"], "ERR_INVALID_STATE", "and so is the original code");
    assert.equal(refusal.details["operation"], "readRecordMeta", "the failing operation is named");

    for (const [what, body] of [
      ["upsertRecordMeta", () => clusterMeta.upsertRecordMeta(db, id, { importance: 0.5 })],
      ["setLifecycle", () => clusterMeta.setLifecycle(db, id, "ARCHIVED")],
      ["readProvenance", () => clusterMeta.readProvenance(db, id)],
      ["addProvenance", () => clusterMeta.addProvenance(db, id, { source_type: "user" })],
      ["readLinks", () => clusterMeta.readLinks(db, id)],
      ["addLink", () => clusterMeta.addLink(db, id, `${id}_x`, "SUPPORTS", null, { now: NOW })],
    ] as Array<[string, () => unknown]>) {
      assertRefusal("META_DB_ERROR", body, `${what} on a closed handle`);
    }

    // "feature fails -> normal path continues": the PURE surface is untouched by
    // the store being gone, because it never had a handle.
    assert.equal(lifecycleFromDates(null, null, NOW), "ACTIVE", "the pure lifecycle path still works");
    assert.equal(isExpired(daysAgo(1), NOW), true, "the pure expiry path still works");
    assert.equal(freshnessScoreFromVerified(NOW, "normal", NOW), 1, "the pure verified-freshness path still works");
    assert.equal(clusterMeta.isClusterMetaAvailable(db), false, "the capability check answers false instead of raising");
  } finally {
    try {
      db.close();
    } catch {
      // Already closed.
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("D-2 a pre-v3 database is a typed refusal, a false capability check, and an untouched working store", async () => {
  await withHandle("pre-v3", openLegacyV2, (db) => {
    // Measured, not assumed: this fixture really is at v2 with no side tables, so
    // the failures below are about the MISSING TABLES and not about a broken db.
    assert.deepEqual(
      (db.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as Array<{ version: number }>).map((r) => Number(r.version)),
      [1, 2],
      "the fixture is at schema v2",
    );
    assert.equal(clusterMeta.isClusterMetaAvailable(db), false, "the capability check says the feature is unavailable");

    // NEGATIVE CONTROL: a query against the absent table RAISES, so "no row" can
    // never be confused with "table missing".
    assert.throws(() => db.prepare("SELECT * FROM record_meta").all(), /no such table/i,
      "NC: record_meta genuinely does not exist on this fixture");

    const id = makeRecord(db, "a v2-era record", "written before the side tables existed");
    assert.ok(getRecord(db, id) !== null, "the shipped record path works fine");

    assertRefusal("META_DB_ERROR", () => clusterMeta.readRecordMeta(db, id), "readRecordMeta on v2");
    assertRefusal("META_DB_ERROR", () => clusterMeta.upsertRecordMeta(db, id, {}), "upsertRecordMeta on v2");
    assertRefusal("META_DB_ERROR", () => clusterMeta.setLifecycle(db, id, "ACTIVE"), "setLifecycle on v2");
    assertRefusal("META_DB_ERROR", () => clusterMeta.readProvenance(db, id), "readProvenance on v2");
    assertRefusal("META_DB_ERROR", () => clusterMeta.readLinks(db, id), "readLinks on v2");

    // The point of §23: after five refusals the store is still usable and the
    // record is intact.
    assert.ok(getRecord(db, id) !== null, "the normal path continues after the refusals");
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM records"), 1, "and no row was disturbed");
  });
});

test("D-3/D-4 a null and a garbage timestamp are stored verbatim and answered neutrally by every reader", async () => {
  await withStore("timestamps", (db) => {
    const id = makeRecord(db, "a record with unreadable freshness columns", "its window columns are all junk");
    const row = clusterMeta.upsertRecordMeta(db, id, {
      last_verified_at: "not-a-timestamp",
      valid_from: "2026-13-45T99:99:99Z",
      valid_until: null,
    });

    // Stored VERBATIM. §4 forbids destroying information, and a column nobody can
    // parse is still a fact about what was written.
    assert.equal(row.last_verified_at, "not-a-timestamp", "the garbage timestamp was stored, not normalised away");
    assert.equal(row.valid_until, null, "and a null valid_until stays null");
    assert.deepEqual({ ...clusterMeta.readRecordMeta(db, id)! }, { ...row }, "the read gives back exactly what was written");

    // Every reader degrades to a usable answer instead of throwing.
    assert.equal(isExpired(row.valid_until, NOW), false, "D-3: a null valid_until expires nothing");
    assert.equal(lifecycleFromDates(row.valid_from, row.valid_until, NOW), "CONTESTED", "D-4: a garbage window is contested");
    assert.equal(freshnessScoreFromVerified(row.last_verified_at, "normal", NOW), FRESHNESS_UNKNOWN_SCORE,
      "D-4: an unreadable verification scores neutral");

    // Non-string values for a TEXT column are a caller bug and are refused with a
    // code, rather than coerced into a string that reads as a timestamp.
    assertRefusal("META_FIELD_INVALID", () => clusterMeta.upsertRecordMeta(db, id, { last_verified_at: 12345 as never }), "a numeric last_verified_at");
    assertRefusal("META_FIELD_INVALID", () => clusterMeta.upsertRecordMeta(db, id, { importance: 1.5 }), "importance above 1");
    assertRefusal("META_FIELD_INVALID", () => clusterMeta.upsertRecordMeta(db, id, { importance: -0.1 }), "importance below 0");
    assertRefusal("META_FIELD_INVALID", () => clusterMeta.upsertRecordMeta(db, id, { declared_confidence: Number.NaN }), "NaN declared_confidence");
    assertRefusal("RECORD_NOT_FOUND", () => clusterMeta.upsertRecordMeta(db, "rec_no_such_record", { importance: 0.5 }), "a meta row for a record that does not exist");
    assertRefusal("RECORD_ID_REQUIRED", () => clusterMeta.readRecordMeta(db, ""), "an empty record id");

    // The refusals changed nothing: the row still reads back as it was written.
    assert.deepEqual({ ...clusterMeta.readRecordMeta(db, id)! }, { ...row }, "no refusal left a partial write");
  });
});

test("NEGATIVE CONTROL: a corrupt stored lifecycle value is refused on read, not coerced to ACTIVE", async () => {
  await withStore("corrupt", (db) => {
    const id = makeRecord(db, "a record whose lifecycle column will be corrupted", "hand-edited below the module's guard");
    clusterMeta.upsertRecordMeta(db, id, {});
    // A foreign writer (hand-run SQL, a restored backup) put a word outside the
    // closed set in the column. Coercing it to ACTIVE would turn a data defect
    // into a claim that the record is CURRENT.
    db.prepare("UPDATE record_meta SET lifecycle_status = ? WHERE record_id = ?").run("BANANA", id);

    const refusal = assertRefusal("LIFECYCLE_STATUS_CORRUPT", () => clusterMeta.readRecordMeta(db, id), "reading a row with an unknown lifecycle_status");
    assert.match(refusal.message, /ACTIVE/, "the message names the allowed values, so the operator can fix the row");
    assertRefusal("LIFECYCLE_STATUS_CORRUPT", () => clusterMeta.setLifecycle(db, id, "ACTIVE"), "a second write over a corrupt row");

    // And the row is still there — reported, not deleted.
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM record_meta WHERE record_id = ?", id), 1);
  });
});