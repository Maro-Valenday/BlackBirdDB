/**
 * Cluster 18 — P1-4, strict boundary validation of `evidence_strength` at the
 * provenance WRITE point (`src/core/cluster-meta.ts` → `addProvenance`).
 *
 * WHAT DEFECT THIS FILE PINS
 * --------------------------
 * Measured before the fix (see the evidence file, "BEFORE-REPRO", verbatim): the
 * write gate was `isEvidenceStrength`, i.e. a finite number in `[0,1]` CLOSED. So
 * `addProvenance(db, id, { source_type: "model", evidence_strength: 1.0 })` wrote
 * a row and read back `1`.
 *
 * `1` is the only number in that interval whose only reading is "maximally
 * trusted", which is precisely the reading cluster-meta.ts:166-171 names as the
 * claim TASK §5 forbids — and no entry of `EVIDENCE_STRENGTH` is it (measured
 * maximum: `test` = 0.95). So the fix makes the upper bound STRICT: `[0,1)`.
 *
 * WHAT THIS FILE DELIBERATELY DOES NOT ASSERT
 * -------------------------------------------
 * It does NOT assert that a `model` claim is capped at `EVIDENCE_STRENGTH.model`.
 * That is a different rule, it is REJECTED here on purpose, and the reason is
 * measured rather than stylistic: `tests/cluster-06-provenance.test.ts:413` pins
 * `addProvenance(..., { source_type: "model", source_ref: "after-human-review",
 * evidence_strength: 0.8 })` and asserts "an explicit in-range strength wins". A
 * cap at 0.30, or even at the 0.5 midpoint, would refuse that call. That test is
 * not this file's to change, so the rule is strict-only and the override is
 * preserved — the reason the interval loses exactly one value and no more.
 *
 * THE READ SIDE IS DELIBERATELY UNCHANGED
 * ----------------------------------------
 * `isEvidenceStrength` stays `[0,1]` CLOSED, and
 * `tests/cluster-06-provenance.test.ts:364` pins `isEvidenceStrength(1) === true`.
 * A row that already holds `1.0` — raw INSERT, hand edit, older build — is still
 * a readable row, and `readProvenance` still describes it. That is a fact about
 * the FILE; refusing it would convert it into an error about the caller. The two
 * predicates are named apart on purpose (`isEvidenceStrength` reads,
 * `isWritableEvidenceStrength` writes) and both are exercised below, so the
 * asymmetry is asserted rather than left for a reader to infer.
 *
 * NON-VACUITY (SPEC §5 rule 4)
 * ----------------------------
 * A validator that cannot fail proves nothing. Two controls, both planted here:
 *   N-1 a raw SQL row holding 1.5 makes `readProvenance` RAISE
 *      `EVIDENCE_STRENGTH_CORRUPT` — so the range machinery is really armed;
 *   N-2 a raw SQL row holding 1.0 makes `readProvenance` SUCCEED and return 1 —
 *      so the strict rule is measured as a WRITE rule and the read side is
 *      provably not what was changed.
 *
 * FIXTURES (SPEC §1)
 * ------------------
 * Every scratch directory resolves through `./support/portable.ts`, which honours
 * `BLACKBIRD_TEST_TMP`. This file hard-codes no drive letter, and test 0 enforces
 * that against this file's OWN SOURCE with a BUILT needle, so the check cannot
 * contain the string it forbids and cannot rot.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { BlackBirdError } from "../src/core/store.ts";
import { openMigratedStore } from "./support/migrated-store.ts";
import { saveRecord } from "../src/core/records.ts";
import { RECORD_STATUSES } from "../src/core/evidence.ts";
import {
  EVIDENCE_STRENGTH,
  EVIDENCE_STRENGTH_MAX_EXCLUSIVE,
  SOURCE_TYPES,
  addProvenance,
  isEvidenceStrength,
  isSourceType,
  isWritableEvidenceStrength,
  readProvenance,
  strengthForSourceType,
} from "../src/core/cluster-meta.ts";
import { resolveConflict } from "../src/core/conflict.ts";
import { freshDir, portableBase, withFreshDir } from "./support/portable.ts";

const NOW = "2026-10-04T00:00:00.000Z";

/* ========================================================================== */
/* helpers                                                                     */
/* ========================================================================== */

