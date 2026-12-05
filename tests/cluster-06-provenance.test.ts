/**
 * Cluster 06 — TASK.md §5 Provenance / Evidence (SPEC-3.0-CLUSTER.md §2 DDL, §3
 * vocabulary reconciliation, §4 row 5, §5 rules 5/6/7).
 *
 * WHAT THIS FILE IS FOR
 * ---------------------
 * §5 says three things. A record must carry WHERE ITS KNOWLEDGE CAME FROM
 * (`record_provenance`), that origin must carry a STRENGTH, and model-generated
 * information must not be treated as maximally reliable. §3 says a fourth thing
 * that is easy to break while doing the first three: `source_type` is not
 * `records.source`, and `record_meta.lifecycle_status` is not `records.status`.
 * Each of the four is a TEST here.
 *
 * §5's ONE PROHIBITION, as an assertion rather than a comment
 * ----------------------------------------------------------
 * `model` must not be trusted maximally. That is checked three ways, because each
 * catches a different mistake:
 *   - in the TABLE (`model` is the strictly lowest value and is below 0.5);
 *   - at the WRITE POINT (a provenance row written without a strength gets the
 *     table's value, so `model` rows cannot be created at 0.95 by omission);
 *   - through the RE-EXPORT (evidence.ts hands out the same object, so a caller
 *     who imports from there cannot get a different table).
 *
 * VOCABULARY SEPARATION IS CHECKED IN BOTH DIRECTIONS
 * ----------------------------------------------------
 * SPEC §3 forbids two merges. This file asserts each source vocabulary REFUSES
 * every member of the other, so neither merge can be introduced by a careless
 * `push` into a shared array. That is the negative control for the whole §3
 * requirement — a rule that was never enforced cannot fail.
 *
 * FIXTURES (SPEC §1)
 * ------------------
 * Every fixture resolves through `./support/portable.ts`, which honours
 * `BLACKBIRD_TEST_TMP`. This file hard-codes no drive letter, and the rule is
 * enforced against this file's OWN SOURCE in test 0, so it cannot rot. The
 * forbidden needle is BUILT, not written out, so the check does not contain the
 * string it forbids. No pre-existing test file is touched by this one.
 *
 * DEGRADATION IS MEASURED, NOT DESCRIBED (SPEC §5 rule 4, TASK §23)
 * ---------------------------------------------------------------
 * Four injected failures, four assertions about what came back:
 *   P-1 an UNKNOWN source_type    -> SOURCE_TYPE_INVALID, never a stored row;
 *   P-2 an out-of-range strength  -> EVIDENCE_STRENGTH_INVALID, no partial write;
 *   P-3 a CLOSED handle           -> a typed META_DB_ERROR from every DB function;
 *   P-4 a pre-v3 DATABASE         -> the same typed refusal plus a false
 *                                    capability check.
 * After each injected failure the PURE vocabulary path is asserted to still work,
 * which is what "normal path continues" has to mean when the store is the thing
 * that broke.
 *
 * THE SHIPPED DDL'S DEFECT IS REPRODUCED, NOT PAPERED OVER
 * ---------------------------------------------------------
 * `record_provenance.source_ref` is nullable AND in the primary key, so a raw
 * INSERT of two identical rows really does produce two rows (test 8). `addProvenance`
 * compensates at the write point. Both halves are asserted, because asserting only
 * the compensating half would let someone "fix" it by rewriting the function and
 * believing the schema defect was never there.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { MIGRATIONS, BlackBirdError } from "../src/core/store.ts";
import { openMigratedStore } from "./support/migrated-store.ts";
import { RECORD_SOURCES, getRecord, saveRecord } from "../src/core/records.ts";
import {
  ALLOWED_EVIDENCE_KINDS,
  RECORD_STATUSES,
  assertSourceType,
  decideStatus,
  isEvidenceStrength,
  isSourceType,
} from "../src/core/evidence.ts";
import * as evidence from "../src/core/evidence.ts";
import * as clusterMeta from "../src/core/cluster-meta.ts";
import {
  EVIDENCE_STRENGTH,
  LINK_RELATIONS,
  SOURCE_TYPES,
  addLink,
  addProvenance,
  isLinkRelation,
  readLinks,
  readProvenance,
  strengthForSourceType,
} from "../src/core/cluster-meta.ts";
import { freshDir, portableBase, withFreshDir } from "./support/portable.ts";

const NOW = "2026-10-04T00:00:00.000Z";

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
        // Already closed by the body.
      }
    }
  });
}

/** A database at schema v2 — no `record_meta`, no `record_provenance`, no `record_links`. */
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
 * JSON, not `deepEqual`: node:sqlite returns NULL-prototype rows and
 * `assert/strict`'s deepStrictEqual compares prototypes — measured on this host
 * in tests/cluster-01-schema-v3.test.ts.
 */