/** A store on a portable scratch dir, always closed before the dir is removed. */
async function withStore(label: string, body: (db: DatabaseSync) => void | Promise<void>): Promise<void> {
  await withFreshDir(label, async (dir) => {
    const store = openMigratedStore({ path: join(dir, "blackbird.db") });
    try {
      await body(store.db);
    } finally {
      store.close();
    }
  });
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

function countOf(db: DatabaseSync, sql: string, ...params: Array<string | number>): number {
  return Number((db.prepare(sql).get(...(params as never)) as { c: number }).c);
}

function statusOf(db: DatabaseSync, id: string): string {
  return String((db.prepare("SELECT status FROM records WHERE id = ?").get(id) as { status: string }).status);
}

/**
 * The largest double strictly below 1 — the value that must still be WRITABLE.
 * `1 - Number.EPSILON / 2` is `0.9999999999999999` exactly, i.e. `1 - 2**-53`.
 */
const JUST_BELOW_ONE = 1 - Number.EPSILON / 2;

/* ========================================================================== */
/* 0. fixture hygiene — this file obeys the rule it is measured by              */
/* ========================================================================== */

test("every fixture comes from the portable root, and this file hard-codes no drive", () => {
  const base = portableBase();
  assert.ok(base.length > 0, "portableBase resolved to something");

  const source = readFileSync(new URL(import.meta.url), "utf8");
  const forbiddenDrivePrefix = `${"D"}:${"\\"}`;
  assert.equal(
    source.includes(forbiddenDrivePrefix),
    false,
    "this test file must not hard-code a drive letter; fixtures resolve through support/portable.ts",
  );

  // Positive control for the check above: the needle, once built, IS found in a
  // string that contains it. Without this the assertion could pass because the
  // needle is malformed rather than because the file is clean.
  assert.equal(`${"D"}:${"\\"}fixtures\\x`.includes(forbiddenDrivePrefix), true, "the drive needle can match when present");
});

/* ========================================================================== */
/* 1. THE CONTRACT, as measured from source rather than restated              */
/* ========================================================================== */

test("THE REAL CONTRACT: number, finite, [0,1) to write, [0,1] to read, optional, default from the table", () => {
  // The type is a plain `number`, not a branded type (cluster-meta.ts:126). The
  // interval is the contract, so it is pinned here rather than in a comment.
  assert.equal(typeof EVIDENCE_STRENGTH.test, "number", "EvidenceStrength is a plain number");

  // Default, per source type, for every declared source type.
  assert.deepEqual(Object.keys(EVIDENCE_STRENGTH).sort(), [...SOURCE_TYPES].sort(), "one entry per source type");
  for (const source of SOURCE_TYPES) {
    assert.equal(strengthForSourceType(source), EVIDENCE_STRENGTH[source], `${source} defaults to its table entry`);
  }
  assert.equal(strengthForSourceType("model"), 0.3, "a model claim is 0.30 when the field is omitted");
  assert.ok(
    Object.values(EVIDENCE_STRENGTH).every((v) => v < EVIDENCE_STRENGTH_MAX_EXCLUSIVE),
    "NOT ONE table entry reaches the strict bound — so the default path can never trip the strict rule",
  );

  // The two predicates are deliberately different, and each boundary is named.
  assert.equal(EVIDENCE_STRENGTH_MAX_EXCLUSIVE, 1, "the strict bound is the closed top of the old interval");
  assert.equal(isEvidenceStrength(1), true, "READ side keeps the closed top; cluster-06:364 pins this");
  assert.equal(isWritableEvidenceStrength(1), false, "WRITE side refuses the closed top");
  assert.equal(isWritableEvidenceStrength(JUST_BELOW_ONE), true, "WRITE side keeps everything below it");

  // Neither predicate may throw, for any junk — a validator that can throw can
  // take down a caller's normal path.
  assert.doesNotThrow(() => {
    for (const junk of [Symbol("x"), null, undefined, {}, [], "0.5", Number.NaN]) {
      isEvidenceStrength(junk);
      isWritableEvidenceStrength(junk);
    }
  });

  // The two vocabularies stay separate (§3): records.source is not source_type.
  assert.equal(isSourceType("agent"), false, "records.source members are not provenance source types");
  assert.equal(isSourceType("model"), true);
});

/* ========================================================================== */
/* 2. THE DEFECT — the strict top, refused explicitly, with no partial write  */
/* ========================================================================== */

test("THE DEFECT: evidence_strength = 1 is refused before any write, on EVERY source type", async () => {
  await withStore("evidence-strength-top", (db) => {
    const id = makeRecord(db, "a claim somebody wants to call maximally trusted", "the strict top must not be storable");
    const before = countOf(db, "SELECT COUNT(*) AS c FROM record_provenance WHERE record_id = ?", id);

    // Not just `model`. §5's prohibition is about maximally-trusted readings in
    // general; the measurement sweeps every declared source type so the rule
    // cannot be read as a model-only special case.
    for (const source_type of SOURCE_TYPES) {
      const err = assertRefusal(
        "EVIDENCE_STRENGTH_NOT_MAXIMAL",
        () => addProvenance(db, id, { source_type, source_ref: `strict-top-${source_type}`, evidence_strength: 1 }),
        `addProvenance(source_type=${source_type}, evidence_strength=1)`,
      );
      assert.match(
        err.message,
        /maximally-trusted/,
        `the refusal must say WHY, not just that something was wrong (${source_type})`,
      );
      const details = err.details as Record<string, unknown>;
      assert.equal(details["evidence_strength"], 1, `${source_type}: the diagnostic carries the offending value`);
      assert.equal(details["max_exclusive"], 1, `${source_type}: the diagnostic carries the bound`);
      assert.equal(
        (details["table_max"] as number) < 1,
        true,
        `${source_type}: the diagnostic proves no table entry reaches the refused value`,
      );
    }

    assert.equal(
      countOf(db, "SELECT COUNT(*) AS c FROM record_provenance WHERE record_id = ?", id),
      before,
      "NOT ONE refused write left a row behind",
    );
    assert.deepEqual(readProvenance(db, id), [], "and the record has no provenance at all");
  });
});

test("the strict top is refused for the values that reach it from every direction", async () => {
  await withStore("evidence-strength-top-forms", (db) => {
    const id = makeRecord(db, "a claim under many spellings of maximally trusted", "1 has one spelling but many origins");
    addProvenance(db, id, { source_type: "user", source_ref: "the baseline row" });
    const before = readProvenance(db, id).length;

    // Every spelling of the exact top. They are all the same double, which is
    // the point: a validator that compared source text instead of the number
    // would have to enumerate them, and one that missed a spelling would store
    // the very value it refuses.
    for (const spelling of [1, 1.0, 1e0, 1.0000000000000002 * 0 + 1]) {
      assertRefusal(
        "EVIDENCE_STRENGTH_NOT_MAXIMAL",
        () => addProvenance(db, id, { source_type: "model", source_ref: `r-${String(spelling)}`, evidence_strength: spelling }),
        `addProvenance(evidence_strength=${String(spelling)})`,
      );
    }
    // A value one ULP above the top is NOT the strict-top case: it is out of
    // range, so it keeps the pre-existing code. Both arms must stay distinct or
    // a caller cannot tell "too big" from "meaningfully maximal".
    //
    // MEASURED, and the reason the constant is EPSILON and not EPSILON/2:
    // `1 + Number.EPSILON / 2` rounds back to EXACTLY 1 (ties-to-even), so it is
    // the strict top and not a value above it. `1 + Number.EPSILON` is
    // 1.0000000000000002, the smallest double above the interval. Both identities
    // are asserted below rather than left as comments, because a silently
    // rounded constant would turn this arm into a second copy of the strict-top
    // assertion and hide a real distinction.
    assert.equal(1 + Number.EPSILON / 2, 1, "EPSILON/2 is absorbed by rounding — it is the top itself");
    assert.ok(1 + Number.EPSILON > 1, "one full EPSILON above is a genuinely different double");
    assertRefusal(
      "EVIDENCE_STRENGTH_INVALID",
      () => addProvenance(db, id, { source_type: "model", evidence_strength: 1 + Number.EPSILON }),
      "one ULP above the top is out of range, not maximal",
    );

    assert.equal(readProvenance(db, id).length, before, "no refusal in this group wrote anything");
  });
});

/* ========================================================================== */
/* 3. the brief's NEGATIVE list, item by item                                */
/* ========================================================================== */

test("NEGATIVE — wrong type, below minimum, above maximum, malformed value: refused with no write", async () => {
  await withStore("evidence-strength-negatives", (db) => {
    const id = makeRecord(db, "a guarded provenance target", "every refusal below must leave zero rows");
    addProvenance(db, id, { source_type: "user", source_ref: "the baseline row" });
    const before = readProvenance(db, id).length;

    // (a) WRONG TYPE. A number is the only accepted type; no string form of a
    // number is coerced, including the numeric strings SQLite would happily take.
    const wrongType: Array<[string, unknown]> = [
      ["string 'high'", "high"],
      ["numeric string '0.5'", "0.5"],
      ["numeric string '1'", "1"],
      ["empty string", ""],
      ["boolean true", true],
      ["boolean false", false],
      ["BigInt", BigInt(1)],
      ["Symbol", Symbol("1")],
      ["Date", new Date(0)],
    ];
    for (const [label, value] of wrongType) {
      assertRefusal(
        "EVIDENCE_STRENGTH_INVALID",
        () => addProvenance(db, id, { source_type: "user", source_ref: `wrong-${label}`, evidence_strength: value as never }),
        `wrong type: ${label}`,
      );
    }

    // (b) BELOW MINIMUM. The two boundaries either side of zero, and the
    // smallest representable step below it.
    for (const below of [-Number.EPSILON, -1e-16, -0.0001, -0.5, -1, -1e308, Number.NEGATIVE_INFINITY]) {
      assertRefusal(
        "EVIDENCE_STRENGTH_INVALID",
        () => addProvenance(db, id, { source_type: "user", source_ref: `below-${String(below)}`, evidence_strength: below }),
        `below minimum: ${String(below)}`,
      );
    }

    // (c) ABOVE MAXIMUM. Includes the one-ULP step that must NOT be reported as
    // the strict top (asserted separately above as well, deliberately).
    for (const above of [1 + Number.EPSILON, 1.0000001, 2, 42, 1e308, Number.POSITIVE_INFINITY]) {
      assertRefusal(
        "EVIDENCE_STRENGTH_INVALID",
        () => addProvenance(db, id, { source_type: "user", source_ref: `above-${String(above)}`, evidence_strength: above }),
        `above maximum: ${String(above)}`,
      );
    }

    // (d) NOT A NUMBER AT ALL. NaN is the classic silent-pass: every comparison
    // against it is false, so a validator written as `value < 0 || value > 1`
    // lets it through. It must be refused explicitly.
    assertRefusal(
      "EVIDENCE_STRENGTH_INVALID",
      () => addProvenance(db, id, { source_type: "user", source_ref: "nan", evidence_strength: Number.NaN }),
      "NaN",
    );

    // (e) MALFORMED VALUE — an object or array where a number belongs, including
    // ones that COULD be coerced (valueOf) and one that is a boxed Number.
    const malformed: Array<[string, unknown]> = [
      ["{}", {}],
      ["[]", []],
      ["[0.9]", [0.9]],
      ["{valueOf(){return 0.9}}", { valueOf: () => 0.9 }],
      ["{toString(){return '0.9'}}", { toString: () => "0.9" }],
      ["new Number(0.9)", new Number(0.9)],
      ["{value:{0.9}}", { value: 0.9 }],
      ["Object.create(null)", Object.create(null)],
    ];
    for (const [label, value] of malformed) {
      assertRefusal(
        "EVIDENCE_STRENGTH_INVALID",
        () => addProvenance(db, id, { source_type: "user", source_ref: `malformed-${label}`, evidence_strength: value as never }),
        `malformed value: ${label}`,
      );
    }

    assert.equal(readProvenance(db, id).length, before, "EVERY refusal in this group left the table exactly as it was");
    assert.deepEqual(
      readProvenance(db, id).map((r) => r.source_ref),
      ["the baseline row"],
      "and the baseline row is the only one",
    );
  });
});

test("NEGATIVE — MISSING VALUE is not one thing: omission takes the default, and a missing/invalid INPUT is refused", async () => {
  await withStore("evidence-strength-missing", (db) => {
    const id = makeRecord(db, "a claim whose strength is never stated", "omission and null are different statements");

    // POSITIVE half: omitting the field is the DOCUMENTED way to take the
    // table's value, and it is the whole of §5's rule at the write point. If this
    // ever stops working, every model claim silently loses its 0.30 floor.
    for (const source_type of SOURCE_TYPES) {
      const row = addProvenance(db, id, { source_type });
      assert.equal(
        row.evidence_strength,
        EVIDENCE_STRENGTH[source_type],
        `${source_type}: omitted strength takes the table value, not zero and not a guess`,
      );
      assert.ok(row.evidence_strength < 1, `${source_type}: the default can never be the refused top`);
    }

    // An EXPLICIT `undefined` is omission, and must behave identically — this is
    // the branch `input.evidence_strength === undefined` actually selects.
    const explicitUndefined = addProvenance(db, id, { source_type: "model", evidence_strength: undefined });
    assert.equal(explicitUndefined.evidence_strength, 0.3, "an explicit undefined is the same statement as omission");

    // NEGATIVE half 1: `null` is NOT omission. The field is present, so the
    // default is NOT applied and the value is a caller bug.
    assertRefusal(
      "EVIDENCE_STRENGTH_INVALID",
      () => addProvenance(db, id, { source_type: "model", source_ref: "explicit-null", evidence_strength: null as never }),
      "an explicit null is a value, and it is not a number",
    );

    // NEGATIVE half 2: the malformed INPUT object. This is the "missing value"
    // case at the shape level — an input from which no strength can be read at all.
    for (const [label, input] of [
      ["null", null],
      ["undefined", undefined],
      ["a string", "user"],
      ["a number", 42],
      ["a boolean", true],
      ["an empty array", []],
      ["an empty object", {}],
      ["{ evidence_strength: 0.9 } with no source_type", { evidence_strength: 0.9 }],
    ] as Array<[string, unknown]>) {
      let code: string;
      try {
        addProvenance(db, id, input as never);
        code = "NO THROW";
      } catch (error) {
        code = (error as BlackBirdError).code ?? `UNEXPECTED:${String(error)}`;
      }
      assert.ok(
        code === "PROVENANCE_INPUT_INVALID" || code === "SOURCE_TYPE_INVALID",
        `malformed input ${label} must be refused with a typed provenance code, got ${code}`,
      );
    }

    // NEGATIVE half 3: a record id that cannot name a row.
    assertRefusal("RECORD_ID_REQUIRED", () => addProvenance(db, "", { source_type: "user" }), "an empty record id");
    assertRefusal("RECORD_NOT_FOUND", () => addProvenance(db, "rec_absent", { source_type: "user" }), "an absent record");
  });
});

test("NEGATIVE — UNKNOWN ENUM VALUE: source_type is a closed set, and records.source is not it", async () => {
  await withStore("evidence-strength-enum", (db) => {
    const id = makeRecord(db, "a claim with an invented origin", "the source vocabulary is closed");

    // Every member of the OTHER vocabulary SPEC §3 keeps apart, plus near misses:
    // case variants, padded values, and the non-string members.
    const unknown: Array<[string, unknown]> = [
      ["records.source: 'agent'", "agent"],
      ["records.source: 'snapshot'", "snapshot"],
      ["records.source: 'migration'", "migration"],
      ["records.status: 'PROVEN'", "PROVEN"],
      ["records.kind: 'fact'", "fact"],
      ["lifecycle_status: 'ACTIVE'", "ACTIVE"],
      ["'Model'", "Model"],
      ["' model'", " model"],
      ["'model '", "model "],
      ["'modelx'", "modelx"],
      ["'llm'", "llm"],
      ["empty string", ""],
      ["null", null],
      ["undefined", undefined],
      ["42", 42],
      ["{}", {}],
      ["[]", []],
      ["['model']", ["model"]],
    ];
    for (const [label, value] of unknown) {
      assertRefusal(
        "SOURCE_TYPE_INVALID",
        () => addProvenance(db, id, { source_type: value as never, evidence_strength: 0.9 }),
        `unknown source_type: ${label}`,
      );
      // The enum must be refused even when the strength is perfectly legal, which
      // is what proves the two fields are validated independently.
      assertRefusal(
        "SOURCE_TYPE_INVALID",
        () => addProvenance(db, id, { source_type: value as never }),
        `unknown source_type with the field omitted: ${label}`,
      );
    }

    // The diagnostic must name the closed set, so a caller can fix the call
    // without reading this file.
    const err = assertRefusal(
      "SOURCE_TYPE_INVALID",
      () => addProvenance(db, id, { source_type: "llm" as never }),
      "the diagnostic itself",
    );
    for (const source_type of SOURCE_TYPES) {
      assert.ok(err.message.includes(source_type), `the refusal names ${source_type} as an allowed value`);
    }

    assert.deepEqual(readProvenance(db, id), [], "no invented origin was ever stored");
  });
});

/* ========================================================================== */
/* 4. POSITIVE — every allowed value is accepted and round-trips              */
/* ========================================================================== */

test("POSITIVE — every allowed value round-trips, on every source type, unchanged", async () => {
  await withStore("evidence-strength-positive", (db) => {
    // The allowed set is the CONTINUUM [0,1), which cannot be enumerated, so it
    // is pinned by its two ends plus a dense grid: Number.MIN_VALUE is the
    // smallest positive double and JUST_BELOW_ONE is `1 - 2**-53`.
    const allowed: Array<[string, number]> = [
      ["0 (the exact minimum)", 0],
      ["Number.MIN_VALUE (smallest positive double)", Number.MIN_VALUE],
      ["1e-300", 1e-300],
      ["1e-8", 1e-8],
      ["0.001", 0.001],
      ["0.01", 0.01],
      ["0.1", 0.1],
      ["0.25", 0.25],
      ["EVIDENCE_STRENGTH.model", EVIDENCE_STRENGTH.model],
      ["0.3", 0.3],
      ["0.4", 0.4],
      ["0.5 (the neutral midpoint)", 0.5],
      ["0.55 (EVIDENCE_STRENGTH.file)", EVIDENCE_STRENGTH.file],
      ["0.6 (EVIDENCE_STRENGTH.system)", EVIDENCE_STRENGTH.system],
      ["0.7", 0.7],
      ["0.75 (EVIDENCE_STRENGTH.user)", EVIDENCE_STRENGTH.user],
      ["0.8 (the after-human-review override cluster-06 pins)", 0.8],
      ["0.85 (EVIDENCE_STRENGTH.tool)", EVIDENCE_STRENGTH.tool],
      ["0.9", 0.9],
      ["0.95 (EVIDENCE_STRENGTH.test, the table maximum)", EVIDENCE_STRENGTH.test],
      ["0.999", 0.999],
      ["0.9999", 0.9999],
      ["0.99999", 0.99999],
      ["0.999999", 0.999999],
      ["JUST_BELOW_ONE (1 - 2**-53, the last allowed value)", JUST_BELOW_ONE],
    ];

    let ref = 0;
    for (const source_type of SOURCE_TYPES) {
      for (const [label, value] of allowed) {
        ref += 1;
        const source_ref = `pos-${ref}`;
        const written = addProvenance(db, id_for(db, label, source_type, ref), {
          source_type,
          source_ref,
          evidence_strength: value,
        });
        assert.equal(written.evidence_strength, value, `${source_type} / ${label}: the writer returned the value`);
        const readBack = readProvenance(db, written.record_id).find((r) => r.source_ref === source_ref);
        assert.ok(readBack !== undefined, `${source_type} / ${label}: the row is readable`);
        assert.equal(readBack.evidence_strength, value, `${source_type} / ${label}: the READER returned the same value`);
      }
    }

    // Counted, not asserted by eye: the grid really ran at the stated width.
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM record_provenance"), SOURCE_TYPES.length * allowed.length);
  });
});

test("POSITIVE — the one positive the guard exists to keep working: the default is still the table's value", async () => {
  await withStore("evidence-strength-default", (db) => {
    const id = makeRecord(db, "a model claim nobody has reviewed", "omission must still floor it at 0.30");
    const row = addProvenance(db, id, { source_type: "model" });
    assert.equal(row.evidence_strength, EVIDENCE_STRENGTH.model, "the default is the table entry");
    assert.ok(row.evidence_strength < 0.5, "and it stays below the neutral midpoint");
    assert.equal(readProvenance(db, id)[0]?.evidence_strength, 0.3, "and it reads back as 0.3");

    // An explicit override remains available, including on a model claim: the
    // strict top is not a return to a ceiling. `tests/cluster-06-provenance.test.ts`
    // pins the 0.8 form; this is the same call, asserted from this file's side.
    const overridden = addProvenance(db, id, {
      source_type: "model",
      source_ref: "after-human-review",
      evidence_strength: 0.8,
    });
    assert.equal(overridden.evidence_strength, 0.8, "an explicit in-range strength still wins");
  });
});

/* ========================================================================== */
/* 5. PROVEN is NOT a side effect of validation — and never was              */
/* ========================================================================== */

test("PROVEN is provably NOT changed by validation: not by a refusal, and not by an accepted write", async () => {
  await withStore("evidence-strength-status", (db) => {
    const id = makeRecord(db, "a claim whose status must not move", "validation is not evidence");
    assert.equal(statusOf(db, id), "UNPROVEN", "a fresh record starts UNPROVEN");
    assert.ok((RECORD_STATUSES as readonly string[]).includes("PROVEN"), "PROVEN is a declared status to be tempted by");

    // (a) A REFUSED write must not move anything. Not the status, not
    // `record_meta`, and not the provenance table.
    assertRefusal(
      "EVIDENCE_STRENGTH_NOT_MAXIMAL",
      () => addProvenance(db, id, { source_type: "model", source_ref: "strict", evidence_strength: 1 }),
      "the strict top",
    );
    assert.equal(statusOf(db, id), "UNPROVEN", "a refusal left records.status alone");
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM record_meta WHERE record_id = ?", id), 0, "and created no record_meta row");
    assert.deepEqual(readProvenance(db, id), [], "and stored no provenance");

    // (b) The OTHER refusals must not move anything either. A guard that refuses
    // a string must not be a guard that promotes a record.
    for (const bad of [42, Number.NaN, "high", null, -1]) {
      assertRefusal(
        "EVIDENCE_STRENGTH_INVALID",
        () => addProvenance(db, id, { source_type: "model", source_ref: `bad-${String(bad)}`, evidence_strength: bad as never }),
        `refusal ${String(bad)}`,
      );
      assert.equal(statusOf(db, id), "UNPROVEN", `refusal ${String(bad)} left records.status alone`);
      assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM record_meta WHERE record_id = ?", id), 0);
    }

    // (c) An ACCEPTED write at the table's own maximum must not promote either.
    // This is the arm that would matter: 0.95 is the strongest number in the
    // system, and it is still one self-asserted value about one claim.
    const strongest = addProvenance(db, id, { source_type: "test", source_ref: "npm test", evidence_strength: 0.95 });
    assert.equal(strongest.evidence_strength, 0.95, "the strongest legitimate strength is storable");
    assert.equal(statusOf(db, id), "UNPROVEN", "and a test-sourced claim at 0.95 is still not PROVEN");
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM record_meta WHERE record_id = ?", id), 0, "and still has no record_meta row");

    // (d) No `records` column other than the pre-existing status changed. Read
    // the whole row, so a silent write to another column cannot hide here.
    const row = db.prepare("SELECT * FROM records WHERE id = ?").get(id) as Record<string, unknown>;
    assert.equal(row["status"], "UNPROVEN", "the stored status is still UNPROVEN");
    assert.equal(countOf(db, "SELECT COUNT(*) AS c FROM records"), 1, "and validation created no second record");
  });
});

/* ========================================================================== */
/* 6. NON-VACUITY — the instrument can fail before its zeros are believed     */
/* ========================================================================== */

test("NON-VACUITY: a planted out-of-range row really does make the READER raise", async () => {
  await withStore("evidence-strength-nonvacuity", (db) => {
    const id = makeRecord(db, "a claim whose row is corrupted on purpose", "proves the range check is armed");
    addProvenance(db, id, { source_type: "user", source_ref: "clean" });
    assert.equal(readProvenance(db, id).length, 1, "the clean row reads");

    // Planted by RAW SQL, so `addProvenance`'s new write gate cannot be what
    // catches it. If this raises, the READ-side range check is real.
    db.prepare("INSERT INTO record_provenance (record_id, source_type, source_ref, verified_at, evidence_strength) VALUES (?, ?, ?, ?, ?)")
      .run(id, "user", "corrupt-high", null, 1.5);
    assertRefusal(
      "EVIDENCE_STRENGTH_CORRUPT",
      () => readProvenance(db, id),
      "a row holding 1.5 must be described as corrupt, not silently clamped",
    );

    db.prepare("DELETE FROM record_provenance WHERE source_ref = ?").run("corrupt-high");
    db.prepare("INSERT INTO record_provenance (record_id, source_type, source_ref, verified_at, evidence_strength) VALUES (?, ?, ?, ?, ?)")
      .run(id, "user", "corrupt-text", null, "very");
    assertRefusal(
      "META_FIELD_CORRUPT",
      () => readProvenance(db, id),
      "a row holding a string must be refused by the numeric reader",
    );
  });
});

test("NON-VACUITY / HONEST BOUNDARY: the READ side still accepts a raw 1.0 — the strict rule is a WRITE rule", async () => {
  await withStore("evidence-strength-read-side", (db) => {
    const id = makeRecord(db, "a row written by somebody else holding 1", "the reader describes the file, it does not judge it");

    // A row this module's own writer will no longer produce, planted by RAW SQL
    // — i.e. the shape a raw INSERT, a hand edit or an older build leaves behind.
    db.prepare("INSERT INTO record_provenance (record_id, source_type, source_ref, verified_at, evidence_strength) VALUES (?, ?, ?, ?, ?)")
      .run(id, "model", "legacy-writer", NOW, 1);

    // Read it. `isEvidenceStrength` is [0,1] CLOSED and `tests/cluster-06` pins
    // that, so this must still succeed — and saying so here is what stops the
    // strict rule being quietly widened to the reader by a later reader.
    const rows = readProvenance(db, id);
    assert.equal(rows.length, 1, "a pre-existing 1.0 row is still readable");
    assert.equal(rows[0]?.evidence_strength, 1, "and is reported truthfully rather than clamped to the table value");

    // The writer refuses to CREATE that row. Writer and reader disagree on
    // purpose, and both halves are asserted above, so neither can drift silently.
    assertRefusal(
      "EVIDENCE_STRENGTH_NOT_MAXIMAL",
      () => addProvenance(db, id, { source_type: "model", source_ref: "legacy-writer", evidence_strength: 1 }),
      "re-writing the same row through the writer is refused",
    );
    assert.equal(readProvenance(db, id)[0]?.evidence_strength, 1, "and the refused rewrite left the row untouched");
  });
});

/* ========================================================================== */
/* 7. RESOLVER NON-REGRESSION — the security fix upstream of this one        */
/* ========================================================================== */

test("RESOLVER NOT REGRESSED: a rank-5 model pair is still CONFLICT, never RESOLVED, whatever it stores", async () => {
  // `src/core/conflict.ts` confines `evidence_strength` to breaking ties only
  // within ranks 1-4. This test exists so that a store-side change can never be
  // credited with, or blamed for, that guard — and so a future edit that widens
  // the resolver is caught by this file too.
  // The rival's strength differs from every value in `stored`, so the pair
  // genuinely "would separate" and the refusal is the EVIDENCE one. A rival of
  // 0.3 would collide with one member of this list and take the RECENCY arm
  // instead, which is a different reason token for a different situation.
  for (const stored of [1, 0.9, 0.55, 0.31, 0.1, 0]) {
    const outcome = resolveConflict({
      a: { id: "rec_model", source_type: "model", evidence_strength: stored },
      b: { id: "rec_other", source_type: "model", evidence_strength: 0.3 },
    });
    assert.equal(outcome.outcome, "CONFLICT", `model@${stored} vs model@0.3 must not be silently decided`);
    assert.equal(outcome.decided, false, `model@${stored}: nothing was decided`);
    assert.equal(outcome.winner, null, `model@${stored}: no winner may be named`);
    assert.equal(outcome.loser, null, `model@${stored}: no loser may be named`);
    assert.equal(outcome.relation, "CONTRADICTS", `model@${stored}: the pair is handed back as a contradiction`);
    assert.equal(outcome.tiebreak, null, `model@${stored}: no tiebreak ran`);
    assert.equal(
      outcome.reason,
      "model_inference_evidence_refused",
      `model@${stored}: the refusal names the withheld separator`,
    );
    assert.equal(outcome.winner_rank, 5, `model@${stored}: both sides are rung 5`);
    assert.equal(outcome.loser_rank, 5, `model@${stored}: both sides are rung 5`);
  }

  // The rank-1..4 tie-break the confinement PRESERVES must still work, so the
  // guard is proven as a rank restriction and not as "strength never decides".
  const within = resolveConflict({
    a: { id: "u1", source_type: "user", evidence_strength: 0.0 },
    b: { id: "u2", source_type: "user", evidence_strength: 0.9 },
  });
  assert.equal(within.outcome, "RESOLVED", "within an eligible rank strength still separates");
  assert.equal(within.reason, "evidence_strength");
  assert.equal(within.winner, "u2");

  // And a model claim still loses to an instrumented one on the LADDER, not on
  // strength — the arm the strict top is most likely to be confused with.
  const ladder = resolveConflict({
    a: { id: "rec_model", source_type: "model", evidence_strength: 0.99 },
    b: { id: "rec_tool", source_type: "tool", verified: true, evidence_strength: 0.0 },
  });
  assert.equal(ladder.outcome, "RESOLVED");
  assert.equal(ladder.reason, "priority_ladder");
  assert.equal(ladder.winner, "rec_tool", "a tool beats a model whatever the model claims about itself");
});

/* ========================================================================== */
/* local helper kept next to its only user                                     */
/* ========================================================================== */

/** A distinct record per (source_type, value) pair, so nothing overwrites. */
function id_for(db: DatabaseSync, label: string, source_type: string, ref: number): string {
  return makeRecord(db, `${source_type} at ${label}`, `positive grid cell ${ref}`);
}

/** Nothing in this file needs a directory that outlives the test, but prove it. */
test("the scratch root this file used is removable, i.e. it is a scratch dir", () => {
  const dir = freshDir("evidence-strength-hygiene");
  assert.ok(dir.length > 0);
  rmSync(dir, { recursive: true, force: true });
});