function recordsFingerprint(db: DatabaseSync): string {
  return JSON.stringify(db.prepare("SELECT * FROM records ORDER BY id").all());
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
  // nothing. Real existence is asserted by creating the directory.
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
/* 1. the source vocabulary — §5, and §3's separation from records.source      */
/* ========================================================================== */

test("SOURCE_TYPES is exactly §5's six values, frozen", () => {
  assert.deepEqual(
    [...SOURCE_TYPES],
    ["user", "file", "tool", "test", "model", "system"],
    "TASK.md §5 lines 193-198, in the order the brief lists them",
  );
  assert.ok(Object.isFrozen(SOURCE_TYPES), "the tuple is frozen: a caller cannot widen §5's vocabulary at runtime");
});

test("isSourceType accepts every member and refuses BOTH neighbouring vocabularies (SPEC §3)", () => {
  for (const value of SOURCE_TYPES) {
    assert.equal(isSourceType(value), true, `${value} is a member`);
  }
  // Discriminating power: one character away is not a member.
  assert.equal(isSourceType("model"), true);
  assert.equal(isSourceType("models"), false, "the twin of an accepted value is refused");
  assert.equal(isSourceType("Model"), false, "the vocabulary is case-sensitive");
  assert.equal(isSourceType(" model"), false, "and does not trim");

  // §3 merge #1: `records.source` is `agent|snapshot|migration`, and NONE of the
  // three is a provenance source type. If somebody ever concatenated the arrays,
  // these three lines would start passing.
  for (const value of RECORD_SOURCES) {
    assert.equal(isSourceType(value), false, `records.source member ${value} must not be a provenance source_type`);
  }
  // §3 merge #2 (the same word, the other table): evidence kinds and lifecycle
  // states are also not source types.
  for (const value of [...ALLOWED_EVIDENCE_KINDS, ...clusterMeta.LIFECYCLE_STATUSES, ...RECORD_STATUSES]) {
    assert.equal(isSourceType(value), false, `${value} belongs to another vocabulary`);
  }
  for (const junk of ["", " user", null, undefined, 0, 1, {}, [], Symbol("user"), () => "user"]) {
    assert.equal(isSourceType(junk), false, `${String(junk)} is not a source type`);
  }
  // Never throws, whatever it is handed — a validator that throws can take down the
  // caller's normal path (TASK §23).
  assert.doesNotThrow(() => {
    for (const junk of [Symbol("x"), null, undefined, {}, []]) isSourceType(junk);
  });
});

test("evidence.ts RE-EXPORTS cluster-meta's vocabulary rather than copying it (one declaration, two paths)", () => {
  // Identity, not equality. A copied array would satisfy `deepEqual` and this.
  assert.equal(evidence.SOURCE_TYPES, SOURCE_TYPES, "SOURCE_TYPES is one object, reached through two imports");
  assert.equal(evidence.EVIDENCE_STRENGTH, EVIDENCE_STRENGTH, "and so is EVIDENCE_STRENGTH");
  assert.equal(evidence.strengthForSourceType, strengthForSourceType, "and so is the lookup");
  assert.equal(evidence.isSourceType, isSourceType, "and so is the membership test");
  assert.equal(evidence.isEvidenceStrength, isEvidenceStrength, "and so is the range test");
  assert.equal(evidence.addProvenance, addProvenance, "and the provenance writer");
  assert.equal(evidence.readProvenance, readProvenance, "and the provenance reader");

  // The re-export did not leak a database into the module that documented itself
  // as pure, and it did not widen the evidence vocabulary that lives there.
  assert.deepEqual(
    [...RECORD_STATUSES],
    ["PROVEN", "UNPROVEN", "BLOCKED", "SUPERSEDED"],
    "RECORD_STATUSES is unwidened by anything §5 added",
  );
  assert.deepEqual(
    [...clusterMeta.LIFECYCLE_STATUSES].filter((s) => (RECORD_STATUSES as readonly string[]).includes(s)),
    ["SUPERSEDED"],
    "and the ONLY member the two vocabularies share is SUPERSEDED (SPEC §3)",
  );
  // Every evidence verdict is refused by the lifecycle predicate, and vice versa —
  // the other direction of the same §3 rule.
  for (const status of RECORD_STATUSES) {
    assert.equal(clusterMeta.isLifecycleStatus(status), status === "SUPERSEDED", `${status} against the lifecycle set`);
  }
  // `decideStatus` still refuses a lifecycle word: §5's additions gave it no way to
  // write "EXPIRED" into `records.status`.
  for (const status of ["ACTIVE", "EXPIRED", "ARCHIVED", "CONTESTED"]) {
    const decision = decideStatus({ status, evidence: "a claim", meta: { evidence_kind: "test_run" } });
    assert.equal(decision.ok, false, `${status} is not an evidence verdict`);
    if (!decision.ok) assert.equal(decision.code, "STATUS_INVALID");
  }
  // The positive twin: a real evidence verdict is still accepted.
  assert.equal(decideStatus({ status: "UNPROVEN" }).ok, true, "UNPROVEN is still accepted");
});

/* ========================================================================== */
/* 2. evidence strength — §5's table and §5's prohibition                      */
/* ========================================================================== */

test("EVIDENCE_STRENGTH is frozen, strictly descending, and puts `model` strictly last and below the midpoint", () => {
  assert.ok(Object.isFrozen(EVIDENCE_STRENGTH), "the table is frozen: no caller can raise `model` in place");

  // Exactly the six keys: a seventh source with no strength would read as
  // `undefined` at every call site and compare as `undefined < 0.95` = false.
  assert.deepEqual(Object.keys(EVIDENCE_STRENGTH).sort(), [...SOURCE_TYPES].sort(), "one entry per source type, no more");

  // Strictly descending in the documented order — no ties, so a caller never has
  // to answer "which one?" for two sources at the same number.
  const order = ["test", "tool", "user", "system", "file", "model"] as const;
  for (let i = 1; i < order.length; i++) {
    const previous = EVIDENCE_STRENGTH[order[i - 1]!];
    const current = EVIDENCE_STRENGTH[order[i]!];
    assert.ok(
      previous > current,
      `${order[i - 1]} (${previous}) must be strictly above ${order[i]} (${current}) — no ties`,
    );
  }

  // §5 line 201, the prohibition, as three separate assertions:
  //   (a) `model` is the strict minimum of the whole table;
  //   (b) `model` sits BELOW the neutral 0.5 midpoint, so it cannot be mistaken
  //       for "as good as an unlabelled claim";
  //   (c) NO entry is 1.0, so no source reads as "verified, maximally trusted".
  assert.equal(
    EVIDENCE_STRENGTH.model,
    Math.min(...Object.values(EVIDENCE_STRENGTH)),
    "model is the strictly lowest strength",
  );
  assert.ok(EVIDENCE_STRENGTH.model < 0.5, `model (${EVIDENCE_STRENGTH.model}) must be below the 0.5 midpoint`);
  for (const [key, value] of Object.entries(EVIDENCE_STRENGTH)) {
    assert.notEqual(value, 1, `${key} must not be 1.0 — §5 forbids auto-max-trust`);
    assert.ok(value >= 0 && value <= 1, `${key} = ${value} is in [0,1]`);
    assert.ok(Number.isFinite(value), `${key} is a real number`);
  }
  // And the instrument can fail: `test` really is above `model`, measured, not
  // asserted by comparison of two constants that happen to be written in the file.
  assert.ok(EVIDENCE_STRENGTH.test - EVIDENCE_STRENGTH.model > 0.5, "the instrument-versus-model gap is unambiguous");
});

test("strengthForSourceType agrees with the table for every source type and refuses an invented one", () => {
  for (const value of SOURCE_TYPES) {
    assert.equal(strengthForSourceType(value), EVIDENCE_STRENGTH[value], `${value} resolves to its table entry`);
  }
  // §5's rule enforced where the data is created, not only where it is documented.
  assert.equal(strengthForSourceType("model"), 0.3, "a model claim is weak by construction");

  // NEGATIVE CONTROL, with the positive twin above: an invented source is refused
  // with a code rather than silently defaulting to some plausible number.
  for (const bad of ["llm", "agent", "snapshot", "migration", "", " user", "Model", null, undefined, 7, {}]) {
    const refusal = assertRefusal(
      "SOURCE_TYPE_INVALID",
      () => strengthForSourceType(bad as never),
      `strengthForSourceType(${JSON.stringify(bad)})`,
    );
    assert.match(refusal.message, /user\|file\|tool\|test\|model\|system/, "the refusal names every allowed value");
  }
});

test("isEvidenceStrength accepts the range and refuses everything outside it, without throwing", () => {
  for (const good of [0, 0.01, 0.3, 0.5, 0.999, 1]) {
    assert.equal(isEvidenceStrength(good), true, `${good} is a strength`);
  }
  for (const bad of [-0.0001, 1.0001, -1, 2, Number.NaN, Number.POSITIVE_INFINITY, "0.5", null, undefined, {}, [], true]) {
    assert.equal(isEvidenceStrength(bad), false, `${String(bad)} is not a strength`);
  }
  assert.doesNotThrow(() => {
    for (const junk of [Symbol("x"), null, {}, []]) isEvidenceStrength(junk);
  });
});

test("assertSourceType is the assert-shaped twin of isSourceType, and its refusal is a project code", () => {
  for (const value of SOURCE_TYPES) {
    assert.equal(assertSourceType(value), value, `${value} passes through unchanged`);
  }
  for (const bad of ["llm", "agent", "", 0, null, undefined, {}]) {
    const refusal = assertRefusal("SOURCE_TYPE_INVALID", () => assertSourceType(bad), `assertSourceType(${JSON.stringify(bad)})`);
    assert.equal(refusal.details["allowed"] !== undefined, true, "and it names the allowed set for the caller");
  }
});

/* ========================================================================== */
/* 3. record_provenance — the writer, and §5's rule at the write point         */
/* ========================================================================== */

test("addProvenance round-trips, and a row written without a strength gets the TABLE's value", async () => {
  await withStore("provenance", (db) => {
    const id = makeRecord(db, "a claim with a known origin", "it came from somewhere specific");
    assert.deepEqual(readProvenance(db, id), [], "a new record has no provenance rows");

    const row = addProvenance(db, id, { source_type: "test", source_ref: "cluster-01#DEFECT-1", verified_at: NOW });
    assert.equal(row.record_id, id);
    assert.equal(row.source_type, "test");
    assert.equal(row.source_ref, "cluster-01#DEFECT-1");
    assert.equal(row.verified_at, NOW);
    assert.equal(row.evidence_strength, EVIDENCE_STRENGTH.test, "the default IS the table entry, not a guess");
    assert.deepEqual({ ...readProvenance(db, id)[0]! }, { ...row }, "the read agrees with the write");

    // §5's prohibition at the WRITE POINT: a caller who says nothing about
    // strength gets 0.3 for a model claim. Asserted by omitting the field, not by
    // passing the number in.
    const modelRow = addProvenance(db, id, { source_type: "model" });
    assert.equal(modelRow.evidence_strength, 0.3, "an omitted strength on a model claim is 0.3");
    assert.ok(modelRow.evidence_strength < EVIDENCE_STRENGTH.test, "and it is below every instrumented source");
    assert.equal(modelRow.source_ref, null, "an omitted source_ref is NULL, not an empty string");
    assert.equal(modelRow.verified_at, null);

    // An explicit strength is honoured — the column exists so a caller CAN
    // override, and the guard is on range, not on matching the table.
    const overridden = addProvenance(db, id, { source_type: "model", source_ref: "after-human-review", evidence_strength: 0.8 });
    assert.equal(overridden.evidence_strength, 0.8, "an explicit in-range strength wins");

    // Unknown record, and unknown id: typed, never a partially written row.
    assertRefusal("RECORD_NOT_FOUND", () => addProvenance(db, "rec_nope", { source_type: "user" }), "provenance for a missing record");
    assertRefusal("RECORD_ID_REQUIRED", () => addProvenance(db, "", { source_type: "user" }), "an empty record id");
    assertRefusal("RECORD_ID_REQUIRED", () => readProvenance(db, "   "), "a blank record id");
    assert.deepEqual(readProvenance(db, "rec_nope"), [], "an unknown record reads as an empty list, not an error");
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM records"), 1, "and no record was created as a side effect");
  });
});

test("P-1/P-2 NEGATIVE CONTROLS: an unknown source_type and an out-of-range strength are refused before any write", async () => {
  await withStore("provenance-guards", (db) => {
    const id = makeRecord(db, "a guarded provenance target", "every refusal below must leave zero rows");
    addProvenance(db, id, { source_type: "user", source_ref: "the baseline row" });
    const before = readProvenance(db, id).length;

    // P-1: an unknown source type. Including the two vocabularies §3 keeps apart.
    for (const bad of ["llm", "agent", "snapshot", "migration", "", " user", "User", null, undefined, 1, {}, []]) {
      assertRefusal(
        "SOURCE_TYPE_INVALID",
        () => addProvenance(db, id, { source_type: bad as never }),
        `addProvenance(source_type=${JSON.stringify(bad)})`,
      );
    }
    // P-2: a strength outside [0,1], or not a number at all.
    for (const bad of [-0.0001, 1.0001, -5, 42, Number.NaN, Number.POSITIVE_INFINITY, "0.5", null, true, {}]) {
      assertRefusal(
        "EVIDENCE_STRENGTH_INVALID",
        () => addProvenance(db, id, { source_type: "user", evidence_strength: bad as never }),
        `addProvenance(evidence_strength=${JSON.stringify(bad)})`,
      );
    }
    // The shape of the input itself, and of the two text columns.
    assertRefusal("PROVENANCE_INPUT_INVALID", () => addProvenance(db, id, null as never), "a null input object");
    assertRefusal("PROVENANCE_INPUT_INVALID", () => addProvenance(db, id, "user" as never), "a string input");
    assertRefusal("META_FIELD_INVALID", () => addProvenance(db, id, { source_type: "user", source_ref: 123 as never }), "a numeric source_ref");
    assertRefusal("META_FIELD_INVALID", () => addProvenance(db, id, { source_type: "user", verified_at: 12345 as never }), "a numeric verified_at");

    assert.equal(readProvenance(db, id).length, before, "EVERY refusal left the table exactly as it was");
    assert.deepEqual(
      readProvenance(db, id).map((r) => r.source_ref),
      ["the baseline row"],
      "and the baseline row is the only one",
    );
  });
});

test("addProvenance is idempotent on BOTH source_ref paths, and the shipped DDL defect is reproduced beside it", async () => {
  await withStore("provenance-idempotent", (db) => {
    const id = makeRecord(db, "a claim re-attested many times", "the same origin stated again must not pile up");

    // PATH 1: an explicit source_ref. Here the PRIMARY KEY really does fire.
    const first = addProvenance(db, id, { source_type: "test", source_ref: "npm test", verified_at: NOW });
    const second = addProvenance(db, id, { source_type: "test", source_ref: "npm test", verified_at: NOW });
    assert.deepEqual({ ...second }, { ...first }, "an identical repeat returns the identical row");
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM record_provenance WHERE source_ref = 'npm test'"), 1);

    // PATH 2: a NULL source_ref. Measured schema defect (cluster-01 DEFECT 1):
    // NULLs are distinct in a UNIQUE index, so ON CONFLICT never fires here.
    // `addProvenance` compensates at the write point.
    addProvenance(db, id, { source_type: "user" });
    addProvenance(db, id, { source_type: "user" });
    addProvenance(db, id, { source_type: "user" });
    assert.equal(
      countOf(db, "SELECT COUNT(*) AS c FROM record_provenance WHERE source_type = 'user' AND source_ref IS NULL"),
      1,
      "three identical NULL-ref writes still leave exactly one row",
    );

    // THE DEFECT ITSELF, reproduced by hand. This is the non-vacuity assertion:
    // without it, "addProvenance is idempotent" could be true only because the
    // DELETE compensation hides a schema that does not enforce anything.
    const beforeRaw = countOf(db, "SELECT COUNT(*) AS c FROM record_provenance WHERE source_type = 'file'");
    for (let i = 0; i < 2; i++) {
      db.prepare(
        "INSERT INTO record_provenance (record_id, source_type, source_ref, verified_at, evidence_strength) VALUES (?, 'file', NULL, ?, 0.55)",
      ).run(id, NOW);
    }
    assert.equal(
      countOf(db, "SELECT COUNT(*) AS c FROM record_provenance WHERE source_type = 'file'"),
      beforeRaw + 2,
      "a RAW insert of the same NULL-ref row twice really does create two rows — the DDL defect stands",
    );

    // All six sources coexist on one record, and every strength is the table's.
    for (const source of SOURCE_TYPES) {
      addProvenance(db, id, { source_type: source });
    }
    const rows = readProvenance(db, id);
    assert.deepEqual(
      rows.map((r) => [r.source_type, r.source_ref]),
      [
        ["file", null],
        ["model", null],
        ["system", null],
        ["test", null],
        ["test", "npm test"],
        ["tool", null],
        ["user", null],
      ],
      "seven rows after six writes: the two NULL-ref 'file' duplicates the raw insert left were collapsed by the compensation, 'user' collapsed too, and 'test' keeps BOTH its explicit ref and the NULL-ref row",
    );
    for (const row of rows) {
      assert.equal(row.evidence_strength, EVIDENCE_STRENGTH[row.source_type], `${row.source_type} carries the table's strength`);
    }
  });
});

test("readProvenance order is part of the contract: NULL source_ref sorts first, by source_type then source_ref", async () => {
  await withStore("provenance-order", (db) => {
    const id = makeRecord(db, "a claim with many origins", "read twice must return the same sequence");
    // Inserted in a deliberately scrambled order.
    addProvenance(db, id, { source_type: "test", source_ref: "t1" });
    addProvenance(db, id, { source_type: "model" });
    addProvenance(db, id, { source_type: "file", source_ref: "f1" });
    addProvenance(db, id, { source_type: "user" });
    addProvenance(db, id, { source_type: "file" });

    const expected = [
      ["file", null],
      ["file", "f1"],
      ["model", null],
      ["test", "t1"],
      ["user", null],
    ];
    const observed = readProvenance(db, id).map((row) => [row.source_type, row.source_ref]);
    assert.deepEqual(observed, expected, "ordering is (source_type ASC, source_ref ASC), NULL first");
    assert.deepEqual(
      readProvenance(db, id).map((row) => [row.source_type, row.source_ref]),
      observed,
      "a second read is byte-identical, so two reads can be diffed",
    );
    // And the ordering is not an accident of insertion order: same rows, different
    // insertion order, same output.
    const other = makeRecord(db, "a second claim with the same origins", "inserted in reverse");
    for (const [source, ref] of [...expected].reverse()) {
      addProvenance(db, other, { source_type: source as never, source_ref: ref });
    }
    assert.deepEqual(
      readProvenance(db, other).map((row) => [row.source_type, row.source_ref]),
      expected,
      "the order comes from the query, not from the insert sequence",
    );
  });
});

test("a corrupt stored provenance row is REFUSED on read, not coerced into the closed set", async () => {
  await withStore("provenance-corrupt", (db) => {
    const id = makeRecord(db, "a record whose provenance will be hand-edited", "a foreign writer got in");
    addProvenance(db, id, { source_type: "user" });

    // A source_type outside the closed set. Coercing it would make the returned
    // `SourceType` a lie at every call site.
    db.prepare("UPDATE record_provenance SET source_type = 'llm' WHERE record_id = ?").run(id);
    const refusal = assertRefusal("SOURCE_TYPE_CORRUPT", () => readProvenance(db, id), "reading an unknown source_type");
    assert.match(refusal.message, /user\|file\|tool\|test\|model\|system/, "and it names every allowed value");

    // A strength outside [0,1] — the column is REAL, so 1.5 really can be stored.
    db.prepare("UPDATE record_provenance SET source_type = 'user', evidence_strength = 1.5 WHERE record_id = ?").run(id);
    const badStrength = assertRefusal("EVIDENCE_STRENGTH_CORRUPT", () => readProvenance(db, id), "an out-of-range strength");
    assert.match(badStrength.message, /1\.5/, "and it quotes the offending value");

    // A non-numeric strength — SQLite's REAL column keeps a TEXT affinity value.
    db.prepare("UPDATE record_provenance SET evidence_strength = 'very' WHERE record_id = ?").run(id);
    assertRefusal("META_FIELD_CORRUPT", () => readProvenance(db, id), "a non-numeric strength");

    // Reported, not deleted: the bad row is still on disk so the operator can see it.
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM record_provenance WHERE record_id = ?", id), 1);
  });
});

/* ========================================================================== */
/* 4. record_links — direction, closed relation set, idempotent create         */
/* ========================================================================== */

test("LINK_RELATIONS is §6's six values, frozen, and closed at both ends", () => {
  assert.deepEqual(
    [...LINK_RELATIONS],
    ["CONTRADICTS", "SUPERSEDES", "SUPPORTS", "DERIVED_FROM", "DUPLICATES", "REFINES"],
    "SPEC §2's record_links DDL comment, in order",
  );
  assert.ok(Object.isFrozen(LINK_RELATIONS));
  for (const relation of LINK_RELATIONS) assert.equal(isLinkRelation(relation), true);
  // The twin of an accepted value is refused — the discriminating power.
  assert.equal(isLinkRelation("SUPERSEDE"), false);
  assert.equal(isLinkRelation("supersedes"), false);
  assert.equal(isLinkRelation("SUPERSEDES "), false);
  for (const junk of ["", null, undefined, 0, {}, [], Symbol("SUPPORTS")]) {
    assert.equal(isLinkRelation(junk), false);
  }
  assert.doesNotThrow(() => {
    for (const junk of [Symbol("x"), null, {}, []]) isLinkRelation(junk);
  });
});

test("addLink round-trips, readLinks reports DIRECTION, and every refusal is typed", async () => {
  await withStore("links", (db) => {
    const a = makeRecord(db, "the original claim", "the thing everything else refers back to");
    const b = makeRecord(db, "the refining claim", "the same subject, said better");

    const edge = addLink(db, a, b, "REFINES", "adds the missing boundary case", { now: NOW });
    assert.equal(edge.from_id, a);
    assert.equal(edge.to_id, b);
    assert.equal(edge.relation, "REFINES");
    assert.equal(edge.reason, "adds the missing boundary case");
    assert.equal(edge.created_at, NOW, "the injected clock is what got stored");
    assert.equal(edge.direction, "out", "addLink answers about the from side");

    // Direction is computed, so a caller cannot accidentally invert a CONTRADICTS
    // edge by forgetting which side it asked about.
    assert.deepEqual(readLinks(db, a), [{ ...edge, direction: "out" }], "from a's side the edge is 'out'");
    assert.deepEqual(readLinks(db, b).map((r) => [r.from_id, r.to_id, r.direction]), [[a, b, "in"]], "from b's side it is 'in'");
    assert.deepEqual(readLinks(db, "rec_nope"), [], "an unknown record has no edges, and that is not an error");

    // The clock is a parameter, not a property of the machine: two calls with
    // different `now` values keep the FIRST created_at and only update `reason`.
    const later = "2026-12-24T18:00:00.000Z";
    const restated = addLink(db, a, b, "REFINES", "re-read and confirmed", { now: later });
    assert.equal(restated.created_at, NOW, "created_at is when the edge came into existence, not when it was restated");
    assert.equal(restated.reason, "re-read and confirmed", "and the reason IS updated");
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM record_links"), 1, "one row for the edge");

    // All six relations coexist and are readable.
    const c = makeRecord(db, "a third record for the remaining relations", "so every relation gets a row");
    for (const relation of LINK_RELATIONS) {
      if (relation === "REFINES") continue;
      addLink(db, a, c, relation, `reason for ${relation}`, { now: NOW });
    }
    // The ORDER is part of the contract, so it is asserted against the query's own
    // sort key rather than against an assumed id order: record ids are generated
    // and carry no ordering of their own. `cmp` is SQLite's BINARY collation
    // (UTF-16 code-unit order) written out, so this is the query's key and not a
    // JS locale collation that merely looks like it.
    const edges = readLinks(db, a);
    const cmp = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
    const byKey = (left: { from_id: string; to_id: string; relation: string }, right: { from_id: string; to_id: string; relation: string }): number =>
      cmp(left.from_id, right.from_id) || cmp(left.to_id, right.to_id) || cmp(left.relation, right.relation);
    assert.deepEqual(
      edges.map((r) => [r.from_id, r.to_id, r.relation]),
      [...edges].sort(byKey).map((r) => [r.from_id, r.to_id, r.relation]),
      "links come back ordered by (from_id, to_id, relation)",
    );
    assert.equal(edges.length, 6, "six edges: the one to b plus five to c");
    assert.deepEqual(
      edges.map((r) => r.relation).sort(),
      ["CONTRADICTS", "DERIVED_FROM", "DUPLICATES", "REFINES", "SUPERSEDES", "SUPPORTS"],
      "and every one of the six relations is present and readable",
    );
  });
});

test("NEGATIVE CONTROLS on addLink: an invented relation, a self-link, a missing record and a bad clock", async () => {
  await withStore("link-guards", (db) => {
    const a = makeRecord(db, "one end of the guarded edge", "nothing below may be written");
    const b = makeRecord(db, "the other end of the guarded edge", "nor here");
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM record_links"), 0, "the table starts empty");

    // An invented or borrowed relation. `SUPERSEDES` (the status) is not a
    // relation; `AGREES_WITH` is not in the closed set.
    for (const bad of ["AGREES_WITH", "SUPERSEDED", "supersedes", "REFINE", "", null, undefined, 3, {}, []]) {
      assertRefusal("RELATION_INVALID", () => addLink(db, a, b, bad as never), `addLink(relation=${JSON.stringify(bad)})`);
    }
    // §3 by name: the LIFECYCLE STATUS is `SUPERSEDED` and the RELATION is
    // `SUPERSEDES` - one character apart. Merged into one array, a caller asking for
    // the edge would get a lifecycle state and vice versa, with no error anywhere.
    // The first version of this test filed the VALID relation `SUPERSEDES` among the
    // rejected values and failed on it, which is the test being wrong about the
    // vocabulary rather than the module being wrong about the guard.
    assert.equal(isLinkRelation("SUPERSEDED"), false, "the lifecycle status is not a relation");
    assert.equal(clusterMeta.isLifecycleStatus("SUPERSEDES"), false, "and the relation is not a lifecycle status");
    // A record linked to itself: `from_id CONTRADICTS from_id` is never a claim.
    assertRefusal("LINK_SELF_REFERENCE", () => addLink(db, a, a, "SUPPORTS"), "a self-link");
    // Either end missing.
    assertRefusal("RECORD_NOT_FOUND", () => addLink(db, a, "rec_nope", "SUPPORTS"), "a missing to_id");
    assertRefusal("RECORD_NOT_FOUND", () => addLink(db, "rec_nope", b, "SUPPORTS"), "a missing from_id");
    assertRefusal("RECORD_ID_REQUIRED", () => addLink(db, "", b, "SUPPORTS"), "an empty from_id");
    assertRefusal("RECORD_ID_REQUIRED", () => addLink(db, a, "  ", "SUPPORTS"), "a blank to_id");
    // The two optional fields.
    assertRefusal("META_FIELD_INVALID", () => addLink(db, a, b, "SUPPORTS", 42 as never), "a numeric reason");
    assertRefusal("META_FIELD_INVALID", () => addLink(db, a, b, "SUPPORTS", null, { now: "" }), "an empty options.now");

    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM record_links"), 0, "NOT ONE refusal wrote a row");

    // The positive twin, immediately after: the same call with valid arguments works.
    const edge = addLink(db, a, b, "SUPPORTS", "a real reason", { now: NOW });
    assert.equal(edge.relation, "SUPPORTS");
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM record_links"), 1, "exactly the one row that should exist");
  });
});

test("a corrupt stored relation is REFUSED on read rather than passed through as a LinkRelation", async () => {
  await withStore("link-corrupt", (db) => {
    const a = makeRecord(db, "the from side of a corrupted edge", "hand-edited below the module's guard");
    const b = makeRecord(db, "the to side of a corrupted edge", "same");
    addLink(db, a, b, "SUPPORTS", "a real reason", { now: NOW });
    db.prepare("UPDATE record_links SET relation = 'MENTIONS' WHERE from_id = ? AND to_id = ?").run(a, b);

    const refusal = assertRefusal("RELATION_CORRUPT", () => readLinks(db, a), "reading an unknown relation");
    assert.match(refusal.message, /CONTRADICTS/, "and it names the allowed set");
    // An empty created_at is refused too — a link with no creation time cannot be
    // placed on a timeline, and silently substituting the wall clock would be a
    // fabrication.
    db.prepare("UPDATE record_links SET relation = 'SUPPORTS', created_at = '' WHERE from_id = ?").run(a);
    assertRefusal("META_FIELD_CORRUPT", () => readLinks(db, a), "an empty created_at");
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM record_links"), 1, "reported, not deleted");
  });
});

/* ========================================================================== */
/* 5. provenance and links never touch `records`                              */
/* ========================================================================== */

test("§3: writing provenance and links changes NOTHING about `records` — not a column, not a row", async () => {
  await withStore("records-untouched", (db) => {
    const a = makeRecord(db, "a claim about to be linked and sourced", "the ledger keeps every row");
    const b = makeRecord(db, "another claim, so a count of one would be weak", "same");

    const columnsBefore = recordsColumns(db);
    const ddlBefore = String(
      (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'records'").get() as { sql: string }).sql,
    );
    const rowsBefore = recordsFingerprint(db);
    const countBefore = countOf(db, "SELECT COUNT(*) AS c FROM records");

    addProvenance(db, a, { source_type: "model" });
    addProvenance(db, a, { source_type: "test", source_ref: "npm test", verified_at: NOW });
    addProvenance(db, b, { source_type: "user" });
    addLink(db, a, b, "CONTRADICTS", "measured on this host", { now: NOW });
    addLink(db, b, a, "SUPERSEDES", null, { now: NOW });

    assert.deepEqual(recordsColumns(db), columnsBefore, "records' column names and order are unchanged");
    assert.equal(recordsColumns(db).length, columnsBefore.length, `records still has exactly ${columnsBefore.length} columns`);
    assert.equal(
      String((db.prepare("SELECT sql FROM sqlite_master WHERE name = 'records'").get() as { sql: string }).sql),
      ddlBefore,
      "the records DDL text is byte-identical — no rebuild happened",
    );
    assert.equal(recordsFingerprint(db), rowsBefore, "EVERY column of EVERY record row is byte-identical");
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM records"), countBefore, "and no row was added");

    // The specific §3 prohibition, through the shipped reader: an edge saying
    // SUPERSEDES does NOT turn `records.status` into "SUPERSEDED".
    assert.equal(getRecord(db, a)?.status, "UNPROVEN", "a SUPERSEDES edge is not a records.status write");
    assert.equal(getRecord(db, b)?.status, "UNPROVEN");
    // And a `model` provenance row does not make the record PROVEN either.
    const withModel = makeRecord(db, "a claim whose only origin is a model", "and its verdict is still unproven");
    addProvenance(db, withModel, { source_type: "model" });
    assert.equal(getRecord(db, withModel)?.status, "UNPROVEN", "provenance strength is not an evidence verdict");
    assert.equal(readProvenance(db, withModel)[0]?.evidence_strength, 0.3, "the strength lives in its own column");
  });
});

/* ========================================================================== */
/* 6. degradation, measured (§23 / SPEC §5 rule 4)                             */
/* ========================================================================== */

test("P-3 a CLOSED handle yields a typed META_DB_ERROR from every provenance and link function", () => {
  const dir = freshDir("closed-handle");
  let db: DatabaseSync;
  let id = "";
  try {
    const store = openMigratedStore({ path: join(dir, "closed.db") });
    db = store.db;
    id = makeRecord(db, "a record whose store will close", "the handle goes away under the next call");
    const other = makeRecord(db, "a second record, so a link has two ends", "same");
    store.close();

    // Measured on this host (node v24.20.0): a handle used after close() raises a
    // bare Error with code ERR_INVALID_STATE, message "database is not open".
    // Unconverted that reaches an MCP caller with no project code to branch on.
    const refusal = assertRefusal("META_DB_ERROR", () => readProvenance(db, id), "readProvenance");
    assert.match(String(refusal.details["cause"]), /not open|closed/i, "the original SQLite message is preserved");
    assert.equal(refusal.details["native_code"], "ERR_INVALID_STATE", "and so is the original code");
    assert.equal(refusal.details["operation"], "readProvenance", "the failing operation is named");

    for (const [what, body] of [
      ["addProvenance", () => addProvenance(db, id, { source_type: "user" })],
      ["readLinks", () => readLinks(db, id)],
      ["addLink", () => addLink(db, id, other, "SUPPORTS", null, { now: NOW })],
    ] as Array<[string, () => unknown]>) {
      assertRefusal("META_DB_ERROR", body, `${what} on a closed handle`);
    }
    assert.equal(clusterMeta.isClusterMetaAvailable(db), false, "the capability check answers false instead of raising");

    // "feature fails -> normal path continues": the PURE vocabulary path never had
    // a handle, so it is untouched.
    assert.equal(assertSourceType("model"), "model", "the pure source-type guard still works");
    assert.equal(strengthForSourceType("model"), 0.3, "the pure strength lookup still works");
    assert.deepEqual([...SOURCE_TYPES], ["user", "file", "tool", "test", "model", "system"]);
  } finally {
    try {
      db.close();
    } catch {
      // Already closed.
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P-4 a pre-v3 database is a typed refusal, a false capability check, and an untouched working store", async () => {
  await withHandle("pre-v3", openLegacyV2, (db) => {
    // Measured, not assumed: this fixture really is at v2 with no side tables, so
    // the failures below are about MISSING TABLES and not about a broken db.
    assert.deepEqual(
      (db.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as Array<{ version: number }>).map(
        (r) => Number(r.version),
      ),
      [1, 2],
      "the fixture is at schema v2",
    );
    assert.equal(clusterMeta.isClusterMetaAvailable(db), false, "the capability check says the feature is unavailable");

    // NEGATIVE CONTROL: a query against an absent table RAISES, so "no rows" can
    // never be confused with "table missing".
    assert.throws(
      () => db.prepare("SELECT * FROM record_provenance").all(),
      /no such table/i,
      "NC: record_provenance genuinely does not exist on this fixture",
    );
    assert.throws(() => db.prepare("SELECT * FROM record_links").all(), /no such table/i);

    const id = makeRecord(db, "a v2-era record", "written before the side tables existed");
    const other = makeRecord(db, "a second v2-era record", "so a link has two ends");
    assert.ok(getRecord(db, id) !== null, "the shipped record path works fine");

    assertRefusal("META_DB_ERROR", () => readProvenance(db, id), "readProvenance on v2");
    assertRefusal("META_DB_ERROR", () => addProvenance(db, id, { source_type: "user" }), "addProvenance on v2");
    assertRefusal("META_DB_ERROR", () => readLinks(db, id), "readLinks on v2");
    assertRefusal("META_DB_ERROR", () => addLink(db, id, other, "SUPPORTS"), "addLink on v2");

    // The point of §23: after four refusals the store is still usable, the record is
    // intact, and the pure vocabulary still answers.
    assert.ok(getRecord(db, id) !== null, "the normal path continues after the refusals");
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM records"), 2, "and no row was disturbed");
    assert.equal(assertSourceType("test"), "test", "the pure vocabulary path continues too");
  });
});

test("NO PHYSICAL DELETION: retiring a link's subject does not remove the row, and the edge stays readable", async () => {
  await withStore("no-deletion-links", (db) => {
    const a = makeRecord(db, "the claim being superseded", "§5 never deletes the knowledge, it only relates it");
    const b = makeRecord(db, "the claim superseding it", "the successor");
    addLink(db, b, a, "SUPERSEDES", "a better proof", { now: NOW });
    addProvenance(db, a, { source_type: "user" });

    const before = recordsFingerprint(db);
    // Exercise every function this work added, twice, after the edge exists.
    for (let i = 0; i < 2; i++) {
      addLink(db, b, a, "SUPERSEDES", "a better proof", { now: NOW });
      addProvenance(db, a, { source_type: "user" });
      clusterMeta.setLifecycle(db, a, "SUPERSEDED");
      assert.equal(clusterMeta.readRecordMeta(db, a)?.lifecycle_status, "SUPERSEDED");
    }
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM record_links"), 1, "the edge was restated, not duplicated");
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM record_provenance"), 1, "and neither was the provenance row");
    assert.equal(recordsFingerprint(db), before, "not one byte of either record changed");

    // Both records remain fully readable through the shipped reader.
    assert.equal(getRecord(db, a)?.title, "the claim being superseded", "a SUPERSEDED record is still readable");
    assert.equal(getRecord(db, a)?.status, "UNPROVEN", "and its evidence verdict is intact");
    assert.equal(getRecord(db, b)?.title, "the claim superseding it");
    assert.deepEqual(readLinks(db, a).map((r) => [r.from_id, r.to_id, r.relation]), [[b, a, "SUPERSEDES"]]);
  });
});